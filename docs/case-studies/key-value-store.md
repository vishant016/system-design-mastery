# Design a Distributed Key-Value Store

!!! abstract "The problem in one minute"
    Build a Dynamo-style key-value store: `get(key)` and `put(key, value)` over hundreds of commodity
    nodes, always writable even during node failures and network partitions, with tunable
    consistency per request. The design combines a handful of classic techniques, each solving one
    specific problem: consistent hashing with virtual nodes for partitioning, N/R/W quorums for
    replication, sloppy quorums and hinted handoff for availability under failure, vector clocks or
    last-write-wins for conflicting versions, Merkle trees for repairing divergence, gossip for
    membership, and an LSM-tree storage engine on each node for fast writes. The interview test is
    whether you can explain *why* each piece exists and what it costs, not just list them.

This case study builds on the [Dynamo paper](../papers/dynamo.md) and its descendants
([Cassandra](../papers/cassandra.md), Riak). Pair it with the
[consistent hashing lab](../labs/consistent-hashing.md) and the [quorum explorer](../labs/quorum.md).

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
|---|---|---|
| What is the data model? | Opaque values up to 1 MB keyed by strings up to 256 B; no range scans needed across keys | Hash partitioning is enough |
| Value size distribution? | Median ~1 KB, mean ~10 KB | Storage and network sizing |
| Data volume? | ~10 billion keys, ~100 TB of logical data | Cluster size |
| Traffic? | 1M reads/s and 300K writes/s at peak | Per-node load |
| Read/write latency target? | p99 under 10 ms within a region | Quorum sizes, storage engine |
| Consistency? | Tunable per request; default favors availability (eventual consistency); some callers want read-your-writes | N/R/W design |
| Must writes succeed during network partitions? | Yes. "Always writable" is the key product requirement, like a shopping cart | AP design, conflict handling |
| Multi-datacenter? | Yes, eventually; start with one region of three availability zones | Replica placement |
| Transactions, secondary indexes? | No | Keeps the design focused |

## 2. Requirements

**Functional**

- `put(key, value, [context])`, `get(key) -> (values, context)`, `delete(key)`.
- Per-request consistency level (ONE, QUORUM, ALL) and optional TTL.
- Conflict handling: either last-write-wins, or return all concurrent versions (siblings) for the
  client to merge.

**Non-functional**

- Availability: writes succeed if any healthy node is reachable (with the weakest settings).
- Durability: a write acknowledged at W=2 survives the loss of any single node. It is lost only if
  both acknowledging replicas lose their disks before the third replica receives the write (through
  the original request, hinted handoff or repair).
- Latency: p99 under 10 ms for QUORUM in a region.
- Horizontal scalability: adding nodes increases capacity roughly linearly with minimal data movement.
- Operability: rolling restarts, node replacement and rebalancing without downtime.

**Out of scope**

- Multi-key transactions, secondary indexes, range queries across partitions, strong
  linearizability (that would be a consensus-based store; see [consensus](../distributed/consensus.md)).

## 3. Back-of-the-envelope estimates

**Storage.**

$$
10^{10} \text{ keys} \times 10 \text{ KB} = 10^{14} \text{ B} = 100 \text{ TB logical}
$$

With replication factor N=3: 300 TB. LSM compaction needs temporary headroom (up to 2x for size-tiered
compaction on the largest tables, much less with leveled compaction), so plan disks at ~50% full:
600 TB raw SSD. With 8 TB of NVMe per node:

$$
\frac{600 \text{ TB}}{8 \text{ TB/node}} \approx 75 \text{ nodes}
$$

Round up to ~100 nodes for failure headroom and to keep per-node data small enough that rebuilding a
node takes hours, not days (streaming 3 TB at ~200 MB/s ≈ 4 hours).

**Operations per node.** Each logical write goes to N=3 replicas; each QUORUM read contacts R=2
replicas (plus occasional read repair):

$$
\frac{300\text{K} \times 3 + 1\text{M} \times 2}{100 \text{ nodes}} = \frac{2.9\text{M}}{100} \approx 29\text{K replica ops/s per node}
$$

Comfortable for an LSM engine on NVMe, provided reads mostly hit page cache or a block cache.

