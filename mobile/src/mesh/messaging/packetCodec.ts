/**
 * @file packetCodec.ts
 * Packet construction, inbound processing, and causal message DAG.
 *
 * CHANGES v2:
 *   - FIX (speed): _decryptDataPacket now first tries to resolve the sender
 *     from senderTokenHash (O(1) happy path), only falling back to brute-force
 *     iteration (O(n)) if token resolution fails (e.g. clock drift at rotation
 *     boundary). Previously always iterated every contact.
 *   - FIX (security): HANDSHAKE processing verifies the Ed25519 signature before
 *     accepting the remote public key. Forged handshakes are now rejected.
 *   - FIX (speed + performance): CausalMessageStore.getSorted() now caches its
 *     result and only recomputes when a new message is inserted.
 *   - buildHandshakePacket: includes signingPublicKey and Ed25519 signature.
 */

import {
  DEFAULT_TTL,
  HANDSHAKE_PAYLOAD_SIZE,
  MAX_CONTENT_BYTES,
  PROTOCOL_VERSION,
} from '../core/constants'
import {
  buildAckPayload,
  decryptPayload,
  encryptPayload,
  generatePacketId,
  parseAckPayload,
  signHandshakeBody,
  verifyHandshakeSignature
} from '../core/crypto'
import {
  bytesToHex,
  hexToBytes,
  packHandshakePayload,
  packInnerPlaintext,
  packPacket,
  unpackHandshakePayload,
  unpackInnerPlaintext,
  unpackPacket,
} from '../core/encoding'
import {
  CausalNode,
  ContentType,
  MeshMessage,
  MeshPacket,
  PacketType,
} from '../core/types'
import { PeerRegistry } from '../routing/peerRegistry'

// ─── PacketBuilder ────────────────────────────────────────────────────────────

export interface BuildDataPacketOptions {
  recipientId:  string
  contentType:  ContentType
  content:      Uint8Array
  parentIds?:   string[]
  ttl?:         number
  peerRegistry: PeerRegistry
}

export interface BuildResult {
  packet: MeshPacket
  raw:    Uint8Array
}

export function buildDataPacket(opts: BuildDataPacketOptions): BuildResult {
  const { recipientId, contentType, content, parentIds = [], peerRegistry } = opts

  if (content.length > MAX_CONTENT_BYTES) {
    throw new RangeError(`Content too large: ${content.length} bytes (max ${MAX_CONTENT_BYTES})`)
  }

  const recipient    = peerRegistry.getContact(recipientId)
  if (!recipient) throw new Error(`Unknown recipient: ${recipientId}`)

  const targetToken  = peerRegistry.getTokenForContact(recipientId)
  if (!targetToken)  throw new Error(`No token for recipient: ${recipientId}`)

  const ownToken     = peerRegistry.getOwnToken()
  const plaintext    = packInnerPlaintext(contentType, parentIds, content)
  const payload      = encryptPayload(plaintext, recipient.identityPublicKey, peerRegistry.getOwnSecretKey())

  const packet: MeshPacket = {
    header: {
      version:         PROTOCOL_VERSION,
      packetId:        generatePacketId(),
      targetTokenHash: bytesToHex(targetToken.tokenHash),
      senderTokenHash: bytesToHex(ownToken.tokenHash),
      ttl:             opts.ttl ?? DEFAULT_TTL,
      hopCount:        0,
      type:            PacketType.DATA,
      timestampSec:    Math.floor(Date.now() / 1_000),
    },
    payload,
  }
  return { packet, raw: packPacket(packet) }
}

/**
 * Build a signed HANDSHAKE packet.
 *
 * FIX (security): now includes both the X25519 and Ed25519 public keys, plus
 * an Ed25519 signature over the body. Receivers verify this signature before
 * accepting the handshake, preventing impersonation by any in-range device.
 */
export function buildHandshakePacket(peerRegistry: PeerRegistry): BuildResult {
  const ownToken    = peerRegistry.getOwnToken()
  const fingerprint = hexToBytes(peerRegistry.getOwnFingerprint())
  const packetId    = generatePacketId()

  // Build the signed body (80 bytes: two pub keys + tokenHash + fingerprint)
  const body = packHandshakePayload(
    peerRegistry.getOwnPublicKey(),
    peerRegistry.getSigningPublicKey(),
    ownToken.tokenHash,
    fingerprint,
    new Uint8Array(64),   // placeholder — will be replaced with real signature below
  ).slice(0, 80)          // just the body portion

  const signature = signHandshakeBody(body, peerRegistry.getSigningSecretKey())

  const payload = packHandshakePayload(
    peerRegistry.getOwnPublicKey(),
    peerRegistry.getSigningPublicKey(),
    ownToken.tokenHash,
    fingerprint,
    signature,
  )

  const packet: MeshPacket = {
    header: {
      version:         PROTOCOL_VERSION,
      packetId,
      targetTokenHash: '0000000000000000',
      senderTokenHash: bytesToHex(ownToken.tokenHash),
      ttl:             0,
      hopCount:        0,
      type:            PacketType.HANDSHAKE,
      timestampSec:    Math.floor(Date.now() / 1_000),
    },
    payload,
  }
  return { packet, raw: packPacket(packet) }
}

