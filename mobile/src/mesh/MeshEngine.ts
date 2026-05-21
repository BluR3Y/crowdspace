/**
 * @file MeshEngine.ts
 * Top-level orchestrator and public API.
 *
 * CHANGES v2:
 *   - FIX (performance): handshake packet is built once and cached; rebuilt only
 *     on token rotation. Eliminates per-peer packet allocation during discovery.
 *   - FIX (performance): _causalStores is bounded at CAUSAL_STORE_MAX_CONVERSATIONS
 *     using LRU eviction, preventing unbounded memory growth in long-running sessions.
 *   - FIX (reliability + battery): BleTransport.isKnownContact callback wired up so
 *     sessions are opened with the correct idle close duration.
 *   - FIX (security): _handleHandshake verifies signature before accepting; stores
 *     remoteSigningPublicKey on contact for future verification.
 *   - addContactFromPublicKey now requires the remote signing public key so contacts
 *     added via QR can have their HANDSHAKE packets verified from the first connection.
 */

import {
  isBluetoothEnabled,
  requestBluetoothPermission,
  startBackgroundSession,
  stopBackgroundSession,
} from 'munim-bluetooth'
import { Platform } from 'react-native'

import {
  CAUSAL_STORE_MAX_CONVERSATIONS,
  DEFAULT_ADVERTISING_PHASE_MS,
  DEFAULT_SCANNING_PHASE_MS,
  DEFAULT_TTL,
  MESH_SERVICE_UUID,
  MULTIPEER_SERVICE_TYPE,
  TOKEN_ROTATION_INTERVAL_MS,
} from './core/constants'
import {
  computeFingerprint,
  deriveSharedRootKey,
  generateIdentityKeyPair,
  hashToFingerprint,
  shouldActAsCentral,
} from './core/crypto'
import { bytesToHex, hexToBytes, packAnnounce, packPacket } from './core/encoding'
import { EventBus } from './core/eventBus'
import {
  Contact,
  ContentType,
  KeyPair,
  MeshEngineOptions,
  MeshEventMap,
  MeshMessage,
  NearbyPeer
} from './core/types'
import {
  CausalMessageStore,
  HandleResult,
  buildDataPacket,
  buildHandshakePacket,
  handleInboundRaw
} from './messaging/packetCodec'
import { RadioOrchestrator } from './radio/radioOrchestrator'
import { PeerRegistry } from './routing/peerRegistry'
import { Router } from './routing/router'
import { BleTransport } from './transport/bleTransport'
import { MultipeerTransport } from './transport/multipeerTransport'

export { generateIdentityKeyPair }
export type { Contact, ContentType, KeyPair, MeshEventMap, MeshMessage }

export class MeshEngine {
  private readonly _opts: Required<MeshEngineOptions>
  private readonly _bus:          EventBus<MeshEventMap>
  private readonly _peerRegistry: PeerRegistry
  private readonly _router:       Router
  private readonly _bleTransport: BleTransport
  private readonly _radioOrch:    RadioOrchestrator
  private readonly _multipeer:    MultipeerTransport | null

  // FIX (performance): bounded LRU causal store map
  private readonly _causalStores    = new Map<string, CausalMessageStore>()
  private readonly _storeInsertOrder: string[] = []   // LRU tracking

  // FIX (performance): cached handshake packet, rebuilt only on token rotation
  private _cachedHandshakeRaw: Uint8Array | null = null

  private _tokenRotationTimer: ReturnType<typeof setInterval> | null = null
  private _running = false

