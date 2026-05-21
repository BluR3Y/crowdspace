/**
 * @file types.ts
 * All shared type definitions for the Anon Mesh protocol.
 *
 * CHANGES v2:
 *   - KeyPair: added signingPublicKey + signingSecretKey (Ed25519) for authenticated handshakes
 *   - Contact: added signingPublicKey to enable handshake signature verification
 */

// ─── Wire-level packet classification ──────────────────────────────────────

export const enum PacketType {
  DATA       = 0x01,
  RELAY      = 0x02,
  ACK        = 0x03,
  HANDSHAKE  = 0x04,
  BEACON     = 0x05,
}

export const enum ContentType {
  TEXT           = 0x01,
  BINARY         = 0x02,
  REACTION       = 0x03,
  GROUP_INVITE   = 0x04,
  GROUP_MESSAGE  = 0x05,
  LOCATION_HINT  = 0x06,
  READ_RECEIPT   = 0x07,
  CUSTOM         = 0xFF,
}

// ─── Routing header ──────────────────────────────────────────────────────────

export interface RoutingHeader {
  version:         number   // uint8 — protocol version
  packetId:        string   // 12-byte hex
  targetTokenHash: string   // 8-byte hex — SHA-256(recipient's rotating token)[0:8]
  senderTokenHash: string   // 8-byte hex — SHA-256(sender's rotating token)[0:8]
  ttl:             number   // uint8
  hopCount:        number   // uint8
  type:            PacketType
  timestampSec:    number   // uint32 big-endian — used for replay detection
}

export interface MeshPacket {
  header:  RoutingHeader
  payload: Uint8Array
}

// ─── Application layer ───────────────────────────────────────────────────────

export interface MeshMessage {
  id:           string
  senderId:     string
  recipientId:  string
  contentType:  ContentType
  content:      Uint8Array
  parentIds:    string[]
  timestampMs:  number
  receivedAtMs: number
  hopCount:     number
  rssi?:        number
}

export interface CausalNode {
  message:  MeshMessage
  parentIds: string[]
  childIds:  string[]
}

// ─── Identity & cryptography ──────────────────────────────────────────────────

/**
 * Full identity key material.
 *
 * FIX (security): Added Ed25519 signing key pair alongside the X25519 box key pair.
 * The signing keys authenticate HANDSHAKE packets, preventing an attacker from
 * forging a handshake and impersonating a known contact.
 *
 * The signing key pair is derived deterministically from the box secret key via
 * HKDF, so only one seed value needs to be persisted.
 */
export interface KeyPair {
  publicKey:        Uint8Array  // X25519 box public key (32 bytes)
  secretKey:        Uint8Array  // X25519 box secret key (32 bytes) — never transmitted
  signingPublicKey: Uint8Array  // Ed25519 public key (32 bytes)
  signingSecretKey: Uint8Array  // Ed25519 secret key (64 bytes) — never transmitted
}

export interface RotatingToken {
  token:       Uint8Array
  tokenHash:   Uint8Array
  windowIndex: number
  validFromMs: number
  expiresAtMs: number
}

/**
 * A known, approved contact.
 * FIX (security): signingPublicKey added so we can verify future HANDSHAKE packets
 * from this contact are genuinely from them (not forged).
 */
export interface Contact {
  id:                string
  identityPublicKey:  Uint8Array  // X25519 box public key
  signingPublicKey:   Uint8Array  // Ed25519 public key — used to verify handshakes
  sharedRootKey:      Uint8Array  // X25519 DH result — never transmitted
  alias?:             string
  addedAtMs:          number
  lastSeenMs?:        number
  lastRssi?:          number
}

// ─── Transport layer ─────────────────────────────────────────────────────────

export type TransportKind = 'ble-gatt' | 'multipeer'

export interface NearbyPeer {
  deviceId:       string
  tokenHash:      string
  transport:      TransportKind
  discoveredAtMs: number
  rssi?:          number
}

// ─── Radio layer ─────────────────────────────────────────────────────────────

export type RadioPhase = 'advertising' | 'scanning' | 'connecting' | 'idle'

/** FIX (battery): added networkDensity so callers can observe adaptive scan state */
export type NetworkDensity = 'sparse' | 'dense'

export interface RadioStatus {
  phase:          RadioPhase
  phaseStartedMs: number
  networkDensity: NetworkDensity
}

// ─── Chunking layer ──────────────────────────────────────────────────────────

export interface ChunkHeader {
  streamId:    number
  seqNum:      number
  totalChunks: number
}

export interface PendingStream {
  streamId:    number
  totalChunks: number
  chunks:      Map<number, Uint8Array>
  firstSeenMs: number
}

// ─── Engine API ──────────────────────────────────────────────────────────────

export interface MeshEngineOptions {
  defaultTTL?:              number
  sprayFactor?:             number
  tokenRotationIntervalMs?: number
  advertisingPhaseMs?:      number
  scanningPhaseMs?:         number
  enableBackground?:        boolean
  androidNotificationText?: string
  enableMultipeer?:         boolean
  multipeerServiceType?:    string
}

export interface MeshEventMap {
  'message':             MeshMessage
  'peer:discovered':     NearbyPeer
  'peer:connected':      { deviceId: string; transport: TransportKind }
  'peer:disconnected':   { deviceId: string }
  'contact:nearby':      { contact: Contact; deviceId: string; rssi?: number }
  'packet:relayed':      { packetId: string; toPeer: string }
  'ack:received':        { packetId: string }
  'handshake:completed': { contactId: string; verified: boolean }
  'radio:phase':         RadioStatus
  'error':               { code: string; message: string; detail?: unknown }
}