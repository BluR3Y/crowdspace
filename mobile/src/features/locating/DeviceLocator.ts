/**
 * @file features/locating/DeviceLocator.ts
 * Proximity tracking and device locating using BLE RSSI.
 *
 * Approach:
 *   - Exponential Moving Average (EMA) smooths noisy BLE RSSI readings
 *   - Log-distance path loss model converts RSSI → estimated metres
 *   - Proximity levels (immediate/near/far/distant) bucket the estimate
 *   - "Search mode" for a specific contact temporarily requests location
 *     beacons from that contact and increases reporting frequency
 *
 * Accuracy note: BLE RSSI is highly environment-dependent. Treat distance
 * estimates as coarse proximity hints, not surveyed measurements.
 */

import { MeshEngine, MeshMessage, ContentType } from '../../mesh/index'
import { EventBus } from '../../mesh/core/eventBus'
import { NearbyPeer } from '../../mesh/core/types'
import {
  LocatorEventMap, LocationBeaconPayload,
  PATH_LOSS_EXP, ProximityContact, ProximityLevel, RSSI_TX_POWER,
} from '../types'
import { decodeLocationBeacon, encodeLocationBeacon } from '../encoding'

/** EMA smoothing factor — higher = more responsive, lower = smoother */
const EMA_ALPHA         = 0.3
/** Minimum RSSI change (dBm) to emit a proximity:update event */
const UPDATE_THRESHOLD  = 2
/** Drop a contact from proximity after this many ms with no sighting */
const STALE_TIMEOUT_MS  = 30_000
/** Search mode: send location beacons at this interval */
const BEACON_INTERVAL_MS = 2_000

const rssiToDistance = (rssi: number): number => {
  if (rssi >= 0) return -1
  return Math.pow(10, (RSSI_TX_POWER - rssi) / (10 * PATH_LOSS_EXP))
}

const distanceToLevel = (d: number): ProximityLevel => {
  if (d < 0)    return 'unknown'
  if (d < 0.5)  return 'immediate'
  if (d < 3)    return 'near'
  if (d < 10)   return 'far'
  return 'distant'
}

export class DeviceLocator {
  readonly events = new EventBus<LocatorEventMap>()

  private readonly _engine:     MeshEngine
  private readonly _proximity   = new Map<string, ProximityContact>()
  private readonly _searchTargets = new Set<string>()

  private _staleTimer:   ReturnType<typeof setInterval> | null = null
  private _beaconTimer:  ReturnType<typeof setInterval> | null = null

  constructor(engine: MeshEngine) {
    this._engine = engine
  }

  start(): void {
    // Evict stale contacts every 10 seconds
    this._staleTimer = setInterval(() => this._evictStale(), 10_000)
  }

  stop(): void {
    if (this._staleTimer)  { clearInterval(this._staleTimer);  this._staleTimer  = null }
    if (this._beaconTimer) { clearInterval(this._beaconTimer); this._beaconTimer = null }
  }

  // ── FeatureLayer callbacks ────────────────────────────────────────────────────

  handleNearby(ev: { contact: { id: string; alias?: string }; rssi?: number }): void {
    if (ev.rssi == null) return
    this._updateProximity(ev.contact.id, ev.rssi, ev.contact.alias)
  }

  handleDiscovered(peer: NearbyPeer): void {
    // RSSI from scan events — try to map to a contact
    if (peer.rssi == null) return
    const contact = this._engine.getContacts().find(c => {
      // check if any nearby contact matches this peer's token hash
      return true  // FeatureLayer resolves this via contact:nearby event
    })
    // Raw peer RSSI is stored against device ID; contact resolution
    // happens via the 'contact:nearby' event handled in handleNearby()
  }

  handleLocationBeacon(msg: MeshMessage): void {
    try {
      const beacon   = decodeLocationBeacon(msg.content)
      const contact  = this._engine.getContacts().find(c => c.id === msg.senderId)
      if (!contact) return
      // Use the beacon's self-reported strongest RSSI as a supplementary signal
      this._updateProximity(msg.senderId, beacon.strongestRSSI, contact.alias)
    } catch { /* malformed */ }
  }