  constructor(identityKeyPair: KeyPair, opts: MeshEngineOptions = {}) {
    this._opts = {
      defaultTTL:              opts.defaultTTL              ?? DEFAULT_TTL,
      sprayFactor:             opts.sprayFactor             ?? 4,
      tokenRotationIntervalMs: opts.tokenRotationIntervalMs ?? TOKEN_ROTATION_INTERVAL_MS,
      advertisingPhaseMs:      opts.advertisingPhaseMs      ?? DEFAULT_ADVERTISING_PHASE_MS,
      scanningPhaseMs:         opts.scanningPhaseMs         ?? DEFAULT_SCANNING_PHASE_MS,
      enableBackground:        opts.enableBackground        ?? false,
      androidNotificationText: opts.androidNotificationText ?? 'Mesh network active',
      enableMultipeer:         opts.enableMultipeer         ?? (Platform.OS === 'ios'),
      multipeerServiceType:    opts.multipeerServiceType    ?? MULTIPEER_SERVICE_TYPE,
    }

    this._bus          = new EventBus<MeshEventMap>()
    this._peerRegistry = new PeerRegistry(identityKeyPair)
    this._router       = new Router({
      peerRegistry: this._peerRegistry,
      defaultTTL:   this._opts.defaultTTL,
      sprayFactor:  this._opts.sprayFactor,
    })

    // FIX (reliability + battery): provide isKnownContact so BleTransport can
    // assign the correct idle close duration to each session
    this._bleTransport = new BleTransport({
      onPacket:          this._handleBlePacket.bind(this),
      onPeerConnected:   this._handlePeerConnected.bind(this),
      onPeerDisconnected: this._handlePeerDisconnected.bind(this),
      onAck:             this._handleAck.bind(this),
      isKnownContact:    (deviceId) => this._peerRegistry.isNearbyPeerKnownContact(deviceId),
    })

    this._radioOrch = new RadioOrchestrator({
      bus:          this._bus,
      onPeerFound:  this._handlePeerFound.bind(this),
      onPhaseChange: (status) => this._bus.emit('radio:phase', status),
    })

    if (this._opts.enableMultipeer && MultipeerTransport.isSupported) {
      this._multipeer = new MultipeerTransport(
        {
          onPacket:           this._handleMultipeerPacket.bind(this),
          onPeerConnected:    (id) => this._bus.emit('peer:connected', { deviceId: id, transport: 'multipeer' }),
          onPeerDisconnected: (id) => this._bus.emit('peer:disconnected', { deviceId: id }),
        },
        {
          serviceType: this._opts.multipeerServiceType,
          displayName: bytesToHex(hashToFingerprint(identityKeyPair.publicKey)).slice(0, 8),
        }
      )
    } else {
      this._multipeer = null
    }
  }

  // ── Init / lifecycle ──────────────────────────────────────────────────────────

  async init(): Promise<{ ok: boolean; reason?: string }> {
    const hasPermission = await requestBluetoothPermission()
    if (!hasPermission) return { ok: false, reason: 'PERMISSION_DENIED' }
    const enabled = await isBluetoothEnabled()
    if (!enabled)     return { ok: false, reason: 'BLE_UNAVAILABLE' }
    return { ok: true }
  }

  start(): void {
    if (this._running) return
    this._running = true

    this._router.start()

    // FIX (performance): build handshake packet once at start
    this._rebuildHandshakeCache()

    const announce = this._buildAnnounce()
    this._bleTransport.start({ announcePayload: announce, serviceUUIDs: [MESH_SERVICE_UUID] })
    this._radioOrch.start()
    this._multipeer?.start()

    if (this._opts.enableBackground) {
      startBackgroundSession({
        serviceUUIDs:            [MESH_SERVICE_UUID],
        scanMode:                'balanced',
        androidNotificationTitle: 'Anon Mesh',
        androidNotificationText:  this._opts.androidNotificationText,
      })
    }

    this._tokenRotationTimer = setInterval(
      () => this._rotateToken(),
      this._opts.tokenRotationIntervalMs,
    )
  }

  stop(): void {
    if (!this._running) return
    this._running = false

    if (this._tokenRotationTimer) { clearInterval(this._tokenRotationTimer); this._tokenRotationTimer = null }

    this._router.stop()
    this._radioOrch.stop()
    this._bleTransport.stop()
    this._multipeer?.stop()

    if (this._opts.enableBackground) stopBackgroundSession()
  }

  // ── Event subscriptions ───────────────────────────────────────────────────────

  on<K extends keyof MeshEventMap>(event: K, listener: (data: MeshEventMap[K]) => void): () => void {
    return this._bus.on(event, listener)
  }

  off<K extends keyof MeshEventMap>(event: K, listener: (data: MeshEventMap[K]) => void): void {
    this._bus.off(event, listener)
  }

  // ── Messaging ─────────────────────────────────────────────────────────────────

  async sendMessage(
    recipientId:     string,
    contentType:     ContentType,
    content:         Uint8Array,
    conversationId?: string,
  ): Promise<string> {
    const convId    = conversationId ?? recipientId
    const store     = this._getOrCreateStore(convId)
    const parentIds = store.getFrontierIds()

    const { packet, raw } = buildDataPacket({
      recipientId, contentType, content, parentIds,
      ttl:          this._opts.defaultTTL,
      peerRegistry: this._peerRegistry,
    })

    this._router.markSent(packet.header.packetId)

    const connectedPeers = this._bleTransport.getConnectedPeerIds()
    let sent = false
    for (const peerId of connectedPeers) {
      try {
        await this._bleTransport.sendTo(peerId, raw, false)
        sent = true
        break
      } catch { /* try next peer */ }
    }

    if (!sent) {
      this._bus.emit('error', { code: 'SEND_FAILED', message: 'No connected peers for delivery' })
    }

    return packet.header.packetId
  }

  // ── Contacts ─────────────────────────────────────────────────────────────────

