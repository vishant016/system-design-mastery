# CRDTs & Conflict Resolution

!!! abstract "In one minute"
    When replicas accept writes independently (multi-leader databases, multi-region active-active,
    offline-first apps, collaborative editors), concurrent updates to the same data are inevitable,
    and the system must decide what the merged state is. The options range from last-writer-wins
    (simple, silently loses data) through keeping siblings for the application to merge, to
    **operational transformation** (OT, the classic approach for collaborative text with a central
    server) and **conflict-free replicated data types** (CRDTs), which are data types whose merge is
    mathematically guaranteed to converge regardless of order or duplication. CRDTs buy availability
    and offline writes at the cost of metadata, tombstones and restricted semantics; they cannot
    enforce invariants like "balance never goes negative", which still need coordination.

## Why it matters

Every time you choose availability over consistency (see [CAP & PACELC](cap-pacelc.md)), you inherit
conflicts. Designs that say "we'll resolve conflicts later" without specifying how usually end up with
last-writer-wins by default, which means users lose edits with no error. Principal engineers specify
conflict semantics per field: which edits commute, which need a deterministic winner, which must be
shown to the user, and which operations must not be accepted without coordination at all. This page
gives you the vocabulary and the catalog to do that, and it underpins the
[Collaborative Editor](../case-studies/collaborative-editor.md) case study.

## Core ideas

### Where conflicts come from

- **Multi-leader replication:** each region accepts writes locally and replicates asynchronously.
  Two regions update the same row within the replication lag.
- **Offline clients:** a phone edits a note on a plane while the laptop edits the same note; both
  sync later.
- **Real-time collaboration:** two people type at the same position in a document within the same
  100 ms.
- **Leaderless stores during partitions:** sloppy quorums accept writes on both sides.

A conflict exists only when updates are **concurrent** in the happens-before sense: neither replica
had seen the other's update when it made its own. Detecting that requires version vectors or similar
causal metadata (see [Time, Clocks & Ordering](time-clocks.md)); wall-clock timestamps cannot do it.

### Strategies

