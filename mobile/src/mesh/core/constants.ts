/**
 * @file constants.ts
 * Single source of truth for all protocol constants.
 *
 * CHANGES v2 — all new constants are annotated with the fix they address.
 */

// ─── GATT UUIDs ──────────────────────────────────────────────────────────────

export const MESH_SERVICE_UUID = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890'
export const CHAR_ANNOUNCE     = 'a1b2c3d4-0001-7890-abcd-ef1234567890'
export const CHAR_INBOX        = 'a1b2c3d4-0002-7890-abcd-ef1234567890'
export const CHAR_RELAY        = 'a1b2c3d4-0003-7890-abcd-ef1234567890'
export const CHAR_ACK          = 'a1b2c3d4-0004-7890-abcd-ef1234567890'

// ─── Wire format ─────────────────────────────────────────────────────────────

/** FIX (security): bumped from 0x01 → 0x02 to flag the authenticated handshake format */
export const PROTOCOL_VERSION = 0x02

/**
 * Routing header packed size (bytes):
 *   1  version
 *  12  packetId
 *   8  targetTokenHash
 *   8  senderTokenHash
 *   1  ttl
 *   1  hopCount
 *   1  type
 *   4  timestampSec
 * = 36 bytes
 */
export const ROUTING_HEADER_SIZE = 36

export const CHUNK_HEADER_SIZE  = 3
export const NACL_NONCE_SIZE    = 24
export const NACL_BOX_OVERHEAD  = 16

/**
 * Handshake payload layout (144 bytes):
 *   [0-31]   identityPublicKey  (X25519, 32 bytes)
 *   [32-63]  signingPublicKey   (Ed25519, 32 bytes) — FIX (security): new field
 *   [64-71]  tokenHash          (8 bytes)
 *   [72-79]  pubkeyFingerprint  (8 bytes)
 *   [80-143] Ed25519 signature over [0-79]  — FIX (security): new field
 */
export const HANDSHAKE_BODY_SIZE    = 80   // The signed body (bytes 0-79)
export const HANDSHAKE_SIG_SIZE     = 64   // Ed25519 signature
export const HANDSHAKE_PAYLOAD_SIZE = HANDSHAKE_BODY_SIZE + HANDSHAKE_SIG_SIZE  // 144

// ─── MTU budget ──────────────────────────────────────────────────────────────

export const TARGET_MTU          = 247
export const CHUNK_PAYLOAD_SIZE  = TARGET_MTU - 3 - CHUNK_HEADER_SIZE   // 241
export const MAX_PACKET_BYTES    = 16_384
export const MAX_CONTENT_BYTES   = 8_192

// ─── Routing ─────────────────────────────────────────────────────────────────

export const DEFAULT_TTL         = 7
export const DEFAULT_SPRAY_FACTOR = 4
export const SEEN_CACHE_TTL_MS   = 24 * 60 * 60 * 1_000
export const SEEN_CACHE_MAX_SIZE = 4_096
export const MAX_CONCURRENT_CONNECTIONS  = 5
export const STREAM_ASSEMBLY_TIMEOUT_MS  = 30_000

/**
 * FIX (reliability + performance): spray map entries are evicted after this
 * duration to prevent unbounded memory growth in long-running sessions.
 */
export const SPRAY_ENTRY_TTL_MS  = SEEN_CACHE_TTL_MS

// ─── Token rotation ───────────────────────────────────────────────────────────

export const TOKEN_ROTATION_INTERVAL_MS = 15 * 60 * 1_000
export const TOKEN_WINDOW_TOLERANCE     = 1

/**
 * FIX (performance): token resolution cache is now bounded.
 * LRU eviction kicks in above this size.
 */
export const TOKEN_CACHE_MAX_SIZE = 512

export const KDF_LABEL_TOKEN        = 'anon-mesh:token:v1'
export const KDF_LABEL_SESSION_KEY  = 'anon-mesh:session:v1'
export const KDF_LABEL_FINGERPRINT  = 'anon-mesh:fingerprint:v1'

/** FIX (security): Ed25519 signing key is derived from the box secret key using this label */
export const KDF_LABEL_SIGNING      = 'anon-mesh:signing:v1'

/** FIX (security): own self-advertisement token is now derived from the secret key */
export const KDF_LABEL_SELF_TOKEN   = 'anon-mesh:self-token:v2'

// ─── Radio orchestration ──────────────────────────────────────────────────────

export const DEFAULT_ADVERTISING_PHASE_MS = 800
export const DEFAULT_SCANNING_PHASE_MS    = 1_200

/**
 * FIX (battery): adaptive scanning intervals.
 * When no peers have been seen recently, the radio drops to a slow cycle
 * (long advertising, short scanning) that consumes far less power.
 * The fast cycle resumes automatically when peers are detected.
 */
export const SCAN_DENSE_ADV_MS           = 800
export const SCAN_DENSE_SCAN_MS          = 1_200
export const SCAN_SPARSE_ADV_MS          = 5_000
export const SCAN_SPARSE_SCAN_MS         = 300

/** A peer seen within this window counts toward network density */
export const SCAN_DENSITY_WINDOW_MS      = 3 * 60 * 1_000   // 3 minutes
/** At least this many peers in the window → use the dense (fast) scan cycle */
export const SCAN_DENSITY_PEER_THRESHOLD = 2

export const GATT_CONNECT_TIMEOUT_MS = 10_000

/**
 * FIX (reliability + battery): differentiated idle close durations.
 *
 * Known contacts: 60 s — likely to exchange follow-up messages; keeping
 * the connection avoids expensive reconnect overhead on every send.
 *
 * Unknown peers: 10 s — relay traffic only; close sooner to free radio
 * resources and the connection pool slot.
 */
export const KNOWN_CONTACT_IDLE_MS   = 60_000
export const UNKNOWN_PEER_IDLE_MS    = 10_000

/**
 * FIX (security): replay protection window.
 * Packets with a timestampSec older than this many seconds relative to the
 * local clock are rejected, preventing an attacker from re-delivering
 * captured packets after the seen-cache TTL expires.
 */
export const REPLAY_WINDOW_SEC       = 600   // 10 minutes

// ─── Memory bounds ────────────────────────────────────────────────────────────

/**
 * FIX (performance): caps the number of active causal message stores.
 * When exceeded, the oldest conversation (by last-insert time) is evicted.
 */
export const CAUSAL_STORE_MAX_CONVERSATIONS = 50

// ─── Multipeer (iOS) ──────────────────────────────────────────────────────────

export const MULTIPEER_SERVICE_TYPE = 'anon-mesh'