**Network.** Writes: 300K/s x 10 KB x 3 replicas = 9 GB/s cluster-wide, ~90 MB/s per node (~0.7 Gbit/s).
Reads: 1M/s x 10 KB x 2 = 20 GB/s cluster-wide (digest reads cut this: only one replica returns the full
value; others return a hash). Use 25 Gbit NICs.

**Memory.** Bloom filters at ~10 bits per key: \( 10^{10} \times 3 \times 10 \text{ bits} \approx 37.5 \text{ GB} \)
across the cluster, ~0.4 GB per node. Memtables: a few hundred MB per node. The rest is page and block
cache for hot data.

## 4. API design

```text
Get(GetRequest{ key, consistency: ONE | QUORUM | ALL })
  -> GetResponse{ values: [bytes], context: opaque_causal_context }

Put(PutRequest{ key, value, context: opaque_causal_context?, consistency, ttl_seconds? })
  -> PutResponse{ context }

Delete(DeleteRequest{ key, context, consistency }) -> DeleteResponse{}
```

The `context` is the version information (a vector clock, or a timestamp under LWW). Clients pass back
the context they read when they write, which tells the store "this write supersedes what I saw". A
`get` that returns more than one value means concurrent writes happened; the client merges them and
writes back with the combined context.

Clients can be **partition-aware** (they hold the ring and send requests directly to a replica, saving a
hop) or **generic** (any node accepts the request and acts as coordinator). Partition-aware clients are
faster; generic clients are simpler. Offer both.

## 5. Data model

Inside the store each key maps to one or more **versions**:

| Field | Type | Purpose |
|---|---|---|
| `key` | bytes | Hashed onto the ring for placement |
| `value` | bytes | Opaque to the store |
| `version` | vector clock or timestamp | Ordering and conflict detection |
| `tombstone` | bool | Deletes are writes of a marker, not physical removal |
| `expires_at` | timestamp, optional | TTL |

On disk each node stores its key ranges in an LSM tree (section 7.5). Metadata the cluster needs:

- **Ring:** list of virtual-node tokens and their owner nodes.
- **Membership:** node ID, address, status (joining, normal, leaving, down), heartbeat version.
- **Hints:** writes held for temporarily unreachable replicas.

## 6. High-level design

```mermaid
flowchart LR
    CL["Client library<br/>ring-aware"] --> COORD["Coordinator node<br/>any node or a replica"]
    subgraph RING["Ring of nodes, 3 AZs"]
        COORD --> N1["Node A<br/>vnodes on ring"]
        COORD --> N2["Node B"]
        COORD --> N3["Node C"]
        N4["Node D"]
        N5["Node E"]
    end
    N1 <-.->|"gossip"| N4
    N2 <-.->|"gossip"| N5
    N3 <-.->|"Merkle anti-entropy"| N1
    COORD -.->|"hint if replica down"| N4
    subgraph ENGINE["Storage engine per node"]
        WAL["Commit log"] --> MEM["Memtable"]
        MEM --> SST["SSTables<br/>with Bloom filters"]
    end
    N1 --- ENGINE
```

**Placement.** Hash the key onto a ring (for example, the top 64 bits of a 128-bit hash). The first N
distinct *physical* nodes clockwise from the key, skipping vnodes that belong to a node already chosen
and preferring different availability zones, form the key's **preference list**.

**Write path.** The coordinator assigns a new version, forwards the write to all N replicas in the
preference list, and returns success once W have acknowledged. Each replica appends to its commit log,
updates its memtable and acknowledges.

**Read path.** The coordinator sends a full read to the replica most likely to be fastest and digest
reads to others, waits for R responses, and compares them. If they agree it returns the value. A digest
mismatch only says "different", not "older", so the coordinator then fetches the full versions from the
disagreeing replicas; it returns the newest (or all concurrent siblings) and asynchronously writes the newest
back to the stale replica (**read repair**).

```mermaid
sequenceDiagram
    participant C as Client
    participant K as Coordinator
    participant A as Replica A
    participant B as Replica B
    participant D as Replica C
    Note over K: Write with N=3 W=2
    C->>K: put(k, v, ctx)
    K->>K: new version from ctx
    par fan-out to replicas
        K->>A: write(k, v, ver)
    and
        K->>B: write(k, v, ver)
    and
        K->>D: write(k, v, ver)
    end
    A-->>K: ack (log + memtable)
    B-->>K: ack
    K-->>C: ok after 2 acks
    D-->>K: ack (late, still applied)
    Note over K: Read with R=2
    C->>K: get(k)
    K->>A: read full value
    K->>D: read digest
    A-->>K: v at ver 5
    D-->>K: digest of ver 4
    K-->>C: v at ver 5
    K-)D: read repair, write ver 5
```

