/**
 * @file crypto.ts
 * All cryptographic primitives for the Anon Mesh core.
 *
 * CHANGES v2:
 *   - generateIdentityKeyPair: now returns Ed25519 signing keys alongside X25519 box keys
 *   - ownTokenForWindow: FIX — uses identitySecretKey (not publicKey) to prevent
 *     precomputation of token schedule by anyone who has seen the public key
 *   - deriveSigningKeyPair: new — derives Ed25519 pair from box secret key via HKDF
 *   - signHandshakeBody / verifyHandshakeSignature: new — Ed25519 sign/verify for HANDSHAKE
 *   - isPacketFresh: new — replay protection; rejects packets older than REPLAY_WINDOW_SEC
 */

import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import 'react-native-get-random-values';
import nacl from 'tweetnacl';

import {
  KDF_LABEL_FINGERPRINT,
  KDF_LABEL_SELF_TOKEN,
  KDF_LABEL_SESSION_KEY,
  KDF_LABEL_SIGNING,
  KDF_LABEL_TOKEN,
  REPLAY_WINDOW_SEC,
  TOKEN_ROTATION_INTERVAL_MS,
  TOKEN_WINDOW_TOLERANCE,
} from './constants';
import { bytesToHex, hexToBytes } from './encoding';
import { Contact, KeyPair, RotatingToken } from './types';

const enc = new TextEncoder()

// ─── Key generation ──────────────────────────────────────────────────────────

/**
 * Generate a complete identity key material set.
 *
 * FIX (security): now returns both an X25519 box key pair (for encryption)
 * AND an Ed25519 signing key pair (for HANDSHAKE authentication), derived
 * deterministically from a single random seed so only one value needs persisting.
 */
export function generateIdentityKeyPair(): KeyPair {
  const boxKP     = nacl.box.keyPair()
  const signingKP = deriveSigningKeyPair(boxKP.secretKey)
  return {
    publicKey:        boxKP.publicKey,
    secretKey:        boxKP.secretKey,
    signingPublicKey: signingKP.publicKey,
    signingSecretKey: signingKP.secretKey,
  }
}

/** Generate a random 12-byte packet ID (hex string) */
export function generatePacketId(): string {
  return bytesToHex(nacl.randomBytes(12))
}

// ─── Signing key derivation ──────────────────────────────────────────────────

/**
 * Derive a deterministic Ed25519 signing key pair from the X25519 box secret key.
 *
 * Using HKDF ensures the derived signing key is cryptographically independent
 * of the box key. Storing only the box secret key is enough to reconstruct
 * the full identity (no additional secret to persist or back up).
 */
export function deriveSigningKeyPair(
  boxSecretKey: Uint8Array,
): { publicKey: Uint8Array; secretKey: Uint8Array } {
  const seed = hkdf(sha256, boxSecretKey, new Uint8Array(0), enc.encode(KDF_LABEL_SIGNING), 32)
  return nacl.sign.keyPair.fromSeed(seed)
}

// ─── Fingerprinting ──────────────────────────────────────────────────────────

/** Stable 8-byte hex identity fingerprint derived from the box public key */
export function computeFingerprint(identityPublicKey: Uint8Array): string {
  const derived = hkdf(sha256, identityPublicKey, new Uint8Array(0), enc.encode(KDF_LABEL_FINGERPRINT), 8)
  return bytesToHex(derived)
}

/** First 8 bytes of SHA-256(data) as a Uint8Array */
export function hashToFingerprint(data: Uint8Array): Uint8Array {
  return sha256(data).slice(0, 8)
}

// ─── Shared secret derivation ─────────────────────────────────────────────────

/** Derive the 32-byte shared root key for a contact via X25519 DH + HKDF */
export function deriveSharedRootKey(mySecretKey: Uint8Array, theirPublicKey: Uint8Array): Uint8Array {
  const rawShared = nacl.scalarMult(mySecretKey, theirPublicKey)
  return hkdf(sha256, rawShared, new Uint8Array(0), enc.encode(KDF_LABEL_SESSION_KEY), 32)
}

