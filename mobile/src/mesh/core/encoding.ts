/**
 * @file encoding.ts
 * Compact binary serialisation / deserialisation for all wire structures.
 *
 * CHANGES v2:
 *   - packHandshakePayload / unpackHandshakePayload: updated to 144-byte authenticated format
 *     that includes both the X25519 and Ed25519 public keys, plus a 64-byte Ed25519 signature.
 */

import {
  CHUNK_HEADER_SIZE,
  CHUNK_PAYLOAD_SIZE,
  HANDSHAKE_BODY_SIZE,
  HANDSHAKE_PAYLOAD_SIZE,
  HANDSHAKE_SIG_SIZE,
  ROUTING_HEADER_SIZE
} from './constants'
import { ChunkHeader, ContentType, MeshPacket, PacketType, PendingStream, RoutingHeader } from './types'

// ─── Utility ──────────────────────────────────────────────────────────────────

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) throw new RangeError(`Odd-length hex: ${hex}`)
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('')
}

export function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((n, a) => n + a.length, 0)
  const out   = new Uint8Array(total)
  let offset  = 0
  for (const a of arrays) { out.set(a, offset); offset += a.length }
  return out
}

// ─── Routing header ───────────────────────────────────────────────────────────

/**
 * Pack a RoutingHeader into ROUTING_HEADER_SIZE (36) bytes.
 *
 * Layout:
 *   [0]      version         uint8
 *   [1-12]   packetId        12 raw bytes
 *   [13-20]  targetTokenHash  8 raw bytes
 *   [21-28]  senderTokenHash  8 raw bytes
 *   [29]     ttl             uint8
 *   [30]     hopCount        uint8
 *   [31]     type            uint8
 *   [32-35]  timestampSec    uint32 big-endian
 */
export function packRoutingHeader(h: RoutingHeader): Uint8Array {
  const buf  = new Uint8Array(ROUTING_HEADER_SIZE)
  const view = new DataView(buf.buffer)
  buf[0] = h.version
  buf.set(hexToBytes(h.packetId),        1)
  buf.set(hexToBytes(h.targetTokenHash), 13)
  buf.set(hexToBytes(h.senderTokenHash), 21)
  buf[29] = h.ttl
  buf[30] = h.hopCount
  buf[31] = h.type
  view.setUint32(32, h.timestampSec, false)
  return buf
}

export function unpackRoutingHeader(buf: Uint8Array): RoutingHeader {
  if (buf.length < ROUTING_HEADER_SIZE) throw new RangeError(`Buffer too short: ${buf.length}`)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  return {
    version:         buf[0],
    packetId:        bytesToHex(buf.slice(1, 13)),
    targetTokenHash: bytesToHex(buf.slice(13, 21)),
    senderTokenHash: bytesToHex(buf.slice(21, 29)),
    ttl:             buf[29],
    hopCount:        buf[30],
    type:            buf[31] as PacketType,
    timestampSec:    view.getUint32(32, false),
  }
}

// ─── Full packet ──────────────────────────────────────────────────────────────

export function packPacket(packet: MeshPacket): Uint8Array {
  return concatBytes(packRoutingHeader(packet.header), packet.payload)
}

export function unpackPacket(raw: Uint8Array): MeshPacket {
  const header  = unpackRoutingHeader(raw)
  const payload = raw.slice(ROUTING_HEADER_SIZE)
  return { header, payload }
}

// ─── Inner plaintext (post-decryption) ───────────────────────────────────────

/**
 * Layout:
 *   [0]              contentType      uint8
 *   [1]              numParents       uint8
 *   [2..2+N*12-1]    parentIds        N × 12 bytes each
 *   [2+N*12..]       content          remainder
 */
export function packInnerPlaintext(
  contentType: ContentType,
  parentIds:   string[],
  content:     Uint8Array,
): Uint8Array {
  if (parentIds.length > 255) throw new RangeError('Too many parent IDs')
  const buf = new Uint8Array(2 + parentIds.length * 12 + content.length)
  buf[0] = contentType
  buf[1] = parentIds.length
  let offset = 2
  for (const id of parentIds) { buf.set(hexToBytes(id.slice(0, 24)), offset); offset += 12 }
  buf.set(content, offset)
  return buf
}

export function unpackInnerPlaintext(buf: Uint8Array): {
  contentType: ContentType
  parentIds:   string[]
  content:     Uint8Array
} {
  if (buf.length < 2) throw new RangeError('Inner plaintext too short')
  const contentType = buf[0] as ContentType
  const numParents  = buf[1]
  const parentIds: string[] = []
  let offset = 2
  for (let i = 0; i < numParents; i++) {
    parentIds.push(bytesToHex(buf.slice(offset, offset + 12)))
    offset += 12
  }
  return { contentType, parentIds, content: buf.slice(offset) }
}

// ─── ANNOUNCE characteristic ──────────────────────────────────────────────────

export function packAnnounce(tokenHash: Uint8Array, pubkeyFingerprint: Uint8Array): Uint8Array {
  const buf = new Uint8Array(16)
  buf.set(tokenHash.slice(0, 8),         0)
  buf.set(pubkeyFingerprint.slice(0, 8), 8)
  return buf
}

