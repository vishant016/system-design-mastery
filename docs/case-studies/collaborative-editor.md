# Design a Collaborative Document Editor (Google Docs)

!!! abstract "The problem in one minute"
    Many people edit the same document at the same time, each seeing their own keystrokes instantly and
    everyone else's within a fraction of a second, and every replica must converge to the same document
    without losing anyone's intent. The core problem is **concurrency control over a shared sequence**: two
    users editing "the same place" concurrently. The two families of answers are **Operational
    Transformation (OT)** — transform concurrent operations against each other, usually with a central server
    that defines one order — and **CRDTs** — give every character a unique, ordered identity so concurrent
    operations commute without coordination. Around that core sit the systems problems: pinning each active
    document to one server, a durable operation log with snapshots, presence, offline edits, permissions,
    version history and scaling to millions of documents.

## 1. Clarify the problem

| Question | Why it matters | Assumed answer |
|---|---|---|
| Plain text, rich text, or structured (spreadsheets, slides, canvas)? | Operation model and conflict semantics | Rich text documents; mention spreadsheets/canvas as variants |
| How many simultaneous editors per document? | Fan-out, server sequencing throughput | Typically 1–5; up to ~100 editors and thousands of viewers |
| How many documents and users? | Sharding | 100M DAU, billions of documents, ~10M documents open at peak |
| Offline editing? | Merge strategy, CRDT vs OT pressure | Yes, hours to days offline on desktop/mobile |
| Latency expectation? | Local-first application of edits | Own edits instant; others' edits visible in < 500 ms |
| Version history? | Storage model | Full history browsable, named versions, restore |
| Permissions? | ACL checks on the realtime path | Owner/editor/commenter/viewer, link sharing, domain policies |
| Max document size? | Memory per session | Large but bounded (e.g. a few MB of text plus embedded objects by reference) |

## 2. Requirements

**Functional**

- Create, open, edit documents collaboratively in real time.
- See collaborators' cursors, selections and presence.
- Edit offline and reconcile on reconnect.
- Comments and suggestions (mentioned; data model only).
- Version history: browse, name, restore.
- Share with users, groups and links with roles.

**Non-functional**

- **Convergence**: all replicas reach the same state once they have seen the same operations. Non-negotiable.
- **Intention preservation**: an insert lands where the user meant it, even after concurrent edits.
- **Durability**: an acknowledged edit is never lost.
- **Latency**: local echo in < 16 ms (one frame); remote propagation p99 < 500 ms within a region.
- **Availability**: 99.95% for editing; documents remain readable (and locally editable) during outages.

**Out of scope**: the rendering/layout engine, spell check, exports, real-time voice/video.

## 3. Back-of-the-envelope estimates

- **Concurrent sessions**: assume 10M documents open at peak with an average of 1.5 active sessions each →
  **15M WebSocket connections**. At ~50K–100K mostly idle connections per gateway server, that is
  **150–300 connection servers**.
- **Operation rate**: a typing user produces ~5 keystrokes/s, but clients batch ops every ~100–200 ms and users
  type only part of the time. Assume an average of 0.5 op batches/s per session → **7.5M ops/s** at peak
  across the fleet. Per document it is tiny: a 5-person doc averages ~2.5 op batches/s and only a few tens
  per second even if all five type at once (one batch per 100–200 ms each), which is why one server can
  sequence a document easily.
- **Fan-out**: each op goes to the other N−1 sessions: with an average of 1.5 sessions, fan-out adds ~0.5×;
  a 100-editor doc at 50 ops/s fans out to 5,000 messages/s — still one server's job.
- **Op log storage**: ~100 bytes per op batch (op + metadata) → 7.5M × 100 B = 750 MB/s at peak. Over a
  day, use the average (peak ≈ 2.5× average → ~3M batches/s): 300 MB/s × 10⁵ s ≈ **30 TB/day** raw.
  That is why fine-grained ops are compacted: keep full-fidelity ops for a recent window, then retain
  snapshots and coarse revisions for older history.