// ─── Rotating token ───────────────────────────────────────────────────────────

export function tokenWindowIndex(nowMs: number): number {
  return Math.floor(nowMs / TOKEN_ROTATION_INTERVAL_MS)
}

/** Derive the 8-byte rotating token for a contact at a specific window index */
export function deriveRotatingToken(sharedRootKey: Uint8Array, windowIndex: number): Uint8Array {
  const info = enc.encode(`${KDF_LABEL_TOKEN}|${windowIndex}`)
  return hmac(sha256, sharedRootKey, info).slice(0, 8)
}

/** Build a full RotatingToken object for a contact at the current time */
export function currentToken(contact: { sharedRootKey: Uint8Array }, nowMs = Date.now()): RotatingToken {
  const windowIndex = tokenWindowIndex(nowMs)
  const token       = deriveRotatingToken(contact.sharedRootKey, windowIndex)
  const tokenHash   = hashToFingerprint(token)
  return {
    token,
    tokenHash,
    windowIndex,
    validFromMs: windowIndex * TOKEN_ROTATION_INTERVAL_MS,
    expiresAtMs: (windowIndex + 1) * TOKEN_ROTATION_INTERVAL_MS,
  }
}

/** Check whether an observed token hash matches any valid window for a contact (±tolerance) */
export function tokenHashMatchesContact(
  observedHash: Uint8Array | string,
  contact:       Pick<Contact, 'sharedRootKey'>,
  nowMs = Date.now(),
): boolean {
  const observed   = typeof observedHash === 'string' ? hexToBytes(observedHash) : observedHash
  const baseWindow = tokenWindowIndex(nowMs)
  for (let delta = -TOKEN_WINDOW_TOLERANCE; delta <= TOKEN_WINDOW_TOLERANCE; delta++) {
    const token     = deriveRotatingToken(contact.sharedRootKey, baseWindow + delta)
    const tokenHash = hashToFingerprint(token)
    if (constantTimeEqual(observed.slice(0, 8), tokenHash)) return true
  }
  return false
}

/**
 * Derive our own rotating advertisement token for the current window.
 *
 * FIX (security): previously used `identityPublicKey` as the root, meaning
 * anyone who obtained our public key (e.g. from a QR code or observed HANDSHAKE)
 * could precompute all past and future advertisement tokens, completely defeating
 * the anti-tracking rotation scheme.
 *
 * Now uses `identitySecretKey`, which is never transmitted. Only the device
 * itself can generate the token schedule.
 */
export function ownTokenForWindow(
  identitySecretKey: Uint8Array,   // FIX: was identityPublicKey
  windowIndex:       number,
): RotatingToken {
  // Derive a device-private self-token root from the secret key.
  // KDF_LABEL_SELF_TOKEN uses 'v2' to distinguish from the broken v1 scheme.
  const selfRoot  = hkdf(sha256, identitySecretKey, new Uint8Array(0), enc.encode(KDF_LABEL_SELF_TOKEN), 32)
  const token     = deriveRotatingToken(selfRoot, windowIndex)
  const tokenHash = hashToFingerprint(token)
  return {
    token,
    tokenHash,
    windowIndex,
    validFromMs: windowIndex * TOKEN_ROTATION_INTERVAL_MS,
    expiresAtMs: (windowIndex + 1) * TOKEN_ROTATION_INTERVAL_MS,
  }
}

// ─── HANDSHAKE signing ────────────────────────────────────────────────────────

/**
 * Sign a HANDSHAKE body (bytes 0-79 of the payload) with the Ed25519 signing key.
 *
 * FIX (security): HANDSHAKE packets were previously unsigned, allowing any device
 * in BLE range to forge a HANDSHAKE claiming to be any public key. The Ed25519
 * signature binds the body (including both public keys) to the sender's signing
 * secret key, which only the legitimate device possesses.
 *
 * @returns 64-byte detached Ed25519 signature
 */
