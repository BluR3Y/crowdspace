/**
 * @file bleTransport.ts
 * BLE transport layer — owns the GATT session pool.
 *
 * CHANGES v2:
 *   - FIX (performance): one global stale-stream eviction timer replaces the
 *     N per-session timers that previously ran concurrently.
 *   - FIX (reliability + battery): sessions are opened with isKnownContact=true/false
 *     so each session applies the correct idle close duration.
 */

import {
  addEventListener,
  setServices,
  startAdvertising,
  stopAdvertising,
  stopScan,
  updateCharacteristicValue,
} from 'munim-bluetooth'

import {
  CHAR_ACK,
  CHAR_ANNOUNCE,
  CHAR_INBOX,
  CHAR_RELAY,
  MAX_CONCURRENT_CONNECTIONS,
  MESH_SERVICE_UUID,
  STREAM_ASSEMBLY_TIMEOUT_MS,
} from '../core/constants'
import { bytesToHex, evictStaleStreams, hexToBytes } from '../core/encoding'
import { BleGattSession, SessionCallbacks } from './bleGattSession'

export interface BleTransportConfig {
  announcePayload: Uint8Array
  serviceUUIDs?:   string[]
  localName?:      string
}

export interface BleTransportCallbacks {
  onPacket(peerId: string, raw: Uint8Array, isRelay: boolean): void
  onPeerConnected(peerId: string, tokenHash: string, pubkeyFingerprint: string): void
  onPeerDisconnected(peerId: string): void
  onAck(peerId: string, acknowledgedPacketIdHex: string): void
  /** Called so BleTransport can ask whether a device ID maps to a known contact */
  isKnownContact(deviceId: string): boolean
}

export class BleTransport {
  private _sessions     = new Map<string, BleGattSession>()
  private _cleanupFns:  (() => void)[] = []
  private _callbacks:   BleTransportCallbacks
  private _running      = false

  // FIX (performance): single global eviction timer for all session stream caches
  private _evictTimer:  ReturnType<typeof setInterval> | null = null

  constructor(callbacks: BleTransportCallbacks) {
    this._callbacks = callbacks
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────────

  start(config: BleTransportConfig): void {
    if (this._running) return
    this._running = true

    setServices([
      {
        uuid: MESH_SERVICE_UUID,
        characteristics: [
          { uuid: CHAR_ANNOUNCE, properties: ['read', 'notify'],                value: bytesToHex(config.announcePayload) },
          { uuid: CHAR_INBOX,    properties: ['write', 'writeWithoutResponse'], value: '' },
          { uuid: CHAR_RELAY,    properties: ['write', 'writeWithoutResponse'], value: '' },
          { uuid: CHAR_ACK,      properties: ['notify'],                        value: '' },
        ],
      },
    ])

    startAdvertising({
      serviceUUIDs: config.serviceUUIDs ?? [MESH_SERVICE_UUID],
      localName:    config.localName,
    })

    // FIX (performance): one global timer evicts stale partial streams across
    // all active sessions — eliminates N independent setInterval timers.
    this._evictTimer = setInterval(() => {
      for (const session of this._sessions.values()) {
        evictStaleStreams(session.pendingStreams, STREAM_ASSEMBLY_TIMEOUT_MS)
      }
    }, STREAM_ASSEMBLY_TIMEOUT_MS)

    this._attachEvents()
  }

  stop(): void {
    if (!this._running) return
    this._running = false

    if (this._evictTimer) { clearInterval(this._evictTimer); this._evictTimer = null }

    stopAdvertising()
    stopScan()

    for (const session of this._sessions.values()) session.close()
    this._sessions.clear()
    for (const fn of this._cleanupFns) fn()
    this._cleanupFns = []
  }

  // ── Outbound API ──────────────────────────────────────────────────────────────

  async sendTo(peerId: string, raw: Uint8Array, relay = false): Promise<void> {
    let session = this._sessions.get(peerId)
    if (!session) {
      if (this._sessions.size >= MAX_CONCURRENT_CONNECTIONS) {
        throw new Error('Connection pool full')
      }
      // FIX (reliability + battery): pass contact status so session uses correct idle timeout
      session = this._openSession(peerId)
      await session.open()
    }
    await session.sendPacket(raw, relay)
  }

  updateAnnounce(announcePayload: Uint8Array): void {
    updateCharacteristicValue(MESH_SERVICE_UUID, CHAR_ANNOUNCE, bytesToHex(announcePayload), true)
  }

  notifyAck(acknowledgedPacketIdHex: string): void {
    updateCharacteristicValue(MESH_SERVICE_UUID, CHAR_ACK, acknowledgedPacketIdHex, true)
  }

  getConnectedPeerIds(): string[] {
    return Array.from(this._sessions.entries())
      .filter(([, s]) => s.state === 'connected')
      .map(([id]) => id)
  }

  // ── Private: session pool ────────────────────────────────────────────────────

  private _openSession(deviceId: string): BleGattSession {
    // FIX (reliability + battery): ask the engine whether this is a known contact
    const isKnownContact = this._callbacks.isKnownContact(deviceId)

    const callbacks: SessionCallbacks = {
      onAnnounce:        (id, th, fp) => this._callbacks.onPeerConnected(id, th, fp),
      onPacketAssembled: (id, raw, ch) => {
        const isRelay = ch.toLowerCase() === CHAR_RELAY.toLowerCase()
        this._callbacks.onPacket(id, raw, isRelay)
      },
      onDisconnected: (id) => {
        this._sessions.delete(id)
        this._callbacks.onPeerDisconnected(id)
      },
    }

    const session = new BleGattSession(deviceId, callbacks, isKnownContact)
    this._sessions.set(deviceId, session)
    return session
  }

  // ── Private: event wiring ────────────────────────────────────────────────────

  private _attachEvents(): void {
    const removeWrite = addEventListener('peripheralWriteRequest', (ev) => {
      const ch = ev.characteristicUUID.toLowerCase()
      if (ch !== CHAR_INBOX.toLowerCase() && ch !== CHAR_RELAY.toLowerCase()) return
      const session = this._getOrCreatePeripheralSession(ev.centralId)
      session.handleInboundFrame(ev.characteristicUUID, hexToBytes(ev.value))
    })

    const removeChar = addEventListener('characteristicValueChanged', (ev) => {
      if (ev.characteristicUUID.toLowerCase() === CHAR_ACK.toLowerCase()) {
        this._callbacks.onAck(ev.deviceId, ev.value)
        return
      }
      const session = this._sessions.get(ev.deviceId)
      if (session && ev.value) {
        session.handleInboundFrame(ev.characteristicUUID, hexToBytes(ev.value))
      }
    })

    const removeDisconnect = addEventListener('deviceDisconnected', (ev) => {
      const session = this._sessions.get(ev.deviceId)
      if (session) {
        session.close()
        this._sessions.delete(ev.deviceId)
        this._callbacks.onPeerDisconnected(ev.deviceId)
      }
    })

    this._cleanupFns.push(removeWrite, removeChar, removeDisconnect)
  }

  private _getOrCreatePeripheralSession(centralId: string): BleGattSession {
    let session = this._sessions.get(centralId)
    if (!session) session = this._openSession(centralId)
    return session
  }
}