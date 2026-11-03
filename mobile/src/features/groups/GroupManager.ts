/**
 * @file features/groups/GroupManager.ts
 * Group lifecycle (create, invite, leave, sync) and group message send/receive.
 *
 * Membership uses a Last-Write-Wins element-set (LWW-set) CRDT:
 *   - Each member has an addedAt and optional removedAt timestamp
 *   - On merge, the operation with the higher timestamp wins per member
 *   - Concurrent add + remove → add wins only if addedAt > removedAt
 *
 * Group messages are sent as individual encrypted packets to each known member.
 * The mesh epidemic routing handles delivery to members not directly reachable.
 */

import { MeshEngine, MeshMessage, ContentType } from '../../mesh/index'
import { EventBus } from '../../mesh/core/eventBus'
import {
  GroupEventMap, GroupInvitePayload, GroupMemberEntry,
  GroupMessage, GroupState, GroupThread, ReactionEntry,
} from '../types'
import {
  decodeGroupInvite, decodeGroupMessage, decodeGroupSync, decodeReaction,
  encodeGroupInvite, encodeGroupMessage, encodeGroupSync, encodeReaction,
} from '../encoding'
import { BinaryMsgType } from '../types'

const genId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)))
    .map(b => b.toString(16).padStart(2, '0')).join('')

export class GroupManager {
  readonly events = new EventBus<GroupEventMap>()

  private readonly _engine:  MeshEngine
  private readonly _groups   = new Map<string, GroupState>()
  private readonly _threads  = new Map<string, GroupThread>()

  constructor(engine: MeshEngine) {
    this._engine = engine
  }

  // ── FeatureLayer callbacks ────────────────────────────────────────────────────

  handleInvite(msg: MeshMessage): void {
    try {
      const invite = decodeGroupInvite(msg.content)
      const state  = this._inviteToState(invite)
      const existing = this._groups.get(state.groupId)

      if (existing) {
        // Already in group — merge membership
        const merged = this._mergeStates(existing, state)
        this._groups.set(merged.groupId, merged)
        this.events.emit('group:updated', merged)
      } else {
        this._groups.set(state.groupId, state)
        this._ensureThread(state.groupId)
        this.events.emit('group:invite', { state, invitedBy: msg.senderId })
        this.events.emit('group:created', state)
        // Auto-sync our state back to the inviter
        this._syncTo(msg.senderId, state).catch(() => {})
      }
    } catch { /* malformed */ }
  }

  handleGroupMessage(msg: MeshMessage): void {
    try {
      const { groupId, text } = decodeGroupMessage(msg.content)
      if (!this._groups.has(groupId)) return

      const thread = this._ensureThread(groupId)
      const gm: GroupMessage = {
        id: msg.id, groupId,
        senderId: msg.senderId, text,
        sentAtMs: msg.timestampMs, receivedAtMs: msg.receivedAtMs,
        parentIds: msg.parentIds, hopCount: msg.hopCount,
        reactions: [], mine: false,
      }
      thread.messages.push(gm)
      thread.unreadCount++
      thread.lastMessage    = gm
      thread.lastActivityMs = Date.now()

      this.events.emit('message:new', gm)
    } catch { /* malformed */ }
  }

  handleGroupReaction(msg: MeshMessage): void {
    try {
      const { targetMessageId, emoji } = decodeReaction(msg.content)
      for (const thread of this._threads.values()) {
        const target = thread.messages.find(m => m.id === targetMessageId)
        if (!target) continue
        const reaction: ReactionEntry = {
          emoji, senderId: msg.senderId,
          messageId: targetMessageId, sentAtMs: msg.timestampMs,
        }
        target.reactions = target.reactions.filter(r => !(r.senderId === msg.senderId && r.emoji === emoji))
        target.reactions.push(reaction)
        this.events.emit('message:reaction', { groupId: thread.groupId, messageId: targetMessageId, reaction })
        break
      }
    } catch { /* malformed */ }
  }

