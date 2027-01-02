# Design a Chat System

!!! abstract "The problem in one minute"
    Design a messaging service like WhatsApp or Messenger: one-to-one and group chat for 500 million
    daily users, on multiple devices each, with delivery and read receipts, presence, push
    notifications for offline users, media, and end-to-end encryption. The system is built around
    long-lived connections: a fleet of gateways holds hundreds of millions of WebSockets, and a session
    registry knows which gateway each device is on. Messages are ordered per conversation by a
    sequence number assigned at a single owner, stored in a wide-column store partitioned by
    conversation and time bucket, and synced to each device with a cursor. The deep problems are
    ordering, exactly-once *display* over at-least-once delivery, multi-device sync, presence fan-out,
    and what end-to-end encryption takes away from the server.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
|---|---|---|
| Scale? | 500M DAU; peak ~150M concurrently connected devices | Gateway fleet size |
| Conversation types? | 1:1 and groups up to 1,000 members; no giant public channels in v1 | Fan-out strategy |
| Message volume? | ~40 messages sent per DAU per day | Throughput and storage |
| Devices? | Phone plus up to 4 companion devices (desktop, web, tablet) | Multi-device sync |
| History? | Stored on the server indefinitely (encrypted); new devices can sync recent history | Storage design |
| Receipts? | Sent, delivered, read; group receipts per member | Receipt traffic |
| Presence? | Online and last seen, for contacts | Presence fan-out |
| Media? | Images, video, voice notes, files up to 2 GB | Blob pipeline |
| Encryption? | End-to-end encrypted by default | Server sees ciphertext only |
| Latency? | Under 500 ms end-to-end for online recipients in the same region | Direct routing through gateways |

## 2. Requirements

**Functional**

- Send and receive 1:1 and group messages; messages appear in the same order for all participants.
- Offline recipients receive messages when they reconnect and get a push notification.
- Multi-device: every device of a user receives every message and sees the same history.
- Delivery and read receipts; typing indicators; presence.
- Media messages; message edit and delete-for-everyone within a time limit.

**Non-functional**

- Low latency: p99 under 500 ms sender-to-recipient when both are online in one region.
- Durability: an acknowledged message is never lost.
- No duplicates displayed, no reordering within a conversation.
- Availability 99.99% for messaging; presence and typing can degrade first.
- Privacy: the server cannot read content (E2EE).

**Out of scope**

- Voice and video calls (WebRTC media path), stories, payments, bots.

## 3. Back-of-the-envelope estimates

**Messages.**

$$
5 \times 10^8 \text{ DAU} \times 40 = 2 \times 10^{10} \text{ messages/day} \Rightarrow \frac{2 \times 10^{10}}{10^5} = 200{,}000/\text{s average}, \approx 600{,}000/\text{s peak}
$$

**Deliveries.** Each message goes to every device of every recipient. With most traffic 1:1, some
groups (average group message reaching ~10 members), and ~1.5 devices per user, assume ~5 deliveries per
message: ~1M deliveries/s average, ~3M/s at peak. Receipts roughly double the small-packet traffic
(delivered and read flow back).

**Storage.** A message row is ~100 bytes of ciphertext payload (text) plus ~150 bytes of metadata and
overhead:

$$
2 \times 10^{10} \times 250 \text{ B} = 5 \times 10^{12} \text{ B} = 5 \text{ TB/day} \approx 1.8 \text{ PB/year}
$$

Times 3 for replication: ~5.5 PB/year. This counts one archived copy per message, encrypted once under a
history key (section 7.6). The per-device envelopes for live delivery are extra but short-lived: ~5 per
message is ~25 TB/day written, and each is deleted once its device acknowledges it. Media is far larger and lives in object storage: if 5% of
messages carry ~200 KB of media, that is \( 10^9 \times 200 \text{ KB} = 200 \text{ TB/day} \).
Retention policy for media is a major cost decision.

**Connections.** 150M concurrent connections. Memory per idle WebSocket (kernel socket buffers, TLS
state, user-space session) is on the order of tens of KB; at ~50 KB, 200K connections take ~10 GB of
RAM, so a well-tuned gateway server can hold a few hundred thousand connections:

$$
\frac{1.5 \times 10^8}{2 \times 10^5 \text{ per server}} = 750 \text{ gateway servers}
$$

Plan ~1,000 to survive the loss of a zone and allow draining for deploys.

