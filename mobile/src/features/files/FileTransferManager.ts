/**
 * @file features/files/FileTransferManager.ts
 * Chunked file transfer over the mesh, with SHA-256 integrity verification.
 *
 * Protocol (3-way handshake + chunked transfer):
 *   Sender    ──FILE_OFFER──►  Receiver   (file metadata + hash)
 *   Sender    ◄─FILE_ACCEPT─   Receiver   (or FILE_REJECT to abort)
 *   Sender    ──FILE_CHUNK──►  Receiver   (repeated for each chunk)
 *   Sender    ◄─FILE_CHUNK_REQ Receiver   (optional: retransmit missing chunk)
 *   Sender    ◄─FILE_COMPLETE─ Receiver   (hash verified, transfer done)
 *
 * File data is the caller's responsibility — provide Uint8Array on send;
 * receive Uint8Array in the 'transfer:complete' event. The manager handles
 * only the transfer protocol, not filesystem access.
 *
 * Practical throughput: ~5–15 KB/s effective over BLE GATT.
 * Recommended limit: 5 MB (MAX_TRANSFER_BYTES). Larger files will transfer
 * but the user experience degrades significantly.
 */

import { MeshEngine, MeshMessage, ContentType } from '../../mesh/index'
import { EventBus } from '../../mesh/core/eventBus'
import {
  FileEventMap, FileOffer, FileTransferState, MAX_TRANSFER_BYTES, TransferStatus,
} from '../types'
import {
  BinaryMsgType,
  computeFileSha256Hex, decodeChunkRequest, decodeFileChunk,
  decodeFileControl, decodeFileOffer, encodeChunkRequest,
  encodeFileChunk, encodeFileControl, encodeFileOffer, splitFileIntoChunks,
} from '../encoding'

/** How many ms to wait between consecutive chunk sends (flow control) */
const CHUNK_SEND_DELAY_MS     = 50
/** How many times to retry a failed chunk before marking transfer failed */
const MAX_CHUNK_RETRIES       = 3
/** Timeout for receiving an accept/reject after sending an offer */
const OFFER_TIMEOUT_MS        = 30_000

const genId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(12)))
    .map(b => b.toString(16).padStart(2, '0')).join('')

export class FileTransferManager {
  readonly events = new EventBus<FileEventMap>()

  private readonly _engine:     MeshEngine
  private readonly _outbound    = new Map<string, OutboundTransfer>()
  private readonly _inbound     = new Map<string, InboundTransfer>()
  private readonly _pendingOffers = new Map<string, FileOffer>()

  constructor(engine: MeshEngine) {
    this._engine = engine
  }

  // ── FeatureLayer callbacks ────────────────────────────────────────────────────

  handleFileOffer(msg: MeshMessage): void {
    try {
      const { transferId, totalChunks, fileSize, sha256Hex, mimeType, fileName } =
        decodeFileOffer(msg.content)

      const offer: FileOffer = {
        transferId, fromContactId: msg.senderId,
        fileName, mimeType, fileSize, totalChunks, sha256Hex,
        offeredAtMs: Date.now(),
      }
      this._pendingOffers.set(transferId, offer)
      this.events.emit('offer:received', offer)
    } catch { /* malformed */ }
  }

  handleFileAccept(msg: MeshMessage): void {
    try {
      const { transferId } = decodeFileControl(msg.content)
      const outbound = this._outbound.get(transferId)
      if (!outbound) return
      outbound.accepted = true
      clearTimeout(outbound.offerTimer)
      this._startSendingChunks(outbound)
    } catch { /* malformed */ }
  }

  handleFileReject(msg: MeshMessage): void {
    try {
      const { transferId } = decodeFileControl(msg.content)
      const outbound = this._outbound.get(transferId)
      if (!outbound) return
      clearTimeout(outbound.offerTimer)
      this._finaliseOutbound(outbound, 'rejected', 'Receiver rejected the offer')
    } catch { /* malformed */ }
  }

  handleFileChunk(msg: MeshMessage): void {
    try {
      const { transferId, chunkIdx, totalChunks, data } = decodeFileChunk(msg.content)
      let inbound = this._inbound.get(transferId)

      if (!inbound) {
        // Transfer started but we have no record — create one from first chunk
        const offer = this._pendingOffers.get(transferId)
        if (!offer) return
        inbound = this._createInbound(offer)
      }

      if (inbound.receivedChunks.has(chunkIdx)) return  // duplicate

      inbound.chunks[chunkIdx] = data
      inbound.receivedChunks.add(chunkIdx)
      inbound.state.chunksReceived = inbound.receivedChunks.size
      inbound.state.progressPct    = Math.round((inbound.receivedChunks.size / totalChunks) * 100)
      inbound.state.status         = 'transferring'

      this.events.emit('transfer:progress', { ...inbound.state })

      // Check completion
      if (inbound.receivedChunks.size === totalChunks) {
        this._assembleAndVerify(inbound)
      }
    } catch { /* malformed */ }
  }