  handleSync(msg: MeshMessage): void {
    try {
      const { groupId, version, updatedAt, members } = decodeGroupSync(msg.content)
      const local = this._groups.get(groupId)
      const incomingState: GroupState = {
        groupId,
        name:      local?.name ?? '',
        members:   new Map(members.map(m => [m.contactId, m])),
        createdBy: local?.createdBy ?? msg.senderId,
        createdAt: local?.createdAt ?? updatedAt,
        version,
        updatedAt,
      }
      if (local) {
        const merged = this._mergeStates(local, incomingState)
        this._groups.set(groupId, merged)
        this._syncThread(groupId)
        this.events.emit('group:updated', merged)
      }
    } catch { /* malformed */ }
  }

  // ── Public API ────────────────────────────────────────────────────────────────

  /**
   * Create a new group and invite the given contacts.
   * All invitees must already be contacts in the engine.
   */
  async createGroup(name: string, memberContactIds: string[]): Promise<GroupState> {
    const ownId   = this._engine.getOwnFingerprint()
    const nowSec  = Math.floor(Date.now() / 1_000)
    const groupId = genId()

    const members = new Map<string, GroupMemberEntry>()
    // Add self
    members.set(ownId, { contactId: ownId, addedAt: nowSec, addedBy: ownId })

    for (const cid of memberContactIds) {
      if (this._engine.getContacts().find(c => c.id === cid)) {
        members.set(cid, { contactId: cid, addedAt: nowSec, addedBy: ownId })
      }
    }

    const state: GroupState = {
      groupId, name, members,
      createdBy: ownId, createdAt: nowSec,
      version: 1, updatedAt: nowSec,
    }

    this._groups.set(groupId, state)
    this._ensureThread(groupId)
    this.events.emit('group:created', state)

    // Send invites to all members except self
    const invite: GroupInvitePayload = {
      groupId, name, createdBy: ownId, createdAt: nowSec,
      members: Array.from(members.values()),
    }
    const payload = encodeGroupInvite(invite)

    for (const cid of memberContactIds) {
      try {
        await this._engine.sendMessage(cid, ContentType.GROUP_INVITE, payload, groupId)
      } catch { /* best effort */ }
    }
    return state
  }

  async sendMessage(groupId: string, text: string): Promise<void> {
    const state = this._groups.get(groupId)
    if (!state) throw new Error(`Not in group ${groupId}`)

    const thread    = this._ensureThread(groupId)
    const ownId     = this._engine.getOwnFingerprint()
    const nowMs     = Date.now()
    const parentIds = thread.messages.slice(-3).map(m => m.id)

    const gm: GroupMessage = {
      id: genId(), groupId, senderId: ownId, text,
      sentAtMs: nowMs, parentIds, hopCount: 0,
      reactions: [], mine: true,
    }
    thread.messages.push(gm)
    thread.lastMessage    = gm
    thread.lastActivityMs = nowMs
    this.events.emit('message:new', gm)

    const payload = encodeGroupMessage(groupId, text)
    const activeMembers = this._activeMembers(state).filter(id => id !== ownId)

    for (const memberId of activeMembers) {
      try {
        const pid = await this._engine.sendMessage(memberId, ContentType.GROUP_MESSAGE, payload, groupId)
        if (gm.id === gm.id) gm.id = pid   // update ID from first successful send
      } catch { /* best effort */ }
    }
  }

  async sendReaction(groupId: string, targetMessageId: string, emoji: string): Promise<void> {
    const state = this._groups.get(groupId)
    if (!state) return
    const payload = encodeReaction(targetMessageId, emoji)
    for (const memberId of this._activeMembers(state).filter(id => id !== this._engine.getOwnFingerprint())) {
      try {
        await this._engine.sendMessage(memberId, ContentType.REACTION, payload, groupId)
      } catch { /* best effort */ }
    }
  }

  async addMember(groupId: string, contactId: string): Promise<void> {
    const state = this._groups.get(groupId)
    if (!state) return
    const nowSec = Math.floor(Date.now() / 1_000)
    const ownId  = this._engine.getOwnFingerprint()

    state.members.set(contactId, { contactId, addedAt: nowSec, addedBy: ownId })
    state.version++
    state.updatedAt = nowSec

    // Invite the new member with full group state
    const invite: GroupInvitePayload = {
      groupId, name: state.name, createdBy: state.createdBy, createdAt: state.createdAt,
      members: Array.from(state.members.values()),
    }
    try {
      await this._engine.sendMessage(contactId, ContentType.GROUP_INVITE, encodeGroupInvite(invite), groupId)
    } catch { /* best effort */ }

    // Sync updated state to all existing members
    await this._broadcastSync(state)
    this.events.emit('group:updated', state)
  }