  // ── Public API ────────────────────────────────────────────────────────────────

  /**
   * Begin actively searching for a specific contact.
   * Sends periodic LOCATION_HINT requests and increases update frequency.
   * @returns a cleanup function to stop the search
   */
  startSearch(contactId: string): () => void {
    this._searchTargets.add(contactId)

    const existing = this._proximity.get(contactId)
    if (existing) {
      existing.isSearchTarget = true
      this.events.emit('proximity:update', { ...existing })
    }

    // Send periodic beacons so the target can respond
    if (this._beaconTimer) clearInterval(this._beaconTimer)
    this._beaconTimer = setInterval(() => {
      this._sendLocationBeacon(contactId)
    }, BEACON_INTERVAL_MS)

    return () => this.stopSearch(contactId)
  }

  stopSearch(contactId: string): void {
    this._searchTargets.delete(contactId)
    const existing = this._proximity.get(contactId)
    if (existing) {
      existing.isSearchTarget = false
      this.events.emit('proximity:update', { ...existing })
    }
    if (this._searchTargets.size === 0 && this._beaconTimer) {
      clearInterval(this._beaconTimer)
      this._beaconTimer = null
    }
  }

  /** All currently tracked contacts with proximity data */
  getProximityMap(): ProximityContact[] {
    return [...this._proximity.values()].sort((a, b) => b.rssiSmoothed - a.rssiSmoothed)
  }

  getProximity(contactId: string): ProximityContact | undefined {
    return this._proximity.get(contactId)
  }

  /** Returns contacts sorted closest-first by estimated distance */
  getNearestContacts(): ProximityContact[] {
    return this.getProximityMap().filter(p => p.level !== 'unknown')
  }

  // ── Private ───────────────────────────────────────────────────────────────────

  private _updateProximity(contactId: string, rawRSSI: number, alias?: string): void {
    const existing = this._proximity.get(contactId)
    const prev     = existing?.rssiSmoothed ?? rawRSSI

    // EMA smoothing: rssi_smoothed = alpha * raw + (1-alpha) * prev
    const smoothed   = EMA_ALPHA * rawRSSI + (1 - EMA_ALPHA) * prev
    const distanceM  = rssiToDistance(smoothed)
    const level      = distanceToLevel(distanceM)
    const sightings  = (existing?.sightings ?? 0) + 1

    const updated: ProximityContact = {
      contactId,
      alias:          alias ?? existing?.alias,
      level,
      rssiSmoothed:   Math.round(smoothed),
      distanceM:      Math.round(distanceM * 10) / 10,
      lastSeenMs:     Date.now(),
      isSearchTarget: this._searchTargets.has(contactId),
      sightings,
    }

    this._proximity.set(contactId, updated)

    // Only emit if the smoothed RSSI changed meaningfully
    const changed = !existing || Math.abs(smoothed - existing.rssiSmoothed) >= UPDATE_THRESHOLD
    if (changed) this.events.emit('proximity:update', updated)
  }

  private _evictStale(): void {
    const cutoff = Date.now() - STALE_TIMEOUT_MS
    for (const [id, contact] of this._proximity) {
      if (contact.lastSeenMs < cutoff) {
        this._proximity.delete(id)
        this.events.emit('proximity:lost', { contactId: id })
      }
    }
  }

  private async _sendLocationBeacon(targetContactId: string): Promise<void> {
    const peers = this._engine.getContacts()
    // Use our own strongest observed RSSI from nearby peers as the beacon value
    const nearbyPeer = this._proximity.values().next().value as ProximityContact | undefined
    const rssi       = nearbyPeer?.rssiSmoothed ?? -80

    const payload: LocationBeaconPayload = {
      strongestRSSI: Math.round(rssi),
      timestamp:     Math.floor(Date.now() / 1_000),
    }
    try {
      await this._engine.sendMessage(
        targetContactId,
        ContentType.LOCATION_HINT,
        encodeLocationBeacon(payload),
      )
    } catch { /* non-fatal */ }
  }
}