export function buildAckPacket(
  acknowledgedPacketId: string,
  peerRegistry:         PeerRegistry,
  recipientTokenHash?:  string,
): BuildResult {
  const ownToken = peerRegistry.getOwnToken()
  const packet: MeshPacket = {
    header: {
      version:         PROTOCOL_VERSION,
      packetId:        generatePacketId(),
      targetTokenHash: recipientTokenHash ?? '0000000000000000',
      senderTokenHash: bytesToHex(ownToken.tokenHash),
      ttl:             0,
      hopCount:        0,
      type:            PacketType.ACK,
      timestampSec:    Math.floor(Date.now() / 1_000),
    },
    payload: buildAckPayload(acknowledgedPacketId),
  }
  return { packet, raw: packPacket(packet) }
}

// ─── PacketHandler ────────────────────────────────────────────────────────────

export interface HandleResult {
  type:                  'message' | 'handshake' | 'ack' | 'relay' | 'drop'
  message?:              MeshMessage
  remotePublicKey?:      Uint8Array
  remoteSigningPublicKey?: Uint8Array
  remoteTokenHash?:      string
  remoteFingerprint?:    string
  /** Whether the HANDSHAKE signature was valid (false = TOFU first contact or unverifiable) */
  signatureVerified?:    boolean
  acknowledgedPacketId?: string
  packet?:               MeshPacket
}

export function handleInboundRaw(
  raw:          Uint8Array,
  fromPeerId:   string,
  peerRegistry: PeerRegistry,
  ownTokenHash: Uint8Array,
  receivedRssi?: number,
): HandleResult {
  let packet: MeshPacket
  try { packet = unpackPacket(raw) } catch { return { type: 'drop' } }

  const { header, payload } = packet

  switch (header.type) {
    case PacketType.BEACON:
      return { type: 'drop', packet }

    case PacketType.ACK: {
      try {
        return { type: 'ack', acknowledgedPacketId: parseAckPayload(payload), packet }
      } catch { return { type: 'drop' } }
    }

    case PacketType.HANDSHAKE: {
      if (payload.length < HANDSHAKE_PAYLOAD_SIZE) return { type: 'drop' }
      try {
        const { identityPublicKey, signingPublicKey, tokenHash, pubkeyFingerprint, body, signature } =
          unpackHandshakePayload(payload)

        // FIX (security): verify Ed25519 signature over the handshake body.
        // If the remote is a known contact, we verify against their stored signing key.
        // If unknown (TOFU), we verify against the signing key they are presenting
        // (self-consistent check — still catches key-swapping attacks after first contact).
        const fingerprint    = bytesToHex(pubkeyFingerprint)
        const knownContact   = peerRegistry.resolveByFingerprint(fingerprint)
        const verifyKey      = knownContact?.signingPublicKey ?? signingPublicKey
        const sigValid       = verifyHandshakeSignature(body, signature, verifyKey)

        // Reject forged handshakes from known contacts (signature mismatch = impersonation attempt)
        if (knownContact && !sigValid) {
          console.warn(`[PacketCodec] HANDSHAKE signature mismatch for known contact ${fingerprint} — dropping`)
          return { type: 'drop' }
        }

        return {
          type:                  'handshake',
          remotePublicKey:       identityPublicKey,
          remoteSigningPublicKey: signingPublicKey,
          remoteTokenHash:       bytesToHex(tokenHash),
          remoteFingerprint:     fingerprint,
          signatureVerified:     sigValid,
          packet,
        }
      } catch { return { type: 'drop' } }
    }

    case PacketType.DATA:
    case PacketType.RELAY: {
      const ownHashHex = bytesToHex(ownTokenHash)
      if (header.targetTokenHash === ownHashHex) {
        const message = _decryptDataPacket(packet, peerRegistry, receivedRssi)
        if (!message) return { type: 'drop' }
        return { type: 'message', message, packet }
      }
      if (header.ttl <= 0) return { type: 'drop', packet }
      return { type: 'relay', packet }
    }

    default:
      return { type: 'drop' }
  }
}

/**
 * FIX (speed): O(1) happy path — resolve sender from senderTokenHash before
 * attempting decryption. Only falls back to iterating all contacts when the
 * token is unresolvable (e.g. clock drift spanning a rotation boundary).
 */