- **Documents at rest**: billions of documents × ~50 KB average compressed snapshot ≈ **hundreds of TB**,
  plus history; images and embedded files go to [object storage](../building-blocks/object-storage.md) by
  reference.
- **Memory per active document**: the in-memory model of a 1 MB document plus recent op history is a few MB;
  10M open docs spread over ~2,000 document servers → 5,000 docs per server → ~10–25 GB RAM per server. Fine.

## 4. API design

A short REST surface for documents, and a WebSocket protocol for the editing session.

```http
POST /v1/docs                          -> { "doc_id": "d_7Hq", "rev": 0 }
GET  /v1/docs/d_7Hq                    -> { "snapshot": {...}, "rev": 18234, "session_url": "wss://edit-17.example.com/s" }
GET  /v1/docs/d_7Hq/revisions?before=18234&limit=50
POST /v1/docs/d_7Hq/revisions/17000:restore
POST /v1/docs/d_7Hq/acl                { "principal": "user_9", "role": "editor" }
```

WebSocket messages (JSON shown for clarity; production uses a compact binary encoding):

```json
// client -> server: one op batch, based on the last server revision the client has seen
{ "type": "op", "doc": "d_7Hq", "client_id": "c_a1", "client_seq": 412, "base_rev": 18234,
  "ops": [ {"retain": 120}, {"insert": "hello", "attrs": {"bold": true}}, {"retain": 3000} ] }

// server -> author: acknowledgement with the assigned revision
{ "type": "ack", "client_seq": 412, "rev": 18236 }

// server -> other clients: the transformed op at its revision
{ "type": "remote_op", "rev": 18236, "author": "user_3", "ops": [ ... ] }

// presence (ephemeral, never persisted)
{ "type": "presence", "user": "user_3", "cursor": 125, "selection": [125, 140], "color": "#e91e63" }
```

`(client_id, client_seq)` makes op submission **idempotent**: if a client resends after a dropped connection,
the server recognizes the duplicate and re-acks instead of applying it twice.

## 5. Data model

| Entity | Key | Fields | Store |
|---|---|---|---|
| Document | `doc_id` | owner, title, created_at, latest_rev, latest_snapshot_rev, size | Sharded relational/NewSQL DB by `doc_id` |
| Operation log | (`doc_id`, `rev`) | author, client_id, client_seq, ops blob, timestamp | Wide-column or log-structured store, range-scannable by doc |
| Snapshot | (`doc_id`, `rev`) | serialized document state | Object storage (large) with pointer in DB |
| Named version | (`doc_id`, `rev`) | name, author | Relational, small |
| ACL | (`doc_id`, `principal`) | role, inherited_from (folder) | Relational, cached |
| Comment thread | (`doc_id`, `thread_id`) | anchor (stable position id), messages, status | Relational |
| Presence | (`doc_id`, `session`) | cursor, selection, last_seen | In memory only, on the document server |

Access patterns: "load latest snapshot + ops after it" (open), "append op with next rev" (edit), "read ops in
a rev range" (catch-up, history), "load snapshot at rev X" (history view). Partition everything by `doc_id`
so a document's data is co-located — see [partitioning](../building-blocks/partitioning.md).

The append must be **conditional on the revision**: `INSERT ... (doc_id, rev)` with a uniqueness constraint
fails if another server somehow appended the same rev, which is the safety net against split-brain ownership
(7.3).

## 6. High-level design

```mermaid
flowchart LR
    C1["Client A<br/>local model + OT client"]
    C2["Client B"]
    GW["WebSocket gateways<br/>connection termination"]
    DIR["Session directory<br/>doc_id to owner, leases"]
    subgraph DS["Document servers (stateful)"]
        D1["Doc server 17<br/>owns d_7Hq in memory"]
        D2["Doc server 42"]
    end
    LOG[("Operation log<br/>by doc_id, rev")]
    SNAP[("Snapshots<br/>object store")]
    META[("Doc metadata + ACL DB")]
    SNAPPER["Snapshotter<br/>compaction workers"]
    API["REST API<br/>open, share, history"]
    C1 --> GW
    C2 --> GW
    GW -->|"route by doc_id"| DIR
    GW --> D1
    GW --> D2
    D1 -->|"append before ack"| LOG
    D1 --> META
    SNAPPER --> LOG
    SNAPPER --> SNAP
    API --> META
    API --> SNAP
    D1 -->|"load on activate"| SNAP
```

