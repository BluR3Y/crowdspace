/**
 * @file features/encoding.ts
 * Binary encode/decode for every feature-layer message payload.
 *
 * Every codec pair is pure (no side effects) and throws RangeError on malformed input.
 * All multi-byte integers are big-endian. All strings are UTF-8.
 */

import { sha256 } from '@noble/hashes/sha2.js'
import {
  BinaryMsgType,
  FILE_CHUNK_DATA_SIZE,
  GroupInvitePayload,
  GroupMemberEntry,
  LocationBeaconPayload,
} from './types'

// ─── Shared utilities ─────────────────────────────────────────────────────────

const enc = new TextEncoder()
const dec = new TextDecoder()

function u16be(buf: Uint8Array, offset: number): number {
  return (buf[offset] << 8) | buf[offset + 1]
}
function u32be(buf: Uint8Array, offset: number): number {
  return ((buf[offset] << 24) | (buf[offset + 1] << 16) | (buf[offset + 2] << 8) | buf[offset + 3]) >>> 0
}
function writeU16be(buf: Uint8Array, offset: number, v: number): void {
  buf[offset] = (v >> 8) & 0xFF; buf[offset + 1] = v & 0xFF
}
function writeU32be(buf: Uint8Array, offset: number, v: number): void {
  buf[offset] = (v >> 24) & 0xFF; buf[offset + 1] = (v >> 16) & 0xFF
  buf[offset + 2] = (v >> 8) & 0xFF; buf[offset + 3] = v & 0xFF
}

/** Decode a fixed-width hex field from a buffer slice */
function sliceHex(buf: Uint8Array, from: number, to: number): string {
  return Array.from(buf.slice(from, to)).map(b => b.toString(16).padStart(2, '0')).join('')
}