export function unpackAnnounce(buf: Uint8Array): {
  tokenHash:         Uint8Array
  pubkeyFingerprint: Uint8Array
} {
  if (buf.length < 16) throw new RangeError('ANNOUNCE payload too short')
  return { tokenHash: buf.slice(0, 8), pubkeyFingerprint: buf.slice(8, 16) }
}

// ─── HANDSHAKE payload ────────────────────────────────────────────────────────

/**
 * FIX (security): expanded from 64 → 144 bytes to include:
 *   - Ed25519 signing public key (32 bytes) — allows signature verification
 *   - Ed25519 signature (64 bytes) over the body — authenticates the packet
 *
 * Layout (144 bytes):
 *   [0-31]   identityPublicKey  X25519 (32 bytes)
 *   [32-63]  signingPublicKey   Ed25519 (32 bytes)
 *   [64-71]  tokenHash          (8 bytes)
 *   [72-79]  pubkeyFingerprint  (8 bytes)
 *   [80-143] signature          Ed25519 over [0-79] (64 bytes)
 *
 * The signed body is bytes [0-79]. A receiver verifies:
 *   Ed25519.verify(signature, body[0:80], signingPublicKey)
 */
export function packHandshakePayload(
  identityPublicKey: Uint8Array,
  signingPublicKey:  Uint8Array,
  tokenHash:         Uint8Array,
  pubkeyFingerprint: Uint8Array,
  signature:         Uint8Array,
): Uint8Array {
  if (signature.length !== HANDSHAKE_SIG_SIZE) throw new RangeError('Bad signature length')
  const buf = new Uint8Array(HANDSHAKE_PAYLOAD_SIZE)
  buf.set(identityPublicKey.slice(0, 32), 0)
  buf.set(signingPublicKey.slice(0, 32),  32)
  buf.set(tokenHash.slice(0, 8),          64)
  buf.set(pubkeyFingerprint.slice(0, 8),  72)
  buf.set(signature,                       HANDSHAKE_BODY_SIZE)
  return buf
}

export function unpackHandshakePayload(buf: Uint8Array): {
  identityPublicKey: Uint8Array
  signingPublicKey:  Uint8Array
  tokenHash:         Uint8Array
  pubkeyFingerprint: Uint8Array
  body:              Uint8Array   // bytes [0-79], the signed body
  signature:         Uint8Array   // bytes [80-143]
} {
  if (buf.length < HANDSHAKE_PAYLOAD_SIZE) throw new RangeError('HANDSHAKE payload too short')
  return {
    identityPublicKey: buf.slice(0, 32),
    signingPublicKey:  buf.slice(32, 64),
    tokenHash:         buf.slice(64, 72),
    pubkeyFingerprint: buf.slice(72, 80),
    body:              buf.slice(0, HANDSHAKE_BODY_SIZE),
    signature:         buf.slice(HANDSHAKE_BODY_SIZE, HANDSHAKE_PAYLOAD_SIZE),
  }
}

// ─── Chunking ─────────────────────────────────────────────────────────────────

export function chunkBytes(data: Uint8Array, streamId: number): Uint8Array[] {
  const totalChunks = Math.ceil(data.length / CHUNK_PAYLOAD_SIZE)
  if (totalChunks > 255) throw new RangeError(`Packet too large: ${data.length} bytes`)
  const chunks: Uint8Array[] = []
  for (let i = 0; i < totalChunks; i++) {
    const chunkData = data.slice(i * CHUNK_PAYLOAD_SIZE, (i + 1) * CHUNK_PAYLOAD_SIZE)
    const frame     = new Uint8Array(CHUNK_HEADER_SIZE + chunkData.length)
    frame[0] = streamId & 0xFF
    frame[1] = i
    frame[2] = totalChunks
    frame.set(chunkData, CHUNK_HEADER_SIZE)
    chunks.push(frame)
  }
  return chunks
}

export function parseChunkHeader(frame: Uint8Array): { header: ChunkHeader; data: Uint8Array } {
  if (frame.length < CHUNK_HEADER_SIZE) throw new RangeError('Frame too short')
  return {
    header: { streamId: frame[0], seqNum: frame[1], totalChunks: frame[2] },
    data:   frame.slice(CHUNK_HEADER_SIZE),
  }
}

export function feedChunk(
  streams: Map<string, PendingStream>,
  peerId:  string,
  frame:   Uint8Array,
): Uint8Array | null {
  const { header, data } = parseChunkHeader(frame)
  const key    = `${peerId}:${header.streamId}`
  let   stream = streams.get(key)
  if (!stream) {
    stream = { streamId: header.streamId, totalChunks: header.totalChunks, chunks: new Map(), firstSeenMs: Date.now() }
    streams.set(key, stream)
  }
  stream.chunks.set(header.seqNum, data)
  if (stream.chunks.size === stream.totalChunks) {
    const assembled = new Uint8Array(Array.from(stream.chunks.values()).reduce((n, c) => n + c.length, 0))
    let offset = 0
    for (let i = 0; i < stream.totalChunks; i++) {
      const chunk = stream.chunks.get(i)
      if (!chunk) return null
      assembled.set(chunk, offset)
      offset += chunk.length
    }
    streams.delete(key)
    return assembled
  }
  return null
}

export function evictStaleStreams(streams: Map<string, PendingStream>, timeoutMs: number): void {
  const now = Date.now()
  for (const [key, stream] of streams) {
    if (now - stream.firstSeenMs > timeoutMs) streams.delete(key)
  }
}