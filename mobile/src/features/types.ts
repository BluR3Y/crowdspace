/**
 * @file features/types.ts
 * All type definitions for the feature layer: direct messaging, group chats,
 * device locating, and file sharing. Nothing in this file imports from the
 * mesh core — it is a pure type module consumed by both feature implementations
 * and UI layers.
 */

// ─── Feature binary message discriminators ────────────────────────────────────

/**
 * First byte of ContentType.BINARY payloads, allowing the FeatureLayer to
 * dispatch without decoding the full payload first.
 */
export const enum BinaryMsgType {
  // ── File transfer ──────────────────────────────────────────────────────────
  FILE_OFFER      = 0x10,  // sender offers a file
  FILE_ACCEPT     = 0x11,  // receiver accepts the offer
  FILE_REJECT     = 0x12,  // receiver rejects the offer
  FILE_CHUNK      = 0x13,  // one data chunk
  FILE_CHUNK_REQ  = 0x14,  // request retransmission of a specific chunk
  FILE_COMPLETE   = 0x15,  // receiver confirms full receipt + hash verification
  FILE_CANCEL     = 0x16,  // either party cancels mid-transfer

  // ── Group sync ─────────────────────────────────────────────────────────────
  GROUP_SYNC      = 0x30,  // full CRDT membership state exchange
}

// ─── Common ───────────────────────────────────────────────────────────────────

export interface ReactionEntry {
  emoji:       string
  senderId:    string
  messageId:   string    // ID of the message being reacted to
  sentAtMs:    number
}

// ─── Direct messaging ─────────────────────────────────────────────────────────

export type MessageStatus = 'sending' | 'sent' | 'delivered' | 'read' | 'failed'

export interface DMMessage {
  id:            string
  threadId:      string        // = contactId of the other party
  senderId:      string        // own fingerprint or contact fingerprint
  text:          string
  status:        MessageStatus
  sentAtMs:      number
  receivedAtMs?: number
  editedAtMs?:   number
  parentIds:     string[]      // causal parents from the mesh layer
  reactions:     ReactionEntry[]
  mine:          boolean
  hopCount:      number
}

export interface DMThread {
  contactId:      string
  alias?:         string
  messages:       DMMessage[]
  unreadCount:    number
  lastMessage?:   DMMessage
  lastActivityMs: number
  isTyping:       boolean
}

// ─── Group chat ───────────────────────────────────────────────────────────────

/**
 * A single member's state within the group CRDT.
 * Uses Last-Write-Wins semantics: addedAt vs removedAt determines presence.
 */
export interface GroupMemberEntry {
  contactId:  string
  addedAt:    number    // unix seconds
  addedBy:    string    // fingerprint
  removedAt?: number
  removedBy?: string
}

/**
 * Replicable group state. Merging two GroupStates is a deterministic operation:
 * for each member, the entry with the more recent operation wins (LWW-element-set).
 */
export interface GroupState {
  groupId:   string
  name:      string
  /** contactId → entry; only active members (removedAt undefined) receive messages */
  members:   Map<string, GroupMemberEntry>
  createdBy: string
  createdAt: number   // unix seconds
  version:   number   // local monotonic counter; aids UI change detection
  updatedAt: number   // unix seconds; used for LWW merge tiebreaking
}

export interface GroupMessage {
  id:            string
  groupId:       string
  senderId:      string
  text:          string
  sentAtMs:      number
  receivedAtMs?: number
  parentIds:     string[]
  hopCount:      number
  reactions:     ReactionEntry[]
  mine:          boolean
}

export interface GroupThread {
  groupId:        string
  name:           string
  messages:       GroupMessage[]
  activeMembers:  string[]    // contactId list of currently active members
  unreadCount:    number
  lastMessage?:   GroupMessage
  lastActivityMs: number
}

export interface GroupInvitePayload {
  groupId:   string
  name:      string
  createdBy: string
  createdAt: number
  /** All member fingerprints the inviter knows about */
  members:   GroupMemberEntry[]
}

