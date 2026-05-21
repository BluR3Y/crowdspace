/**
 * @file radioOrchestrator.ts
 * Central / Peripheral dual-role time-slicing state machine.
 *
 * CHANGES v2:
 *   - FIX (battery): adaptive scan intervals based on network density.
 *     When no peers have been seen for SCAN_DENSITY_WINDOW_MS, the radio
 *     drops to a "sparse" cycle (5000ms adv / 300ms scan) that consumes
 *     significantly less power than the default "dense" cycle.
 *     The dense cycle resumes automatically within one cycle of detecting a peer.
 */

import {
  addDeviceFoundListener,
  addEventListener,
  startScan,
  stopScan,
} from 'munim-bluetooth'

import {
  MESH_SERVICE_UUID,
  SCAN_DENSE_ADV_MS,
  SCAN_DENSE_SCAN_MS,
  SCAN_DENSITY_PEER_THRESHOLD,
  SCAN_DENSITY_WINDOW_MS,
  SCAN_SPARSE_ADV_MS,
  SCAN_SPARSE_SCAN_MS,
} from '../core/constants'
import { EventBus } from '../core/eventBus'
import { MeshEventMap, NearbyPeer, NetworkDensity, RadioPhase, RadioStatus } from '../core/types'

export interface RadioOrchestratorOptions {
  bus:              EventBus<MeshEventMap>
  onPeerFound(peer: NearbyPeer): void
  onPhaseChange?(status: RadioStatus): void
}

export class RadioOrchestrator {
  private _running          = false
  private _phase: RadioPhase = 'idle'
  private _phaseTimer:      ReturnType<typeof setTimeout> | null = null
  private _removeDeviceFound: (() => void) | null = null
  private _removeScanFailed:  (() => void) | null = null

  private readonly _onPeerFound:   (peer: NearbyPeer) => void
  private readonly _onPhaseChange?: (status: RadioStatus) => void

  // FIX (battery): track recent peer discovery times for density calculation
  private readonly _recentPeerTimes: number[] = []
  private _density: NetworkDensity = 'sparse'

  constructor(opts: RadioOrchestratorOptions) {
    this._onPeerFound    = opts.onPeerFound
    this._onPhaseChange  = opts.onPhaseChange
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────────

  start(): void {
    if (this._running) return
    this._running = true
    this._enterAdvertisingPhase()
  }

  stop(): void {
    if (!this._running) return
    this._running = false
    this._clearTimer()
    this._stopScan()
    this._phase   = 'idle'
    this._density = 'sparse'
    this._emitPhase()
  }

  pauseForConnection(): void {
    this._clearTimer()
    this._stopScan()
    this._setPhase('connecting')
  }

  resumeFromConnection(): void {
    if (!this._running) return
    this._enterAdvertisingPhase()
  }

  // ── FIX (battery): density-driven phase duration selection ───────────────────

  /**
   * Compute current network density from the recent peer discovery timestamps.
   * Density is 'dense' when at least SCAN_DENSITY_PEER_THRESHOLD distinct peers
   * have been seen within SCAN_DENSITY_WINDOW_MS. Otherwise 'sparse'.
   *
   * The radio uses:
   *   Dense:  800ms advertising  / 1200ms scanning  (fast discovery, higher power)
   *   Sparse: 5000ms advertising / 300ms scanning   (slow discovery, much lower power)
   */
  private _updateDensity(): NetworkDensity {
    const cutoff = Date.now() - SCAN_DENSITY_WINDOW_MS
    // Evict old entries in-place
    while (this._recentPeerTimes.length > 0 && this._recentPeerTimes[0] < cutoff) {
      this._recentPeerTimes.shift()
    }
    this._density = this._recentPeerTimes.length >= SCAN_DENSITY_PEER_THRESHOLD ? 'dense' : 'sparse'
    return this._density
  }

  private _advPhaseDuration(): number {
    return this._density === 'dense' ? SCAN_DENSE_ADV_MS  : SCAN_SPARSE_ADV_MS
  }

  private _scanPhaseDuration(): number {
    return this._density === 'dense' ? SCAN_DENSE_SCAN_MS : SCAN_SPARSE_SCAN_MS
  }

  // ── Private: phase loop ──────────────────────────────────────────────────────

  private _enterAdvertisingPhase(): void {
    this._stopScan()
    this._updateDensity()
    this._setPhase('advertising')
    this._phaseTimer = setTimeout(() => this._enterScanningPhase(), this._advPhaseDuration())
  }

  private _enterScanningPhase(): void {
    this._updateDensity()
    this._setPhase('scanning')
    this._startScan()
    this._phaseTimer = setTimeout(() => this._enterAdvertisingPhase(), this._scanPhaseDuration())
  }

  private _setPhase(phase: RadioPhase): void {
    this._phase = phase
    this._emitPhase()
  }

  private _emitPhase(): void {
    this._onPhaseChange?.({
      phase:          this._phase,
      phaseStartedMs: Date.now(),
      networkDensity: this._density,
    })
  }

  // ── Private: scan control ────────────────────────────────────────────────────

  private _startScan(): void {
    this._removeDeviceFound = addDeviceFoundListener((device) => {
      if (!device.id) return
      const advServiceUUIDs = (device.serviceUUIDs ?? []).map(u => u.toLowerCase())
      if (!advServiceUUIDs.includes(MESH_SERVICE_UUID.toLowerCase())) return

      // FIX (battery): record this discovery time for density tracking
      this._recentPeerTimes.push(Date.now())

      const peer: NearbyPeer = {
        deviceId:       device.id,
        tokenHash:      this._extractTokenHash(device),
        transport:      'ble-gatt',
        discoveredAtMs: Date.now(),
        rssi:           device.rssi ?? undefined,
      }
      this._onPeerFound(peer)
    })

    this._removeScanFailed = addEventListener('scanFailed', (ev) => {
      console.warn('[RadioOrchestrator] Scan failed:', ev.message)
    })

    startScan({
      serviceUUIDs:    [MESH_SERVICE_UUID],
      allowDuplicates: false,
      scanMode:        'balanced',
    })
  }

  private _stopScan(): void {
    try { stopScan() } catch { /* ignore */ }
    if (this._removeDeviceFound) { this._removeDeviceFound(); this._removeDeviceFound = null }
    if (this._removeScanFailed)  { this._removeScanFailed();  this._removeScanFailed  = null }
  }

  private _clearTimer(): void {
    if (this._phaseTimer) { clearTimeout(this._phaseTimer); this._phaseTimer = null }
  }

  private _extractTokenHash(device: {
    manufacturerData?: string
    serviceData?:      Record<string, string>
  }): string {
    if (device.manufacturerData && device.manufacturerData.length >= 16) {
      return device.manufacturerData.slice(0, 16)
    }
    return ''
  }
}