**Heartbeats.** If every device sent an application heartbeat every 30 s to a central presence service:
\( 1.5 \times 10^8 / 30 = 5 \text{M/s} \). Far too many to centralize, which is why heartbeats terminate
at the gateway (section 7.5).

## 4. API design

Two interfaces: a persistent bidirectional connection for real-time traffic, and HTTPS for everything
else.

**WebSocket frames** (binary protobuf in practice; JSON here for readability):

```json
// client -> server: send
{ "type": "send", "client_msg_id": "c7f1e2...", "conversation_id": "cv_91",
  "ciphertexts": [ { "device": "u_42:d1", "body": "base64..." },
                   { "device": "u_42:d2", "body": "base64..." } ],
  "media": null, "sent_at_client": 1767173700123 }

// server -> client: ack (the message is durably stored)
{ "type": "ack", "client_msg_id": "c7f1e2...", "message_id": "7281937465012345856", "seq": 1842 }

// server -> client: deliver
{ "type": "msg", "conversation_id": "cv_91", "seq": 1842, "message_id": "...",
  "sender": "u_7:d1", "body": "base64...", "server_ts": 1767173700201 }

// client -> server: receipts are watermarks
{ "type": "receipt", "conversation_id": "cv_91", "kind": "read", "up_to_seq": 1842 }
```

**HTTPS:**

```http
GET  /v1/sync?cursor=u_42:d2:88123          -> conversation updates since cursor (reconnect, new device)
GET  /v1/conversations/cv_91/messages?before_seq=1800&limit=50   -> history page
POST /v1/media/uploads                      -> pre-signed upload URL for an encrypted blob
GET  /v1/keys/u_42                          -> prekey bundles for each of u_42's devices
PUT  /v1/keys/me                            -> upload signed prekey, one-time prekeys, ML-KEM prekeys
POST /v1/conversations                      { "type": "group", "members": [...] }
```

`client_msg_id` is the idempotency key: if the connection drops before the ack and the client resends,
the server recognizes the duplicate and returns the original ack.

## 5. Data model

| Entity | Key | Contents | Store |
|---|---|---|---|
| `message` | partition `(conversation_id, bucket)`, clustering `seq` desc | message_id, sender device, ciphertext or per-device envelope refs, type, server_ts, edit/delete flags | Wide-column (Cassandra or ScyllaDB class) |
| `conversation` | `conversation_id` | type, members (or member list ref), created_at, last_seq, settings | KV, strongly consistent per row |
| `membership` | `(conversation_id, user_id)` and `(user_id, conversation_id)` | role, joined_at, read watermark, delivered watermark, muted | Wide-column, both directions |
| `user_inbox` | partition `user_id`, clustering `last_activity` desc | conversation_id, last message preview (encrypted), unread count | Wide-column; drives the chat list |
| `user_update_log` | partition `user_id`, clustering `update_seq` | "conversation X has new seq Y", membership changes | Wide-column with TTL; drives multi-device sync |
| `device` | `(user_id, device_id)` | identity key, push token, last_seen, linked_at | KV |
| `prekeys` | `(user_id, device_id)` | signed prekey, pool of one-time prekeys | KV with atomic pop |
| `session` | `(user_id, device_id)` | gateway_id, connection_id, connected_at | In-memory KV with TTL (session registry) |

