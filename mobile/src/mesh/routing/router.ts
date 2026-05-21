/**
 * @file router.ts
 * Epidemic routing with spray-and-wait and seen-packet deduplication.
 *
 * CHANGES v2:
 *   - FIX (performance + reliability): spray map entries are now evicted after
 *     SPRAY_ENTRY_TTL_MS to prevent unbounded memory growth in long-running sessions.
 *   - FIX (security): classifyInbound now calls isPacketFresh() to reject replayed
 *     packets that have aged out of the seen cache but are still being re-delivered
 *     by an attacker.
 */

import {
  DEFAULT_SPRAY_FACTOR,
  DEFAULT_TTL,
  SEEN_CACHE_MAX_SIZE,
  SEEN_CACHE_TTL_MS,
  SPRAY_ENTRY_TTL_MS,
} from '../core/constants'
import { isPacketFresh } from '../core/crypto'
import { MeshPacket, PacketType } from '../core/types'
import { PeerRegistry } from './peerRegistry'

// ─── Seen-packet LRU+TTL cache ────────────────────────────────────────────────

interface SeenEntry { seenAtMs: number }

class SeenCache {
  private readonly _map     = new Map<string, SeenEntry>()
  private readonly _maxSize: number
  private readonly _ttlMs:   number

  constructor(maxSize = SEEN_CACHE_MAX_SIZE, ttlMs = SEEN_CACHE_TTL_MS) {
    this._maxSize = maxSize
    this._ttlMs   = ttlMs
  }

  has(packetId: string): boolean {
    const entry = this._map.get(packetId)
    if (!entry) return false
    if (Date.now() - entry.seenAtMs > this._ttlMs) { this._map.delete(packetId); return false }
    return true
  }

  add(packetId: string): void {
    if (this._map.size >= this._maxSize) {
      const evictCount = Math.ceil(this._maxSize * 0.1)
      let evicted = 0
      for (const key of this._map.keys()) {
        if (evicted++ >= evictCount) break
        this._map.delete(key)
      }
    }
    this._map.set(packetId, { seenAtMs: Date.now() })
  }

  evictExpired(): void {
    const cutoff = Date.now() - this._ttlMs
    for (const [id, entry] of this._map) {
      if (entry.seenAtMs < cutoff) this._map.delete(id)
    }
  }
}

// ─── Spray state ─────────────────────────────────────────────────────────────

interface SprayState {
  copiesRemaining: number
  forwardedTo:     Set<string>
  createdAtMs:     number    // FIX: needed for TTL eviction
}

// ─── Router ───────────────────────────────────────────────────────────────────

export interface RouterOptions {
  defaultTTL?:   number
  sprayFactor?:  number
  peerRegistry:  PeerRegistry
}

export class Router {
  private readonly _seen         = new SeenCache()
  private readonly _spray        = new Map<string, SprayState>()
  private readonly _defaultTTL:  number
  private readonly _sprayFactor: number
  private readonly _peerRegistry: PeerRegistry
  private _evictInterval: ReturnType<typeof setInterval> | null = null

  constructor(opts: RouterOptions) {
    this._defaultTTL   = opts.defaultTTL   ?? DEFAULT_TTL
    this._sprayFactor  = opts.sprayFactor  ?? DEFAULT_SPRAY_FACTOR
    this._peerRegistry = opts.peerRegistry
  }

  start(): void {
    // Evict expired seen entries + stale spray entries every hour
    this._evictInterval = setInterval(() => {
      this._seen.evictExpired()
      this._evictSpray()        // FIX (performance): spray map is now bounded
    }, 60 * 60 * 1_000)
  }

  stop(): void {
    if (this._evictInterval) { clearInterval(this._evictInterval); this._evictInterval = null }
  }

  // ── Inbound classification ────────────────────────────────────────────────────

  classifyInbound(
    packet:       MeshPacket,
    ownTokenHash: Uint8Array,
    fromPeerId:   string,
  ): 'deliver' | 'relay' | 'drop' {
    const { header } = packet

    // FIX (security): replay protection — reject packets outside the freshness window
    if (!isPacketFresh(header.timestampSec)) return 'drop'

    // Loop suppression
    if (this._seen.has(header.packetId)) return 'drop'

    if (header.type === PacketType.BEACON || header.type === PacketType.ACK) return 'deliver'

    const isForUs = this._isOwnToken(header.targetTokenHash, ownTokenHash)
    if (isForUs) {
      this._seen.add(header.packetId)
      return 'deliver'
    }

    if (header.ttl <= 0) return 'drop'

    this._seen.add(header.packetId)
    return 'relay'
  }

  selectRelayTargets(packet: MeshPacket, connectedPeers: string[]): string[] {
    const { packetId } = packet.header

    let state = this._spray.get(packetId)
    if (!state) {
      state = { copiesRemaining: this._sprayFactor, forwardedTo: new Set(), createdAtMs: Date.now() }
      this._spray.set(packetId, state)
    }

    if (state.copiesRemaining <= 1) {
      // Wait phase: only deliver directly to the intended recipient if nearby
      const targetContact = this._peerRegistry.resolveContact(packet.header.targetTokenHash)
      if (!targetContact) return []
      return connectedPeers.filter(peerId => {
        const peer = this._peerRegistry.getNearbyPeers().find(p => p.deviceId === peerId)
        return peer && this._peerRegistry.resolveContact(peer.tokenHash)?.id === targetContact.id
      })
    }

    const targets = connectedPeers
      .filter(peerId => !state!.forwardedTo.has(peerId))
      .slice(0, state.copiesRemaining)

    for (const peerId of targets) state.forwardedTo.add(peerId)
    state.copiesRemaining -= targets.length
    return targets
  }

  decrementTTL(packet: MeshPacket): MeshPacket {
    return {
      ...packet,
      header: { ...packet.header, ttl: packet.header.ttl - 1, hopCount: packet.header.hopCount + 1 },
    }
  }

  markSent(packetId: string): void {
    this._seen.add(packetId)
  }

  // ── Private ───────────────────────────────────────────────────────────────────

  /**
   * FIX (performance): evict spray entries older than SPRAY_ENTRY_TTL_MS.
   * Without this, every relayed packet permanently occupies a map entry for the
   * lifetime of the process, causing steady unbounded memory growth.
   */
  private _evictSpray(): void {
    const cutoff = Date.now() - SPRAY_ENTRY_TTL_MS
    for (const [id, state] of this._spray) {
      if (state.createdAtMs < cutoff) this._spray.delete(id)
    }
  }

  private _isOwnToken(targetHash: string, ownTokenHash: Uint8Array): boolean {
    const own = Array.from(ownTokenHash).map(b => b.toString(16).padStart(2, '0')).join('')
    return own === targetHash
  }
}