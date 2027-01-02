# Design a File Sync and Storage Service (Dropbox / Google Drive)

!!! abstract "The problem in one minute"
    Users keep a folder on several devices, and every change on one device appears on the others in
    seconds — even when files are gigabytes, networks are flaky, devices go offline for weeks, and two people
    edit the same file at once. The core architectural move is to **split a file into content-addressed
    blocks** stored in a cheap, deduplicated **block store**, and to describe the namespace (paths,
    versions, sharing) in a small, **strongly consistent metadata service** with an ordered journal per
    namespace. Clients sync by reading that journal from a cursor, uploading only the blocks the server does
    not already have, and resolving conflicts by keeping both versions. Correctness — never losing or
    silently overwriting a user's file — matters more than speed.

## 1. Clarify the problem

| Question | Why it matters | Assumed answer |
|---|---|---|
| Consumer sync (Dropbox) or office suite storage (Drive)? | Native desktop sync clients make the sync protocol central | Desktop + mobile + web clients, desktop sync is the primary path |
| Scale? | Sizing the metadata tier and notification fan-out | 500M registered users, 100M DAU, ~200M devices |
| Average and maximum storage per user? | Block store size, dedup potential | Average 5 GB used, files up to 50 GB |
| Real-time co-editing inside files? | That is a different problem (OT/CRDT) | No — whole-file sync; see [collaborative editor](collaborative-editor.md) |
| Sharing? | ACL model, shared folders mounted in many users' trees | Yes: share files and folders with users and links |
| Versioning and undelete? | Retention cost and data model | Keep versions for 30 days (longer on paid plans) |
| Offline support? | Conflict handling is mandatory | Yes, clients may be offline for weeks |
| How fast must a change propagate? | Notification design | A few seconds for small files when both devices are online |

## 2. Requirements

**Functional**

- Upload, download, update, delete, move and rename files and folders from any device.
- Automatic background sync across a user's devices, including after long offline periods.
- Share files/folders with other users (viewer/editor roles) and via links.
- File version history and restore; recover deleted files.
- Handle concurrent edits without data loss (conflicted copies).

**Non-functional**

- **Durability**: never lose acknowledged data (target 11+ nines for blocks).
- **Correctness of metadata**: no lost updates, no phantom files, atomic moves — strong consistency per namespace.
- **Sync latency**: changes visible on other online devices within ~5 s for small files.
- **Bandwidth efficiency**: upload only what changed; dedupe identical content.
- **Availability**: 99.95% for sync; clients tolerate server outages by queuing locally.

**Out of scope**: in-browser document editing, full-text search of file contents (mention it), malware
scanning internals, billing.

## 3. Back-of-the-envelope estimates

- **Logical storage**: 500M users × 5 GB = **2.5 EB** logical. Dedup across and within users (same
  installers, photos copied twice, versions sharing most blocks) commonly saves 20–40%; assume ~1.8 EB
  physical before redundancy. With erasure coding at ~1.5× overhead → ~2.7 EB raw.
- **File count**: assume 2,000 files per user → 10¹² files. Each file's metadata row (path, size, block
  list, version, timestamps) ~ 500 bytes plus block list entries → ~1 KB → **~1 PB of metadata** including
  versions and indexes. Big, but a fraction of a percent of the block store.