  async removeMember(groupId: string, contactId: string): Promise<void> {
    const state = this._groups.get(groupId)
    if (!state) return
    const entry = state.members.get(contactId)
    if (!entry) return
    const nowSec = Math.floor(Date.now() / 1_000)

    entry.removedAt = nowSec
    entry.removedBy = this._engine.getOwnFingerprint()
    state.version++
    state.updatedAt = nowSec

    await this._broadcastSync(state)
    this.events.emit('group:updated', state)
  }

  async leaveGroup(groupId: string): Promise<void> {
    await this.removeMember(groupId, this._engine.getOwnFingerprint())
    this._groups.delete(groupId)
  }

  markRead(groupId: string): void {
    const thread = this._threads.get(groupId)
    if (!thread) return
    thread.unreadCount = 0
  }

  getGroup(groupId: string): GroupState | undefined { return this._groups.get(groupId) }
  getAllGroups(): GroupState[]                        { return [...this._groups.values()] }
  getThread(groupId: string): GroupThread            { return this._ensureThread(groupId) }

  // ── Private ───────────────────────────────────────────────────────────────────

  private _activeMembers(state: GroupState): string[] {
    return Array.from(state.members.values())
      .filter(m => !m.removedAt)
      .map(m => m.contactId)
  }

  private _ensureThread(groupId: string): GroupThread {
    if (!this._threads.has(groupId)) {
      const state = this._groups.get(groupId)
      this._threads.set(groupId, {
        groupId,
        name:          state?.name ?? groupId.slice(0, 8),
        messages:      [],
        activeMembers: state ? this._activeMembers(state) : [],
        unreadCount:   0,
        lastActivityMs: 0,
      })
    }
    return this._threads.get(groupId)!
  }

  private _syncThread(groupId: string): void {
    const state  = this._groups.get(groupId)
    const thread = this._threads.get(groupId)
    if (state && thread) {
      thread.activeMembers = this._activeMembers(state)
      thread.name = state.name
    }
  }

  /**
   * Merge two GroupStates using LWW-element-set semantics.
   * For each member, the operation with the higher timestamp wins.
   */
  private _mergeStates(local: GroupState, remote: GroupState): GroupState {
    const merged = new Map(local.members)
    for (const [id, remoteEntry] of remote.members) {
      const localEntry = merged.get(id)
      if (!localEntry) {
        merged.set(id, remoteEntry)
      } else {
        const localTs  = Math.max(localEntry.addedAt,  localEntry.removedAt  ?? 0)
        const remoteTs = Math.max(remoteEntry.addedAt, remoteEntry.removedAt ?? 0)
        if (remoteTs > localTs) merged.set(id, remoteEntry)
      }
    }
    return {
      ...local,
      members:   merged,
      version:   Math.max(local.version, remote.version) + 1,
      updatedAt: Math.max(local.updatedAt, remote.updatedAt),
      name:      remote.updatedAt > local.updatedAt ? remote.name : local.name,
    }
  }

  private _inviteToState(invite: GroupInvitePayload): GroupState {
    return {
      groupId:   invite.groupId,
      name:      invite.name,
      members:   new Map(invite.members.map(m => [m.contactId, m])),
      createdBy: invite.createdBy,
      createdAt: invite.createdAt,
      version:   1,
      updatedAt: invite.createdAt,
    }
  }

  private async _syncTo(contactId: string, state: GroupState): Promise<void> {
    const members = Array.from(state.members.values())
    const payload = encodeGroupSync(state.groupId, state.version, state.updatedAt, members)
    await this._engine.sendMessage(contactId, ContentType.BINARY, payload, state.groupId)
  }

  private async _broadcastSync(state: GroupState): Promise<void> {
    const ownId  = this._engine.getOwnFingerprint()
    const targets = this._activeMembers(state).filter(id => id !== ownId)
    for (const memberId of targets) {
      this._syncTo(memberId, state).catch(() => {})
    }
  }
}