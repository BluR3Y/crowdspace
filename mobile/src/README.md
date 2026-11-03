# Anon Mesh

A decentralised BLE P2P messaging system for React Native, built on `munim-bluetooth`.
No server, no accounts, no internet required.

---

## Table of Contents

1. [Project Structure](#project-structure)
2. [Dependencies](#dependencies)
3. [Quick Start](#quick-start)
4. [Mesh Core](#mesh-core)
   - [Protocol Overview](#protocol-overview)
   - [Wire Format](#wire-format)
   - [Design Choices](#design-choices)
   - [Core API Reference](#core-api-reference)
5. [Feature Layer](#feature-layer)
   - [Direct Messaging](#direct-messaging)
   - [Group Chat](#group-chat)
   - [Device Locating](#device-locating)
   - [File Sharing](#file-sharing)
6. [Security Model](#security-model)
7. [Performance & Battery](#performance--battery)
8. [Known Limitations](#known-limitations)
9. [Changelog](#changelog)

---

## Project Structure

```
src/
├── mesh/                          Mesh core — transport, routing, encryption
│   ├── core/
│   │   ├── types.ts               All shared TypeScript interfaces and enums
│   │   ├── constants.ts           Single source of truth for all tunable values
│   │   ├── encoding.ts            Compact binary pack/unpack (no JSON on wire)
│   │   ├── crypto.ts              X25519 E2EE, Ed25519 signing, token rotation
│   │   └── eventBus.ts            Typed internal event emitter
│   ├── transport/
│   │   ├── bleGattSession.ts      Per-peer GATT session: connect, MTU, chunked write
│   │   ├── bleTransport.ts        Session pool + munim-bluetooth event wiring
│   │   └── multipeerTransport.ts  Apple Multipeer adapter (iOS-to-iOS fast path)
│   ├── radio/
│   │   └── radioOrchestrator.ts   Adaptive Central/Peripheral time-slicing state machine
│   ├── routing/
│   │   ├── peerRegistry.ts        Contact store, nearby peer tracking, token cache
│   │   └── router.ts              Epidemic routing + spray-and-wait + seen-packet LRU
│   ├── messaging/
│   │   └── packetCodec.ts         PacketBuilder, PacketHandler, CausalMessageStore
│   ├── MeshEngine.ts              Top-level orchestrator and public API
│   ├── useMesh.ts                 React hook wrapping MeshEngine lifecycle
│   └── index.ts                   Public barrel export
│
└── features/                      Feature layer — sits above the mesh core
    ├── types.ts                   Feature-level types (threads, groups, transfers…)
    ├── encoding.ts                Binary codecs for every feature message payload
    ├── FeatureLayer.ts            Single message dispatcher — routes by ContentType
    ├── useFeatures.ts             React hooks for all features
    ├── index.ts                   Public barrel export
    ├── messaging/
    │   └── DirectMessenger.ts     1-to-1 threads, delivery/read receipts, reactions
    ├── groups/
    │   └── GroupManager.ts        Group CRUD, LWW-set CRDT membership, group send
    ├── locating/
    │   └── DeviceLocator.ts       EMA RSSI smoothing, distance estimation, search mode
    └── files/
        └── FileTransferManager.ts Chunked transfer, SHA-256 verify, retransmit
```

**24 TypeScript files · ~5,300 lines**

---

## Dependencies

```bash
# Required — install alongside munim-bluetooth
npm install tweetnacl tweetnacl-util @noble/hashes

# Required — polyfill crypto.getRandomValues for React Native
npx expo install react-native-get-random-values
```

`react-native-get-random-values` **must be the very first import** in your app entry point:

```typescript
// App.tsx / app/_layout.tsx / index.ts — first line, before everything else
import 'react-native-get-random-values'
```

Requires a native build — will **not** work in Expo Go:

```bash
npx expo run:ios    # or run:android
```

---

## Quick Start

```typescript
import 'react-native-get-random-values'

import { generateIdentityKeyPair } from './src/mesh'
import { useMeshFeatures, useDMThread, useGroups, useProximity, useFileTransfer } from './src/features'

// Generate once at first launch and persist securely (e.g. react-native-keychain).
// The KeyPair includes both X25519 encryption keys and Ed25519 signing keys,
// all derived from a single random seed.
const KEY_PAIR = generateIdentityKeyPair()

// ── Root component ───────────────────────────────────────────────────────────
function App() {
  const { features, engineReady, engineError } = useMeshFeatures(KEY_PAIR)
  // Pass `features` to child screens via React Context
}

// ── Add a contact (QR code flow) ─────────────────────────────────────────────
// Both the X25519 box key and Ed25519 signing key must be in the QR payload.
engine.addContactFromPublicKey(theirBoxPublicKey, theirSigningPublicKey, 'Alice')

// ── Send a direct message ─────────────────────────────────────────────────────
function ChatScreen({ contactId }) {
  const { messages, send, react, markRead } = useDMThread(features, contactId)
  return <Button onPress={() => send('Hello via mesh!')} />
}

// ── Group chat ────────────────────────────────────────────────────────────────
function GroupsScreen() {
  const { groups, createGroup } = useGroups(features)
  return <Button onPress={() => createGroup('Road trip', ['alice_fp', 'bob_fp'])} />
}

// ── Device locating ───────────────────────────────────────────────────────────
function FindScreen({ contactId }) {
  const { contacts, startSearch } = useProximity(features)
  useEffect(() => startSearch(contactId), [contactId])
  // contacts[n].level: 'immediate' | 'near' | 'far' | 'distant'
}

// ── File sharing ──────────────────────────────────────────────────────────────
function ShareScreen({ contactId }) {
  const { offerFile, pendingOffers, acceptOffer } = useFileTransfer(features)
  const share = async (bytes: Uint8Array) =>
    offerFile(contactId, bytes, 'photo.jpg', 'image/jpeg')
}
```

---

## Mesh Core

### Protocol Overview

```
┌─ BEACON (no payload) ──────────────────────────────────────────────────────┐
│  Advertising our rotating token hash so contacts can recognise us.         │
└────────────────────────────────────────────────────────────────────────────┘

┌─ HANDSHAKE (144 bytes, signed) ────────────────────────────────────────────┐
│  Exchange X25519 + Ed25519 public keys. Ed25519 signature over the body    │
│  prevents impersonation. First contact is TOFU; subsequent connections     │
│  are signature-verified against the stored signing public key.             │
└────────────────────────────────────────────────────────────────────────────┘

┌─ DATA (encrypted) ─────────────────────────────────────────────────────────┐
│  Outer: 36-byte plaintext routing header (readable by all relay hops).     │
│  Inner: XSalsa20-Poly1305 ciphertext (readable only by the recipient).     │
│  TTL starts at 7; epidemic relay hops decrement until 0.                   │
└────────────────────────────────────────────────────────────────────────────┘

┌─ RELAY (opaque) ───────────────────────────────────────────────────────────┐
│  Relay hops forward packets without decrypting the payload.                │
│  Spray-and-wait limits copies: spray N=4, then wait for direct delivery.   │
└────────────────────────────────────────────────────────────────────────────┘

┌─ ACK (12 bytes) ───────────────────────────────────────────────────────────┐
│  Delivery acknowledgement pushed via CHAR_ACK notify characteristic.       │
└────────────────────────────────────────────────────────────────────────────┘
```

### Wire Format

#### GATT characteristics

| UUID suffix | Name          | Properties            | Description                                         |
|-------------|---------------|-----------------------|-----------------------------------------------------|
| `…0001`     | CHAR_ANNOUNCE | read, notify          | 16 bytes: `tokenHash[8] + pubkeyFingerprint[8]`     |
| `…0002`     | CHAR_INBOX    | write                 | Chunked MeshPacket destined for this device         |
| `…0003`     | CHAR_RELAY    | write w/o response    | Chunked MeshPacket for epidemic relay               |
| `…0004`     | CHAR_ACK      | notify                | 12-byte packetId of last delivered message          |

CHAR_INBOX uses **confirmed GATT writes** (`write`) for every chunk — the link layer retransmits silently on failure, eliminating silent chunk loss. CHAR_RELAY uses `writeWithoutResponse` to prioritise relay throughput.

#### Routing header (36 bytes, always plaintext)

```
[0]      version         uint8  — 0x02 (protocol version)
[1–12]   packetId        12 B   — random, globally unique per packet
[13–20]  targetTokenHash  8 B   — SHA-256(recipient's rotating token)[0:8]
[21–28]  senderTokenHash  8 B   — SHA-256(sender's rotating token)[0:8]
[29]     ttl             uint8  — remaining relay hops (0 = do not forward)
[30]     hopCount        uint8  — hops taken so far
[31]     type            uint8  — PacketType enum
[32–35]  timestampSec    uint32 — Unix seconds (used for replay detection)
```

#### Handshake payload (144 bytes)

```
[0–31]   identityPublicKey   X25519  (32 B)
[32–63]  signingPublicKey    Ed25519 (32 B)
[64–71]  tokenHash                    (8 B)
[72–79]  pubkeyFingerprint            (8 B)
[80–143] Ed25519 signature over [0–79] (64 B)
```

#### Packet size budget

| Structure              | Size        |
|------------------------|-------------|
| Routing header         | 36 bytes    |
| Chunk header           | 3 bytes     |
| NaCl nonce             | 24 bytes    |
| NaCl Poly1305 MAC      | 16 bytes    |
| **Protocol overhead**  | **79 bytes**|
| ANNOUNCE payload       | 16 bytes    |
| HANDSHAKE payload      | 144 bytes   |
| Max content per packet | 8,192 bytes |
| Usable bytes per BLE write (241 B chunk − overhead) | 241 bytes |

### Design Choices

#### 1. Multi-Hop Security & Payload Decoupling ✅

Every packet has a 36-byte **plaintext routing header** (readable by any relay) and an **XSalsa20-Poly1305 encrypted payload** readable only by the intended recipient. Relay hops see target and sender token hashes but never the message content.

Key exchange requires no central server:
- **QR code** (recommended): scan the other device's QR, which encodes both their X25519 box key and Ed25519 signing key. Call `engine.addContactFromPublicKey(boxKey, signingKey, alias)`.
- **First-contact GATT HANDSHAKE**: devices auto-exchange signed public keys over CHAR_INBOX. The app receives `handshake:completed` and can prompt the user to approve the new contact (TOFU model). Subsequent handshakes from the same fingerprint are signature-verified.

#### 2. Ephemeral Advertisement Rotation ✅ (iOS caveat)

Token rotation uses `HMAC-SHA256(sharedRootKey, "anon-mesh:token:v1|{windowIndex}")` truncated to 8 bytes. Windows are 15 minutes. The ±1 window tolerance handles clock drift across devices.

**Security fix applied (v2)**: the self-advertisement token (used in CHAR_ANNOUNCE for passive recognition) is now derived from the **identity secret key**, not the public key. Previously, anyone who obtained the public key (e.g. from a QR scan) could precompute the token rotation schedule and track the device passively. The v2 scheme uses `HKDF(secretKey, info="anon-mesh:self-token:v2")` as the root — only the device itself can generate the schedule.

**Android**: the 8-byte token hash goes in `manufacturerData`. Scanning centrals can identify known contacts before connecting.

**iOS**: CoreBluetooth's public peripheral API only permits advertising `serviceUUIDs` and `localName` — no arbitrary payload bytes. The token hash is only readable from CHAR_ANNOUNCE after a GATT connection. This is a hard platform constraint with no workaround via munim-bluetooth.

#### 3. Central/Peripheral Dual-Role Orchestration ✅

`RadioOrchestrator` runs an adaptive time-sliced radio loop:

```
┌─ ADVERTISING ───────────────────┐   ┌─ ADVERTISING ──── 5 000 ms ──────┐
│  Dense mode:  800 ms            │   │                                   │
│  Sparse mode: 5 000 ms          │   │  Sparse mode (no peers seen       │
└──────────── → ─────────────────-┘   │  in last 3 minutes)               │
                                       └──────────── → ────────────────────┘
┌─ SCANNING ──────────────────────┐   ┌─ SCANNING ──── 300 ms ────────────┐
│  Dense mode:  1 200 ms          │   │  Sparse mode: much less power     │
│  Sparse mode: 300 ms            │   │                                   │
└──────────── → ─────────────────-┘   └──────────── → ────────────────────┘
```

Density is recalculated at every phase boundary: **dense** if ≥2 peers were seen in the last 3 minutes, **sparse** otherwise. The switch happens automatically with no configuration required.

**Tie-breaker** for simultaneous discovery: `crypto.shouldActAsCentral()` compares the two devices' token hashes lexicographically. The device with the **higher** hash initiates the connection; the other waits as Peripheral. Both devices compute the same answer, eliminating the simultaneous-connect race condition.

#### 4. Binary Serialisation & MTU Budgeting ✅

No JSON anywhere on the wire. Every structure is packed into a flat `Uint8Array`. Field widths are fixed and documented in `constants.ts`.

MTU negotiation: Android calls `requestMTU(247)` immediately after connection; iOS negotiates internally. Usable chunk payload = `247 − 3 (ATT header) − 3 (chunk header) = 241 bytes`. The chunking layer in `encoding.ts` splits any packet and reassembles on the receiver, transparently handling fragmentation.

CHAR_INBOX uses confirmed GATT `write` for every chunk (link-layer retransmission). CHAR_RELAY uses `writeWithoutResponse` for throughput. This was an important reliability fix over v1, which used `writeWithoutResponse` for all writes and silently dropped chunks.

#### 5. Distributed Consistency / Causal Ordering ✅

`CausalMessageStore` maintains a per-conversation DAG. Each message encodes its causal `parentIds` — the frontier of messages the sender had already seen when composing. `getSorted()` runs Kahn's topological sort with `timestampMs` as a stable tiebreaker for concurrent branches, mirroring Git's merge-commit ordering.

When two partitioned devices reconnect, their message DAGs merge correctly regardless of wall-clock differences. The sorted result is **memoised**: it is recomputed only when `insert()` is called, not on every UI render (O(n) per cache miss vs O(n²) per render in v1).

### Core API Reference

#### `generateIdentityKeyPair(): KeyPair`

Generates a fresh identity key set. Contains:
- `publicKey` / `secretKey` — X25519 box keys (encryption)
- `signingPublicKey` / `signingSecretKey` — Ed25519 keys (HANDSHAKE authentication), derived deterministically from the box secret key via HKDF

**Persist the entire `KeyPair` securely** (e.g. `react-native-keychain`). The signing keys do not need separate storage — they are re-derived on demand.

#### `MeshEngine`

```typescript
const engine = new MeshEngine(keyPair, options?)
await engine.init()   // checks permissions + BT availability
engine.start()        // starts BLE advertising, scanning, token rotation
engine.stop()

// Contacts — both keys required for full HANDSHAKE verification
engine.addContactFromPublicKey(
  theirBoxPublicKey:     Uint8Array,  // X25519, from their QR code
  theirSigningPublicKey: Uint8Array,  // Ed25519, from their QR code
  alias?: string,
): Contact

engine.removeContact(contactId: string): void
engine.getContacts(): Contact[]

// Identity
engine.getOwnPublicKey(): Uint8Array          // X25519 — include in QR code
engine.getOwnSigningPublicKey(): Uint8Array   // Ed25519 — include in QR code
engine.getOwnFingerprint(): string            // stable 8-byte hex ID

// Messaging (low-level — prefer DirectMessenger from the feature layer)
engine.sendMessage(recipientId, contentType, content, conversationId?): Promise<string>
engine.getMessages(conversationId): MeshMessage[]   // causally sorted

// Events
engine.on('message', (msg: MeshMessage) => void): () => void
engine.on('peer:discovered', (peer: NearbyPeer) => void): () => void
engine.on('peer:connected', ({ deviceId, transport }) => void): () => void
engine.on('peer:disconnected', ({ deviceId }) => void): () => void
engine.on('contact:nearby', ({ contact, deviceId, rssi? }) => void): () => void
engine.on('ack:received', ({ packetId }) => void): () => void
engine.on('handshake:completed', ({ contactId, verified }) => void): () => void
engine.on('radio:phase', ({ phase, networkDensity }) => void): () => void
engine.on('error', ({ code, message }) => void): () => void
```

#### `useMesh(keyPair, options?)`

React hook that manages the `MeshEngine` lifecycle. Returns `{ engine, status, nearbyPeers, nearbyContacts, getMessages }`. For most use cases, prefer `useMeshFeatures` from the feature layer instead.

#### `MeshEngineOptions`

| Option | Default | Description |
|---|---|---|
| `defaultTTL` | `7` | Max relay hops for outbound DATA packets |
| `sprayFactor` | `4` | Spray-and-wait: copies to spray before waiting |
| `tokenRotationIntervalMs` | `900_000` | 15 minutes |
| `advertisingPhaseMs` | `800` | Dense-mode advertising phase |
| `scanningPhaseMs` | `1200` | Dense-mode scanning phase |
| `enableBackground` | `false` | Start a background BLE session |
| `enableMultipeer` | `true` on iOS | Use Apple Multipeer for iOS-to-iOS |

---

## Feature Layer

`FeatureLayer` wraps a `MeshEngine` and dispatches inbound `MeshMessage` events to feature-specific handlers based on `ContentType` and (for BINARY payloads) the first byte. All four features share one subscriber, so the engine emits each message exactly once.

```typescript
const features = new FeatureLayer(engine)
features.start()

// or use the React hook (recommended):
const { features, engineReady } = useMeshFeatures(keyPair, options?)
```

### Content type routing

| `ContentType` | Feature handler |
|---|---|
| `TEXT` | `DirectMessenger.handleText` |
| `REACTION` | `DirectMessenger.handleReaction` + `GroupManager.handleGroupReaction` |
| `READ_RECEIPT` | `DirectMessenger.handleReadReceipt` |
| `GROUP_INVITE` | `GroupManager.handleInvite` |
| `GROUP_MESSAGE` | `GroupManager.handleGroupMessage` |
| `LOCATION_HINT` | `DeviceLocator.handleLocationBeacon` |
| `BINARY` (subtype `0x10–0x16`) | `FileTransferManager` |
| `BINARY` (subtype `0x30`) | `GroupManager.handleSync` |

### Direct Messaging

`DirectMessenger` maintains a `Map<contactId, DMThread>` of causally-ordered `DMMessage` lists.

```typescript
// React hook
const { messages, send, react, markRead } = useDMThread(features, contactId)
const { threads, totalUnread }             = useDirectMessages(features)

// Direct API (without hook)
await features.dm.send(contactId, 'Hello!')
await features.dm.sendReaction(contactId, messageId, '👍')
features.dm.markRead(contactId)
features.dm.getThread(contactId): DMThread
features.dm.getAllThreads(): DMThread[]
features.dm.events.on('message:new', (msg: DMMessage) => void)
features.dm.events.on('thread:updated', (thread: DMThread) => void)
features.dm.events.on('message:status', ({ messageId, status }) => void)
features.dm.events.on('receipt:read', ({ threadId, messageId, readBy }) => void)
```

**Message status lifecycle**: `sending` → `sent` (packetId returned) → `delivered` (ACK received) → `read` (READ_RECEIPT received).

Delivery receipts are sent automatically on receipt. Read receipts are sent on `markRead()`. Both are sent as encrypted mesh packets — no metadata is visible to relay hops.

### Group Chat

Groups use a **Last-Write-Wins element-set (LWW-set) CRDT** for membership. Each member entry carries `addedAt` and `removedAt` timestamps. On merge: for each member, the operation with the higher timestamp wins. This tolerates network partitions — when two devices reconnect, their membership views converge deterministically.

Group messages are sent as **individual encrypted packets to each active member**, preserving end-to-end encryption without requiring a group key. The mesh epidemic routing handles delivery to members not currently reachable.

```typescript
// React hooks
const { groups, createGroup, addMember, leaveGroup } = useGroups(features)
const { messages, sendMessage, react, markRead }      = useGroupThread(features, groupId)

// Direct API
const group = await features.groups.createGroup('Road trip', ['alice_fp', 'bob_fp'])
await features.groups.sendMessage(groupId, 'Hello everyone!')
await features.groups.addMember(groupId, 'carol_fp')
await features.groups.removeMember(groupId, 'bob_fp')
await features.groups.leaveGroup(groupId)
features.groups.events.on('group:invite', ({ state, invitedBy }) => void)
features.groups.events.on('group:updated', (state: GroupState) => void)
features.groups.events.on('message:new', (msg: GroupMessage) => void)
```

`GROUP_SYNC` messages are sent automatically when: a member connects, a member is added or removed, or an invite is sent. The CRDT merge is idempotent, so duplicate syncs are harmless.

### Device Locating

`DeviceLocator` converts raw BLE RSSI readings into proximity estimates using two signal processing steps:

**1. EMA smoothing** (α = 0.3): `rssi_smoothed = 0.3 × rawRSSI + 0.7 × prevSmoothed`

Smoothing suppresses the high-variance noise in BLE RSSI (typically ±10 dBm) without introducing excessive lag on genuine proximity changes.

**2. Log-distance path loss** → metres: `d = 10^((txPower − rssi) / (10 × n))`

Where `txPower = −59 dBm` (calibrated at 1 metre) and `n = 2.5` (indoor environment). Distance estimates are coarse — treat them as proximity hints, not surveyed measurements.

**Proximity levels**:

| Level | Estimated distance |
|---|---|
| `immediate` | < 0.5 m |
| `near` | 0.5 – 3 m |
| `far` | 3 – 10 m |
| `distant` | > 10 m |
| `unknown` | No reading |

```typescript
const { contacts, startSearch, getNearest } = useProximity(features)

// Active search mode: sends LOCATION_HINT beacons every 2 s to the target
const stopSearch = startSearch(contactId)
// contacts is updated reactively as RSSI readings arrive
// contacts[n].level, contacts[n].distanceM, contacts[n].rssiSmoothed

// Cleanup
stopSearch()
```

Contacts are evicted from the proximity map after 30 seconds with no new sighting. Update events are only emitted when the smoothed RSSI changes by more than 2 dBm, preventing unnecessary re-renders on stable connections.

### File Sharing

`FileTransferManager` implements a 3-way handshake protocol over the mesh, with SHA-256 integrity verification and per-chunk retransmission support.

**Transfer protocol**:
```
Sender    ──FILE_OFFER──►   Receiver   metadata + SHA-256 hash
Sender    ◄─FILE_ACCEPT─    Receiver   (or FILE_REJECT to abort)
Sender    ──FILE_CHUNK──►   Receiver   repeated; 8,175 bytes of data/chunk
Sender    ◄─FILE_CHUNK_REQ─ Receiver   optional: request missing chunk retransmit
Sender    ◄─FILE_COMPLETE─  Receiver   hash verified; transfer complete
```

Either party can send `FILE_CANCEL` at any point to abort.

```typescript
const { transfers, pendingOffers, offerFile, acceptOffer, rejectOffer, cancel } =
  useFileTransfer(features)

// Send a file (caller provides Uint8Array — use expo-file-system to read)
const transferId = await offerFile(contactId, imageBytes, 'photo.jpg', 'image/jpeg')

// Receive (triggered by 'offer:received' event)
features.files.events.on('offer:received', async (offer: FileOffer) => {
  await acceptOffer(offer.transferId)   // or rejectOffer(...)
})

// Monitor progress
features.files.events.on('transfer:progress', (state: FileTransferState) => {
  console.log(`${state.progressPct}% — ${state.status}`)
})

features.files.events.on('transfer:complete', (state: FileTransferState) => {
  const data = state.assembledData   // Uint8Array — write to filesystem
})
```

**Chunk size**: 8,175 bytes of file data per mesh packet. For a 1 MB file that is 129 chunks. At ~50 ms between chunks the transfer takes roughly 6–10 seconds over a good BLE connection.

**Recommended maximum**: 5 MB (`MAX_TRANSFER_BYTES`). Larger files transfer successfully but user-perceived latency becomes significant. For large media, consider exchanging a download link or using Wi-Fi Direct instead.

---

## Security Model

### What is protected

- **Message content** is encrypted with NaCl `box` (X25519 ephemeral DH + XSalsa20-Poly1305). Relay hops see only encrypted bytes and routing metadata.
- **Sender and recipient identity** is hidden behind 8-byte rotating token hashes. A passive observer cannot link packets to real identities without knowing a contact's shared root key.
- **HANDSHAKE packets** are Ed25519-signed. A device in BLE range cannot impersonate a known contact — the signature must match the stored signing public key.
- **Replay attacks** are mitigated by rejecting packets with `timestampSec` older than 10 minutes (`REPLAY_WINDOW_SEC`).
- **Token precomputation** is prevented (v2): the self-advertisement token is derived from the identity secret key, not the public key. Possessing the public key (e.g. from a QR scan) yields no information about the token schedule.

### Trust model

- **First contact is TOFU** (Trust On First Use). The `handshake:completed` event fires with `verified: false` for new contacts. Apps should prompt the user to confirm the fingerprint out of band.
- **Known contacts**: all subsequent HANDSHAKE packets are signature-verified against the stored Ed25519 key. A mismatch is logged and the packet is dropped.
- **No forward secrecy** in the current implementation. If the long-term identity secret key is extracted from the device, historical messages are retroactively decryptable. Implementing the Signal Double Ratchet would provide forward secrecy; the architecture supports it as a future upgrade.

### QR code contents

A QR code should encode both public keys for full verification. Suggested compact binary format:
```
[version: 1 byte = 0x01]
[boxPublicKey: 32 bytes]
[signingPublicKey: 32 bytes]
[fingerprint: 8 bytes]          ← human-verifiable fingerprint
[displayName: UTF-8, variable]
```
Total: 74 bytes minimum. Comfortably within QR code capacity at any error-correction level.

---

## Performance & Battery

### Memory bounds

All caches are explicitly bounded. None grow indefinitely:

| Structure | Cap | Eviction policy |
|---|---|---|
| Seen-packet cache | 4,096 entries | LRU + 24 h TTL |
| Token resolution cache | 512 entries | LRU |
| Spray-and-wait map | evicted after 24 h | TTL |
| Causal message stores | 50 conversations | LRU by last insert |

### Radio power consumption

| Scenario | Advertising phase | Scanning phase | Approximate duty cycle |
|---|---|---|---|
| Dense (≥2 peers in 3 min) | 800 ms | 1,200 ms | 60% scan |
| Sparse (no recent peers) | 5,000 ms | 300 ms | 6% scan |

The adaptive scanner measures peer sightings over a 3-minute rolling window. The transition from dense to sparse or back happens automatically at the next phase boundary with no configuration. In a typical usage pattern (quiet most of the day, active for brief periods) the radio spends most of its time in sparse mode.

### Connection management

Known contacts stay connected for **60 seconds** of idle time before the GATT session closes. Unknown peers (relay-only) close after **10 seconds**. This eliminates the repeated 1–3 second reconnect overhead that occurs when users send several messages with short pauses between them.

One global `setInterval` in `BleTransport` runs stale stream eviction across all active sessions every 30 seconds, replacing the previous per-session timer that created N concurrent intervals.

### Decryption

Inbound DATA packets first attempt to resolve the sender from `senderTokenHash` in O(1) via the bounded token cache. Only if that fails (token at a rotation boundary, or clock drift beyond ±1 window) does the code fall back to trying every known contact. At 50 contacts, the O(n) fallback costs roughly 50 × ~2 ms = ~100 ms — worst-case and transient.

---

## Known Limitations

**iOS advertisement payload**: CoreBluetooth's public API does not allow advertising arbitrary bytes. The rotating token hash cannot appear in the advertisement on iOS — it is only readable from CHAR_ANNOUNCE after a GATT connection. This means iOS-to-iOS passive contact recognition (without connecting) is not possible via BLE. Apple Multipeer Connectivity provides a parallel iOS-to-iOS channel that partially mitigates this.

**No forward secrecy**: long-term identity keys are used directly for encryption. Compromise of the secret key decrypts all historical messages. The Signal Double Ratchet protocol would solve this and is architecturally compatible — it requires storing per-conversation ratchet state in `Contact`.

**Group message scale**: group messages are sent as N separate packets for N members. For groups larger than ~20 members this produces significant traffic per send. A shared group key would allow a single broadcast packet, at the cost of more complex key management.

**File transfer throughput**: effective BLE GATT throughput is roughly 5–15 KB/s depending on the devices and environment. A 5 MB file takes 5–15 minutes. File sharing over BLE is practical for small files (photos up to ~1 MB, documents) but unsuitable for video.

**Clock synchronisation**: replay protection requires device clocks to agree within ±10 minutes. Devices with significantly wrong clocks (e.g. just reset, or in unusual time zones without NTP) may experience packet rejection. The 10-minute window is intentionally generous to handle typical mobile clock drift.

---

## Changelog

### v2 (current)

**Security**
- `generateIdentityKeyPair` now returns Ed25519 signing keys alongside X25519 box keys, derived via HKDF from a single random seed. No additional secret to persist.
- HANDSHAKE packets are Ed25519-signed (80-byte body, 64-byte detached signature). Known-contact handshakes are verified; mismatches are dropped. New contacts trigger TOFU with `signatureVerified` flag exposed to the app layer.
- `ownTokenForWindow` now uses the identity **secret** key as the root. Previously used the public key, which allowed any observer who obtained the public key to precompute the full token schedule.
- `addContactFromPublicKey` now requires both the X25519 box key and the Ed25519 signing public key.
- Replay protection: packets with `timestampSec` outside the ±10-minute window are dropped in `classifyInbound`.
- Protocol version bumped from `0x01` → `0x02` (breaking; incompatible with v1 HANDSHAKE format).

**Reliability**
- CHAR_INBOX writes now use confirmed GATT `write` for every chunk. Previously used `writeWithoutResponse`, which silently dropped chunks under radio congestion.
- GATT idle close is now contact-aware: 60 s for known contacts, 10 s for unknown peers. Previously a uniform 8 s that caused expensive reconnects during normal conversation.
- Spray map entries are evicted after 24 hours (TTL), preventing unbounded memory growth.

**Performance**
- `CausalMessageStore.getSorted()` caches its result and only recomputes on `insert()`. Previously O(n²) per render cycle.
- Inbound DATA decryption is O(1) for known senders via token hash lookup; O(n) fallback only at rotation boundaries.
- Token resolution cache is LRU-bounded at 512 entries.
- Causal message stores are LRU-evicted above 50 conversations.
- Outbound handshake packet is built once at start and on each token rotation, not per-peer-discovery.
- Single global stale-stream eviction timer in `BleTransport`, replacing N per-session timers.

**Battery**
- Adaptive scan intervals: dense mode (800/1,200 ms) when peers are nearby; sparse mode (5,000/300 ms) when no peers have been seen in 3 minutes. Transition is automatic.

**Features (new)**
- `FeatureLayer`: top-level dispatcher wiring all feature modules to the mesh engine.
- `DirectMessenger`: 1-to-1 threads, message status lifecycle, delivery/read receipts, reactions.
- `GroupManager`: group CRUD, LWW-set CRDT membership, group message multicast, CRDT sync on connect.
- `DeviceLocator`: EMA-smoothed RSSI, log-distance path loss, proximity levels, active search mode.
- `FileTransferManager`: 3-way handshake, SHA-256 verification, per-chunk retransmit, progress events.
- `useFeatures.ts`: React hooks for all features (`useMeshFeatures`, `useDMThread`, `useGroups`, `useGroupThread`, `useProximity`, `useFileTransfer`).

### v1 (initial)

- Core mesh engine: epidemic routing, spray-and-wait, causal DAG ordering.
- BLE GATT transport with chunking, MTU negotiation, session pool.
- Apple Multipeer adapter for iOS-to-iOS.
- Rotating token advertisement scheme.
- `useMesh` React hook.