## 7. Deep dives

### 7.1 Partitioning: consistent hashing with virtual nodes

With `hash(key) mod nodes`, adding one node to 100 remaps ~99% of keys. Consistent hashing places nodes
and keys on the same hash ring; each key belongs to the next node clockwise, so adding a node moves only
the keys between it and its predecessor, about 1/N of the data. See
[partitioning and consistent hashing](../building-blocks/partitioning.md).

Plain consistent hashing with one point per node has two problems: load imbalance (random arc lengths
vary a lot) and lumpy recovery (when a node dies, its whole range lands on one neighbor). **Virtual
nodes** fix both. Each physical node owns many tokens scattered around the ring, so:

- Load evens out: the standard deviation of load shrinks roughly with \( 1/\sqrt{v} \) for v vnodes
  per node.
- A failed node's ranges are spread across many survivors, so recovery streams from many peers in
  parallel.
- Heterogeneous hardware is easy: a node with twice the disk gets twice the tokens.

The cost: more ranges means more Merkle trees, more streaming sessions, and a higher chance that losing
any two nodes loses some range entirely (every node shares ranges with many others). Cassandra
historically defaulted to 256 tokens per node and later lowered the default to 16, using a smarter
token allocation algorithm to keep balance with fewer tokens. **Decision:** 16–32 vnodes per node with a
balance-aware allocator.

Try adding and removing nodes in the [consistent hashing lab](../labs/consistent-hashing.md) to see how
vnodes change the spread.

### 7.2 Replication and N/R/W quorums

N is the replication factor, W the number of acknowledgments a write needs, R the number of responses a
read needs. If \( R + W > N \), every read quorum overlaps every write quorum in at least one node, so a
read will see the latest *quorum-acknowledged* write, as long as the quorums are drawn from the same
N nodes (which sloppy quorums break, see 7.3).

| Setting (N=3) | Write latency | Read latency | Guarantee | Use for |
|---|---|---|---|---|
| W=1, R=1 | Fastest replica | Fastest replica | Eventual only | Caches, metrics, idempotent logs |
| W=2, R=2 | 2nd fastest | 2nd fastest | Overlapping quorums (read your quorum writes) | Default |
| W=3, R=1 | Slowest replica | Fastest | Overlap, but a write fails if any replica is down | Read-heavy, rarely written data |
| W=1, R=3 | Fastest | Slowest | Overlap, reads fail if any replica down | Rare |

**Decision:** N=3 across three availability zones, default W=2, R=2. Clients can relax to ONE per
request.

Important subtleties to raise in an interview:

