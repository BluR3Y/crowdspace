/**
 * @file features/index.ts
 * Public barrel export for the feature layer.
 * Import everything your app needs from here.
 */

// ── Core orchestrator ─────────────────────────────────────────────────────────
export { FeatureLayer }           from './FeatureLayer'

// ── Feature modules (for direct use if needed) ────────────────────────────────
export { DirectMessenger }        from './messaging/DirectMessenger'
export { GroupManager }           from './groups/GroupManager'
export { DeviceLocator }          from './locating/DeviceLocator'
export { FileTransferManager }    from './files/FileTransferManager'

// ── React hooks ───────────────────────────────────────────────────────────────
export {
  useMeshFeatures,
  useDirectMessages,
  useDMThread,
  useGroups,
  useGroupThread,
  useProximity,
  useFileTransfer,
} from './useFeatures'

export type {
  UseMeshFeaturesResult,
  UseDirectMessagesResult,
  UseDMThreadResult,
  UseGroupsResult,
  UseGroupThreadResult,
  UseProximityResult,
  UseFileTransferResult,
} from './useFeatures'

// ── Types ─────────────────────────────────────────────────────────────────────
export type {
  // Shared
  ReactionEntry,
  // Direct messaging
  DMMessage, DMThread, MessageStatus,
  DMEventMap,
  // Groups
  GroupMemberEntry, GroupState, GroupMessage, GroupThread, GroupInvitePayload,
  GroupEventMap,
  // Locating
  ProximityContact, ProximityLevel, LocationBeaconPayload,
  LocatorEventMap,
  // Files
  FileOffer, FileTransferState, TransferDirection, TransferStatus,
  FileEventMap,
} from './types'

export { BinaryMsgType, MAX_TRANSFER_BYTES, FILE_CHUNK_DATA_SIZE } from './types'

// ── Encoding utilities (for custom feature extensions) ────────────────────────
export {
  encodeTextMessage, decodeTextMessage,
  encodeReaction,    decodeReaction,
  encodeReadReceipt, decodeReadReceipt,
  encodeGroupInvite, decodeGroupInvite,
  encodeGroupMessage, decodeGroupMessage,
  encodeLocationBeacon, decodeLocationBeacon,
  encodeFileOffer,   decodeFileOffer,
  encodeFileChunk,   decodeFileChunk,
  computeFileSha256Hex,
  splitFileIntoChunks,
} from './encoding'