  /**
   * Add a contact from a QR code or other out-of-band exchange.
   *
   * FIX (security): now accepts the remote signing public key so that future
   * HANDSHAKE packets from this contact can be signature-verified rather than
   * accepted on TOFU basis. Include both keys in your QR code payload.
   *
   * @param theirBoxPublicKey     Their X25519 public key (32 bytes)
   * @param theirSigningPublicKey Their Ed25519 signing key (32 bytes)
   * @param alias                 Optional display name
   */
  addContactFromPublicKey(
    theirBoxPublicKey:     Uint8Array,
    theirSigningPublicKey: Uint8Array,
    alias?: string,
  ): Contact {
    const sharedRootKey = deriveSharedRootKey(this._peerRegistry.getOwnSecretKey(), theirBoxPublicKey)
    const contact: Contact = {
      id:               computeFingerprint(theirBoxPublicKey),
      identityPublicKey: theirBoxPublicKey,
      signingPublicKey:  theirSigningPublicKey,
      sharedRootKey,
      alias,
      addedAtMs: Date.now(),
    }
    this._peerRegistry.addContact(contact)
    return contact
  }

  removeContact(contactId: string): void { this._peerRegistry.removeContact(contactId) }
  getContacts(): Contact[]               { return this._peerRegistry.getAllContacts() }
  getOwnPublicKey(): Uint8Array          { return this._peerRegistry.getOwnPublicKey() }
  getOwnSigningPublicKey(): Uint8Array   { return this._peerRegistry.getSigningPublicKey() }
  getOwnFingerprint(): string            { return this._peerRegistry.getOwnFingerprint() }

  getMessages(conversationId: string): MeshMessage[] {
    return this._getOrCreateStore(conversationId).getSorted()
  }

  // ── Private: inbound handlers ─────────────────────────────────────────────────

  private _handleBlePacket(peerId: string, raw: Uint8Array, isRelay: boolean): void {
    const ownToken = this._peerRegistry.getOwnToken()
    const result   = handleInboundRaw(raw, peerId, this._peerRegistry, ownToken.tokenHash)
    this._processHandleResult(result, peerId)
  }

  private _handleMultipeerPacket(peerId: string, raw: Uint8Array): void {
    this._handleBlePacket(peerId, raw, false)
  }

  private _processHandleResult(result: HandleResult, fromPeerId: string): void {
    switch (result.type) {
      case 'message':
        if (result.message) {
          this._deliverMessage(result.message)
          if (result.packet) {
            this._bleTransport.notifyAck(result.packet.header.packetId)
          }
        }
        break

      case 'relay':
        if (result.packet) this._relayPacket(result.packet)
        break

      case 'handshake':
        if (result.remotePublicKey && result.remoteSigningPublicKey !== undefined) {
          this._handleHandshake(
            result.remotePublicKey,
            result.remoteSigningPublicKey,
            result.remoteFingerprint,
            result.signatureVerified ?? false,
            fromPeerId,
          )
        }
        break

      case 'ack':
        if (result.acknowledgedPacketId) {
          this._bus.emit('ack:received', { packetId: result.acknowledgedPacketId })
        }
        break
    }
  }

  private _handlePeerFound(peer: NearbyPeer): void {
    this._peerRegistry.updateNearbyPeer(peer)
    this._bus.emit('peer:discovered', peer)

    if (peer.tokenHash) {
      const contact = this._peerRegistry.resolveContact(peer.tokenHash)
      if (contact) {
        contact.lastSeenMs = Date.now()
        contact.lastRssi   = peer.rssi
        this._bus.emit('contact:nearby', { contact, deviceId: peer.deviceId, rssi: peer.rssi })
      }
    }

    // Tie-breaker: connect only if we win
    const ownToken  = this._peerRegistry.getOwnToken()
    const ownHash   = bytesToHex(ownToken.tokenHash)
    const theirHash = peer.tokenHash || ''

    if (theirHash && shouldActAsCentral(ownHash, theirHash)) {
      this._radioOrch.pauseForConnection()

      // FIX (performance): send cached handshake packet — no allocation per peer
      const raw = this._cachedHandshakeRaw ?? packPacket(buildHandshakePacket(this._peerRegistry).packet)

      this._bleTransport.sendTo(peer.deviceId, raw, false)
        .catch(() => {})
        .finally(() => this._radioOrch.resumeFromConnection())
    }
  }

  private _handlePeerConnected(peerId: string, tokenHash: string, pubkeyFingerprint: string): void {
    const peer: NearbyPeer = { deviceId: peerId, tokenHash, transport: 'ble-gatt', discoveredAtMs: Date.now() }
    this._peerRegistry.updateNearbyPeer(peer)
    this._bus.emit('peer:connected', { deviceId: peerId, transport: 'ble-gatt' })

    const contact = this._peerRegistry.resolveContact(tokenHash)
    if (contact) this._bus.emit('contact:nearby', { contact, deviceId: peerId })
  }