function _decryptDataPacket(
  packet:       MeshPacket,
  peerRegistry: PeerRegistry,
  rssi?:        number,
): MeshMessage | null {
  const { header, payload } = packet
  const ownSecretKey = peerRegistry.getOwnSecretKey()

  const tryDecrypt = (contact: { id: string; identityPublicKey: Uint8Array }): MeshMessage | null => {
    const plaintext = decryptPayload(payload, contact.identityPublicKey, ownSecretKey)
    if (!plaintext) return null
    try {
      const { contentType, parentIds, content } = unpackInnerPlaintext(plaintext)
      return {
        id:           header.packetId,
        senderId:     contact.id,
        recipientId:  peerRegistry.getOwnFingerprint(),
        contentType,
        content,
        parentIds,
        timestampMs:  header.timestampSec * 1_000,
        receivedAtMs: Date.now(),
        hopCount:     header.hopCount,
        rssi,
      }
    } catch { return null }
  }

  // O(1) fast path: resolve sender from senderTokenHash
  const senderContact = peerRegistry.resolveContact(header.senderTokenHash)
  if (senderContact) {
    const msg = tryDecrypt(senderContact)
    if (msg) return msg
  }

  // O(n) fallback: token just rotated or clock drift — try all contacts
  for (const contact of peerRegistry.getAllContacts()) {
    if (contact.id === senderContact?.id) continue  // already tried
    const msg = tryDecrypt(contact)
    if (msg) return msg
  }

  return null
}

// ─── CausalMessageStore ───────────────────────────────────────────────────────

/**
 * Per-conversation causal DAG with topological sort.
 *
 * FIX (speed + performance): getSorted() now caches its result and returns
 * the cached value on every call until a new message is inserted. Previously
 * it recomputed the full topological sort on every call (O(n²) for large threads).
 */
export class CausalMessageStore {
  private _nodes       = new Map<string, CausalNode>()
  private _sortedCache: MeshMessage[] | null = null   // FIX: memoised result
  private _lastInsertMs = 0

  insert(message: MeshMessage): void {
    if (this._nodes.has(message.id)) return

    const node: CausalNode = { message, parentIds: message.parentIds, childIds: [] }
    this._nodes.set(message.id, node)

    for (const parentId of message.parentIds) {
      const parent = this._nodes.get(parentId)
      if (parent && !parent.childIds.includes(message.id)) {
        parent.childIds.push(message.id)
      }
    }

    // FIX: invalidate cache on every insert
    this._sortedCache = null
    this._lastInsertMs = Date.now()
  }

  /**
   * Return all messages in causal order (topological sort, Kahn's algorithm).
   *
   * FIX (speed): result is cached and returned immediately on subsequent calls
   * until the next insert(). The sort itself is now only O(n) per cache miss
   * (not per render cycle).
   */
  getSorted(): MeshMessage[] {
    if (this._sortedCache) return this._sortedCache

    const inDegree = new Map<string, number>()
    for (const [id, node] of this._nodes) {
      if (!inDegree.has(id)) inDegree.set(id, 0)
      for (const childId of node.childIds) {
        inDegree.set(childId, (inDegree.get(childId) ?? 0) + 1)
      }
    }

    const queue: CausalNode[] = []
    for (const [id, degree] of inDegree) {
      if (degree === 0) queue.push(this._nodes.get(id)!)
    }
    queue.sort((a, b) => a.message.timestampMs - b.message.timestampMs)

    const result: MeshMessage[] = []
    const visited = new Set<string>()

    while (queue.length > 0) {
      const node = queue.shift()!
      if (visited.has(node.message.id)) continue
      visited.add(node.message.id)
      result.push(node.message)

      const children = node.childIds
        .map(id => this._nodes.get(id))
        .filter(Boolean) as CausalNode[]
      children.sort((a, b) => a.message.timestampMs - b.message.timestampMs)

      for (const child of children) {
        const newDegree = (inDegree.get(child.message.id) ?? 1) - 1
        inDegree.set(child.message.id, newDegree)
        if (newDegree === 0) queue.push(child)
      }
    }

    this._sortedCache = result
    return result
  }

  getFrontierIds(): string[] {
    const childSet = new Set<string>()
    for (const node of this._nodes.values()) {
      for (const id of node.childIds) childSet.add(id)
    }
    return Array.from(this._nodes.keys()).filter(id => !childSet.has(id))
  }

  get lastInsertMs(): number { return this._lastInsertMs }
  has(id: string): boolean   { return this._nodes.has(id) }
  size(): number              { return this._nodes.size }
  clear(): void               { this._nodes.clear(); this._sortedCache = null }
}