- **Quorum overlap is not linearizability.** Concurrent reads during an in-flight write can see the
  new value and then the old one; a write that fails (fewer than W acks) may still be partially applied
  and later read. If you need linearizable reads, you need consensus per key range (as
  [Amazon DynamoDB](https://www.usenix.org/conference/atc22/presentation/elhemali) does with Multi-Paxos
  per partition), not quorums. See [consistency models](../distributed/consistency-models.md).
- **Tail latency is set by the R-th or W-th fastest replica.** Use **speculative retry**: if a replica
  has not answered by its p95 latency, send the read to another replica. Cheap insurance against one slow
  disk.
- **Digest reads** cut bandwidth: one replica returns the value, the others return a hash.

Explore the overlap visually in the [quorum explorer](../labs/quorum.md).

### 7.3 Sloppy quorum and hinted handoff

Strict quorums lose availability: if two of a key's three replicas are unreachable, W=2 writes fail. The
Dynamo design chose availability: the coordinator writes to the first N **healthy** nodes on the ring,
even if some are not in the key's home preference list. A node that receives a write on behalf of a
down replica stores it with a **hint** ("this belongs to node B") in a separate local store. When gossip
reports B is back, the holder streams the hinted writes to B and deletes them.

```mermaid
sequenceDiagram
    participant K as Coordinator
    participant A as Replica A
    participant B as Replica B (down)
    participant D as Replica C
    participant E as Node E (next on ring)
    K->>A: write(k, v)
    K-xB: write(k, v) times out
    K->>D: write(k, v)
    K->>E: write(k, v, hint for B)
    A-->>K: ack
    D-->>K: ack
    K-->>K: W=2 reached
    E-->>K: ack (hint stored)
    Note over B,E: Later, gossip marks B as up
    E->>B: replay hinted writes
    B-->>E: ack
    E->>E: delete hint
```

The costs, which a strong answer names:

- **Sloppy quorums break the overlap guarantee.** A write acknowledged by A and E plus a read served by
  B and C (after B returns but before hints are replayed) may miss the write even though R + W > N.
- **Hints accumulate.** If B is down for hours, E's hint store grows and replay causes a load spike.
  Cap hint retention (for example, three hours) and fall back to anti-entropy repair for longer outages.
- **Hints are best effort.** If E dies before replaying, only Merkle repair saves you.
- **Not every descendant does this.** Cassandra also stores hints, but a hint does not count toward ONE,
  QUORUM or ALL (only toward the special level ANY), so its quorums stay strict and a QUORUM write fails
  when two of three replicas are down. Say which behavior you are choosing.

### 7.4 Conflicting versions: vector clocks vs last-write-wins

With sloppy quorums and concurrent clients, two writes to the same key can be accepted by different
replicas without either seeing the other. You need a rule for what happens next.

=== "Vector clocks with siblings"

    Each version carries a vector of `(node, counter)` pairs. Version X descends from Y if every counter
    in X is at least the one in Y; otherwise they are concurrent. On read, the store returns all
    concurrent versions (siblings) and their merged context; the application merges (for a cart, union
    the items) and writes back.

    - Pros: no lost updates; the application decides semantics.
    - Cons: every client must implement merge logic; clocks grow with the number of coordinators
      (Dynamo truncated old entries past a threshold, which can produce false conflicts); deletes
      inside merges are tricky (a removed cart item can reappear unless removals are tracked).
      See [time, clocks and ordering](../distributed/time-clocks.md).

=== "Last-write-wins (LWW)"

    Each write carries a timestamp; the highest timestamp wins, per key or per column (Cassandra applies
    LWW per cell).

    - Pros: simple, no client logic, no siblings, small metadata.
    - Cons: concurrent writes silently lose data; correctness depends on clock synchronization (a node
      with a clock running fast can "win" for minutes); deletes can be undone by a late write with a
      larger timestamp.

=== "CRDTs"

    Values are data types with a merge function that is commutative, associative and idempotent
    (counters, sets, maps). Replicas merge automatically.

    - Pros: no lost updates and no client merge code.
    - Cons: only for data that fits a CRDT type; metadata overhead for some types (observed-remove
      sets carry tags). See [CRDTs and conflict resolution](../distributed/crdts.md).

| Approach | Lost updates | Client complexity | Metadata | Clock dependency |
|---|---|---|---|---|
| Vector clocks + siblings | None | High | Grows with writers | None |
| LWW | Possible on concurrency | None | One timestamp | High |
| CRDT types | None | Low | Type-dependent | None |

**Decision:** LWW as the default (most keys have a single writer, e.g. a session owned by one user),
with an opt-in per table for siblings or CRDT types where concurrent writes are expected. Riak's
documentation on [causal context](https://docs.riak.com/riak/kv/latest/learn/concepts/causal-context/index.html)
is a good practical reference for the sibling model.

### 7.5 Storage engine: an LSM tree on each node

The workload is write-heavy and must survive power loss. A log-structured merge tree turns random writes
into sequential I/O (see [relational databases and storage engines](../building-blocks/databases-relational.md)
for the B-tree comparison).

```mermaid
flowchart TB
    W["Write"] --> LOG["Commit log append<br/>group commit, fsync"]
    LOG --> MT["Memtable<br/>sorted skip list"]
    MT -->|"full at 64 to 256 MB"| IMM["Immutable memtable"]
    IMM -->|"flush"| L0["Level 0 SSTables"]
    L0 -->|"compaction"| L1["Level 1 SSTables"]
    L1 -->|"compaction"| L2["Level 2 and below<br/>10x larger per level"]
    R["Read"] --> MT
    R --> BF["Bloom filter per SSTable"]
    BF -->|"maybe present"| IDX["Block index"]
    IDX --> BLK["Data block<br/>block cache"]
```

**Write.** Append the mutation to the commit log (sequential; batch several writes per fsync with group
commit, trading a few milliseconds of latency for much higher throughput), insert into the in-memory
memtable, acknowledge. When the memtable fills, freeze it, start a new one, and flush the frozen one as an
immutable sorted file (SSTable). The commit log segment can then be discarded.

**Read.** Check the memtable, then SSTables from newest to oldest. Each SSTable has a **Bloom filter**:
at ~10 bits per key it answers "definitely not here" with about a 1% false-positive rate, so a read
for a key present in one SSTable touches, in expectation, that one file plus about 1% of the others.
A sparse index locates the block; a block cache keeps hot blocks in memory. Try sizing filters in the
[Bloom filter lab](../labs/bloom-filter.md).

**Compaction** merges SSTables, discards overwritten versions and expired tombstones, and bounds the
number of files a read must consult.

| Strategy | Write amplification | Read amplification | Space amplification | Good for |
|---|---|---|---|---|
| Size-tiered | Low | Higher (many overlapping files) | Up to 2x during big compactions | Write-heavy, append-mostly |
| Leveled | Higher (data rewritten ~10x per level) | Low (one file per level) | ~10% | Read-heavy, update-heavy |
| Time-window | Low | Low for time-ordered reads | Low | TTL'd time-series data |
| Unified (Cassandra 5.0+) | Tunable between size-tiered and leveled | Tunable | Tunable | Mixed or changing workloads; sharded, so big compactions run in parallel |

**Decision:** leveled compaction by default (our reads outnumber writes 3:1 and keys are updated in
place), time-window compaction for TTL-heavy tables. If you run Cassandra 5.0 or later rather than
building your own engine, its docs recommend the
[unified compaction strategy](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/compaction/ucs.html)
for most workloads; you set the same trade-off with a scaling parameter instead of switching strategy. The [RocksDB wiki](https://github.com/facebook/rocksdb/wiki)
and [LevelDB implementation notes](https://github.com/google/leveldb/blob/main/doc/impl.md) document these
engines well.

!!! danger "Tombstones and the zombie-data problem"
    A delete writes a tombstone. Compaction may drop a tombstone after a grace period (Cassandra's
    `gc_grace_seconds` defaults to 10 days). If a replica was down for longer than that period and
    never repaired, it still holds the old value, and after the tombstone is purged elsewhere, repair
    copies the old value back: deleted data rises from the dead. The rule is that **full anti-entropy
    repair must complete on every range more often than the tombstone grace period.** This is a
    favorite principal-level gotcha.

### 7.6 Anti-entropy with Merkle trees

Hinted handoff and read repair fix most divergence, but not data that is never read and hints that were
lost. Each node builds a **Merkle tree** per key range: leaves hash buckets of keys, parents hash their
children. Two replicas compare roots; if equal, the range is identical, done. If not, they descend only
into differing children, so the data exchanged is proportional to the *differences*, not the range
size.

Costs: building trees requires reading the data (schedule it, throttle it); trees must be rebuilt as data
changes; with many vnodes there are many trees. Run repair incrementally and continuously, range by range,
with a scheduler that guarantees each range is repaired within the tombstone grace period. Cassandra left
this to external tools for years; release 5.0.8 (2026) added a built-in
[auto-repair scheduler](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/auto_repair.html).

### 7.7 Membership and failure detection with gossip

There is no leader that knows the cluster state. Every second, each node picks a random peer and exchanges
its view: for every node, a heartbeat counter and status, plus the ring tokens. Newer information wins.
Information spreads epidemically: it reaches all N nodes in about \( O(\log N) \) rounds, a few seconds
for hundreds of nodes, and the per-node cost is constant.

Failure detection is local and probabilistic. Instead of a fixed timeout, use an accrual detector (the
phi accrual detector used by Cassandra): track inter-arrival times of heartbeats from each peer and
compute a suspicion level that rises the longer a heartbeat is overdue relative to that peer's history.
Different consumers act at different thresholds. See [failure modes and detection](../distributed/failure-modes.md).

Two separate concepts that candidates often conflate:

- **Temporary failure** (node unreachable): handled by sloppy quorum and hints. The ring does not change.
- **Permanent membership change** (node added, decommissioned, replaced): an explicit operator action
  that changes token ownership and streams data. Dynamo deliberately did not trigger rebalancing from
  failure detection, because transient outages are common and rebalancing is expensive.

Seed nodes (a few well-known addresses) bootstrap gossip for new nodes and reduce the chance of a
partitioned gossip view.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks next |
|---|---|---|---|
| v1 | 3 nodes, 1 TB | N=3 on three nodes, every node holds everything, quorum reads and writes | Capacity of a single node |
| v2 | 30 nodes, 30 TB | Vnodes, gossip, hinted handoff, scheduled repair | Compaction falling behind under write bursts; repair duration |
| v3 | 100+ nodes, 100+ TB, 3 AZs | AZ-aware placement, speculative retry, leveled compaction, incremental repair, per-table conflict policy | Multi-region latency for global users |
| v4 | Multiple regions | Per-region replica sets (for example 3+3), LOCAL_QUORUM for latency, async cross-region replication | Cross-region conflicts (LWW across regions needs good clocks or CRDTs) |

Adding a node: assign it tokens, it streams the affected ranges from current owners (throttled), then
starts serving. During streaming, writes for moving ranges go to both old and new owners so nothing is
lost.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Single node crash | Its ranges have N-1 replicas; quorum still possible | Gossip / phi detector | Sloppy quorum, hints, replace node and stream from many peers (vnodes) |
| Whole AZ down | One replica of every range lost | Gossip, infra alerts | AZ-aware placement means QUORUM still succeeds with 2 of 3 |
| Network partition | Both sides accept writes (sloppy quorum) | Gossip views disagree | Conflict resolution on heal: LWW or siblings; anti-entropy |
| Slow disk on one node | Tail latency for every range it serves | Per-replica latency percentiles | Speculative retry; dynamic snitch routes reads away |
| Compaction backlog | Read amplification grows, latency rises, disk fills | Pending compactions, SSTable count per read | Throttle ingest, add capacity, tune compaction concurrency |
| Long outage beyond hint window | Replica missing writes | Hint drops counter | Mandatory repair before rejoin |
| Repair not run within tombstone grace | Deleted data resurrects | Repair age per range | Repair scheduler with SLO; alert on overdue ranges |
| Clock skew with LWW | Newer write loses to older one | NTP offset monitoring | Tight clock sync, reject writes from nodes with large offset, use siblings for sensitive tables |
| Hot key | One replica set overloaded | Per-partition QPS | Client-side caching, key splitting by the application, read from any replica at ONE |
| Large partitions or values | GC pauses, slow streaming | Partition size histograms | Enforce value size limits, guide key design |

## 10. Trade-offs and alternatives

- **Leaderless (this design) vs leader-per-partition:** leaderless gives write availability during
  partitions and no failover pause, at the cost of conflicts and weaker consistency. Leader-per-partition
  with consensus (DynamoDB, Spanner, CockroachDB, TiKV) gives linearizability and simpler semantics, with
  brief unavailability during leader election and higher write latency. Most new systems in the 2020s
  chose leaders; leaderless still shines for always-writable, multi-region, append-friendly workloads.
  See [CAP and PACELC](../distributed/cap-pacelc.md).
- **LSM vs B-tree:** LSM wins for writes and compression; B-trees give more predictable reads and no
  compaction debt.
- **Vnodes vs fixed partitions:** an alternative is a fixed large number of partitions (for example,
  4,096) assigned to nodes by a placement service. Simpler reasoning and easier rebalancing control; it
  introduces a placement service that must be highly available.
- **Gossip vs a coordination service:** gossip has no central dependency but converges slowly and can
  hold inconsistent views; a coordination service (ZooKeeper or etcd) gives an authoritative view at the
  cost of a dependency. See [Chubby and ZooKeeper](../papers/chubby-zookeeper.md).

!!! tip "Principal's lens"
    - **Tunable consistency moves complexity to your users.** Every team that picks ONE for speed
      inherits stale reads and lost-update bugs. Give strong defaults (QUORUM, LWW off for tables where
      concurrent writes happen), and make the weaker options explicit and named.
    - **Repair is not optional maintenance; it is part of correctness.** The tombstone grace rule turns a
      skipped repair into data corruption. Own it with a scheduler, an SLO and an alert.
    - **Operational cost dominates.** Node replacement time, compaction tuning, repair duration and
      upgrade safety decide whether a team of five can run 500 nodes. Keep per-node data small enough to
      rebuild in hours.
    - **Know when not to build it.** A managed store (DynamoDB, Bigtable, Cosmos DB) is the right answer
      for most companies; build your own only when the workload, cost or control requirements justify a
      dedicated storage team for years.
    - **The data model outlives the engine.** Partition keys chosen today constrain you for a decade;
      review key design for hot spots and unbounded partitions before launch.

## 11. Interview follow-ups

??? question "With N=3, R=2, W=2, can a read ever return stale data?"
    Yes. With sloppy quorums, the write may have landed on a hinted node outside the read's replica set.
    Without sloppy quorums, a concurrent read during an in-flight write may see either version, and a
    failed write (fewer than W acks) may be visible on some replicas. Quorum overlap guarantees that a
    read *after a successful write completed* sees it, under strict quorums only.

??? question "Why does Dynamo use vector clocks instead of timestamps?"
    Timestamps impose a total order that may not match causality and silently discard concurrent
    updates. Vector clocks detect concurrency, so the application can merge instead of losing a cart
    item. The price is client-side merge logic and metadata that grows with the number of writers.

??? question "How do you add a node without downtime?"
    Assign tokens, have the new node stream the ranges it will own from current replicas while writes
    for those ranges are sent to both old and new owners. When streaming completes, gossip announces the
    new ownership and old owners clean up the moved data. Throttle streaming so it does not hurt live
    traffic.

??? question "A replica was down for two weeks. What do you do before bringing it back?"
    Do not let it serve reads. Its hints are gone (hint windows are hours) and tombstones may have been
    purged elsewhere, so it holds data that should be deleted. Either wipe it and rebuild by streaming
    from peers, or run a full repair before it rejoins, depending on which is faster and safer. Usually,
    replace it.

??? question "How would you support range scans?"
    Hash partitioning destroys key order. Either use order-preserving partitioning (ranges of keys per
    partition, with split and merge as ranges grow, as in Bigtable), which introduces hot spots for
    sequential keys, or use a compound key: hash the partition part and keep rows sorted within a
    partition (Cassandra's partition key plus clustering columns).

??? question "What dominates p99 latency and how do you cut it?"
    The R-th fastest replica (the slowest one you wait for), which is affected by compaction, GC pauses and noisy disks. Use speculative
    retries, route reads to the fastest replicas based on observed latency, keep compaction throttled, and
    keep partitions small.

??? question "How does the design change for multiple regions?"
    Keep a full replica set per region and use local quorums so requests never wait on a cross-region
    round trip, replicating asynchronously between regions. Conflicts across regions become routine
    during partitions, so LWW with good clocks or CRDT types are needed; for some keys you may instead
    pin a home region and route writes there.

## References

- DeCandia et al., [Dynamo: Amazon's Highly Available Key-value Store](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf) (SOSP 2007).
- Lakshman and Malik, [Cassandra: A Decentralized Structured Storage System](https://www.cs.cornell.edu/projects/ladis2009/papers/lakshman-ladis2009.pdf) (LADIS 2009).
- Elhemali et al., [Amazon DynamoDB: A Scalable, Predictably Performant, and Fully Managed NoSQL Database Service](https://www.usenix.org/conference/atc22/presentation/elhemali) (USENIX ATC 2022) — how the managed service diverged from the original Dynamo.
- [RocksDB wiki](https://github.com/facebook/rocksdb/wiki) and [LevelDB implementation notes](https://github.com/google/leveldb/blob/main/doc/impl.md) — LSM internals and compaction.
- [Riak KV: causal context](https://docs.riak.com/riak/kv/latest/learn/concepts/causal-context/index.html) — vector clocks and siblings in practice.
- Related pages: [Dynamo paper notes](../papers/dynamo.md), [Cassandra](../papers/cassandra.md),
  [replication](../building-blocks/replication.md), [partitioning](../building-blocks/partitioning.md),
  [NoSQL databases](../building-blocks/databases-nosql.md),
  [probabilistic data structures](../building-blocks/probabilistic.md),
  [quorum lab](../labs/quorum.md), [consistent hashing lab](../labs/consistent-hashing.md).
