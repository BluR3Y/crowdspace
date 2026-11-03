/**
 * @file features/FeatureLayer.ts
 * Top-level coordinator that wires the MeshEngine to all feature modules.
 *
 * FeatureLayer subscribes to MeshEngine events, inspects the ContentType and
 * (for BINARY payloads) the first-byte subtype, then dispatches to the correct
 * feature handler. Feature modules never interact with MeshEngine directly —
 * all communication flows through FeatureLayer.
 *
 * Usage:
 *   const engine = new MeshEngine(keyPair)
 *   await engine.init()
 *   engine.start()
 *
 *   const features = new FeatureLayer(engine)
 *   features.start()
 *
 *   features.dm.send('alice_fp', 'Hello!')
 *   features.groups.createGroup('Trip', ['bob_fp', 'carol_fp'])
 *   features.locator.startSearch('alice_fp')
 *   features.files.offerFile('bob_fp', imageBytes, 'photo.jpg', 'image/jpeg')
 */

import { MeshEngine, MeshMessage, ContentType } from '../mesh/index'
import { Contact, NearbyPeer } from '../mesh/core/types'
import { DirectMessenger } from './messaging/DirectMessenger'
import { GroupManager }    from './groups/GroupManager'
import { DeviceLocator }   from './locating/DeviceLocator'
import { FileTransferManager } from './files/FileTransferManager'
import { BinaryMsgType }   from './types'
import { peekBinarySubType } from './encoding'

export class FeatureLayer {
  readonly dm:      DirectMessenger
  readonly groups:  GroupManager
  readonly locator: DeviceLocator
  readonly files:   FileTransferManager

  private readonly _engine:   MeshEngine
  private readonly _subs:     (() => void)[] = []

  constructor(engine: MeshEngine) {
    this._engine = engine
    this.dm      = new DirectMessenger(engine)
    this.groups  = new GroupManager(engine)
    this.locator = new DeviceLocator(engine)
    this.files   = new FileTransferManager(engine)
  }

  start(): void {
    this.locator.start()
    this._attachEngineEvents()
  }

  stop(): void {
    this.locator.stop()
    for (const unsub of this._subs) unsub()
    this._subs.length = 0
  }

  // ── Private: event routing ────────────────────────────────────────────────────

  private _attachEngineEvents(): void {
    this._subs.push(
      this._engine.on('message', (msg) => this._routeMessage(msg)),

      this._engine.on('ack:received', ({ packetId }) => {
        this.dm.handleAck(packetId)
      }),

      this._engine.on('contact:nearby', ({ contact, deviceId, rssi }) => {
        this.locator.handleNearby({ contact, rssi })
      }),

      this._engine.on('peer:discovered', (peer) => {
        this.locator.handleDiscovered(peer)
      }),
    )
  }

  /**
   * Central dispatcher: inspect ContentType, then subtype for BINARY payloads,
   * and forward to exactly one feature handler.
   */
  private _routeMessage(msg: MeshMessage): void {
    switch (msg.contentType) {
      // ── Direct messaging ─────────────────────────────────────────────────────
      case ContentType.TEXT:
        this.dm.handleText(msg)
        break

      case ContentType.REACTION:
        // Reactions are shared across DM and group; try both
        this.dm.handleReaction(msg)
        this.groups.handleGroupReaction(msg)
        break

      case ContentType.READ_RECEIPT:
        this.dm.handleReadReceipt(msg)
        break

      // ── Group chat ───────────────────────────────────────────────────────────
      case ContentType.GROUP_INVITE:
        this.groups.handleInvite(msg)
        break

      case ContentType.GROUP_MESSAGE:
        this.groups.handleGroupMessage(msg)
        break

      // ── Device locating ──────────────────────────────────────────────────────
      case ContentType.LOCATION_HINT:
        this.locator.handleLocationBeacon(msg)
        break

      // ── Binary / file transfer + group sync ──────────────────────────────────
      case ContentType.BINARY: {
        const subType = peekBinarySubType(msg.content)
        if (subType === null) break

        switch (subType) {
          case BinaryMsgType.FILE_OFFER:     this.files.handleFileOffer(msg);    break
          case BinaryMsgType.FILE_ACCEPT:    this.files.handleFileAccept(msg);   break
          case BinaryMsgType.FILE_REJECT:    this.files.handleFileReject(msg);   break
          case BinaryMsgType.FILE_CHUNK:     this.files.handleFileChunk(msg);    break
          case BinaryMsgType.FILE_CHUNK_REQ: this.files.handleChunkRequest(msg); break
          case BinaryMsgType.FILE_COMPLETE:  this.files.handleFileComplete(msg); break
          case BinaryMsgType.FILE_CANCEL:    this.files.handleFileCancel(msg);   break
          case BinaryMsgType.GROUP_SYNC:     this.groups.handleSync(msg);        break
          default:
            console.warn('[FeatureLayer] Unknown BINARY subtype:', subType)
        }
        break
      }

      default:
        // ContentType.CUSTOM — reserved for future feature types
        break
    }
  }
}