**Why a wide-column store partitioned by conversation and time bucket.** The dominant query is "the latest
N messages of conversation C" and "messages of C before seq S". Partitioning by conversation keeps those
reads on one partition, sorted by seq. Partitioning by conversation *alone* makes busy conversations grow
without bound; adding a time bucket caps partition size. Discord described exactly this in
[How Discord Stores Billions of Messages](https://discord.com/blog/how-discord-stores-billions-of-messages):
a primary key of `((channel_id, bucket), message_id)` with buckets of about 10 days, sized to keep
partitions under ~100 MB, and Snowflake message IDs as the clustering key. Their follow-up,
[How Discord Stores Trillions of Messages](https://discord.com/blog/how-discord-stores-trillions-of-messages),
covers moving to ScyllaDB and adding data services that coalesce concurrent reads of the same hot
partition. See [NoSQL databases](../building-blocks/databases-nosql.md) and the
[Discord](../real-world/discord.md) page.

Bucket choice: a fixed time window per conversation (for example, 10 days) means a quiet conversation's
history spans many nearly empty buckets; readers walking backwards must skip empty buckets, so track
which buckets are non-empty in the conversation row.

## 6. High-level design

```mermaid
flowchart LR
    DEV["Devices"] -->|"WebSocket over TLS"| LB["L4 load balancer"]
    LB --> GW["Connection gateways<br/>hold sockets, heartbeats"]
    GW <--> REG[("Session registry<br/>user and device to gateway")]
    GW --> CHAT["Chat service<br/>owns conversations by hash"]
    CHAT --> MSG[("Message store<br/>conversation plus bucket")]
    CHAT --> META[("Conversations, members, inbox")]
    CHAT --> UPD[("Per-user update log")]
    CHAT -->|"route to recipient gateways"| GW
    CHAT --> PQ[["Push queue"]]
    PQ --> PUSH["Push service"]
    PUSH --> APNS["APNs and FCM"]
    GW --> PRES["Presence service<br/>status changes only"]
    DEV -->|"HTTPS"| API["API service<br/>sync, history, keys, media"]
    API --> MSG
    API --> KEYS[("Prekey store")]
    API --> OBJ[("Object storage<br/>encrypted media, CDN")]
```

**Connection gateways** terminate WebSockets and are deliberately thin: authenticate the device, register
`(user, device) -> gateway` in the session registry, forward frames to the chat service, and push frames
to devices. Keeping them thin means a gateway deploy only moves connections, never logic. See
[networking](../foundations/networking.md) for WebSocket and TLS details.

**Chat service** instances own conversations: `hash(conversation_id)` determines the owner (consistent
hashing with a membership service, or partitions with leases). The owner assigns sequence numbers,
writes messages, updates inbox and update logs, and routes deliveries.

**Session registry**: a sharded in-memory store mapping each connected device to its gateway, with TTLs
refreshed by the gateway. Lookups happen once per delivery, so it must be fast (sub-millisecond) and
highly available; stale entries are tolerated because deliveries are acknowledged.

### Message flow: both users online

```mermaid
sequenceDiagram
    participant A as Alice phone
    participant GA as Gateway A
    participant CS as Chat service (owner of cv_91)
    participant DB as Message store
    participant R as Session registry
    participant GB as Gateway B
    participant B as Bob phone
    A->>GA: send(client_msg_id, cv_91, ciphertexts)
    GA->>CS: forward
    CS->>CS: dedup client_msg_id, assign seq 1842
    CS->>DB: write message (quorum)
    DB-->>CS: ok
    CS-->>GA: ack(seq 1842)
    GA-->>A: ack, show single check
    CS->>R: where are Bob's devices
    R-->>CS: d1 on gateway B
    CS->>GB: deliver(cv_91, seq 1842)
    GB->>B: msg frame
    B-->>GB: delivered up_to_seq 1842
    GB->>CS: delivered receipt
    CS->>CS: update Bob delivered watermark
    CS->>GA: receipt for Alice
    GA->>A: show double check
```

The ack to the sender happens **after** the durable write and **before** delivery. Delivery is a separate
at-least-once step; the client deduplicates by `(conversation_id, seq)`.

### Message flow: recipient offline

```mermaid
sequenceDiagram
    participant A as Alice phone
    participant CS as Chat service
    participant DB as Message store
    participant R as Session registry
    participant U as Update log
    participant P as Push service
    participant B as Bob phone
    A->>CS: send(cv_91)
    CS->>DB: write seq 1843
    CS-->>A: ack
    CS->>U: append to Bob's update log (cv_91 at 1843)
    CS->>R: lookup Bob
    R-->>CS: no live session
    CS->>P: push request (collapse per conversation)
    P->>B: notification via APNs or FCM (no plaintext)
    Note over B: Later, Bob opens the app
    B->>CS: connect and sync(cursor 88123)
    CS->>U: updates after 88123
    U-->>CS: cv_91 now at 1843
    CS->>DB: messages of cv_91 after Bob's delivered watermark
    DB-->>CS: seq 1840 to 1843
    CS-->>B: batch of messages and new cursor
    B-->>CS: delivered up_to_seq 1843
```

### Message flow: multi-device

Each device has its own connection and sync cursor. When Alice sends from her phone, her laptop must also
show the message, and when Bob reads on his laptop, his phone's unread badge must clear.

- On send, the chat service delivers the message to all of the recipient's devices **and** to the
  sender's other devices (as a "sent from another device" message).
- Receipts and read watermarks are also synced to the user's own devices, so read state converges.
- A device that was offline syncs from its own cursor in the user update log, then fetches messages per
  conversation from its last known seq.
- With E2EE, the sender encrypts the message separately for each recipient device and each of the
  sender's own other devices (section 7.6), so "deliver to all devices" is literally a set of
  per-device envelopes.

## 7. Deep dives

### 7.1 Message IDs and ordering per conversation

Users need every participant to see the same order within a conversation. Global ordering across
conversations does not matter.

| Option | Ordering quality | Cost | Problems |
|---|---|---|---|
| Client timestamps | Poor | Free | Clocks are wrong; malicious clients |
| Server Snowflake IDs from any server | Good within skew | Free, no coordination | Two messages sent a few ms apart via different servers can invert (see [unique ID generator](unique-id-generator.md)) |
| Per-conversation sequence at a single owner | Exact, gap-detectable | Requires routing all writes of a conversation to its owner | Owner failover must not reuse sequence numbers |
| Consensus log per conversation | Exact | Expensive per conversation | Overkill for most chats |

**Decision:** each conversation has one owner (the chat service instance holding its lease). The owner
assigns `seq = last_seq + 1`, persists the message with that seq, and only then acks. Also attach a
Snowflake `message_id` as a globally unique key for references (replies, reactions).

Making the owner safe:

- **Leases with fencing.** Ownership is a lease from a coordination service with a monotonically
  increasing epoch. Writes carry the epoch; the store rejects writes with stale epochs (or the owner
  conditionally writes `last_seq` with compare-and-set). A paused old owner cannot write duplicate seqs.
  See [consensus](../distributed/consensus.md).
- **Recovery.** A new owner reads `last_seq` from the conversation row *and* the highest seq actually
  present in the newest message bucket, and resumes after the larger, before accepting writes. The old
  owner may have crashed between writing a message and updating `last_seq`; reusing that seq would, in a
  Cassandra-like store, silently overwrite the stored message (writes to the same primary key are
  upserts).
- **Gap detection.** A device that receives seq 1845 after 1842 knows it missed 1843–1844 and fetches
  them, which turns any lost delivery into a cheap repair.
- **Hot conversations.** A 1,000-member group in a busy moment funnels through one owner. One owner can
  handle thousands of messages per second for a conversation, far above human typing rates; the
  bottleneck is fan-out, not sequencing.

**Exactly-once display.** Network retries mean the server may receive the same send twice and devices may
receive the same delivery twice. The server deduplicates sends by `(sender_device, client_msg_id)`
(kept for a few days); devices deduplicate deliveries by `(conversation_id, seq)`. Together they give
exactly-once display over at-least-once transport.

### 7.2 Storage layout and the read path

- Write: one row per message in the message store, partitioned by `(conversation_id, bucket)`; update
  `last_seq` in the conversation row; append to each member's update log; update each member's inbox entry
  (last activity, unread count). For groups, the inbox and update-log writes are the fan-out cost.
- Opening a chat: read the latest page from the newest non-empty bucket; scroll back with
  `before_seq`.
- Chat list: read the user's inbox partition, newest first.
- Tombstones: deletes and edits generate tombstones in LSM stores. Avoid writing nulls (which also create
  tombstones in Cassandra-like stores), and prefer marking deleted messages over physically deleting rows
  on the hot path. Discord's post describes how heavy deletes in one channel produced severe read latency.
- Hot partitions: concurrent readers of the same busy conversation hit the same partition. Coalesce
  identical concurrent reads in a data-access layer and cache the latest page per active conversation.

### 7.3 Delivery and read receipts

Per-message receipts would multiply traffic: every message would generate a "delivered" and a "read"
event per recipient device. Instead, receipts are **watermarks**: "Bob has read conversation cv_91 up to
seq 1842". One receipt covers everything before it.

- Storage: `membership.read_seq` and `membership.delivered_seq` per `(conversation, user)`.
- 1:1: the sender's devices receive the watermark and render ticks for all messages up to it.
- Groups: per-member watermarks; the "read by" view for one message is computed on demand
  ("members whose read_seq is at least 1842"). Do not push every member's receipt to every other member in
  large groups; push only to the message sender, and batch (for example, every few seconds).
- Privacy settings may disable read receipts; the watermark is still stored for the user's own device
  sync but not sent to others.

### 7.4 Group fan-out and its limits

For a group with M members, each message produces one stored row and M fan-out actions (update log,
inbox, delivery to online devices, push to offline ones).

| Group size | Strategy |
|---|---|
| Small (under ~100) | Fan out on write to every member: update logs, inbox entries, deliveries |
| Medium (100 to 1,000, our cap) | Fan out on write, but batch inbox updates, collapse push notifications per conversation, and rate-limit typing and receipts |
| Huge channels (10K+; out of scope here) | Fan out on read: members pull when they open the channel; deliver live only to members currently viewing it; no per-member unread counts for everyone |

The cap on group size is a product decision with a system cost: a 1,000-member group at a busy moment (say
20 messages/s) generates 20,000 fan-out actions per second from a single conversation. Encryption adds
cost too (section 7.6). Huge broadcast-style channels belong to a different architecture, closer to the
[news feed](news-feed.md) than to chat.

### 7.5 Presence at scale

Presence ("online", "last seen 5 min ago") looks small and is one of the most expensive features if
designed naively.

**Where heartbeats live.** The gateway already holds the TCP connection; it detects dead connections with
WebSocket ping/pong or TCP keepalives every ~30 s. Heartbeats therefore terminate at the gateway and never
reach a central service. Only **state changes** (online, offline) are published, and a user with several
devices is online if any device is.

**Flapping.** Mobile connections drop and reconnect constantly (elevators, network switches). Debounce:
mark a user offline only after, say, 30–60 s without any connected device, otherwise presence churn
multiplies.

**Fan-out.** When a user's status changes, who needs to know? Naively, every online contact: with ~200
contacts and frequent changes, that is billions of events per day for a feature users glance at. Limit it:

- **Subscribe on view.** Clients subscribe to presence only for users currently visible on screen (the
  open conversation, the top of the chat list). Subscriptions expire when the screen changes.
- **No presence in large groups.** Show a count of members online at most, computed lazily.
- **Pull for "last seen".** Fetch it when the user opens a chat rather than pushing it.

The presence service stores `user_id -> {status, last_seen}` in a sharded in-memory store and keeps a
subscription index for push. When load spikes, presence is the first feature to degrade (stop pushing,
serve on pull only). See [failure modes and detection](../distributed/failure-modes.md) for the general
heartbeat and timeout trade-offs.

### 7.6 End-to-end encryption, at a high level

With E2EE, only the participants' devices hold the keys; the server stores and forwards ciphertext. The
widely used design is the Signal Protocol:

- **Key agreement (X3DH, now PQXDH).** Each device publishes an identity key, a signed prekey and a pool of one-time
  prekeys to the server. To start a session with a device that may be offline, the sender fetches its
  prekey bundle and derives a shared secret without a round trip to the recipient.
  See the [X3DH specification](https://signal.org/docs/specifications/x3dh/). Signal replaced X3DH in 2023
  with [PQXDH](https://signal.org/docs/specifications/pqxdh/), which adds a post-quantum key encapsulation.
- **Double Ratchet.** Every message advances a key chain; a Diffie-Hellman ratchet step occurs whenever the
  conversation direction changes. This gives forward secrecy (compromising today's keys does not reveal
  past messages) and recovery after compromise. See the
  [Double Ratchet specification](https://signal.org/docs/specifications/doubleratchet/).
- **Groups.** Encrypting each group message pairwise for every member device is expensive. The
  **sender keys** approach, described in the [WhatsApp security whitepaper](https://www.whatsapp.com/security/WhatsApp-Security-Whitepaper.pdf),
  has each sender distribute a symmetric sender key to every member device once (over the pairwise
  sessions); subsequent group messages are encrypted once with that sender key. Membership changes require
  distributing fresh sender keys: removing one member means every remaining sender must send a new key to
  every remaining device.
- **Groups, the standard way: MLS.** Messaging Layer Security
  ([RFC 9420](https://www.rfc-editor.org/rfc/rfc9420), 2023) keeps group keys in a tree, so adding, removing
  or refreshing a member costs about \( O(\log n) \) instead of \( O(n) \), and the group recovers from a
  compromised device. It needs the server to put membership commits in one order, which the
  per-conversation owner (section 7.1) already provides. It is the basis of encrypted RCS between iPhone and
  Android, [in beta since May 2026](https://blog.google/products-and-platforms/platforms/android/android-ios-end-to-end-encrypted-rcs-messaging/).
  For a new product, evaluate MLS before building sender keys.
- **Multi-device.** Each device is a separate cryptographic endpoint. A message to Bob (3 devices) from
  Alice (2 devices) is encrypted for Bob's 3 devices and Alice's 1 other device.
- **Post-quantum.** An attacker can record ciphertext today and decrypt it when a large quantum computer
  exists, so messengers are moving to hybrid schemes that combine classical and post-quantum keys. Apple's
  [PQ3](https://security.apple.com/blog/imessage-pq3/) (2024) and Signal's
  [Triple Ratchet](https://signal.org/blog/spqr/) (2025) also protect the ongoing ratchet; WhatsApp
  [began rolling out](https://engineering.fb.com/2026/12/21/security/accelerating-metas-migration-to-post-quantum-cryptography/) hybrid
  protection for 1:1 chats in December 2026. Design consequences: post-quantum keys are about a kilobyte
  instead of 32 bytes, so budget for larger prekey bundles, and version the protocol so clients can migrate.

!!! warning "Ratcheted ciphertext cannot be your history store"
    The Double Ratchet deletes each message key after use, so an envelope kept on the server cannot be
    decrypted a second time or by a device linked later. "Encrypted history on the server" therefore needs a
    second layer: after decrypting, or at send time, the client re-encrypts the message under a history key
    that only the user's devices hold, and uploads that copy. Meta's
    [Labyrinth protocol](https://engineering.fb.com/2026/05/11/security/labyrinth-1-1-end-to-end-encrypted-e2ee-backups-more-reliable/)
    for Messenger is a published example. The price is that whoever obtains the history key can read the
    archive, so forward secrecy covers transport, not the archive; rotate the key when a device is removed.

What E2EE does to the system design (this is what interviewers want to hear):

| Server capability | Effect of E2EE |
|---|---|
| Server-side search | Gone; search runs on the device over local history |
| Content moderation and spam filtering | Must rely on metadata, user reports and client-side signals |
| Push notification content | Push carries no plaintext; the app wakes, fetches and decrypts, or the payload is encrypted for the device |
| History on a new device | Server cannot decrypt to re-encrypt; history transfer happens device to device or via encrypted backups |
| Media | Encrypted on device with a random key; the blob in storage is ciphertext; the key travels inside the encrypted message |
| Key directory | The server distributes public keys, so it must be trustworthy or verifiable (safety numbers, key transparency) |
| Metadata | Who talks to whom and when is still visible to the server; minimize and protect it |

### 7.7 Media handling

1. The client encrypts the file with a fresh random key, uploads the ciphertext directly to object storage
   using a pre-signed URL (resumable, chunked for large files), and gets a media reference.
2. The message carries the reference, the decryption key, a hash of the ciphertext and a small encrypted
   thumbnail so the chat renders immediately.
3. Recipients download from a CDN edge close to them, verify the hash, decrypt.
4. Retention: media is the dominant storage cost. Expire undownloaded media after a period, keep it only
   until all recipient devices have fetched it, or rely on users' encrypted backups. Each choice has
   product consequences; decide explicitly.

Server-side transcoding and deduplication are not possible with E2EE because the server cannot see the
content; compression and resizing happen on the sending device. See
[object storage](../building-blocks/object-storage.md) and [CDN](../building-blocks/cdn.md).

### 7.8 Push notifications for offline users

- The chat service enqueues a push request when a recipient device has no live session. The push service
  (the same shape as the [notification system](notification-system.md), but simpler) sends via APNs and FCM.
- **Collapse** per conversation: ten messages while offline produce one updating notification, not ten.
- Mobile operating systems kill background connections, so "online" often means "app in foreground". For
  backgrounded apps, a high-priority push wakes the app to fetch and decrypt; budgets for such wake-ups are
  limited by the OS, another reason to collapse.
- Muted conversations skip push but still update the inbox and badge count.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks next |
|---|---|---|---|
| v1 | 100K DAU | Single region, a few gateways, one relational database, polling for offline sync | Database write load; connections per server |
| v2 | 10M DAU | Gateway fleet + session registry, chat service owning conversations, wide-column message store, push service | Presence traffic, group fan-out, gateway deploys causing reconnect storms |
| v3 | 500M DAU | Watermark receipts, subscribe-on-view presence, update logs for multi-device, E2EE with sender keys, media via CDN | Global latency; regulatory data residency |
| v4 | Global | Regional gateways and chat clusters; conversations homed to a region (often where the creator is); cross-region routing for multi-region conversations | Cross-region conversations add a long-haul hop; failover of a home region |

**Deploying gateways** without disrupting 150M connections: drain a server gradually (stop accepting new
connections, then close existing ones over minutes with a "reconnect" frame), and have clients reconnect
with randomized exponential backoff. A deploy that closes all connections at once creates a reconnect
storm that looks exactly like a DDoS, including on the TLS handshake capacity of the load balancers.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Gateway crash | Its ~200K devices disconnect | Connection count drop, registry TTL expiries | Clients reconnect with jittered backoff to other gateways; sync from cursors fills any gap |
| Session registry stale | Deliveries sent to a gateway where the device no longer is | Delivery NACKs | Gateway reports "not here"; fall back to push and update-log sync |
| Chat owner failover | Brief write unavailability for its conversations | Lease loss events | Fast lease takeover; fencing epochs prevent duplicate seqs; clients retry sends with the same client_msg_id |
| Message store partition slow (hot conversation) | Slow history loads | Per-partition latency | Request coalescing, latest-page cache, bucket sizing |
| Push provider degraded | Offline users not alerted | Provider error rate | Retries within TTL; messages still delivered on next app open |
| Reconnect storm after an outage | Load balancers and auth overwhelmed | Connection rate spike | Jittered client backoff, connection rate limits, admission control at gateways |
| Presence overload | Presence lag, CPU on presence service | Event queue lag | Degrade to pull-only presence; increase debounce |
| Prekey pool exhausted for a device | New sessions fall back to the signed prekey only (weaker property) | Prekey count per device | Clients replenish when low; server requests replenishment |
| Region outage | Conversations homed there unavailable | Region health | Re-home conversations to another region with last_seq recovery; clients reconnect elsewhere |

## 10. Trade-offs and alternatives

- **WebSocket vs long polling vs MQTT:** WebSockets are the default for web and mobile; long polling is a
  fallback for restrictive networks; MQTT is attractive on constrained mobile networks. The gateway can
  speak several protocols over the same backend.
- **Per-conversation sequencer vs global IDs:** a sequencer gives exact order and gap detection at the
  cost of single-owner routing and failover logic.
- **Fan-out on write vs read for groups:** write for small and medium groups (instant, simple clients);
  read for huge channels.
- **Store-and-forward vs persistent history:** deleting messages from the server once delivered (as
  early mobile messengers did) minimizes storage and exposure; persistent encrypted history enables
  multi-device sync and new-device restore at a large storage cost.
- **E2EE vs server-readable:** E2EE protects users and reduces your liability, at the cost of search,
  moderation, server-side features and operational simplicity. Collaboration products often choose
  server-readable for enterprise features; WhatsApp, Messenger, iMessage and Signal encrypt by default.
  The choice can also be reversed: Instagram [dropped](https://www.macrumors.com/2026/05/08/instagram-end-to-end-encryption/)
  its opt-in encrypted chats in May 2026, citing low use. An opt-in mode that few people find is the
  worst of both: you pay for two message paths and protect almost nobody.

!!! tip "Principal's lens"
    - **The connection layer is its own product.** Gateways, session registry, deploy draining and
      reconnect behavior determine reliability more than the message store does. Staff and test them as a
      platform; most large incidents in real-time systems are reconnect storms.
    - **Ordering is a per-conversation promise; do not over-deliver.** Global ordering would be expensive
      and nobody needs it. Being precise about the scope of a guarantee is a principal-level skill.
    - **Degrade by feature priority.** Under stress, shed typing indicators, then presence, then receipts,
      and protect message delivery at all costs. Build these switches before you need them.
    - **E2EE is an organizational commitment.** It changes abuse handling, support, legal process, backup
      design and analytics. Decide it early; retrofitting it means re-architecting multi-device and history.
    - **Storage cost is mostly media and history retention.** Retention policy is a business decision
      worth petabytes; make it explicit and revisitable.

## 11. Interview follow-ups

??? question "How do you guarantee messages are never lost?"
    The sender keeps the message in a local outbox until it receives a server ack, which is sent only after
    a durable quorum write. After that, the message is in the store and in each recipient's update log;
    devices sync from cursors on reconnect and detect gaps through sequence numbers. Delivery over the
    socket is an optimization on top of a durable sync protocol.

??? question "Why not use Snowflake IDs alone for ordering?"
    They are ordered only within clock skew across servers, so two messages sent milliseconds apart in a
    conversation can invert. A per-conversation sequence from a single owner gives exact order and lets
    devices detect missing messages.

??? question "How does a new device get the history if messages are end-to-end encrypted?"
    The server cannot re-encrypt history for the new device. Either an existing device transfers history
    directly (encrypted for the new device), or the user restores from an encrypted backup whose key only
    they hold. Messages sent after linking are encrypted for the new device going forward.

??? question "How would you support a 100,000-member channel?"
    Switch to fan-out on read: store the message once, deliver live only to members currently viewing the
    channel, let others fetch on open, compute unread state lazily, disable per-member receipts and
    presence. E2EE with sender keys becomes very expensive at that size; many products do not encrypt such
    channels end to end.

??? question "What happens when a user sends a message while their phone is offline?"
    The client stores it in a local outbox with a client_msg_id and shows a clock icon. When the
    connection returns, it sends; the server deduplicates if an earlier attempt actually arrived. The
    message gets its seq when the server accepts it, so its position reflects server arrival order.

??? question "A regulator requires you to interoperate with other messengers. What changes?"
    This is real in the EU: under the Digital Markets Act, WhatsApp opened opt-in
    [third-party chats](https://about.fb.com/news/2025/11/messaging-interoperability-whatsapp-enables-third-party-chats-for-users-in-europe/)
    in November 2025 and added groups a year later. Add a federation gateway that maps external identities and
    conversations to yours, require the partner to run the same E2EE protocol so the gateway relays only
    ciphertext, and rate-limit and abuse-score each partner separately. Your protocol becomes a public
    contract, so version it, and show users that a chat is external because features and guarantees differ.

??? question "How do typing indicators work without overwhelming the system?"
    They are ephemeral, unstored, best-effort frames routed only to currently connected participants of
    the conversation, throttled on the client (for example, at most one every few seconds) and dropped
    first under load.

??? question "How do you implement delete-for-everyone?"
    Send a control message in the conversation (with its own seq) that references the original message ID;
    each device hides the original when it processes the control message. The server marks the original as
    deleted and stops serving its ciphertext. You cannot guarantee deletion on a device that was
    compromised or already copied the content.

## References

- Discord Engineering, [How Discord Stores Billions of Messages](https://discord.com/blog/how-discord-stores-billions-of-messages) (2017).
- Discord Engineering, [How Discord Stores Trillions of Messages](https://discord.com/blog/how-discord-stores-trillions-of-messages) (2023).
- Discord Engineering, [How Discord Scaled Elixir to 5,000,000 Concurrent Users](https://discord.com/blog/how-discord-scaled-elixir-to-5-000-000-concurrent-users).
- Slack Engineering, [Real-time Messaging](https://slack.engineering/real-time-messaging/).
- Signal, [The X3DH Key Agreement Protocol](https://signal.org/docs/specifications/x3dh/) and
  [The Double Ratchet Algorithm](https://signal.org/docs/specifications/doubleratchet/); the post-quantum
  updates [PQXDH](https://signal.org/docs/specifications/pqxdh/) and
  [SPQR / Triple Ratchet](https://signal.org/blog/spqr/).
- [RFC 9420: The Messaging Layer Security (MLS) Protocol](https://www.rfc-editor.org/rfc/rfc9420).
- Meta, [The Labyrinth Encrypted Message Storage Protocol](https://engineering.fb.com/wp-content/uploads/2023/12/theLabyrintHencryptedMessagestorageProtocol_12-6-2023.pdf) (2023).
- [WhatsApp Encryption Overview (security whitepaper)](https://www.whatsapp.com/security/WhatsApp-Security-Whitepaper.pdf).
- [RFC 6455: The WebSocket Protocol](https://datatracker.ietf.org/doc/html/rfc6455).
- Related pages: [Discord](../real-world/discord.md), [WhatsApp](../real-world/whatsapp.md),
  [Slack](../real-world/slack.md), [NoSQL databases](../building-blocks/databases-nosql.md),
  [partitioning](../building-blocks/partitioning.md), [messaging](../building-blocks/messaging.md),
  [unique ID generation](../building-blocks/id-generation.md), [consensus](../distributed/consensus.md),
  [security architecture](../operations/security.md), [notification system](notification-system.md).