**Open.** The client calls the REST API, which checks the ACL and returns the latest snapshot (or a pointer to
it) and a session URL. The client connects over WebSocket; the gateway looks up (or establishes) the owner of
this `doc_id` in the session directory and routes the connection there. The document server, if the document
was not already active, loads the latest snapshot plus subsequent ops into memory.

**Edit.** The client applies its own edit locally immediately, then sends it with its `base_rev`. The document
server transforms it against any ops committed since `base_rev`, assigns the next revision, **durably appends
it to the op log**, then acks the author and broadcasts the transformed op to other sessions. Clients transform
incoming remote ops against their own unacknowledged ops before applying them.

**Background.** Snapshotter workers periodically fold ops into a new snapshot (every N ops or after idle),
enabling fast loads and compaction of old ops.

```mermaid
sequenceDiagram
    participant A as Alice client
    participant S as Doc server
    participant L as Op log
    participant B as Bob client
    Note over A,B: both at rev 10, text is abc
    A->>A: insert X at 0, local text Xabc
    B->>B: delete char at 2, local text ab
    A->>S: op insert X at 0, base rev 10
    B->>S: op delete at 2, base rev 10
    S->>S: Alice op is first, no transform needed
    S->>L: append rev 11 = insert X at 0
    L-->>S: durable
    S-->>A: ack rev 11
    S-->>B: remote op rev 11 insert X at 0
    B->>B: transform against pending delete, apply, text Xab
    S->>S: transform Bob delete at 2 against rev 11, becomes delete at 3
    S->>L: append rev 12 = delete at 3
    L-->>S: durable
    S-->>B: ack rev 12
    S-->>A: remote op rev 12 delete at 3
    A->>A: apply, text Xab
    Note over A,B: converged at rev 12, text is Xab
```

## 7. Deep dives

### 7.1 OT vs CRDT: choosing the concurrency model