| Strategy | How it merges | Data loss? | Burden | Typical use |
|---|---|---|---|---|
| Last-writer-wins (LWW) | Keep the write with the highest timestamp (ties by replica id) | Yes: concurrent writes are dropped silently | None | Caches, presence, "last seen", Cassandra cells |
| Application merge on write | Database calls a merge handler when it detects a conflict | Depends on handler | Medium | Some multi-leader SQL setups |
| Siblings (merge on read) | Store keeps all concurrent versions (by version vector); the next reader merges and writes back | No, if the app merges correctly | High: every reader must handle siblings | Dynamo shopping cart, Riak |
| Operational transformation | Transform each incoming operation against concurrent ones so its intent is preserved | No | Very high to implement correctly; usually needs a central server | Google Docs-style editors |
| CRDTs | Data type defines a merge that is commutative, associative and idempotent | No (within the type's semantics) | Medium: pick the right type, accept metadata | Counters, sets, maps, collaborative documents, active-active databases |
| Avoid conflicts | Route all writes for a key to one leader (home region per user) | No | Routing logic, failover handling | Most "multi-region" systems in practice |

The last row is the most common real answer: partition ownership so that each record has one writer
at a time, and reserve merge machinery for data that truly needs concurrent writers.

### What makes a CRDT

Shapiro, Preguiça, Baquero and Zawirski formalized CRDTs in 2011. The guarantee is **strong eventual
consistency**: replicas that have received the same set of updates are in the same state, without any
coordination, regardless of the order in which updates arrived. Two equivalent styles:

**State-based (convergent, CvRDT).** Replicas periodically send their whole state; the receiver
merges with a `merge` function that is:

- **commutative:** merge(a, b) = merge(b, a), so order does not matter;
- **associative:** merge(a, merge(b, c)) = merge(merge(a, b), c), so grouping does not matter;
- **idempotent:** merge(a, a) = a, so duplicates do not matter;

and updates only move the state "upward" in that order. Mathematically the states form a
*join-semilattice* and merge is the least upper bound. The network can drop, reorder and duplicate
messages freely; gossip is enough. Cost: shipping whole states, which **delta-state CRDTs** fix by
shipping only the recently changed part, still mergeable with the same function.

**Operation-based (commutative, CmRDT).** Replicas broadcast operations; concurrent operations must
commute. Messages are small, but the delivery layer must deliver every operation **exactly once** and
in **causal order** (for example, a remove after the add it observed), which needs a reliable causal
broadcast with its own metadata.

```mermaid
flowchart LR
    subgraph SB["State-based"]
        R1["Replica A state"] -->|"send full or delta state"| M1["merge = join"]
        R2["Replica B state"] --> M1
    end
    subgraph OB["Operation-based"]
        P1["Replica A op"] -->|"causal, exactly-once broadcast"| AP["apply commuting ops"]
        P2["Replica B op"] -->|"causal, exactly-once broadcast"| AP
    end
```

### A CRDT catalog

#### G-Counter (grow-only counter)

One slot per replica; each replica increments only its own slot; value is the sum; merge takes the
per-slot maximum.

```python
class GCounter:
    def __init__(self, replica_id):
        self.id, self.p = replica_id, {}          # replica_id -> count

    def inc(self, n=1):
        self.p[self.id] = self.p.get(self.id, 0) + n

    def value(self):
        return sum(self.p.values())

    def merge(self, other):
        for r, c in other.p.items():
            self.p[r] = max(self.p.get(r, 0), c)
```

Why not a single integer with "add on merge"? Because merging the same state twice would double
count; max per slot is idempotent.

#### PN-Counter

Two G-Counters, one for increments (P) and one for decrements (N); value = P − N. Supports likes
and unlikes, stock adjustments, view counts. It can go negative: nothing in the type prevents it.

#### G-Set and 2P-Set

A **G-Set** only grows; merge is set union. A **2P-Set** (two-phase set) pairs an add-set with a
remove-set (tombstones); an element is present if added and not removed. Once removed, an element
can never be re-added, which is rarely what users want.

#### OR-Set (observed-remove set, add-wins)

Each add attaches a unique tag; a remove deletes only the tags it has **observed**. A concurrent add
carries a tag the remove never saw, so the element survives. This gives intuitive "add wins"
semantics and allows re-adding.

```python
import uuid

class ORSet:
    def __init__(self):
        self.adds = {}            # element -> set of unique tags
        self.removed = set()      # tags that have been removed (tombstones)

    def add(self, e):
        self.adds.setdefault(e, set()).add(uuid.uuid4().hex)

    def remove(self, e):
        self.removed |= self.adds.get(e, set())   # only tags observed locally

    def contains(self, e):
        return bool(self.adds.get(e, set()) - self.removed)

    def merge(self, other):
        for e, tags in other.adds.items():
            self.adds.setdefault(e, set()).update(tags)
        self.removed |= other.removed
```

```mermaid
sequenceDiagram
    participant A as Replica A
    participant B as Replica B
    Note over A,B: Both have milk with tag t1
    A->>A: remove milk (removes observed tag t1)
    B->>B: add milk again (new tag t2)
    A->>B: sync state
    B->>A: sync state
    Note over A,B: t1 removed, t2 alive. Milk is present on both - add wins.
```

Optimized variants (for example using version vectors and "dots" instead of unbounded tombstone
sets) keep metadata proportional to the number of replicas rather than the number of operations.

#### LWW-Register and MV-Register

An **LWW-Register** stores `(value, timestamp, replica_id)` and keeps the greatest pair. It is a valid
CRDT (it converges), but convergence is not the same as preserving intent: concurrent writes are
discarded. Use Lamport or hybrid logical timestamps, not raw wall clocks, so a fast clock cannot win
forever.

An **MV-Register** (multi-value register) keeps *all* concurrent values, tracked with version vectors,
and lets the application or the user choose. A later write that has seen all of them replaces them.
This is exactly Dynamo's siblings, expressed as a CRDT.

#### Maps and JSON documents

A CRDT **map** composes CRDTs: each key holds a nested CRDT (counter, register, set, map), and the key
set itself behaves like an OR-Set. Automerge and Yjs expose JSON-like documents built this way, so an
application edits ordinary-looking objects and gets merge semantics per field.

#### Sequence CRDTs (RGA and friends)

Collaborative text needs a list where people insert and delete at positions concurrently. Indexes do
not work: "insert at position 5" means different things on different replicas. Sequence CRDTs give
every element a **unique, immutable identifier** and express inserts relative to identifiers.

**RGA** (replicated growable array) as an example:

- Each character gets an id `(counter, replica_id)`, ordered by counter, then replica id. The counter
  is a Lamport timestamp (greater than any id the replica has seen), so an insert always has a larger
  id than the elements that existed when it was made.
- An insert says "insert this character after the element with id X".
- When two replicas insert after the same X concurrently, the one with the greater id goes first,
  a deterministic rule all replicas apply identically.
- A delete marks the element as a tombstone (it must remain, since later inserts may reference it).

Other designs (Logoot, LSEQ, Treedoc, YATA used by Yjs) differ in how they generate identifiers and
order concurrent inserts, which affects metadata size and anomalies such as interleaving: two users
typing words at the same position can see their characters interleave letter by letter with some
algorithms. Newer ones are designed to avoid it, such as
[Fugue](https://arxiv.org/abs/2305.00583).

### OT versus CRDTs for collaborative editing

**Operational transformation** keeps operations index-based ("insert 'a' at 5") and, when operations
arrive concurrently, transforms one against the other ("the other user inserted 3 characters before
position 5, so my insert moves to 8"). Getting the transformation functions correct for every pair of
operation types is notoriously hard; many published OT algorithms were later shown to be wrong in
peer-to-peer settings. Practical OT systems, including the lineage behind Google Docs, avoid the hard
cases by routing all operations through a **central server** that defines one total order.

| | Operational transformation | CRDTs |
|---|---|---|
| Topology | Usually requires a central server to order operations | Works peer-to-peer, offline, any topology |
| Operation identity | Positions (indexes), transformed on arrival | Unique ids per element |
| Correctness | Hard; transformation properties are easy to violate | Proven by construction (commutative merge) |
| Metadata | Small; server holds the history | Per-element ids and tombstones; larger |
| Offline and long divergence | Painful: long histories to transform | Natural: merge whenever connected |
| Server role | Authority; easy to add access control and validation | Optional; relay and storage |
| Examples | Google Docs lineage, many classic editors | Automerge, Yjs, Riak data types, Redis active-active |

### Figma's CRDT-inspired approach

Figma's multiplayer system is a useful counterpoint. Figma's engineering team describes it as
**inspired by CRDTs but not a true CRDT**: because a central server is the authority, they could
simplify. Each object property behaves like a last-writer-wins register ordered by the server, so two
people changing *different* properties of the same shape never conflict, and only simultaneous edits
of the *same* property pick a winner. Clients apply their own changes optimistically and reconcile
with the server's acknowledgments. Object ordering within a parent uses fractional indexing. The
lesson: if you have a server anyway, you can use CRDT ideas where they help (per-property merge,
idempotent operations) and a central order where it simplifies. See [Figma](../real-world/figma.md).

## How it works under the hood

### Garbage collection and causal stability

Tombstones and per-operation tags can only be discarded once **every** replica has seen the
corresponding operation, a property called *causal stability*. With a fixed set of always-connected
replicas you can track this with version vectors and prune. With an unknown or open set of replicas
(phones that may come back online after months), you can never be sure, so systems either keep
tombstones forever, compact them on a server that defines an epoch (clients older than the epoch must
resync from a snapshot), or accept rare anomalies.

### Metadata math

A naive sequence CRDT storing a 16-byte id per character for a 100,000-character document needs
1.6 MB of ids for 100 KB of text, a 16× overhead, before counting tombstones from deletions. Practical
libraries compress aggressively: they store runs of consecutive characters typed by one user as a
single id range and use columnar, delta-encoded storage, bringing overhead down dramatically for
typical editing patterns. [Eg-walker](https://arxiv.org/abs/2409.14252) goes further: it stores the
plain text plus an operation log and builds the CRDT structure only while merging concurrent edits,
so a document with no concurrency costs almost nothing extra in memory. The point for design reviews: CRDT document size grows with edit
*history*, not just current content, so long-lived documents need compaction or snapshotting.

## Trade-offs

### When to use which conflict strategy

| Data | Recommended strategy | Why |
|---|---|---|
| Counters (likes, views) | PN-Counter | Increments commute; no conflict at all |
| Tags, members, cart items | OR-Set | Add-wins matches user expectation |
| Profile fields | LWW-Register per field (with HLC), or MV-Register if edits matter | Per-field LWW limits loss to true same-field races |
| Rich text and documents | Sequence CRDT (Yjs, Automerge) or server-ordered OT | Concurrent typing must merge character by character |
| Design canvas objects | Per-property LWW with server ordering (Figma-style) | Few true conflicts; simple and fast |
| Account balance, inventory with a floor | Not a CRDT: single leader, consensus, or escrow | Non-negativity is a global invariant |
| Unique usernames, seat assignment | Not a CRDT: linearizable compare-and-set | Uniqueness needs agreement |

### Invariants CRDTs cannot protect

CRDTs converge, but they cannot enforce constraints that depend on the global state. A bank balance
modeled as a PN-Counter with balance 100 can accept a 70 debit in region A and an 80 debit in region B
concurrently; both are locally valid, the merged balance is −50. No merge function can fix that after
the fact, because either debit alone was fine; the *combination* is the violation. The options are:

- **Coordinate** for that operation (route debits to a single leader, or use consensus).
- **Escrow / bounded counters:** split the allowed amount into per-replica allowances (region A may
  spend up to 50, region B up to 50) and coordinate only to transfer allowance. Debits within the
  local allowance need no coordination.
- **Accept and compensate:** allow the overdraft and run a business process (fee, reversal, alert),
  as banks have done with offline card transactions for decades.

Uniqueness (two people claiming the same username) and referential integrity (deleting a folder
while someone adds a file to it) are the other common invariants that need coordination or carefully
chosen semantics.

## Numbers to remember

- G-Counter state: one integer per replica that has ever incremented. With 5 regions, 5 integers; with
  1 million client-side replicas, 1 million integers, which is why counters are keyed by server
  replica, not by client.
- Naive sequence CRDT overhead: ~10–20 bytes of id per character before compression; production
  libraries reduce this substantially through run-length and columnar encoding.
- Multi-region async replication lag (the conflict window): typically tens to hundreds of ms, up to
  minutes during incidents. Offline clients: hours to months.
- Op-based CRDTs need exactly-once causal delivery; state-based ones tolerate loss, reordering and
  duplication.

## Failure modes and gotchas

- **LWW with wall clocks:** a replica with a fast clock wins every conflict for the duration of its
  skew. Use logical or hybrid timestamps.
- **Converged but wrong:** an add-wins set resurrects an item the user deliberately removed because
  another device concurrently edited it. Choose add-wins or remove-wins deliberately per use case.
- **Tombstone growth:** sets and sequences grow without bound under churn; plan compaction and
  snapshotting from day one.
- **Duplicate delivery to op-based CRDTs:** an increment applied twice is a wrong count. Either
  guarantee exactly-once delivery with operation ids or use state-based or delta-state types.
- **Schema evolution:** changing a field from a register to a counter in a deployed fleet of offline
  clients is a migration problem across every replica, not just the server.
- **Security and validation:** in a peer-to-peer CRDT, any peer can produce any operation. If you
  need permissions or validation, keep a server in the path that checks operations.
- **Interleaving anomalies** in some sequence CRDTs, where concurrent insertions at the same spot
  interleave character by character.

## In the real world

- **Riak** shipped convergent [data types](https://docs.riak.com/riak/kv/latest/developing/data-types/)
  (counters, sets, maps, registers, flags) on top of its Dynamo-style store.
- **Redis Enterprise** uses CRDTs for [Active-Active geo-distributed databases](https://redis.io/docs/latest/operate/rs/databases/active-active/),
  letting each region accept writes with defined merge semantics per data type.
- **Automerge** ([automerge.org](https://automerge.org/)) and **Yjs** ([github.com/yjs/yjs](https://github.com/yjs/yjs))
  are the leading open-source CRDT libraries for collaborative and local-first apps.
- **Figma** explains its server-authoritative, CRDT-inspired design in
  [How Figma's multiplayer technology works](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/).
- **crdt.tech** ([crdt.tech](https://crdt.tech/)) collects papers, implementations and talks.
- **Amazon Dynamo** used vector-clock siblings with application merge for the shopping cart; see
  [our Dynamo page](../papers/dynamo.md).

!!! tip "Principal's lens"
    Conflict resolution is a product decision disguised as a database setting. Before choosing a
    mechanism, write down for each piece of user-visible state what a user would expect after
    concurrent edits, and which invariants must never be violated. Then minimize the surface that
    needs merging: assign home regions or owners so most data has a single writer, use CRDTs for the
    collaborative core where concurrency is the feature, and keep coordination for the handful of
    invariants (money, uniqueness, quotas) that cannot be merged. Finally, plan the lifecycle:
    document compaction, tombstone GC, client version skew and data migrations are where CRDT
    systems actually cost engineering time.

## Interview angle

CRDTs come up in collaborative editors, multi-region active-active designs, offline-first mobile
apps, distributed counters and shopping carts. Strong answers explain why LWW loses data, choose a
specific CRDT per field, mention metadata and tombstone costs, and identify the invariants that need
coordination instead.

1. Design a "like" counter replicated across three regions with local writes. Why does a G-Counter
   use max per slot rather than addition?
2. How would you build a shopping cart that never loses an added item during a partition?
3. Compare OT and CRDTs for a Google Docs-like editor. Which would you choose and why?
4. Can you implement a bank account as a CRDT? What would you do instead?
5. How do you bound the growth of CRDT metadata in a long-lived document?

## Check yourself

??? question "Why must a state-based CRDT's merge be idempotent, commutative and associative?"
    Because gossip may deliver states duplicated (idempotent), in any order (commutative), and merged
    in any grouping (associative). With all three, every replica that has seen the same updates
    reaches the same state regardless of network behavior.

??? question "Two replicas concurrently remove and re-add the same element of an OR-Set. What is the result?"
    The element is present. The remove deletes only tags it observed; the concurrent add created a
    new tag the remove never saw, so after merging that tag is still alive. OR-Sets have add-wins
    semantics.

??? question "Is an LWW-Register a CRDT? Why might it still be a poor choice?"
    Yes: merging by maximum (timestamp, replica id) is commutative, associative and idempotent, so it
    converges. But it discards all but one concurrent write, so user edits can be lost, and with wall
    clocks the winner may not even be the later write.

??? question "Why do sequence CRDTs use unique element ids instead of indexes?"
    Indexes shift as other users insert and delete, so "position 5" means different things on
    different replicas. Unique immutable ids let an insert say "after element X", which every replica
    interprets identically, with a deterministic rule to order concurrent inserts after the same X.

??? question "Why can't a PN-Counter enforce balance ≥ 0, and what are the alternatives?"
    Each replica can only check its local view; two concurrent debits can each be valid locally but
    jointly overdraw. Alternatives: coordinate debits through a single leader or consensus, split the
    balance into per-replica escrow allowances, or allow overdraft and compensate afterwards.

??? question "When can tombstones in a CRDT be safely garbage-collected?"
    When the operation they record is causally stable: every replica has seen it, so no future
    operation can reference the deleted element. With open or long-offline replica sets this is hard
    to know, so systems compact at a server-defined epoch and force very stale clients to resync.

## Further reading

- [A comprehensive study of Convergent and Commutative Replicated Data Types (Shapiro et al.)](https://inria.hal.science/inria-00555588)
- [CRDTs: The Hard Parts (Kleppmann)](https://martin.kleppmann.com/2020/07/06/crdt-hard-parts-hydra.html)
- [crdt.tech: papers, implementations and talks](https://crdt.tech/)
- [How Figma's multiplayer technology works](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/)
- [Automerge](https://automerge.org/) and [Yjs](https://docs.yjs.dev/)
- [Dynamo: Amazon's Highly Available Key-value Store](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)
- [Redis Active-Active databases](https://redis.io/docs/latest/operate/rs/databases/active-active/)