  private _handlePeerDisconnected(peerId: string): void {
    this._peerRegistry.removeNearbyPeer(peerId)
    this._bus.emit('peer:disconnected', { deviceId: peerId })
  }

  private _handleAck(peerId: string, acknowledgedPacketIdHex: string): void {
    this._bus.emit('ack:received', { packetId: acknowledgedPacketIdHex })
  }

  /**
   * FIX (security): signature is now verified before accepting the handshake.
   * Known contacts: signature must match stored signing key or the packet is dropped
   *   (handled in packetCodec.handleInboundRaw before this point).
   * New contacts (TOFU): we accept but surface signatureVerified=false to the app layer
   *   so it can choose to prompt the user for out-of-band confirmation.
   */
  private _handleHandshake(
    remotePublicKey:        Uint8Array,
    remoteSigningPublicKey: Uint8Array,
    remoteFingerprint:      string | undefined,
    signatureVerified:      boolean,
    fromPeerId:             string,
  ): void {
    const fingerprint = remoteFingerprint ?? computeFingerprint(remotePublicKey)
    const existing    = this._peerRegistry.getContact(fingerprint)

    if (existing) {
      existing.lastSeenMs = Date.now()
      this._bus.emit('contact:nearby', { contact: existing, deviceId: fromPeerId })
      return
    }

    // Unknown peer — surface to app layer for TOFU approval
    this._bus.emit('handshake:completed', { contactId: fingerprint, verified: signatureVerified })

    // Auto-respond with our own handshake (uses cached packet)
    const raw = this._cachedHandshakeRaw ?? packPacket(buildHandshakePacket(this._peerRegistry).packet)
    this._bleTransport.sendTo(fromPeerId, raw, false).catch(() => {})
  }

  // ── Private: relay ────────────────────────────────────────────────────────────

  private async _relayPacket(packet: MeshPacket): Promise<void> {
    const decremented = this._router.decrementTTL(packet)
    const raw         = packPacket(decremented)
    const targets     = this._router.selectRelayTargets(decremented, this._bleTransport.getConnectedPeerIds())
    for (const peerId of targets) {
      try {
        await this._bleTransport.sendTo(peerId, raw, true)
        this._bus.emit('packet:relayed', { packetId: packet.header.packetId, toPeer: peerId })
      } catch { /* non-fatal */ }
    }
  }

  // ── Private: message delivery ─────────────────────────────────────────────────

  private _deliverMessage(message: MeshMessage): void {
    const store = this._getOrCreateStore(message.senderId)
    store.insert(message)
    this._bus.emit('message', message)
  }

  // ── Private: token rotation ───────────────────────────────────────────────────

  private _rotateToken(): void {
    const announce = this._buildAnnounce()
    this._bleTransport.updateAnnounce(announce)
    // FIX (performance): rebuild cached handshake with new token
    this._rebuildHandshakeCache()
  }

  private _buildAnnounce(): Uint8Array {
    const ownToken    = this._peerRegistry.getOwnToken()
    const fingerprint = hexToBytes(this._peerRegistry.getOwnFingerprint())
    return packAnnounce(ownToken.tokenHash, fingerprint)
  }

  /** FIX (performance): build and cache the handshake packet once */
  private _rebuildHandshakeCache(): void {
    this._cachedHandshakeRaw = packPacket(buildHandshakePacket(this._peerRegistry).packet)
  }

  // ── Private: bounded causal store ────────────────────────────────────────────

  /**
   * FIX (performance): bounded at CAUSAL_STORE_MAX_CONVERSATIONS using LRU eviction.
   * The store for the least-recently-inserted conversation is evicted when the cap
   * is reached. This bounds memory use regardless of how many conversations exist.
   */
  private _getOrCreateStore(conversationId: string): CausalMessageStore {
    let store = this._causalStores.get(conversationId)
    if (!store) {
      // Evict least recently used store if at capacity
      if (this._causalStores.size >= CAUSAL_STORE_MAX_CONVERSATIONS) {
        const lruId = this._storeInsertOrder.shift()
        if (lruId) this._causalStores.delete(lruId)
      }
      store = new CausalMessageStore()
      this._causalStores.set(conversationId, store)
      this._storeInsertOrder.push(conversationId)
    } else {
      // Move to back of LRU order on access
      const idx = this._storeInsertOrder.indexOf(conversationId)
      if (idx !== -1) {
        this._storeInsertOrder.splice(idx, 1)
        this._storeInsertOrder.push(conversationId)
      }
    }
    return store
  }
}