export function signHandshakeBody(body: Uint8Array, signingSecretKey: Uint8Array): Uint8Array {
  return nacl.sign.detached(body, signingSecretKey)
}

/**
 * Verify a HANDSHAKE body signature.
 * Returns true only if the signature is valid for the given body and signing public key.
 */
export function verifyHandshakeSignature(
  body:              Uint8Array,
  signature:         Uint8Array,
  signingPublicKey:  Uint8Array,
): boolean {
  try {
    return nacl.sign.detached.verify(body, signature, signingPublicKey)
  } catch {
    return false
  }
}

// ─── Replay protection ────────────────────────────────────────────────────────

/**
 * Determine whether a packet is fresh enough to process.
 *
 * FIX (security): the seen-cache TTL is 24 hours, which means a captured
 * packet could be replayed 24+ hours later and re-delivered as a fresh message.
 * This check rejects anything with a timestampSec more than REPLAY_WINDOW_SEC
 * seconds in the past (or more than 60 seconds in the future, for clock skew).
 *
 * Limitation: requires loose clock synchronization between devices (within
 * ±REPLAY_WINDOW_SEC seconds). The 10-minute window is generous enough to
 * tolerate typical mobile clock drift.
 */
export function isPacketFresh(timestampSec: number, nowMs = Date.now()): boolean {
  const nowSec  = Math.floor(nowMs / 1_000)
  const ageSec  = nowSec - timestampSec
  return ageSec >= -60 && ageSec <= REPLAY_WINDOW_SEC
}

// ─── Encryption / decryption ──────────────────────────────────────────────────

/**
 * Encrypt an inner plaintext buffer for a specific recipient.
 * Wire layout: [nonce: 24 bytes][nacl.box ciphertext: variable]
 */
export function encryptPayload(
  plaintext:          Uint8Array,
  recipientPublicKey: Uint8Array,
  senderSecretKey:    Uint8Array,
): Uint8Array {
  const nonce      = nacl.randomBytes(24)
  const ciphertext = nacl.box(plaintext, nonce, recipientPublicKey, senderSecretKey)
  if (!ciphertext) throw new Error('nacl.box encryption failed')
  const out = new Uint8Array(24 + ciphertext.length)
  out.set(nonce,      0)
  out.set(ciphertext, 24)
  return out
}

/** Decrypt a payload produced by encryptPayload. Returns null on failure. */
export function decryptPayload(
  payload:            Uint8Array,
  senderPublicKey:    Uint8Array,
  recipientSecretKey: Uint8Array,
): Uint8Array | null {
  if (payload.length < 24) return null
  const nonce      = payload.slice(0, 24)
  const ciphertext = payload.slice(24)
  return nacl.box.open(ciphertext, nonce, senderPublicKey, recipientSecretKey)
}

// ─── Tie-breaker ─────────────────────────────────────────────────────────────

/** True if this device should act as Central (initiate the connection) */
export function shouldActAsCentral(
  ourTokenHash:   Uint8Array | string,
  theirTokenHash: Uint8Array | string,
): boolean {
  const ours   = typeof ourTokenHash   === 'string' ? ourTokenHash   : bytesToHex(ourTokenHash)
  const theirs = typeof theirTokenHash === 'string' ? theirTokenHash : bytesToHex(theirTokenHash)
  return ours > theirs
}

// ─── ACK ─────────────────────────────────────────────────────────────────────

export function buildAckPayload(acknowledgedPacketId: string): Uint8Array {
  const bytes = new Uint8Array(12)
  bytes.set(hexToBytes(acknowledgedPacketId).slice(0, 12))
  return bytes
}

export function parseAckPayload(payload: Uint8Array): string {
  if (payload.length < 12) throw new RangeError('ACK payload too short')
  return bytesToHex(payload.slice(0, 12))
}

// ─── Internal ────────────────────────────────────────────────────────────────

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}