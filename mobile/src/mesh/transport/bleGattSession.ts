/**
 * @file bleGattSession.ts
 * Manages a single active GATT connection to one remote peer.
 *
 * CHANGES v2:
 *   - FIX (reliability): CHAR_INBOX now uses confirmed 'write' for every chunk.
 *     GATT confirmed writes have link-layer retransmission (up to 30 retries)
 *     before surfacing an error, eliminating silent chunk loss. CHAR_RELAY keeps
 *     'writeWithoutResponse' since relay throughput matters more than reliability.
 *   - FIX (reliability + battery): idle close is now differentiated by peer type:
 *     known contacts stay connected for 60s, unknown peers for 10s.
 *   - FIX (performance): stale stream eviction removed from this class; it is now
 *     handled by one global timer in BleTransport, eliminating N concurrent timers.
 */

import {
  connect,
  disconnect,
  discoverServices,
  readCharacteristic,
  requestMTU,
  subscribeToCharacteristic,
  unsubscribeFromCharacteristic,
  writeCharacteristic,
} from 'munim-bluetooth'
import { Platform } from 'react-native'

import {
  CHAR_ACK,
  CHAR_ANNOUNCE,
  CHAR_INBOX,
  CHAR_RELAY,
  GATT_CONNECT_TIMEOUT_MS,
  KNOWN_CONTACT_IDLE_MS,
  MESH_SERVICE_UUID,
  TARGET_MTU,
  UNKNOWN_PEER_IDLE_MS,
} from '../core/constants'
import { bytesToHex, chunkBytes, feedChunk, hexToBytes, unpackAnnounce } from '../core/encoding'
import { PendingStream } from '../core/types'

export type SessionState = 'disconnected' | 'connecting' | 'connected' | 'error'

export interface SessionCallbacks {
  onAnnounce(deviceId: string, tokenHash: string, pubkeyFingerprint: string): void
  onPacketAssembled(deviceId: string, raw: Uint8Array, charUUID: string): void
  onDisconnected(deviceId: string): void
}

export class BleGattSession {
  readonly deviceId: string

  private _state: SessionState = 'disconnected'
  private _streamId = 0

  // FIX (performance): _pendingStreams is still here but eviction is driven
  // externally by BleTransport's single global timer instead of a per-session interval.
  readonly pendingStreams = new Map<string, PendingStream>()

  private _idleTimer: ReturnType<typeof setTimeout> | null = null
  private _callbacks: SessionCallbacks

  // FIX (reliability + battery): differentiated idle duration
  private readonly _idleCloseMs: number

  get state(): SessionState { return this._state }

  constructor(
    deviceId:       string,
    callbacks:      SessionCallbacks,
    isKnownContact: boolean,   // FIX: drives idle close duration
  ) {
    this.deviceId      = deviceId
    this._callbacks    = callbacks
    // FIX (reliability + battery): 60s for contacts, 10s for unknowns
    this._idleCloseMs  = isKnownContact ? KNOWN_CONTACT_IDLE_MS : UNKNOWN_PEER_IDLE_MS
  }

  // ── Connect ──────────────────────────────────────────────────────────────────

  async open(): Promise<void> {
    if (this._state !== 'disconnected') return
    this._state = 'connecting'

    const connectTimeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('GATT connect timeout')), GATT_CONNECT_TIMEOUT_MS)
    )

    try {
      await Promise.race([connect(this.deviceId), connectTimeout])
    } catch (err) {
      this._state = 'error'
      throw err
    }

    if (Platform.OS === 'android') {
      try { await requestMTU(this.deviceId, TARGET_MTU) } catch { /* non-fatal */ }
    }

    const services = await discoverServices(this.deviceId)
    const hasMesh  = services.some(s => s.uuid.toLowerCase() === MESH_SERVICE_UUID.toLowerCase())
    if (!hasMesh) {
      await disconnect(this.deviceId)
      this._state = 'error'
      throw new Error(`Peer ${this.deviceId} does not expose mesh service`)
    }

    try {
      const announced = await readCharacteristic(this.deviceId, MESH_SERVICE_UUID, CHAR_ANNOUNCE)
      if (announced?.value) {
        const { tokenHash, pubkeyFingerprint } = unpackAnnounce(hexToBytes(announced.value))
        this._callbacks.onAnnounce(this.deviceId, bytesToHex(tokenHash), bytesToHex(pubkeyFingerprint))
      }
    } catch { /* token may have just rotated */ }

    subscribeToCharacteristic(this.deviceId, MESH_SERVICE_UUID, CHAR_ACK)

    this._state = 'connected'
    this._resetIdleTimer()
  }

  // ── Disconnect ────────────────────────────────────────────────────────────────

  close(): void {
    this._clearIdle()
    try {
      unsubscribeFromCharacteristic(this.deviceId, MESH_SERVICE_UUID, CHAR_ACK)
      disconnect(this.deviceId)
    } catch { /* best effort */ }
    this._state = 'disconnected'
    this.pendingStreams.clear()
  }

  // ── Send ──────────────────────────────────────────────────────────────────────

  /**
   * Write a packet to this peer, chunked to fit the ATT MTU.
   *
   * FIX (reliability): INBOX uses 'write' (GATT confirmed, link-layer retransmitted)
   * for every chunk. RELAY uses 'writeWithoutResponse' (fire-and-forget) because
   * epidemic relay prioritises throughput over per-packet reliability.
   */
  async sendPacket(raw: Uint8Array, relay = false): Promise<void> {
    if (this._state !== 'connected') throw new Error(`Session not connected: ${this.deviceId}`)

    const charUUID  = relay ? CHAR_RELAY : CHAR_INBOX
    const streamId  = this._nextStreamId()
    const chunks    = chunkBytes(raw, streamId)

    // FIX (reliability): confirmed writes for INBOX, unconfirmed for RELAY
    const writeType = relay ? 'writeWithoutResponse' : 'write'

    for (const chunk of chunks) {
      await writeCharacteristic(
        this.deviceId,
        MESH_SERVICE_UUID,
        charUUID,
        bytesToHex(chunk),
        writeType,
      )
    }

    this._resetIdleTimer()
  }

  // ── Inbound chunk handler ────────────────────────────────────────────────────

  handleInboundFrame(charUUID: string, frame: Uint8Array): void {
    const key      = `${this.deviceId}:${charUUID}`
    const assembled = feedChunk(this.pendingStreams, key, frame)
    if (assembled) {
      this._callbacks.onPacketAssembled(this.deviceId, assembled, charUUID)
    }
    this._resetIdleTimer()
  }

  // ── Private ───────────────────────────────────────────────────────────────────

  private _nextStreamId(): number {
    this._streamId = (this._streamId + 1) % 256
    return this._streamId
  }

  private _resetIdleTimer(): void {
    this._clearIdle()
    this._idleTimer = setTimeout(() => {
      this.close()
      this._callbacks.onDisconnected(this.deviceId)
    }, this._idleCloseMs)
  }

  private _clearIdle(): void {
    if (this._idleTimer) { clearTimeout(this._idleTimer); this._idleTimer = null }
  }
}