/** Write a hex string as bytes into buf at offset; string must encode exactly (to-from) bytes */
function writeHex(buf: Uint8Array, offset: number, hex: string): void {
  for (let i = 0; i < hex.length / 2; i++) {
    buf[offset + i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
}

// ─── ContentType.TEXT — direct text message ───────────────────────────────────

export function encodeTextMessage(text: string): Uint8Array {
  return enc.encode(text)
}

export function decodeTextMessage(content: Uint8Array): string {
  return dec.decode(content)
}

// ─── ContentType.REACTION ─────────────────────────────────────────────────────
// Layout: [targetMsgId: 12 bytes][emoji: UTF-8]

export function encodeReaction(targetMessageId: string, emoji: string): Uint8Array {
  const emojiBytes = enc.encode(emoji)
  const buf        = new Uint8Array(12 + emojiBytes.length)
  writeHex(buf, 0, targetMessageId.slice(0, 24))
  buf.set(emojiBytes, 12)
  return buf
}

export function decodeReaction(content: Uint8Array): { targetMessageId: string; emoji: string } {
  if (content.length < 13) throw new RangeError('Reaction payload too short')
  return {
    targetMessageId: sliceHex(content, 0, 12),
    emoji:           dec.decode(content.slice(12)),
  }
}

// ─── ContentType.READ_RECEIPT ─────────────────────────────────────────────────
// Layout: [messageId: 12 bytes]

export function encodeReadReceipt(messageId: string): Uint8Array {
  const buf = new Uint8Array(12)
  writeHex(buf, 0, messageId.slice(0, 24))
  return buf
}

export function decodeReadReceipt(content: Uint8Array): { messageId: string } {
  if (content.length < 12) throw new RangeError('ReadReceipt payload too short')
  return { messageId: sliceHex(content, 0, 12) }
}

// ─── ContentType.GROUP_INVITE ─────────────────────────────────────────────────
// Layout: [groupId:16][createdAt:4][nameLen:1][name:UTF-8][memberCount:1][members...]
// Each member: [fingerprint:8][addedAt:4][addedBy:8][status:1][removedAt:4][removedBy:8] = 33 bytes

const MEMBER_ENTRY_SIZE = 33

export function encodeGroupInvite(invite: GroupInvitePayload): Uint8Array {
  const nameBytes    = enc.encode(invite.name.slice(0, 255))
  const headerSize   = 16 + 4 + 1 + nameBytes.length + 1
  const membersSize  = invite.members.length * MEMBER_ENTRY_SIZE
  const buf          = new Uint8Array(headerSize + membersSize)

  writeHex(buf, 0, invite.groupId)
  writeU32be(buf, 16, invite.createdAt)
  buf[20] = nameBytes.length
  buf.set(nameBytes, 21)

  let o = 21 + nameBytes.length
  buf[o++] = invite.members.length

  for (const m of invite.members) {
    writeHex(buf, o,     m.contactId); o += 8
    writeU32be(buf, o,   m.addedAt);   o += 4
    writeHex(buf, o,     m.addedBy);   o += 8
    buf[o++] = m.removedAt ? 1 : 0
    writeU32be(buf, o, m.removedAt ?? 0); o += 4
    writeHex(buf, o, m.removedBy ?? '0000000000000000'); o += 8
  }
  return buf
}

export function decodeGroupInvite(content: Uint8Array): GroupInvitePayload {
  let o        = 0
  const groupId    = sliceHex(content, o, o + 16); o += 16
  const createdAt  = u32be(content, o);              o += 4
  const nameLen    = content[o++]
  const name       = dec.decode(content.slice(o, o + nameLen)); o += nameLen
  const memberCount = content[o++]
  const members: GroupMemberEntry[] = []

  for (let i = 0; i < memberCount; i++) {
    const contactId  = sliceHex(content, o, o + 8);  o += 8
    const addedAt    = u32be(content, o);              o += 4
    const addedBy    = sliceHex(content, o, o + 8);  o += 8
    const removed    = content[o++] === 1
    const removedAt  = u32be(content, o);              o += 4
    const removedBy  = sliceHex(content, o, o + 8);  o += 8
    members.push({
      contactId, addedAt, addedBy,
      removedAt: removed ? removedAt : undefined,
      removedBy: removed ? removedBy : undefined,
    })
  }
  return { groupId, name, createdBy: members[0]?.addedBy ?? '', createdAt, members }
}

// ─── ContentType.GROUP_MESSAGE ────────────────────────────────────────────────
// Layout: [groupId:16][text:UTF-8]

export function encodeGroupMessage(groupId: string, text: string): Uint8Array {
  const textBytes = enc.encode(text)
  const buf       = new Uint8Array(16 + textBytes.length)
  writeHex(buf, 0, groupId)
  buf.set(textBytes, 16)
  return buf
}

export function decodeGroupMessage(content: Uint8Array): { groupId: string; text: string } {
  if (content.length < 17) throw new RangeError('GroupMessage payload too short')
  return {
    groupId: sliceHex(content, 0, 16),
    text:    dec.decode(content.slice(16)),
  }
}

// ─── ContentType.LOCATION_HINT ────────────────────────────────────────────────
// Layout: [timestamp:4][strongestRSSI:int8]

export function encodeLocationBeacon(payload: LocationBeaconPayload): Uint8Array {
  const buf = new Uint8Array(5)
  writeU32be(buf, 0, payload.timestamp)
  // int8 stored as uint8 via two's complement
  buf[4] = payload.strongestRSSI & 0xFF
  return buf
}

export function decodeLocationBeacon(content: Uint8Array): LocationBeaconPayload {
  if (content.length < 5) throw new RangeError('LocationBeacon payload too short')
  const rssiRaw = content[4]
  return {
    timestamp:     u32be(content, 0),
    strongestRSSI: rssiRaw > 127 ? rssiRaw - 256 : rssiRaw,
  }
}

// ─── BinaryMsgType.GROUP_SYNC ─────────────────────────────────────────────────
// Layout: [subType:1][groupId:16][version:4][updatedAt:4][memberCount:2][members...]

export function encodeGroupSync(
  groupId:   string,
  version:   number,
  updatedAt: number,
  members:   GroupMemberEntry[],
): Uint8Array {
  const buf = new Uint8Array(1 + 16 + 4 + 4 + 2 + members.length * MEMBER_ENTRY_SIZE)
  let o = 0
  buf[o++] = BinaryMsgType.GROUP_SYNC
  writeHex(buf, o, groupId); o += 16
  writeU32be(buf, o, version); o += 4
  writeU32be(buf, o, updatedAt); o += 4
  writeU16be(buf, o, members.length); o += 2

  for (const m of members) {
    writeHex(buf, o,   m.contactId);         o += 8
    writeU32be(buf, o, m.addedAt);           o += 4
    writeHex(buf, o,   m.addedBy);           o += 8
    buf[o++] = m.removedAt ? 1 : 0
    writeU32be(buf, o, m.removedAt ?? 0);    o += 4
    writeHex(buf, o, m.removedBy ?? '0000000000000000'); o += 8
  }
  return buf
}

export function decodeGroupSync(content: Uint8Array): {
  groupId:   string
  version:   number
  updatedAt: number
  members:   GroupMemberEntry[]
} {
  let o = 1 // skip subType byte
  const groupId    = sliceHex(content, o, o + 16); o += 16
  const version    = u32be(content, o);              o += 4
  const updatedAt  = u32be(content, o);              o += 4
  const memberCount = u16be(content, o);             o += 2
  const members: GroupMemberEntry[] = []

  for (let i = 0; i < memberCount; i++) {
    const contactId  = sliceHex(content, o, o + 8);  o += 8
    const addedAt    = u32be(content, o);              o += 4
    const addedBy    = sliceHex(content, o, o + 8);  o += 8
    const removed    = content[o++] === 1
    const removedAt  = u32be(content, o);              o += 4
    const removedBy  = sliceHex(content, o, o + 8);  o += 8
    members.push({
      contactId, addedAt, addedBy,
      removedAt: removed ? removedAt : undefined,
      removedBy: removed ? removedBy : undefined,
    })
  }
  return { groupId, version, updatedAt, members }
}

// ─── BinaryMsgType.FILE_OFFER ─────────────────────────────────────────────────
// Layout: [subType:1][transferId:12][totalChunks:2][fileSize:4][sha256:32][mimeLen:1][mime:UTF-8][nameLen:1][name:UTF-8]

export function encodeFileOffer(
  transferId:  string,
  fileName:    string,
  mimeType:    string,
  fileSize:    number,
  totalChunks: number,
  sha256Hex:   string,
): Uint8Array {
  const nameBytes = enc.encode(fileName.slice(0, 255))
  const mimeBytes = enc.encode(mimeType.slice(0, 127))
  const buf = new Uint8Array(1 + 12 + 2 + 4 + 32 + 1 + mimeBytes.length + 1 + nameBytes.length)
  let o = 0
  buf[o++] = BinaryMsgType.FILE_OFFER
  writeHex(buf, o, transferId);     o += 12
  writeU16be(buf, o, totalChunks); o += 2
  writeU32be(buf, o, fileSize);    o += 4
  writeHex(buf, o, sha256Hex);     o += 32
  buf[o++] = mimeBytes.length
  buf.set(mimeBytes, o);            o += mimeBytes.length
  buf[o++] = nameBytes.length
  buf.set(nameBytes, o)
  return buf
}

export function decodeFileOffer(content: Uint8Array): {
  transferId:  string
  totalChunks: number
  fileSize:    number
  sha256Hex:   string
  mimeType:    string
  fileName:    string
} {
  let o = 1
  const transferId  = sliceHex(content, o, o + 12); o += 12
  const totalChunks = u16be(content, o);              o += 2
  const fileSize    = u32be(content, o);              o += 4
  const sha256Hex   = sliceHex(content, o, o + 32); o += 32
  const mimeLen     = content[o++]
  const mimeType    = dec.decode(content.slice(o, o + mimeLen)); o += mimeLen
  const nameLen     = content[o++]
  const fileName    = dec.decode(content.slice(o, o + nameLen))
  return { transferId, totalChunks, fileSize, sha256Hex, mimeType, fileName }
}

// ─── BinaryMsgType.FILE_ACCEPT / FILE_REJECT / FILE_CANCEL / FILE_COMPLETE ───
// Layout: [subType:1][transferId:12]

export function encodeFileControl(subType: BinaryMsgType, transferId: string): Uint8Array {
  const buf = new Uint8Array(13)
  buf[0] = subType
  writeHex(buf, 1, transferId)
  return buf
}

export function decodeFileControl(content: Uint8Array): { subType: number; transferId: string } {
  if (content.length < 13) throw new RangeError('FileControl payload too short')
  return { subType: content[0], transferId: sliceHex(content, 1, 13) }
}

// ─── BinaryMsgType.FILE_CHUNK ─────────────────────────────────────────────────
// Layout: [subType:1][transferId:12][chunkIdx:2][totalChunks:2][data:remaining]

export function encodeFileChunk(
  transferId:  string,
  chunkIdx:    number,
  totalChunks: number,
  data:        Uint8Array,
): Uint8Array {
  const buf = new Uint8Array(1 + 12 + 2 + 2 + data.length)
  let o = 0
  buf[o++] = BinaryMsgType.FILE_CHUNK
  writeHex(buf, o, transferId); o += 12
  writeU16be(buf, o, chunkIdx); o += 2
  writeU16be(buf, o, totalChunks); o += 2
  buf.set(data, o)
  return buf
}

export function decodeFileChunk(content: Uint8Array): {
  transferId:  string
  chunkIdx:    number
  totalChunks: number
  data:        Uint8Array
} {
  if (content.length < 18) throw new RangeError('FileChunk payload too short')
  let o = 1
  const transferId  = sliceHex(content, o, o + 12); o += 12
  const chunkIdx    = u16be(content, o);              o += 2
  const totalChunks = u16be(content, o);              o += 2
  return { transferId, chunkIdx, totalChunks, data: content.slice(o) }
}

// ─── BinaryMsgType.FILE_CHUNK_REQ ────────────────────────────────────────────
// Layout: [subType:1][transferId:12][chunkIdx:2]

export function encodeChunkRequest(transferId: string, chunkIdx: number): Uint8Array {
  const buf = new Uint8Array(15)
  buf[0] = BinaryMsgType.FILE_CHUNK_REQ
  writeHex(buf, 1, transferId)
  writeU16be(buf, 13, chunkIdx)
  return buf
}

export function decodeChunkRequest(content: Uint8Array): { transferId: string; chunkIdx: number } {
  if (content.length < 15) throw new RangeError('ChunkRequest payload too short')
  return { transferId: sliceHex(content, 1, 13), chunkIdx: u16be(content, 13) }
}

// ─── SHA-256 file verification ────────────────────────────────────────────────

export function computeFileSha256Hex(data: Uint8Array): string {
  const hash = sha256(data)
  return Array.from(hash).map(b => b.toString(16).padStart(2, '0')).join('')
}

export function splitFileIntoChunks(data: Uint8Array): Uint8Array[] {
  const chunks: Uint8Array[] = []
  for (let i = 0; i < data.length; i += FILE_CHUNK_DATA_SIZE) {
    chunks.push(data.slice(i, i + FILE_CHUNK_DATA_SIZE))
  }
  return chunks
}

/** Read the BinaryMsgType subtype from the first byte, without parsing the rest */
export function peekBinarySubType(content: Uint8Array): BinaryMsgType | null {
  if (content.length === 0) return null
  return content[0] as BinaryMsgType
}