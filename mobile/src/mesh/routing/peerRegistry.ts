/**
 * @file peerRegistry.ts
 * Contact store, nearby peer tracking, and token resolution.
 *
 * CHANGES v2:
 *   - FIX (security): ownTokenForWindow now receives identitySecretKey instead of
 *     publicKey, preventing precomputation of the token schedule by an observer.
 *   - FIX (performance): token resolution cache is now LRU-bounded at
 *     TOKEN_CACHE_MAX_SIZE to prevent unbounded memory growth.
 *   - Contact now stores signingPublicKey for HANDSHAKE signature verification.
 */

import { TOKEN_CACHE_MAX_SIZE } from '../core/constants'
import {
  computeFingerprint,
  currentToken,
  ownTokenForWindow,
  tokenHashMatchesContact,
  tokenWindowIndex,
} from '../core/crypto'
import { Contact, KeyPair, NearbyPeer, RotatingToken } from '../core/types'

export class PeerRegistry {
  private _contacts   = new Map<string, Contact>()
  private _nearby     = new Map<string, NearbyPeer>()

  // FIX (performance): bounded LRU token cache
  private _tokenCache = new Map<string, { contact: Contact; windowIndex: number }>()

  private readonly _identityKeyPair: KeyPair

  constructor(identityKeyPair: KeyPair) {
    this._identityKeyPair = identityKeyPair
  }

  // ── Contacts ─────────────────────────────────────────────────────────────────

  addContact(contact: Contact): void {
    this._contacts.set(contact.id, contact)
    this._invalidateTokenCache(contact.id)
  }

  removeContact(id: string): void {
    this._contacts.delete(id)
    this._invalidateTokenCache(id)
  }

  getContact(id: string): Contact | undefined {
    return this._contacts.get(id)
  }

  getAllContacts(): Contact[] {
    return Array.from(this._contacts.values())
  }

  /**
   * Resolve an observed token hash to a known contact (±1 window tolerance).
   *
   * FIX (performance): checks the bounded LRU cache first; only falls back to
   * iterating all contacts on a cache miss. The cache is invalidated on contact
   * add/remove and pruned to TOKEN_CACHE_MAX_SIZE using LRU eviction.
   */
  resolveContact(observedTokenHash: string, nowMs = Date.now()): Contact | null {
    const currentWindow = tokenWindowIndex(nowMs)

    // Fast path: cache hit for the current window
    const cached = this._tokenCache.get(observedTokenHash)
    if (cached && cached.windowIndex === currentWindow) return cached.contact

    // Slow path: iterate contacts
    for (const contact of this._contacts.values()) {
      if (tokenHashMatchesContact(observedTokenHash, contact, nowMs)) {
        this._cacheSet(observedTokenHash, { contact, windowIndex: currentWindow })
        return contact
      }
    }
    return null
  }

  resolveByFingerprint(fingerprint: string): Contact | undefined {
    return this._contacts.get(fingerprint) ??
      Array.from(this._contacts.values()).find(c =>
        computeFingerprint(c.identityPublicKey) === fingerprint
      )
  }

  // ── Nearby peers ─────────────────────────────────────────────────────────────

  updateNearbyPeer(peer: NearbyPeer): void {
    this._nearby.set(peer.deviceId, peer)
  }

  removeNearbyPeer(deviceId: string): void {
    this._nearby.delete(deviceId)
  }

  getNearbyPeers(): NearbyPeer[] {
    return Array.from(this._nearby.values())
  }

  resolveNearbyContact(deviceId: string): Contact | null {
    const peer = this._nearby.get(deviceId)
    if (!peer?.tokenHash) return null
    return this.resolveContact(peer.tokenHash)
  }

  isNearbyPeerKnownContact(deviceId: string): boolean {
    return this.resolveNearbyContact(deviceId) !== null
  }

  // ── Own token ────────────────────────────────────────────────────────────────

  /**
   * FIX (security): passes identitySecretKey (not publicKey) so the self-token
   * schedule cannot be precomputed by anyone who has seen the public key.
   */
  getOwnToken(nowMs = Date.now()): RotatingToken {
    return ownTokenForWindow(this._identityKeyPair.secretKey, tokenWindowIndex(nowMs))
  }

  getTokenForContact(contactId: string, nowMs = Date.now()): RotatingToken | null {
    const contact = this._contacts.get(contactId)
    if (!contact) return null
    return currentToken(contact, nowMs)
  }

  getOwnFingerprint(): string {
    return computeFingerprint(this._identityKeyPair.publicKey)
  }

  getOwnPublicKey(): Uint8Array    { return this._identityKeyPair.publicKey }
  getOwnSecretKey(): Uint8Array    { return this._identityKeyPair.secretKey }
  getSigningPublicKey(): Uint8Array { return this._identityKeyPair.signingPublicKey }
  getSigningSecretKey(): Uint8Array { return this._identityKeyPair.signingSecretKey }

  // ── Private: bounded LRU cache ────────────────────────────────────────────────

  private _cacheSet(key: string, value: { contact: Contact; windowIndex: number }): void {
    // LRU eviction: delete the oldest entry when at capacity
    if (this._tokenCache.size >= TOKEN_CACHE_MAX_SIZE) {
      const firstKey = this._tokenCache.keys().next().value
      if (firstKey !== undefined) this._tokenCache.delete(firstKey)
    }
    this._tokenCache.set(key, value)
  }

  private _invalidateTokenCache(contactId: string): void {
    for (const [hash, entry] of this._tokenCache) {
      if (entry.contact.id === contactId) this._tokenCache.delete(hash)
    }
  }
}