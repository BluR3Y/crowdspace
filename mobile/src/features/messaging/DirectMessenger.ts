/**
 * @file features/messaging/DirectMessenger.ts
 * 1-to-1 encrypted direct messaging: threads, delivery/read receipts, reactions.
 */

import { MeshEngine, MeshMessage, ContentType } from '../../mesh/index'
import { EventBus } from '../../mesh/core/eventBus'
import { DMEventMap, DMMessage, DMThread, MessageStatus, ReactionEntry } from '../types'
import {
  decodeReaction, decodeReadReceipt, decodeTextMessage,
  encodeReaction, encodeReadReceipt, encodeTextMessage,
} from '../encoding'

const genId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(12)))
    .map(b => b.toString(16).padStart(2, '0')).join('')

export class DirectMessenger {
  readonly events = new EventBus<DMEventMap>()

  private readonly _engine:  MeshEngine
  private readonly _threads  = new Map<string, DMThread>()
  /** outbound packetId → contactId, for ACK→status correlation */
  private readonly _pending  = new Map<string, string>()

  constructor(engine: MeshEngine) {
    this._engine = engine
  }

  // ── FeatureLayer callbacks ────────────────────────────────────────────────────

  handleText(msg: MeshMessage): void {
    const text   = decodeTextMessage(msg.content)
    const thread = this._ensureThread(msg.senderId)

    const dm: DMMessage = {
      id: msg.id, threadId: msg.senderId, senderId: msg.senderId,
      text, status: 'delivered',
      sentAtMs: msg.timestampMs, receivedAtMs: msg.receivedAtMs,
      parentIds: msg.parentIds, reactions: [],
      mine: false, hopCount: msg.hopCount,
    }

    thread.messages.push(dm)
    thread.unreadCount++
    thread.lastMessage    = dm
    thread.lastActivityMs = Date.now()

    this.events.emit('message:new', dm)
    this.events.emit('thread:updated', { ...thread, messages: [...thread.messages] })
    this._sendReadReceipt(msg.senderId, msg.id)
  }

  handleReaction(msg: MeshMessage): void {
    try {
      const { targetMessageId, emoji } = decodeReaction(msg.content)
      const thread = this._threads.get(msg.senderId)
      if (!thread) return
      const target = thread.messages.find(m => m.id === targetMessageId)
      if (!target) return

      const reaction: ReactionEntry = {
        emoji, senderId: msg.senderId,
        messageId: targetMessageId, sentAtMs: msg.timestampMs,
      }
      target.reactions = target.reactions.filter(r => !(r.senderId === msg.senderId && r.emoji === emoji))
      target.reactions.push(reaction)

      this.events.emit('message:reaction', { threadId: msg.senderId, messageId: targetMessageId, reaction })
      this.events.emit('thread:updated', { ...thread, messages: [...thread.messages] })
    } catch { /* malformed payload */ }
  }

  handleReadReceipt(msg: MeshMessage): void {
    try {
      const { messageId } = decodeReadReceipt(msg.content)
      const thread = this._threads.get(msg.senderId)
      if (!thread) return
      const target = thread.messages.find(m => m.id === messageId && m.mine)
      if (target) {
        target.status = 'read'
        this.events.emit('message:status', { messageId, status: 'read' })
        this.events.emit('receipt:read', { threadId: msg.senderId, messageId, readBy: msg.senderId })
        this.events.emit('thread:updated', { ...thread, messages: [...thread.messages] })
      }
    } catch { /* malformed */ }
  }

  handleAck(packetId: string): void {
    const contactId = this._pending.get(packetId)
    if (!contactId) return
    this._pending.delete(packetId)
    const thread = this._threads.get(contactId)
    if (!thread) return
    const msg = thread.messages.find(m => m.id === packetId)
    if (msg && msg.status === 'sending') {
      msg.status = 'delivered'
      this.events.emit('message:status', { messageId: packetId, status: 'delivered' })
    }
  }

  // ── Public API ────────────────────────────────────────────────────────────────

  async send(contactId: string, text: string): Promise<DMMessage> {
    const thread    = this._ensureThread(contactId)
    const parentIds = this._engine.getMessages(contactId).slice(-3).map(m => m.id)

    const dm: DMMessage = {
      id: genId(), threadId: contactId,
      senderId: this._engine.getOwnFingerprint(),
      text, status: 'sending', sentAtMs: Date.now(),
      parentIds, reactions: [], mine: true, hopCount: 0,
    }

    thread.messages.push(dm)
    thread.lastMessage    = dm
    thread.lastActivityMs = Date.now()
    this.events.emit('message:new', dm)

    try {
      const packetId = await this._engine.sendMessage(
        contactId, ContentType.TEXT, encodeTextMessage(text), contactId,
      )
      dm.id     = packetId
      dm.status = 'sent'
      this._pending.set(packetId, contactId)
      this.events.emit('message:status', { messageId: packetId, status: 'sent' })
    } catch {
      dm.status = 'failed'
      this.events.emit('message:status', { messageId: dm.id, status: 'failed' })
    }

    this.events.emit('thread:updated', { ...thread, messages: [...thread.messages] })
    return dm
  }

  async sendReaction(contactId: string, targetMessageId: string, emoji: string): Promise<void> {
    await this._engine.sendMessage(
      contactId, ContentType.REACTION,
      encodeReaction(targetMessageId, emoji), contactId,
    )
    // Reflect own reaction immediately
    const thread = this._threads.get(contactId)
    if (!thread) return
    const target = thread.messages.find(m => m.id === targetMessageId)
    if (target) {
      const ownId = this._engine.getOwnFingerprint()
      target.reactions = target.reactions.filter(r => !(r.senderId === ownId && r.emoji === emoji))
      target.reactions.push({ emoji, senderId: ownId, messageId: targetMessageId, sentAtMs: Date.now() })
      this.events.emit('thread:updated', { ...thread, messages: [...thread.messages] })
    }
  }

  markRead(contactId: string): void {
    const thread = this._threads.get(contactId)
    if (!thread || thread.unreadCount === 0) return
    const lastUnread = thread.messages.filter(m => !m.mine && m.status !== 'read').pop()
    if (lastUnread) this._sendReadReceipt(contactId, lastUnread.id)
    thread.unreadCount = 0
    this.events.emit('thread:updated', { ...thread })
  }

  getThread(contactId: string): DMThread       { return this._ensureThread(contactId) }
  getAllThreads(): DMThread[]                   { return [...this._threads.values()].sort((a, b) => b.lastActivityMs - a.lastActivityMs) }
  getTotalUnread(): number                      { return [...this._threads.values()].reduce((n, t) => n + t.unreadCount, 0) }

  // ── Private ───────────────────────────────────────────────────────────────────

  private _ensureThread(contactId: string): DMThread {
    if (!this._threads.has(contactId)) {
      const contact = this._engine.getContacts().find(c => c.id === contactId)
      this._threads.set(contactId, {
        contactId, alias: contact?.alias,
        messages: [], unreadCount: 0, lastActivityMs: 0, isTyping: false,
      })
    }
    return this._threads.get(contactId)!
  }

  private async _sendReadReceipt(contactId: string, messageId: string): Promise<void> {
    try {
      await this._engine.sendMessage(contactId, ContentType.READ_RECEIPT, encodeReadReceipt(messageId), contactId)
    } catch { /* non-fatal */ }
  }
}