  handleChunkRequest(msg: MeshMessage): void {
    try {
      const { transferId, chunkIdx } = decodeChunkRequest(msg.content)
      const outbound = this._outbound.get(transferId)
      if (!outbound || !outbound.chunks[chunkIdx]) return
      this._sendSingleChunk(outbound, chunkIdx).catch(() => {})
    } catch { /* malformed */ }
  }

  handleFileComplete(msg: MeshMessage): void {
    try {
      const { transferId } = decodeFileControl(msg.content)
      const outbound = this._outbound.get(transferId)
      if (!outbound) return
      this._finaliseOutbound(outbound, 'complete')
    } catch { /* malformed */ }
  }

  handleFileCancel(msg: MeshMessage): void {
    try {
      const { transferId } = decodeFileControl(msg.content)
      const outbound = this._outbound.get(transferId)
      const inbound  = this._inbound.get(transferId)
      if (outbound) this._finaliseOutbound(outbound, 'cancelled', 'Remote cancelled')
      if (inbound)  this._finaliseInbound(inbound, 'cancelled', 'Remote cancelled')
    } catch { /* malformed */ }
  }

  // ── Public API ────────────────────────────────────────────────────────────────

  /**
   * Offer to send a file to a contact.
   * Call acceptOffer() / rejectOffer() on the other device to proceed.
   * @returns the transferId (use to track progress or cancel)
   */
  async offerFile(
    contactId: string,
    data:      Uint8Array,
    fileName:  string,
    mimeType = 'application/octet-stream',
  ): Promise<string> {
    if (data.length > MAX_TRANSFER_BYTES) {
      throw new RangeError(`File too large for BLE transfer (${data.length} > ${MAX_TRANSFER_BYTES} bytes)`)
    }

    const transferId = genId()
    const chunks     = splitFileIntoChunks(data)
    const sha256Hex  = computeFileSha256Hex(data)

    const state: FileTransferState = {
      transferId, fileName, mimeType,
      fileSize:       data.length,
      totalChunks:    chunks.length,
      chunksReceived: 0,
      sha256Hex,
      direction:      'outbound',
      peerContactId:  contactId,
      status:         'pending',
      progressPct:    0,
    }

    const offerTimer = setTimeout(() => {
      const ob = this._outbound.get(transferId)
      if (ob && !ob.accepted) {
        this._finaliseOutbound(ob, 'cancelled', 'Offer timed out')
      }
    }, OFFER_TIMEOUT_MS)

    const outbound: OutboundTransfer = {
      transferId, contactId, chunks, state,
      accepted: false, currentChunkIdx: 0, offerTimer,
    }
    this._outbound.set(transferId, outbound)

    const payload = encodeFileOffer(transferId, fileName, mimeType, data.length, chunks.length, sha256Hex)
    await this._engine.sendMessage(contactId, ContentType.BINARY, payload)

    this.events.emit('transfer:progress', { ...state })
    return transferId
  }

  /** Accept an inbound file offer. Call after receiving 'offer:received'. */
  async acceptOffer(transferId: string): Promise<void> {
    const offer = this._pendingOffers.get(transferId)
    if (!offer) throw new Error(`No pending offer with id ${transferId}`)

    this._pendingOffers.delete(transferId)
    const inbound = this._createInbound(offer)

    const payload = encodeFileControl(BinaryMsgType.FILE_ACCEPT, transferId)
    await this._engine.sendMessage(offer.fromContactId, ContentType.BINARY, payload)
    inbound.state.status = 'accepted'
    this.events.emit('transfer:progress', { ...inbound.state })
  }

  /** Reject an inbound file offer. */
  async rejectOffer(transferId: string): Promise<void> {
    const offer = this._pendingOffers.get(transferId)
    if (!offer) return
    this._pendingOffers.delete(transferId)
    const payload = encodeFileControl(BinaryMsgType.FILE_REJECT, transferId)
    await this._engine.sendMessage(offer.fromContactId, ContentType.BINARY, payload)
  }

  /** Cancel an ongoing transfer (either direction). */
  async cancel(transferId: string): Promise<void> {
    const payload = encodeFileControl(BinaryMsgType.FILE_CANCEL, transferId)
    const outbound = this._outbound.get(transferId)
    const inbound  = this._inbound.get(transferId)
    const peerId   = outbound?.contactId ?? inbound?.state.peerContactId
    if (peerId) {
      await this._engine.sendMessage(peerId, ContentType.BINARY, payload).catch(() => {})
    }
    if (outbound) this._finaliseOutbound(outbound, 'cancelled', 'Cancelled by user')
    if (inbound)  this._finaliseInbound(inbound, 'cancelled', 'Cancelled by user')
  }

  /** Request retransmission of a missing inbound chunk */
  async requestMissingChunk(transferId: string, chunkIdx: number): Promise<void> {
    const inbound = this._inbound.get(transferId)
    if (!inbound) return
    const payload = encodeChunkRequest(transferId, chunkIdx)
    await this._engine.sendMessage(inbound.state.peerContactId, ContentType.BINARY, payload).catch(() => {})
  }

  getPendingOffers(): FileOffer[]           { return [...this._pendingOffers.values()] }
  getActiveTransfers(): FileTransferState[] {
    return [
      ...[...this._outbound.values()].map(t => t.state),
      ...[...this._inbound.values()].map(t => t.state),
    ]
  }