**Operational Transformation.** Operations are positional (`insert "X" at 0`, `delete at 2`). When two
operations are concurrent, a transform function `T(op1, op2)` rewrites op1 so it has the same intent after
op2 has been applied — Bob's "delete at 2" becomes "delete at 3" after Alice inserted a character before it.
Getting `T` right for every pair of operation types (insert, delete, format, split paragraph, table ops) is
notoriously hard in a fully peer-to-peer setting, where transforms must satisfy demanding properties for
arbitrary orderings. With a **central server that defines a single total order**, the problem shrinks
dramatically: each client only transforms against the server's linear history, which is the approach
Google described for Docs (see
[What's different about the new Google Docs](https://drive.googleblog.com/2010/09/whats-different-about-new-google-docs.html))
and the classic Jupiter design it descends from.

**CRDTs.** Each character gets a unique, immutable identifier (e.g. `(lamport_counter, replica_id)`) and a
position defined relative to its neighbors' identifiers, so inserts and deletes **commute**: any replica can
apply any operation in any causal order and converge, with no central server. Deletes leave tombstones
(or are compacted with care). Libraries such as [Yjs](https://github.com/yjs/yjs) and
[Automerge](https://automerge.org/) make this practical, and research has driven metadata overhead down a
lot (see Joseph Gentle's [CRDTs go brrr](https://josephg.com/blog/crdts-go-brrr/)).
At the end of 2026, Yjs 13 is the stable default with the widest editor support (version 14 is a release
candidate), [Automerge 3](https://automerge.org/blog/automerge-3/) (2025) fixed the earlier problem of large
in-memory histories, and [Loro](https://loro.dev/) is a newer option built on the ideas below. Theory is covered in
[CRDTs & conflict resolution](../distributed/crdts.md).

| Aspect | OT with central server | Text CRDT (e.g. Yjs, Automerge) |
|---|---|---|
| Needs a central sequencer | Yes (for practical correctness) | No — peer-to-peer and offline-first friendly |
| Per-character metadata | None in the document; ops are positional | IDs per character/run; tombstones; mitigated by run-length encoding |
| Offline edits | Works, but long divergent histories rebase awkwardly and merge quality drops | Merges cleanly by construction |
| Rich text / structure semantics | Custom transforms per op type — expressive, laborious | Must model structure in the CRDT; some intents (e.g. move, formatting spans) are subtle |
| Server cost | Server holds doc and transforms ops | Server can be a relay + persistence; or apply ops for validation |
| Validation / authority | Natural: the server rejects invalid ops | Needs a server replica to validate if clients are untrusted |
| Maturity at huge scale | Decades in production (Google Docs) | Widely used in newer products; fast-improving |

**The line between them is blurring.** [Eg-walker](https://arxiv.org/abs/2409.14252) (Gentle and Kleppmann,
EuroSys 2025) stores plain positional operations plus a graph of who had seen what, and builds CRDT state only
while replaying concurrent edits. It gives OT's small memory use in the common case and CRDT-style merging of
long offline branches, without a central server. Consider it before hand-writing transforms.

**Decision**: a **server-sequenced design**. For a Google Docs–style product with online-first collaboration, a
central authority per document gives a single order, simple validation and permission enforcement, and easy
history. Implement the operation model either as OT (transform against server history) or as a CRDT whose
ops the server orders and persists — the latter is increasingly attractive because it makes long offline
sessions merge cleanly. Figma made a similar call for its multiplayer canvas: a server-authoritative model
inspired by CRDTs rather than a pure peer-to-peer CRDT
([How Figma's multiplayer technology works](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/);
see also [Figma](../real-world/figma.md)).

!!! warning "Convergence is not the same as intention"
    Both approaches guarantee convergence. Neither guarantees the merged result is what humans wanted — two
    people rewriting the same sentence concurrently converge to an interleaving that may read as nonsense.
    Some algorithms avoid the worst case, mixing two runs typed at the same spot letter by letter
    ([Fugue](https://arxiv.org/abs/2305.00583) is designed for this), but not conflicting meaning.
    Presence (seeing each other's cursors) is the real-world mitigation: people avoid editing the same spot.

### 7.2 The client state machine

With server sequencing, each client keeps at most **one op in flight** plus a buffer of local edits made since
— a design that keeps transforms simple and bounds server work:

```mermaid
stateDiagram-v2
    [*] --> Synchronized
    Synchronized --> AwaitingAck: local edit, send op
    AwaitingAck --> AwaitingAckWithBuffer: local edit, buffer it
    AwaitingAckWithBuffer --> AwaitingAckWithBuffer: local edit, compose into buffer
    AwaitingAck --> Synchronized: ack received
    AwaitingAckWithBuffer --> AwaitingAck: ack received, send buffer
    Synchronized --> Synchronized: remote op, apply
    AwaitingAck --> AwaitingAck: remote op, transform in-flight op then apply
    AwaitingAckWithBuffer --> AwaitingAckWithBuffer: remote op, transform in-flight and buffer then apply
```

Composing buffered edits means a burst of 30 keystrokes becomes one op, which is what makes the op rate per
session low. The server's transform work per op is proportional to how many ops were committed since the
client's `base_rev` — usually zero to a handful.

### 7.3 Document sessions: one owner per active document

Sequencing requires **exactly one server to own an active document** at a time. Options:

| Approach | How | Risk |
|---|---|---|
| Consistent hashing of `doc_id` over document servers | Gateways compute owner directly | Membership changes move docs; two gateways with different ring views can route to two owners |
| Directory with leases | A strongly consistent store (etcd/ZooKeeper/Spanner) maps doc → owner with a lease | Directory becomes critical dependency; must be highly available |
| Hybrid | Consistent hashing for placement, lease + fencing token for ownership | Most robust; more moving parts |

**Decision**: place documents with [consistent hashing](../building-blocks/partitioning.md) (try it in the
[consistent hashing lab](../labs/consistent-hashing.md)), but make ownership explicit with a **lease** in a
consensus-backed store and a **fencing token** (the lease epoch) written with every op-log append. If a
paused server wakes up believing it still owns the document, its appends carry a stale epoch or collide on
`(doc_id, rev)` and are rejected — split-brain cannot corrupt the log. See
[consensus](../distributed/consensus.md) and [failure modes & detection](../distributed/failure-modes.md).

**Sticky routing.** All sessions for a document connect (via gateways) to the owner. When ownership moves
(deploys, rebalancing, failures), the new owner loads snapshot + ops from durable storage, and clients
reconnect and resend unacknowledged ops (idempotent via `client_seq`). Because the op log is the source of
truth and in-memory state is a cache, a document server crash costs reconnection time, never data.

**Ack after durability.** The server acks only after the op is durably appended (replicated within the
region). Broadcasting before persisting would let other clients see an op that is then lost in a crash,
forcing divergent histories.

### 7.4 Operation log, snapshots and version history

- The **op log** is the source of truth — this is [event sourcing](../patterns/event-driven.md): the document
  at revision r is `snapshot(s) + ops(s+1..r)`.
- **Snapshots** are written every N ops (say 500) or after a period of inactivity, so opening a document
  replays at most a few hundred ops.
- **Version history** UI groups ops into sessions by author and time gap ("Alice, 3:05–3:40 PM"). Viewing a
  past version loads the nearest snapshot before it and replays forward.
- **Compaction**: after a retention window (e.g. 30 days), fine-grained ops between retained revisions are
  dropped, keeping periodic snapshots and named versions. This turns ~30 TB/day of raw ops into a manageable
  long-term footprint.
- **Restore** never rewrites history: it creates a new op (or a sequence of ops) at the head that transforms
  the current state into the old one. Collaborators see it as a normal edit and it can itself be undone.

### 7.5 Presence and cursors

Presence messages (cursor position, selection, who is viewing) are **ephemeral**: kept in the document
server's memory, broadcast to sessions, never written to the op log. Throttle to ~10 updates/s per user and
coalesce (only the latest cursor matters). Cursor positions must be transformed through ops just like edits,
or they jump; alternatively express them relative to stable character identifiers. For documents with
thousands of viewers, send viewers aggregated presence ("1,204 viewing") and only show individual cursors for
editors — the fan-out is otherwise quadratic.

### 7.6 Offline edits and reconciliation

Offline, the client keeps applying edits to its local model and accumulates them (composed) in a durable local
queue, remembering the `base_rev` it diverged from. On reconnect:

1. Fetch ops from `base_rev` to the head.
2. **Rebase**: transform the offline batch against those ops (OT) or merge (CRDT).
3. Submit the rebased batch as ops; the server sequences them normally.

Short offline periods work well with OT. After days of heavy concurrent editing, positional transforms over
thousands of ops produce merges that are correct but surprising (text landing in moved sections). Practical
mitigations: show the user a "your offline changes were merged" notice with a link to the version diff;
fall back to creating a separate copy if the divergence is extreme; or adopt a CRDT operation model, which is
the strongest argument for CRDTs in this product.

### 7.7 Permissions on the realtime path

- Check the ACL at session join; the session carries a role (editor/commenter/viewer).
- Enforce the role **on every op** at the document server: a viewer's op is rejected, a commenter may only
  create comment ops. The client UI hides controls, but the server is the enforcement point.
- When the ACL changes mid-session, the metadata service publishes an event; the owning document server
  downgrades or disconnects affected sessions immediately. Cache ACLs with short TTLs and explicit
  invalidation, because "I removed their access and they kept typing" is a security incident.
- Link sharing and domain restrictions resolve to the same role model at join time.

### 7.8 Scaling many documents and huge documents

**Many documents**: the system is embarrassingly parallel by `doc_id`. Shard metadata, op log and snapshots
by `doc_id`; scale document servers horizontally; deactivate idle documents (no sessions for a few minutes)
to free memory. Gateways scale independently of document servers, so connection count and compute scale
separately. Place a document's owner in the region closest to its active editors, and move it if the
collaborators shift (a cross-continent RTT of ~150 ms added to every remote op is noticeable).

**Huge documents** (a 500-page spec with 200 editors):

- Load lazily: the client fetches the visible pages first.
- Ops are positional deltas, so op size does not grow with document size; but transform and apply costs can
  if the model is a flat string — use a rope or piece table on both client and server.
- Impose a document size limit and steer users to split documents; every collaborative product does.
- Hot documents (a company-wide all-hands notes doc with 5,000 viewers): separate viewers from editors —
  viewers subscribe to a fan-out tier (pub/sub) fed by the owner, so the owner handles editors only.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks first |
|---|---|---|---|
| v1 | Single team | Save whole document with optimistic locking (`version` column); "someone else edited, reload" | Concurrent editing is impossible; lost work |
| v2 | 100K users | WebSockets, a single process sequencing ops per doc, OT, op log in Postgres, periodic snapshots | One process holds all docs; deploys disconnect everyone |
| v3 | 100M users | Gateways + sharded document servers with leased ownership and fencing, op log in a partitioned store, snapshotter, compaction, presence tiers, regional placement, offline support | Cross-region collaboration latency; very large documents; op-model limits for offline merges |

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Document server crashes | Sessions disconnect for a few seconds | Lease expiry, connection drops | New owner loads snapshot + log; clients reconnect and resend unacked ops idempotently |
| Two servers believe they own a doc | Divergent histories | Append conflicts on `(doc_id, rev)` | Leases with fencing tokens; conditional appends reject the stale owner |
| Op log append slow | Edits feel laggy (acks delayed), local echo still instant | Append latency p99 | Client keeps working with a growing buffer; backpressure; regional replication tuning |
| Transform bug | Replicas diverge silently | Periodic checksum of document state exchanged between client and server | On mismatch, client reloads from server snapshot; log and fix; property-based tests of transforms |
| Client sends malformed or malicious op | Corrupt document | Server-side validation | Validate every op against the model and the user's role before sequencing |
| Deploy restarts all document servers | Mass reconnect storm | Connection rate | Drain gradually: migrate ownership doc by doc, jittered client reconnects |
| ACL revoked but session continues | Unauthorized edits | Audit | ACL change events push to owners; per-op role enforcement |
| Snapshot corrupted | Document fails to load | Load errors | Keep previous snapshots and ops; rebuild from older snapshot + log |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why / when to switch |
|---|---|---|---|
| Concurrency model | Server-sequenced (OT or server-ordered CRDT) | Pure P2P CRDT | P2P for local-first apps with no trusted server; central for validation, ACLs and simplicity |
| Ownership | Consistent hashing + leases + fencing | Stateless servers with DB-level locking per op | Stateless forces a DB round trip and lock per keystroke; fine for low-rate structured edits |
| Transport | WebSocket | Long polling / SSE + POST | WebSocket for bidirectional low-latency; SSE + POST works behind restrictive proxies |
| Durability before ack | Append, then ack and broadcast | Broadcast first, persist async | Faster by a few ms, risks divergence after crashes |
| History | Op log + snapshots + compaction | Snapshots only | Snapshots alone lose fine-grained history and attribution |
| Presence | Ephemeral, in memory | Persisted | Persisting cursors is wasted writes |

!!! tip "Principal's lens"
    - **Pick the operation model for the product's offline story.** If users mostly collaborate online, server
      sequencing with OT is proven and simple to reason about. If offline-first or peer-to-peer is core,
      CRDTs pay for their metadata. Changing the model later means migrating every document's history — decide
      deliberately and record why.
    - **The op log is the product.** Version history, audit, undo, analytics, recovery from bugs and even
      migrations all fall out of a durable, ordered, per-document log. Protect its invariants (gap-free revs,
      fencing) above all else.
    - **Stateful servers need first-class ownership management.** Most outages in systems like this come from
      ownership transitions during deploys and network partitions, not from the transform math. Invest in
      leases, fencing, graceful handoff and reconnect storms.
    - **Detect divergence, do not assume its absence.** Ship document checksums in the protocol so a transform
      bug becomes an automatic reload and a bug report rather than silently corrupted documents.

## 11. Interview follow-ups

??? question "Why not just lock the paragraph a user is editing?"
    Locks make collaboration feel sluggish (wait for lock acquisition on every keystroke), break offline
    editing, and fail badly when a client disconnects holding a lock. They also cannot handle two people
    editing within one sentence. Optimistic, merge-based approaches (OT/CRDT) let everyone type immediately.

??? question "How does the server sequence ops if two arrive at the same time?"
    The owning document server processes ops for a document one at a time (a single-threaded actor per
    document). Arrival order at that actor defines the total order; each op is transformed against ops
    committed after its `base_rev` and assigned the next revision.

??? question "How would you implement undo in a collaborative editor?"
    Undo must be local — undo my last change, not the last change in the document. Keep the inverse of each
    of my ops, and when I undo, transform that inverse against all ops committed since, then submit it as a new
    op. With CRDTs, undo similarly creates new ops that reverse the effect of the original.

??? question "How do you make it work across continents?"
    The owner lives in one region, so distant collaborators pay the RTT on remote propagation (their own edits
    are still instant locally). Place the owner near the majority of active editors and migrate on shifts. A
    multi-leader design per document is possible with CRDTs but complicates validation and ACL enforcement.

??? question "How would you let an AI assistant edit the document?"
    Make it an ordinary participant: its own session, identity and role, submitting ops against a `base_rev`
    through the same sequencer, so history, undo and permissions work unchanged. Three differences matter. It
    produces large edits slowly, so anchor its target range to stable positions and rebase, or users' typing
    will be overwritten. Default to suggestions that a human accepts. And run it with the permissions of the
    user who asked, never broader, because document text can contain instructions aimed at the model.

??? question "How would a spreadsheet differ?"
    Ops are cell-level (set cell, insert row) and many are naturally commutative across different cells, so
    conflicts are rarer, but formulas create dependencies: a recalculation engine must run after merges, and
    row/column insertions need transformation of cell references in formulas.

??? question "Can the server be stateless?"
    Partially: with a CRDT, the server can be a relay plus persistence and does not need to transform. But you
    still want one place to validate, enforce ACLs and assign a durable order for history, so most products keep
    a logical owner per active document even when the merge math does not require it.

## References

- Google Drive Blog, [What's different about the new Google Docs: Making collaboration fast](https://drive.googleblog.com/2010/09/whats-different-about-new-google-docs.html).
- Figma, [How Figma's multiplayer technology works](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/) and [Realtime editing of ordered sequences](https://www.figma.com/blog/realtime-editing-of-ordered-sequences/).
- Shapiro, Preguiça, Baquero, Zawirski, [Conflict-free Replicated Data Types](https://inria.hal.science/inria-00609399) (2011).
- Ink & Switch, [Local-first software](https://www.inkandswitch.com/local-first/).
- [Yjs](https://github.com/yjs/yjs) and [Automerge](https://automerge.org/) CRDT libraries; Joseph Gentle, [CRDTs go brrr](https://josephg.com/blog/crdts-go-brrr/).
- Gentle and Kleppmann, [Collaborative Text Editing with Eg-walker](https://arxiv.org/abs/2409.14252) (EuroSys 2025); Weidner and Kleppmann, [The Art of the Fugue](https://arxiv.org/abs/2305.00583) (2023).
- [Operational transformation (overview)](https://en.wikipedia.org/wiki/Operational_transformation).
- Related on this site: [CRDTs & conflict resolution](../distributed/crdts.md), [Figma](../real-world/figma.md), [Consensus](../distributed/consensus.md), [Time, clocks & ordering](../distributed/time-clocks.md), [Chat system](chat-system.md).