// ─── Device locating ──────────────────────────────────────────────────────────

/**
 * Coarse proximity bucket derived from smoothed RSSI.
 * Distances are rough estimates; BLE RSSI varies heavily by environment.
 */
export type ProximityLevel = 'immediate' | 'near' | 'far' | 'distant' | 'unknown'

/** Smoothed RSSI → distance model constants */
export const RSSI_TX_POWER   = -59    // calibrated RSSI at 1 metre (dBm)
export const PATH_LOSS_EXP   = 2.5    // environment-dependent: 2 = free space, 3-4 = indoors

export interface ProximityContact {
  contactId:      string
  alias?:         string
  level:          ProximityLevel
  rssiSmoothed:   number          // EMA-smoothed RSSI (dBm)
  distanceM:      number          // estimated metres; -1 = unknown
  lastSeenMs:     number
  isSearchTarget: boolean         // true when caller is actively searching for this contact
  sightings:      number          // how many scan events contributed to the current estimate
}

export interface LocationBeaconPayload {
  /** The sender's strongest observed RSSI (from any nearby peer, used for self-localisation hints) */
  strongestRSSI: number   // int8
  /** Unix seconds timestamp */
  timestamp:     number
}

// ─── File sharing ─────────────────────────────────────────────────────────────

export type TransferDirection = 'outbound' | 'inbound'
export type TransferStatus    =
  | 'pending'       // offer sent/received, waiting for response
  | 'accepted'      // receiver accepted; transfer starting
  | 'transferring'  // chunks in flight
  | 'verifying'     // all chunks received; checking SHA-256
  | 'complete'      // verified and delivered
  | 'failed'        // hash mismatch or network error
  | 'cancelled'     // cancelled by either party
  | 'rejected'      // offer rejected by receiver

export interface FileOffer {
  transferId:    string
  fromContactId: string
  fileName:      string
  mimeType:      string
  fileSize:      number      // bytes
  totalChunks:   number
  sha256Hex:     string      // hex-encoded SHA-256 of the complete file data
  offeredAtMs:   number
}

export interface FileTransferState {
  transferId:     string
  fileName:       string
  mimeType:       string
  fileSize:       number
  totalChunks:    number
  chunksReceived: number     // inbound: received count; outbound: acked count
  sha256Hex:      string
  direction:      TransferDirection
  peerContactId:  string
  status:         TransferStatus
  progressPct:    number     // 0–100
  startedAtMs?:   number
  completedAtMs?: number
  errorMsg?:      string
  /** Only populated on inbound transfers when status === 'complete' */
  assembledData?: Uint8Array
}

/** Maximum recommended file size for BLE transfer (5 MB) */
export const MAX_TRANSFER_BYTES = 5 * 1024 * 1024

/** Data bytes per file chunk (8KB content budget minus binary header) */
export const FILE_CHUNK_DATA_SIZE = 8192 - 1 - 12 - 2 - 2  // 8175 bytes

// ─── Feature event maps ───────────────────────────────────────────────────────

export interface DMEventMap {
  'thread:updated':  DMThread
  'message:new':     DMMessage
  'message:status':  { messageId: string; status: MessageStatus }
  'message:reaction': { threadId: string; messageId: string; reaction: ReactionEntry }
  'receipt:read':    { threadId: string; messageId: string; readBy: string }
}

export interface GroupEventMap {
  'group:created':   GroupState
  'group:updated':   GroupState
  'group:invite':    { state: GroupState; invitedBy: string }
  'message:new':     GroupMessage
  'message:reaction': { groupId: string; messageId: string; reaction: ReactionEntry }
}

export interface LocatorEventMap {
  'proximity:update': ProximityContact
  'proximity:lost':   { contactId: string }
}

export interface FileEventMap {
  'offer:received':    FileOffer
  'transfer:progress': FileTransferState
  'transfer:complete': FileTransferState
  'transfer:failed':   FileTransferState
}