  // ── Private ───────────────────────────────────────────────────────────────────

  private _createInbound(offer: FileOffer): InboundTransfer {
    const state: FileTransferState = {
      transferId:   offer.transferId,
      fileName:     offer.fileName,
      mimeType:     offer.mimeType,
      fileSize:     offer.fileSize,
      totalChunks:  offer.totalChunks,
      chunksReceived: 0,
      sha256Hex:    offer.sha256Hex,
      direction:    'inbound',
      peerContactId: offer.fromContactId,
      status:       'pending',
      progressPct:  0,
    }
    const inbound: InboundTransfer = {
      state,
      chunks:         new Array(offer.totalChunks),
      receivedChunks: new Set(),
    }
    this._inbound.set(offer.transferId, inbound)
    return inbound
  }

  private async _startSendingChunks(outbound: OutboundTransfer): Promise<void> {
    outbound.state.status     = 'transferring'
    outbound.state.startedAtMs = Date.now()
    this.events.emit('transfer:progress', { ...outbound.state })

    for (let i = 0; i < outbound.chunks.length; i++) {
      if (!this._outbound.has(outbound.transferId)) return  // cancelled

      let retries = 0
      while (retries < MAX_CHUNK_RETRIES) {
        try {
          await this._sendSingleChunk(outbound, i)
          break
        } catch {
          retries++
          if (retries >= MAX_CHUNK_RETRIES) {
            this._finaliseOutbound(outbound, 'failed', `Failed to send chunk ${i}`)
            return
          }
          await _sleep(200 * retries)
        }
      }

      outbound.state.chunksReceived = i + 1
      outbound.state.progressPct    = Math.round(((i + 1) / outbound.chunks.length) * 100)
      this.events.emit('transfer:progress', { ...outbound.state })
      await _sleep(CHUNK_SEND_DELAY_MS)
    }
  }

  private async _sendSingleChunk(outbound: OutboundTransfer, chunkIdx: number): Promise<void> {
    const payload = encodeFileChunk(
      outbound.transferId,
      chunkIdx,
      outbound.chunks.length,
      outbound.chunks[chunkIdx],
    )
    await this._engine.sendMessage(outbound.contactId, ContentType.BINARY, payload)
  }

  private async _assembleAndVerify(inbound: InboundTransfer): Promise<void> {
    inbound.state.status = 'verifying'
    this.events.emit('transfer:progress', { ...inbound.state })

    // Assemble all chunks in order
    const totalLen   = inbound.chunks.reduce((n, c) => n + (c?.length ?? 0), 0)
    const assembled  = new Uint8Array(totalLen)
    let offset = 0
    for (const chunk of inbound.chunks) {
      if (!chunk) { this._finaliseInbound(inbound, 'failed', 'Missing chunk during assembly'); return }
      assembled.set(chunk, offset)
      offset += chunk.length
    }

    const actualHash = computeFileSha256Hex(assembled)
    if (actualHash !== inbound.state.sha256Hex) {
      this._finaliseInbound(inbound, 'failed', 'SHA-256 verification failed')
      return
    }

    inbound.state.assembledData = assembled
    this._finaliseInbound(inbound, 'complete')

    // Notify sender
    const payload = encodeFileControl(BinaryMsgType.FILE_COMPLETE, inbound.state.transferId)
    await this._engine.sendMessage(inbound.state.peerContactId, ContentType.BINARY, payload).catch(() => {})
  }

  private _finaliseOutbound(ob: OutboundTransfer, status: TransferStatus, errorMsg?: string): void {
    clearTimeout(ob.offerTimer)
    ob.state.status       = status
    ob.state.errorMsg     = errorMsg
    ob.state.completedAtMs = Date.now()
    const state = { ...ob.state }
    this._outbound.delete(ob.transferId)

    if (status === 'complete') this.events.emit('transfer:complete', state)
    else if (status === 'failed') this.events.emit('transfer:failed', state)
    else this.events.emit('transfer:progress', state)
  }

  private _finaliseInbound(ib: InboundTransfer, status: TransferStatus, errorMsg?: string): void {
    ib.state.status       = status
    ib.state.errorMsg     = errorMsg
    ib.state.completedAtMs = Date.now()
    const state = { ...ib.state }
    this._inbound.delete(ib.state.transferId)

    if (status === 'complete') this.events.emit('transfer:complete', state)
    else if (status === 'failed') this.events.emit('transfer:failed', state)
    else this.events.emit('transfer:progress', state)
  }
}

// ── Internal transfer state ───────────────────────────────────────────────────

interface OutboundTransfer {
  transferId:     string
  contactId:      string
  chunks:         Uint8Array[]
  state:          FileTransferState
  accepted:       boolean
  currentChunkIdx: number
  offerTimer:     ReturnType<typeof setTimeout>
}

interface InboundTransfer {
  state:          FileTransferState
  chunks:         Uint8Array[]         // sparse array indexed by chunkIdx
  receivedChunks: Set<number>
}

function _sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}