- **Write rate (metadata)**: 100M DAU × 20 file changes/day = 2 × 10⁹ commits/day → \( 2 \times 10^9 / 10^5 = 20{,}000 \) commits/s average, ~60K/s peak.
- **Upload bandwidth**: if the average change uploads 1 MB of new blocks after dedup and delta: 2 × 10⁹ × 1 MB = **2 PB/day** ≈ 20 GB/s ≈ 160 Gbps average ingress.
- **Download bandwidth**: each change propagates to ~1.5 other devices on average (user's other devices plus collaborators) → ~3 PB/day egress.
- **Blocks**: at 4 MB blocks, 1.8 EB / 4 MB ≈ 4.5 × 10¹¹ blocks if every block were full. But the average file (5 GB / 2,000 ≈ 2.5 MB) is smaller than one block, so every small file costs a block of its own and the count is driven by file count: roughly 0.5–1 × 10¹² unique blocks after dedup. A block index entry (32-byte hash + location + refcount ≈ 64 bytes) → **~30–60 TB of block index** — needs a sharded key-value store, not one machine.
- **Notification connections**: if 50% of 200M devices are online at peak → **100M concurrent long-poll connections**. At ~100K idle connections per server, that is ~1,000 notification servers.

!!! info "Two different systems"
    Metadata is ~1 PB with 20K–60K transactional writes/s and needs strong consistency. Blocks are ~2 EB of
    immutable content that needs durability and throughput but no transactions. Separating them is the
    central decision of this design.

## 4. API design

The client protocol is shaped around **block lists** and a **journal cursor**. (This mirrors how
Dropbox has publicly described its own protocol in
[Streaming File Synchronization](https://dropbox.tech/infrastructure/streaming-file-synchronization).)

```http
POST /v1/commit
{ "namespace_id": "ns_42", "path": "/Photos/beach.jpg",
  "parent_rev": "r_981",                 // the version this edit is based on
  "size": 9437184,
  "blocklist": ["sha256:9f86...", "sha256:2c26...", "sha256:fcde..."] }

200 OK   { "status": "committed", "rev": "r_1007", "journal_id": 55120 }
200 OK   { "status": "need_blocks", "missing": ["sha256:2c26...", "sha256:fcde..."] }
409 Conflict { "reason": "parent_rev_mismatch", "current_rev": "r_1003" }
```

```http
PUT /v1/blocks/sha256:2c26...      (to the block service; body = compressed block bytes)
GET /v1/blocks/sha256:2c26...      (download a block; immutable, cacheable forever)

GET /v1/list?namespace_id=ns_42&cursor=55000&limit=1000
200 OK { "entries": [ {"journal_id": 55001, "path": "...", "rev": "...", "blocklist": [...], "deleted": false }, ... ],
         "cursor": 55120, "has_more": false }

GET /v1/longpoll?cursors=ns_42:55120,ns_77:310&timeout=90
200 OK { "changes": true, "namespaces": ["ns_42"] }      (or "changes": false on timeout)

POST /v1/shares   { "path": "/Projects", "grantee": "user_9", "role": "editor" }
GET  /v1/revisions?path=/Photos/beach.jpg
POST /v1/restore  { "path": "/Photos/beach.jpg", "rev": "r_981" }
```

The upload flow: **commit first, upload only what is missing, commit again**. If every block already
exists (a copy, a rename, a file another user already uploaded), the first commit succeeds and zero bytes
move.

## 5. Data model

```mermaid
erDiagram
    NAMESPACE ||--o{ JOURNAL_ENTRY : "has ordered"
    NAMESPACE ||--o{ FILE_VERSION : "contains"
    FILE_VERSION }o--o{ BLOCK : "references by hash"
    USER ||--o{ MOUNT : "has"
    NAMESPACE ||--o{ MOUNT : "mounted as"
    NAMESPACE ||--o{ ACL_ENTRY : "guarded by"
    NAMESPACE {
        bigint ns_id
        bigint owner_id
        bigint latest_journal_id
    }
    JOURNAL_ENTRY {
        bigint ns_id
        bigint journal_id
        string path
        bigint file_id
        string rev
        boolean deleted
    }
    FILE_VERSION {
        bigint file_id
        string rev
        bigint size
        string blocklist
        timestamp created_at
    }
    BLOCK {
        string hash
        string location
        bigint refcount
    }
    MOUNT {
        bigint user_id
        bigint ns_id
        string mount_path
    }
    ACL_ENTRY {
        bigint ns_id
        bigint principal_id
        string role
    }
```

Key ideas:

- **Namespace** is the unit of sharing and consistency: a user's home folder is one namespace; each shared folder is its own namespace **mounted** into each member's tree. Moving a shared folder in your tree changes only your mount, not everyone else's.
- **Journal** (`ns_id`, `journal_id`) is an append-only, gap-free, ordered log of changes per namespace. Clients sync by reading it from their cursor. This is [event sourcing](../patterns/event-driven.md) applied to a file system.
- **File identity** (`file_id`) is stable across renames, so a rename is a cheap metadata change and history follows the file.
- **Blocks** are immutable and keyed by content hash. Reference counts (or periodic mark-and-sweep) drive garbage collection after versions expire.

**Store choice.** Metadata needs multi-row transactions within a namespace (a move touches source and
destination entries plus the journal), strict ordering, and uniqueness of paths. Use a **sharded
relational database partitioned by `ns_id`**, so every transaction stays on one shard (MySQL/Postgres
with a sharding layer, or a distributed SQL store like Spanner/CockroachDB if cross-namespace moves must
be atomic). The block index is a simple hash → location map: a sharded key-value store. Block bytes go to
[object storage](../building-blocks/object-storage.md) or a purpose-built blob store with erasure coding
(Dropbox's is described in [Inside the Magic Pocket](https://dropbox.tech/infrastructure/inside-the-magic-pocket)).
See [relational databases](../building-blocks/databases-relational.md) and
[NoSQL databases](../building-blocks/databases-nosql.md).

## 6. High-level design

```mermaid
flowchart LR
    subgraph DEV["Client device"]
        W["File watcher"]
        IDX["Local index DB<br/>synced state + cursor"]
        CH["Chunker + hasher<br/>+ compressor"]
    end
    LB["Load balancer"]
    META["Metadata service<br/>commit, list, ACL checks"]
    MDB[("Metadata DB<br/>sharded by namespace")]
    BLK["Block service"]
    BIDX[("Block index<br/>hash to location")]
    BS[("Blob store<br/>erasure coded")]
    NOTIF["Notification service<br/>long-poll fan-out"]
    BUS["Change event bus"]
    ASYNC["Async workers<br/>previews, search, virus scan"]

    W --> CH
    CH --> IDX
    CH -->|"commit / list"| LB
    LB --> META
    META --> MDB
    CH -->|"put / get blocks"| BLK
    BLK --> BIDX
    BLK --> BS
    META -->|"journal appended"| BUS
    BUS --> NOTIF
    BUS --> ASYNC
    NOTIF -->|"wake up"| DEV
```

**Upload (write) path.** The watcher sees a change, the client chunks and hashes the file, and calls
`commit` with the block list and the `parent_rev` it last synced. The metadata service checks ACLs and
asks the block index which hashes are missing. If any are, it returns `need blocks`; the client uploads
just those (compressed) to the block service, which writes bytes to the blob store durably **before**
recording them in the block index. The client commits again; the metadata service, in one transaction on
the namespace's shard, verifies `parent_rev` is still current, writes the new file version and appends a
journal entry. It publishes a change event.

**Download (read) path.** Every online device holds a long-poll on the notification service with its
cursors. The change event wakes it; the client calls `list` from its cursor, receives new journal entries
with block lists, downloads only the blocks it does not already have locally, assembles the file in a
temporary location, verifies the hashes and atomically renames it into place.

```mermaid
sequenceDiagram
    participant A as Device A
    participant M as Metadata service
    participant B as Block service
    participant N as Notification service
    participant D as Device B
    D->>N: long-poll with cursor ns42 at 55120
    A->>A: detect change, chunk and hash
    A->>M: commit blocklist, parent rev r981
    M-->>A: need blocks h2, h3
    A->>B: PUT h2 and h3 compressed
    B-->>A: stored durably
    A->>M: commit blocklist, parent rev r981
    M->>M: txn check rev, write version, append journal 55121
    M-->>A: ok rev r1007
    M->>N: namespace ns42 changed
    N-->>D: changes true
    D->>M: list ns42 from cursor 55120
    M-->>D: entry 55121 with blocklist
    D->>B: GET blocks not present locally
    B-->>D: block bytes
    D->>D: verify hashes, write temp file, atomic rename
```

## 7. Deep dives

### 7.1 Chunking: fixed-size vs content-defined

Why chunk at all? Three wins: **resumable uploads** (a failed transfer retries one block),
**deduplication** (identical blocks stored once), and **incremental sync** (a change to one region of a
file re-uploads only the affected blocks).

**Fixed-size chunking** cuts every 4 MB (Dropbox has described 4 MB blocks hashed with SHA-256). It is
simple and fast. Its weakness is the **boundary-shift problem**: insert one byte at the start of a file and
every subsequent block boundary shifts, so every block hash changes and the whole file re-uploads.

**Content-defined chunking (CDC)** picks boundaries from the content itself. Slide a window (say 48
bytes) across the file computing a **rolling hash** (Rabin fingerprint, Gear/FastCDC). Declare a boundary
wherever `hash mod 2^k == magic`; with k = 20 the expected chunk size is about 1 MiB, bounded with min/max
sizes. An insertion changes only the chunk containing it (and maybe the next); boundaries downstream
re-synchronize because they depend on local content, not offsets. The technique comes from the
[Low-Bandwidth File System (LBFS)](https://pdos.csail.mit.edu/papers/lbfs:sosp01/lbfs.pdf) paper; 
[FastCDC](https://www.usenix.org/conference/atc16/technical-sessions/presentation/xia) made it much faster.

```python
# Content-defined chunking with a gear rolling hash (illustrative)
MASK = ((1 << 20) - 1) << 44  # test the top 20 bits (~1 MiB average chunk); with a
                              # gear hash the low bits depend only on the last few bytes
MIN, MAX = 256 * 1024, 4 * 1024 * 1024

def chunks(data: bytes, gear: list[int]):
    start, h = 0, 0
    for i, byte in enumerate(data):
        h = ((h << 1) + gear[byte]) & 0xFFFFFFFFFFFFFFFF   # rolling: old bytes shift out
        size = i - start + 1
        if (size >= MIN and (h & MASK) == 0) or size >= MAX:
            yield data[start:i + 1]
            start, h = i + 1, 0
    if start < len(data):
        yield data[start:]
```

| Aspect | Fixed-size (4 MB) | Content-defined (avg ~1 MB) |
|---|---|---|
| Insert/delete in middle of file | Re-uploads everything after the edit | Re-uploads ~1–2 chunks |
| CPU cost | Hash only | Rolling hash over every byte + hash (still GB/s per core with Gear) |
| Dedup ratio | Good for identical files, poor for shifted content | Better across similar files and versions |
| Metadata size | Fewer, predictable blocks | More, variable blocks (bigger block lists) |
| Predictability | Block N covers a known byte range (easy random access) | Need the block list with offsets |
| Best for | Media files (rarely edited in place), simplicity | Documents, archives, VM images, backups |

**Decision**: start with fixed 4 MB blocks — most bytes in consumer storage are photos and videos that
are written once. Add CDC (or a delta layer, 7.4) for file types where in-place edits dominate. Whatever
you choose, the chunking algorithm becomes part of the dedup key space: changing it later means old and
new blocks no longer match, so version it.

### 7.2 Deduplication and content hashing

Each block is addressed by `SHA-256(block)`. Before uploading, the client asks which hashes the server
lacks. Benefits: identical files across users upload once; copying a 10 GB folder is a metadata-only
operation; versions share unchanged blocks.

Costs and traps:

- **Privacy side channel.** Cross-user dedup lets an attacker learn whether *someone* has a given file
  (upload it and watch whether bytes were transferred). Mitigations: dedup only within a user or
  organization, or always upload small files and dedup only at the storage layer (server-side dedup is
  invisible to clients).
- **Proof of ownership.** A client claiming "I have hash X" must not get access to X without proving it
  holds the content; otherwise the hash becomes a capability to download someone else's file. Require the
  block bytes (or a challenge over them) for blocks the user has never had access to.
- **Garbage collection.** A block can be deleted only when no live version references it. Reference counts
  updated transactionally are fragile at scale; many systems use periodic **mark-and-sweep** over metadata
  with a grace period, so a block uploaded moments before a commit is never collected.
- **Encryption.** Per-user client-side encryption defeats cross-user dedup. That is a product decision
  (zero-knowledge vs efficiency); make it explicitly.

### 7.3 Sync protocol, notifications and the client state machine

The client maintains three views: the **remote** tree (what the server's journal says), the **local**
tree (what is on disk), and the **synced** tree (the last state both agreed on). Comparing local vs
synced yields local edits to upload; comparing remote vs synced yields remote edits to apply. If both
changed the same path since the synced state, that is a conflict. Keeping the synced base is what makes
three-way reasoning possible — without it, you cannot tell "deleted locally" from "created remotely".

**Notification options:**

| Option | Latency | Server cost | Notes |
|---|---|---|---|
| Periodic polling every N s | N/2 average | 200M devices / 30 s ≈ 6.7M list calls/s, mostly empty | Wasteful at scale |
| Long polling | ~1 s | One parked connection per device; responds only on change | Works through proxies and firewalls; simple HTTP |
| WebSocket / server push | sub-second | Persistent connections, stateful servers | Better for bidirectional; more infra |
| Mobile push (APNs/FCM) | seconds, best effort | Free-ish | For mobile apps that cannot hold connections |

**Decision**: long polling for desktop clients. The notification is only a hint — "namespace 42 changed"
— never the data. The client always calls `list` from its cursor, so a lost notification delays sync but
never corrupts it, and a periodic safety poll (every few minutes) bounds the delay. The notification
service is stateless with respect to data: it holds connections indexed by namespace, subscribes to the
change bus, and on an event for `ns_42` wakes all connections watching it. A namespace shared with 50,000
members (a company-wide folder) is a fan-out hot spot; batch wakeups and jitter the clients' follow-up
`list` calls to avoid a thundering herd. See [notification system](notification-system.md) and the
connection-handling discussion in [chat system](chat-system.md).

### 7.4 Bandwidth optimization

Ordered from biggest to smallest win in practice:

1. **Dedup** (7.2) — a moved or copied file transfers nothing.
2. **Block-level incremental sync** — only changed blocks move.
3. **Compression** per block (zstd/brotli) — large win for text and office formats, near zero for JPEG/MP4. Skip compression when the first block compresses poorly.
4. **Delta encoding within a block** — the [rsync algorithm](https://rsync.samba.org/tech_report/) sends a binary diff against the old block using rolling checksums. A 4 MB block with a 10-byte change becomes a few hundred bytes. Costs CPU on both sides and requires the old version to be present.
5. **LAN sync** — a device fetches blocks from another device on the same local network instead of the internet.
6. **Streaming sync** — a downloading device prefetches blocks while the upload is still in progress, overlapping the two transfers; Dropbox reported up to 2× speedup for large files with this ([source](https://dropbox.tech/infrastructure/streaming-file-synchronization)).
7. **Parallel block transfers** and connection reuse to fill high-latency links.
8. **Online-only placeholders** — the file appears in the folder with its name and size, but blocks download only when something opens it. Current desktop operating systems provide the hook (Cloud Files API on Windows, File Provider on macOS), and users now expect it. It also changes the client: "content not present locally" becomes a state in the local tree that must never be mistaken for a deletion, and backup or antivirus scans can trigger mass downloads unless you detect them.

### 7.5 Conflicts, versioning and consistency of metadata

**Optimistic concurrency on commit.** Every commit carries `parent_rev`. The metadata transaction does:

```sql
BEGIN;
-- lock the namespace row first: serializes commits in this namespace and allocates
-- the next journal id (a rollback undoes it, so the journal stays gap-free)
UPDATE namespaces SET latest_journal_id = latest_journal_id + 1
  WHERE ns_id = 42 RETURNING latest_journal_id;          -- :jid
SELECT file_id, rev FROM files WHERE ns_id = 42 AND path_lc = '/photos/beach.jpg' FOR UPDATE;
-- if rev != :parent_rev  -> ROLLBACK, return 409 conflict
-- verify every hash in the block list exists in the block index (else need_blocks)
INSERT INTO file_versions (file_id, rev, size, blocklist) VALUES (...);
UPDATE files SET rev = :new_rev WHERE file_id = :fid;
INSERT INTO journal (ns_id, journal_id, path, file_id, rev) VALUES (42, :jid, ...);
COMMIT;
```

The per-namespace journal counter serializes commits within a namespace (fine: 60K commits/s is spread
over hundreds of millions of namespaces; a single namespace rarely sees more than a few commits per
second). This is [optimistic concurrency](../distributed/consistency-models.md) at the file level.

**Conflict policy: conflicted copies.** When a client gets `409`, it does not merge binary content (the
server cannot merge a Photoshop file). It keeps the server's version at the path and saves its own as
`beach (Alice's conflicted copy 2026-12-26).jpg`, then commits that as a new file. No data is lost; a
human resolves it. Last-writer-wins would silently destroy someone's work, which is the one thing a sync
product must never do. See [CRDTs & conflict resolution](../distributed/crdts.md) for the alternatives and
why they suit structured data better than opaque files.

**Versioning** is nearly free with content-addressed blocks: a version is a block list, and unchanged
blocks are shared. Retention (30 days, or N versions) is enforced by a background job that drops old
versions; the block GC reclaims unreferenced blocks later. Deleted files are just a journal entry with
`deleted = true` plus a version, so undelete is a new commit pointing at the old block list.

**Why strong consistency for metadata.** Eventual consistency here produces user-visible horrors: two
devices both "win" a rename, a folder deleted on one device resurrects from another, a file appears with
a block list whose blocks have been garbage-collected. A single ordered journal per namespace, written in
a transaction, makes sync a deterministic replay. The cost is that a namespace's shard is a single point
of write availability — mitigated by fast failover of a synchronously replicated primary. See
[CAP & PACELC](../distributed/cap-pacelc.md) and [replication](../building-blocks/replication.md).

### 7.6 Sharing, ACLs and offline clients

- **Sharing** creates a namespace for the shared folder, an ACL entry per member, and a mount per member. Permission checks happen in the metadata service on every `commit` and `list`, and block downloads require a short-lived token issued by `list` (so possessing a hash is not enough). Revoking access removes the mount and ACL; the client then deletes the local copy on its next sync.
- **Link sharing** issues an unguessable token mapped to (namespace, path, role, expiry), served through a separate read-only web tier with rate limiting.
- **Offline clients** keep working against the local disk and queue commits in the local index. On reconnect, they `list` from their (possibly weeks-old) cursor. If the journal has been compacted past that cursor, the server returns `reset`, and the client does a full reconciliation: list the current tree, compare with local and synced trees, upload local changes and create conflicted copies where needed. Journal retention (e.g. 60–90 days) bounds how often resets happen.

### 7.7 Large files

A 50 GB file is 12,500 blocks of 4 MB. Upload blocks in parallel (4–8 streams) and commit only once all
are stored — the commit is atomic, so other devices never see half a file. For very large files, commit
in a **pending** state so other devices can prefetch blocks before the upload finishes (streaming sync).
The block list itself is ~400 KB of hashes; store it compressed, or as a list of "superblock" hashes that
each point to a page of block hashes (a Merkle-style tree), which also makes comparing two versions
cheap.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks first |
|---|---|---|---|
| v1 | 10K users | Monolith, Postgres for metadata, whole-file uploads to S3, polling every 30 s | Re-uploading whole files on small edits; polling load |
| v2 | 10M users | Block-level sync with dedup, separate block service, long-poll notifications, read replicas for `list`, conflicted copies | Single metadata primary write throughput; block index size |
| v3 | 500M users | Metadata sharded by namespace, block index in a sharded KV store, own erasure-coded blob store, CDC/delta for documents, LAN sync, streaming sync, cell-based deployment | Cross-shard moves between namespaces; mega-namespaces (company-wide shared folders) hot-spotting a shard |

Moving a file between two namespaces on different shards is the hardest operation once sharded: either
use a distributed transaction ([two-phase commit](../distributed/distributed-transactions.md)), a
distributed SQL database that provides it, or model it as copy-then-delete with an idempotent saga and a
visible intermediate state. Atomic moves were one of the stated goals of Dropbox's
[Nucleus sync engine rewrite](https://dropbox.tech/infrastructure/rewriting-the-heart-of-our-sync-engine).

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Commit references a block not yet durable | File permanently corrupt | Block existence check fails in audits | Block service acks only after durable write; commit verifies every hash in the block index |
| GC deletes a block a pending commit needs | Corruption | Missing-block errors on download | Mark-and-sweep with a grace period longer than any upload session |
| Client bug corrupts files locally and syncs them | Data loss across all devices | Spike in rewrites per client version | Versioning makes it recoverable; staged client rollouts; server-side rate limits on mass deletes with user confirmation |
| Metadata shard primary fails | Writes fail for namespaces on that shard | Health checks, error rates | Synchronous replica + automatic failover; clients queue locally and retry |
| Notification server dies | Devices miss wakeups | Connection drop counts | Clients reconnect to another server; periodic safety poll; notifications are hints only |
| Thundering herd after an outage | All clients `list` simultaneously | Request spike | Jittered reconnect backoff, server-driven retry-after, admission control |
| Clock skew between devices | Wrong "latest" choice | — | Never order by device clocks; order by the server journal |
| Hash collision | Wrong content served | Practically never with SHA-256 | Use SHA-256 or stronger; never a 64-bit hash for content addressing |
| Ransomware encrypts a user's files | Every version overwritten with ciphertext | Burst of high-entropy rewrites | Version history plus bulk "rewind folder to time T" |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why / when to switch |
|---|---|---|---|
| Chunking | Fixed 4 MB, CDC for editable types | CDC everywhere | CDC costs CPU and metadata; most bytes are media |
| Dedup scope | Per user/org client-side, global server-side | Global client-side | Global client-side leaks file existence |
| Metadata store | Sharded SQL by namespace | Eventually consistent NoSQL | Sync correctness needs per-namespace transactions and ordering |
| Conflict handling | Conflicted copies | Last-writer-wins, automatic merge | LWW loses data; merge only works for structured formats |
| Notifications | Long poll as hint + cursor-based list | Push the data in the notification | Hints are idempotent and loss-tolerant; data push needs reliable delivery |
| Block storage | Erasure coding at scale | 3× replication | Replication is simpler and faster to rebuild; EC is ~2× cheaper at exabytes |

!!! tip "Principal's lens"
    - **The sync engine is a distributed system you ship to 200M uncontrolled machines.** Bugs in the client
      are data-loss incidents you cannot roll back server-side. Invest in deterministic simulation testing of
      the client state machine (Dropbox describes running millions of randomized scenarios a day), staged
      rollouts, and server-side guardrails like refusing to accept a commit that deletes 90% of a namespace
      without confirmation.
    - **Separate the expensive-and-simple from the cheap-and-complex.** Blocks are exabytes but trivial
      semantics; metadata is small but carries every invariant. That split lets you put money into storage
      efficiency and engineering effort into correctness independently.
    - **Make every server signal a hint and every client action idempotent.** Cursors, content hashes and
      revision preconditions turn retries, duplicates and lost notifications into non-events.
    - **Plan for format migrations.** Hash algorithm, block size and chunking algorithm are baked into
      exabytes of data. Version them in the schema from day one.

## 11. Interview follow-ups

??? question "Why not just store each file as one object in S3 and upload the whole thing on change?"
    For small files that is fine and is how v1 should work. At scale it wastes bandwidth on small edits to
    large files, makes resumable uploads harder, prevents cross-file dedup and makes versioning cost a full
    copy per version. Block-level storage turns all of these into metadata operations.

??? question "Two devices rename the same folder to different names while offline. What happens?"
    The first to reconnect commits successfully. The second's commit fails the `parent_rev` precondition.
    For a folder rename, the client can apply a deterministic policy (keep the server's name, since no
    content is lost) and re-apply any content changes inside the folder under the new path. Content edits to
    the same file produce a conflicted copy. The key property: the server journal defines a single order.

??? question "How do you implement 'restore my folder to how it was last Tuesday'?"
    Replay the namespace journal up to the last entry before Tuesday to compute the tree at that point, then
    issue new commits that set each changed path back to its historical block list (and delete paths created
    since). The blocks still exist because version retention covers the window. It is one more set of
    commits, so other devices sync it normally.

??? question "How does a shared folder with 100,000 members scale?"
    The namespace's write rate is still modest, but every commit fans out to up to 100K devices. Batch
    notifications, jitter `list` calls, cache recent journal pages for that namespace (everyone reads the
    same entries), and consider sharding the notification fan-out tree. Enterprise products often add
    selective sync so most members do not mirror the whole folder.

??? question "How would you add full-text search over file contents?"
    Asynchronously: the change bus triggers workers that fetch new versions, extract text (with OCR for images
    and PDFs), and index it in a per-tenant inverted index with ACL filtering at query time. It is eventually
    consistent and never on the sync path. See [search & inverted indexes](../building-blocks/search.md).

??? question "What consistency does the block store need?"
    Very little: blocks are immutable and content-addressed, so there are no update anomalies. It needs
    read-after-write for a block before the commit referencing it succeeds — achieved by having the block
    service ack only after a durable write and the commit verifying presence in the block index.

??? question "How do you protect against a buggy client mass-deleting files?"
    Server-side heuristics (deleting more than N files or X% of a namespace in a short window triggers a
    confirmation flow or a delay), version history for recovery, and per-client-version kill switches that
    stop a bad release from committing.

## References

- Dropbox Tech, [Streaming File Synchronization](https://dropbox.tech/infrastructure/streaming-file-synchronization) — block lists, need-blocks protocol, streaming sync.
- Dropbox Tech, [Rewriting the heart of our sync engine](https://dropbox.tech/infrastructure/rewriting-the-heart-of-our-sync-engine) — the Nucleus rewrite, strong consistency and simulation testing.
- Dropbox Tech, [Inside the Magic Pocket](https://dropbox.tech/infrastructure/inside-the-magic-pocket) — exabyte-scale block storage.
- Muthitacharoen, Chen, Mazières, [A Low-bandwidth Network File System (SOSP 2001)](https://pdos.csail.mit.edu/papers/lbfs:sosp01/lbfs.pdf) — content-defined chunking.
- Xia et al., [FastCDC (USENIX ATC 2016)](https://www.usenix.org/conference/atc16/technical-sessions/presentation/xia).
- Tridgell and Mackerras, [The rsync algorithm](https://rsync.samba.org/tech_report/).
- Related on this site: [Object storage](../building-blocks/object-storage.md), [Object store case study](object-store.md), [Partitioning](../building-blocks/partitioning.md), [Consistency models](../distributed/consistency-models.md), [Event-driven & event sourcing](../patterns/event-driven.md).
