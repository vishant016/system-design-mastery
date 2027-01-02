# Cassandra

!!! abstract "Why read this"
    "Cassandra — A Decentralized Structured Storage System" (Avinash Lakshman and Prashant Malik,
    LADIS 2009; reprinted in ACM SIGOPS Operating Systems Review in 2010) is a short paper with an
    outsized legacy. It grafts **Bigtable's data model and LSM storage engine** onto **Dynamo's
    leaderless, consistent-hashing distribution**, and that hybrid became one of the most widely
    deployed open-source databases. The paper itself is only a few pages; the real education is in
    what fifteen years of production taught: **last-write-wins** with timestamps, **tombstones** and
    `gc_grace_seconds`, **compaction strategy** as a workload decision, and **repair** as a
    non-optional operational duty. This page covers both: the 2009 design and the operational
    knowledge you need to run, or argue against, Cassandra today.

## Context — the problem they faced

Facebook built Cassandra for **Inbox Search**: letting users search their messages by keyword and
by correspondent. The paper describes the requirements: billions of writes per day, growth with the
user base (launched in June 2008 for about 100 million users, over 250 million by the time of
writing), and replication across geographically distributed data centers to keep search latency
low. At the time of the paper, the production cluster stored about 50+ TB on 150 nodes split
between US east and west coast data centers.

Lakshman had co-authored the Dynamo paper at Amazon. Cassandra borrowed Dynamo's ring,
replication and gossip, but its authors made a pointed criticism: Dynamo requires a read before
each write to maintain vector clocks, which they considered too limiting for a write-heavy workload.
They wanted writes that never read, and a richer data model than opaque blobs. Bigtable supplied
the second half: column families and memtable/SSTable storage, but without depending on a
distributed file system for durability.

## Key ideas / architecture

### The hybrid at a glance

```mermaid
flowchart TB
    subgraph FromDynamo["From Dynamo: distribution"]
        D1["Consistent hashing ring"]
        D2["N replicas, rack and DC aware"]
        D3["Gossip membership"]
        D4["Hinted handoff, read repair"]
    end
    subgraph FromBigtable["From Bigtable: storage and data model"]
        B1["Row key plus column families"]
        B2["Commit log plus memtable"]
        B3["Immutable SSTables, compaction"]
        B4["Bloom filters, block index"]
    end
    subgraph Own["Cassandra's own choices"]
        C1["Timestamps, not vector clocks"]
        C2["Phi accrual failure detector"]
        C3["Per-request consistency level"]
    end
    FromDynamo --> CASS["Cassandra node<br/>symmetric, no leader"]
    FromBigtable --> CASS
    Own --> CASS
```

### Data model (2009 versus today)

The paper's model is a multi-dimensional map indexed by row key. Columns are grouped into column
families, as in Bigtable, plus **super columns** (a column family inside a column family). Every
operation on a single row key is atomic **per replica**. Columns within a row can be sorted by name
or by time; Inbox Search used time ordering so results came out newest first.

Modern Cassandra exposes this through CQL. A table's **partition key** decides which replicas own
the data (the old row key), and **clustering columns** sort rows within a partition (the old
sorted columns). Super columns and the Thrift API are gone, but the physical idea is unchanged: a
partition is a sorted run of cells that lives together on one replica set, so designing a table
means designing for **one query per table**, with partition sizes kept bounded.

### Partitioning and replication

Nodes sit on a consistent-hashing ring. The paper describes an **order-preserving** hash and, unlike
Dynamo, **no virtual nodes**: load imbalance was handled by moving lightly loaded nodes along the
ring, following the Chord-style analysis, which the authors found more deterministic. Both choices
were later reversed in the open-source project: the default partitioner became a random hash
(Murmur3) because order-preserving placement creates hot spots, and **vnodes** (multiple tokens per
node) arrived to spread load and speed up rebuilds.

Each key is replicated to N nodes. The paper names three placement policies, "Rack Unaware",
"Rack Aware" and "Datacenter Aware", the ancestors of today's `SimpleStrategy` and
`NetworkTopologyStrategy`. Interestingly, the 2009 design used **ZooKeeper** to elect a leader that
assigned replica ranges and stored range metadata. The authors noted that even a fully decentralized
system benefits from some coordination. The open-source project removed that dependency and stores
cluster metadata through gossip and system tables. The wheel is turning back: Cassandra 6.0, still in
alpha when last checked in late 2026, replaces gossiped metadata with an ordered, replicated log
(Transactional Cluster Metadata).

### Membership and failure detection

Membership uses gossip based on **Scuttlebutt**, an efficient anti-entropy protocol. Failure
detection uses a modified **phi accrual detector**: instead of a binary up/down verdict, each node
computes a suspicion level Φ from the observed distribution of heartbeat inter-arrival times, so the
threshold adapts to network and load conditions. The paper reports that with Φ set to 5, average
detection time in a 100-node experiment was about 15 seconds, compared with about two minutes for
earlier detectors they tried. As in Dynamo, adding and removing nodes is an **explicit
administrative action**, because most outages are transient. See
[Failure Modes & Detection](../distributed/failure-modes.md).

### Local storage: Bigtable's LSM, minus GFS

```mermaid
flowchart LR
    W["Write"] -->|"1. append"| CL[("Commit log<br/>dedicated disk")]
    W -->|"2. apply"| MT["Memtable"]
    MT -->|"flush at threshold"| S1[("SSTable + bloom filter<br/>+ index")]
    S1 --> CMP["Compaction<br/>merge sort"]
    S2[("Older SSTables")] --> CMP
    CMP --> S3[("Merged SSTable<br/>expired tombstones dropped")]
    R["Read"] --> MT
    R -->|"skip via bloom filter"| S1
    R --> S2
```

A write goes to a commit log (on its own disk in the paper's deployments, so log writes stay
sequential) and then to an in-memory memtable. **No read happens on the write path**, which is the
main reason Cassandra sustains very high write throughput. Full memtables flush to immutable,
sorted data files with a row index, column indexes and a **bloom filter**, and background
**compaction** merges files. Because data files are never mutated, readers take no locks. The
paper also describes a "fast sync" mode that buffers commit log writes for throughput at the risk
of losing recent writes on a crash. Today's equivalent is `commitlog_sync: periodic` versus
`batch` or `group`.

### Tunable consistency

Every request chooses a **consistency level**: how many replicas must acknowledge before the
coordinator answers.

| Level | Meaning (replication factor 3) | Typical use |
|---|---|---|
| `ONE` / `LOCAL_ONE` | 1 replica | Fast reads where staleness is fine, high-volume writes |
| `QUORUM` | 2 of 3 replicas across all DCs | Read-your-writes with QUORUM on both sides |
| `LOCAL_QUORUM` | 2 of 3 replicas in the local DC | The usual production default for multi-DC |
| `EACH_QUORUM` | A quorum in every DC (writes) | Cross-DC durability before ack |
| `ALL` | Every replica | Rarely; one slow node fails the request |
| `ANY` | Any node, even only a hint | Maximum write availability, weakest durability |

With `QUORUM` reads and writes, \( R + W > N \) gives read-your-writes for a single key **as long
as timestamps order writes correctly**. That caveat is the heart of Cassandra's consistency story.
Play with the overlap in the [quorum lab](../labs/quorum.md).

### Last-write-wins: what timestamps buy and cost

Cassandra replaces vector clocks with a **timestamp per cell** (column value). When replicas
disagree, the cell with the highest timestamp wins; exact ties are broken by a deterministic rule.
The paper's request state machine already shows this: "figure out the latest response based on
timestamp" and schedule repair for stale replicas.

What LWW gives you:

- **Writes never need a read**, so they are cheap and always available.
- **Merges are trivial and commutative**: any replica can merge any two versions of a cell and
  reach the same answer, so anti-entropy and compaction are simple.
- **Granularity is per cell**, so concurrent updates to *different* columns of a row both survive.

What it costs you:

- **Concurrent updates to the same cell silently lose one write.** There is no conflict to inspect.
- **Clock skew becomes data loss.** Timestamps come from the coordinator's clock (or the client's),
  so a node whose clock runs ahead "wins" against later writes from correct clocks, and a write from a
  lagging clock can be ignored. Run NTP or chrony tightly and alert on skew.
- **Read-modify-write is unsafe.** "Read counter, add one, write" races. Use counters (with their
  own caveats) or **lightweight transactions** (`IF` conditions, implemented with Paxos since
  Cassandra 2.0), which cost several round trips.

See [Time, Clocks & Ordering](../distributed/time-clocks.md) and
[CRDTs & Conflict Resolution](../distributed/crdts.md) for the theory.

## What was clever

- **Picking the right half of each parent.** Dynamo's distribution gives no single point of failure
  and multi-DC replication; Bigtable's LSM storage gives write throughput and a richer model.
- **Writes without reads.** Dropping vector clocks for timestamps made the write path a sequential
  log append plus a memory insert, an excellent fit for write-heavy workloads such as messaging,
  time series and event logs.
- **Consistency as a per-request parameter.** One cluster can serve a fast `ONE` read for a
  dashboard and a `LOCAL_QUORUM` write for an order in the same second.
- **Adaptive failure detection.** The phi accrual detector was a practical improvement over fixed
  timeouts and showed up in many later systems, including Akka.
- **Datacenter-aware placement from day one**, which made active-active multi-region deployment a
  configuration choice rather than a redesign.

## What they got wrong or what changed later

### Compaction became a workload decision

The paper describes one simple policy: merge files of similar size, plus periodic major
compactions. Production experience turned compaction into the most important tuning choice:

| Strategy | How it works | Good for | Costs |
|---|---|---|---|
| Size-tiered (STCS) | Merge several SSTables of similar size into one bigger one | Write-heavy, rarely updated data | A row's fragments spread over many SSTables (read amplification); needs up to about 2x free disk during big compactions |
| Leveled (LCS) | Small fixed-size SSTables in levels, each roughly 10x larger; non-overlapping within a level | Read-heavy, frequently updated rows | Much more compaction I/O (write amplification) |
| Time-window (TWCS) | Group SSTables by time window, never compact across windows | Time series with TTL, append-only | Out-of-order writes or deletes break the model; old windows expire as whole files |
| Unified (UCS, Cassandra 5.0) | One configurable strategy that can behave tiered or leveled per level | Reducing the need to pick and migrate | Newer, more knobs |

The principle is the classic LSM triangle: you trade **write amplification**, **read
amplification** and **space amplification** against each other. Choose per table.

### Tombstones and `gc_grace_seconds`

In an LSM store a delete cannot remove data in place, because older copies sit in immutable
SSTables on several replicas. A delete writes a **tombstone**, a marker with a timestamp that shadows
older data. TTL expiry produces tombstones too. Tombstones can only be purged by compaction after
`gc_grace_seconds` (default 864,000 seconds, 10 days), and that window creates Cassandra's most
famous failure mode:

```mermaid
sequenceDiagram
    participant A as Replica A
    participant B as Replica B (down)
    participant Cmp as Compaction on A
    Note over A,B: Delete of key k at time t1
    A->>A: write tombstone for k
    Note over B: B was offline, never saw the delete, still has old k
    Note over A: gc_grace_seconds passes without a repair
    Cmp->>A: purge tombstone and shadowed data
    Note over A,B: B rejoins
    B->>A: read repair or anti-entropy sends old k
    A->>A: k is back, a zombie
```

The rule: **every replica must be repaired within `gc_grace_seconds`**, or deleted data can come
back. Tombstones also hurt reads: a query that scans a partition full of tombstones must read and
skip each one. Cassandra warns at 1,000 tombstones scanned and aborts the query at 100,000 by
default. Queue-like tables (insert, then delete when consumed) are the classic anti-pattern.

### Repair is not optional

Hinted handoff covers short outages (by default, hints are kept for 3 hours). Read repair fixes only
the data that is read. Everything else needs **anti-entropy repair** (`nodetool repair`), which
builds Merkle trees per token range, compares replicas and streams differences. Repair is expensive
(CPU, disk, network), and in large clusters it became a full-time operational concern; tools such as
Cassandra Reaper exist to schedule it in small slices. Incremental repair, which repairs only data
not yet marked as repaired, took several releases to become reliable.

### Operational lessons that recur

- **Hot and wide partitions.** A partition lives on N replicas. A celebrity user, a busy chat
  channel or an unbounded time series in one partition overloads those nodes, and quorum operations
  spread the latency to everyone else. Bucket partitions by time or by a hash suffix.
- **JVM garbage collection.** Large heaps and pause-the-world collections produced latency spikes,
  one motivation for C++ reimplementations such as ScyllaDB.
- **Compaction debt.** If compaction falls behind, the SSTable count grows, reads slow down, and a
  struggling node degrades its neighbors.
- **Secondary indexes and `ALLOW FILTERING`** turn a partition-local read into a cluster-wide scan.
  Model a table per query instead. Storage-Attached Indexes (SAI, Cassandra 5.0) make the index itself
  much cheaper, but a query without the partition key still fans out across the cluster.
- **Facebook itself moved on.** When Facebook rebuilt Messages in 2010 it chose HBase rather than
  Cassandra, citing a preference for a simpler strong-consistency model. Cassandra's future lay in
  the open-source community, at companies such as Netflix, Apple and Discord.

### Transactions: from Paxos to Accord

The paper offered atomicity per row only. Lightweight transactions added compare-and-set within one
partition using Paxos. The next step is **Accord** (CEP-15), a leaderless consensus protocol that gives
general transactions across partitions. It is planned for Cassandra 6.0; the newest stable line is 5.0,
so do not design around Accord yet.

### Discord: from Cassandra to ScyllaDB

Discord's public engineering posts are the best end-to-end case study. In 2017 they moved message
storage from MongoDB to Cassandra, with partitions keyed by `(channel_id, time bucket)` so a
channel's messages stay together while partition size stays bounded. By early 2022 they ran 177
Cassandra nodes storing trillions of messages and suffered hot partitions, GC pauses, and compaction
backlogs that required manual "gossip dance" interventions. In 2023 they described moving to
**ScyllaDB** (Cassandra-compatible, written in C++, shard-per-core, no JVM) on 72 nodes, fronted by
Rust "data services" that **coalesce concurrent requests** for the same row and route by channel ID.
They reported p99 historical-message reads dropping from 40–125 ms to 15 ms and inserts from
5–70 ms to a steady 5 ms. The lesson is not "Cassandra bad": the data model and partitioning held
up; the runtime and the hot-key protection around it changed. Read more in
[Discord](../real-world/discord.md).

## Lessons you can reuse

1. **Design tables from queries.** In a partitioned store, one table serves one access pattern.
   Choose the partition key for even spread and bounded size, and clustering columns for the sort
   order your query needs.
2. **Treat LWW as a decision to lose concurrent writes.** Make writes idempotent, keep clocks tightly
   synchronized and monitored, and use LWT, a CRDT-style model or a different store for
   read-modify-write.
3. **Pick consistency per operation.** `LOCAL_QUORUM` for both reads and writes is the usual safe
   default for multi-DC; drop to `ONE` deliberately where staleness is cheap.
4. **Choose compaction per table from the workload.** Time series with TTL: TWCS. Update-heavy,
   read-latency-sensitive: LCS. Append-heavy: STCS or UCS. Revisit when the workload changes.
5. **Budget for deletes.** Avoid queue-like patterns, prefer TTL on time-bucketed partitions that
   expire whole SSTables, and alert on tombstone warnings.
6. **Schedule repair inside `gc_grace_seconds`, always.** Monitor repair completion as an SLO; a
   missed repair is a latent data-correctness bug.
7. **Protect hot keys above the database.** Request coalescing, caching and per-key rate limits
   keep one celebrity partition from degrading a quorum-based cluster.

## Where it shows up in interviews

- **"Design a chat system / messaging inbox / activity feed."** A wide-column store with
  `(conversation_id, time_bucket)` partitions and time-ordered clustering is a standard answer.
  Expect follow-ups about hot channels, deletes and message edits. See
  [Chat System](../case-studies/chat-system.md) and [News Feed](../case-studies/news-feed.md).
- **"Design metrics storage / IoT ingestion."** Write-heavy, time-ordered, TTL-driven: TWCS and
  time-bucketed partitions. See [Metrics & Monitoring](../case-studies/metrics-monitoring.md).
- **"Cassandra or a relational database?"** Strong answers weigh write volume, multi-DC needs and
  query flexibility against LWW, the lack of joins and the operational cost of repair and
  compaction. See [NoSQL Databases](../building-blocks/databases-nosql.md) and
  [Key-Value Store](../case-studies/key-value-store.md).
- **Consistency follow-ups**: "Does QUORUM give you linearizability?" (No, not for concurrent
  writers with LWW; see [Consistency Models](../distributed/consistency-models.md).)

## Check yourself

??? question "Why did Cassandra choose timestamps instead of Dynamo's vector clocks?"
    Vector clocks require reading the current version before writing, to obtain the context. The
    authors considered that too expensive for a write-heavy workload. Per-cell timestamps let a write
    be a blind append, and merges become a trivial "highest timestamp wins". The cost is that
    concurrent writes to the same cell are silently resolved, so one is lost, and correctness now
    depends on clock synchronization.

??? question "With RF=3, writes at QUORUM and reads at QUORUM, can a read return stale data?"
    The read and write quorums overlap, so the read reaches at least one replica that accepted the
    latest acknowledged write, and the highest timestamp wins. It can still go wrong if clocks are
    skewed (an "older" write with a higher timestamp wins), if a write failed but partially applied
    on one replica (it may appear later), or with concurrent writers. QUORUM gives read-your-writes
    for a single key in the normal case, not linearizability.

??? question "Explain how deleted data can come back, and how to prevent it."
    A delete writes tombstones on the replicas that are up. If one replica misses the delete and no
    repair runs before `gc_grace_seconds` expires, compaction on the other replicas purges the
    tombstone. When the stale replica later participates in read repair or anti-entropy, its old
    value has no tombstone shadowing it, so it is copied back. Prevent it by completing a repair of
    every range within `gc_grace_seconds`, and by not bringing back nodes that have been down
    longer than that window without rebuilding them.

??? question "When would you choose TWCS, LCS or STCS?"
    TWCS for append-only time series with TTL, since whole time-window SSTables expire and drop
    cheaply. LCS for read-heavy tables with frequent updates to the same rows, since non-overlapping
    levels bound how many SSTables a read touches, at the cost of more compaction I/O. STCS for
    write-heavy data that is rarely updated or read, accepting higher read amplification and
    temporary disk headroom. UCS in Cassandra 5.0 can approximate either tiered or leveled behavior.

??? question "Why did a ring of 177 Cassandra nodes struggle at Discord, and what changed?"
    Hot partitions (busy channels) overloaded their replicas, and quorum reads and writes spread that
    latency across the cluster; JVM GC pauses caused spikes; compaction fell behind, raising read
    cost. Discord moved to ScyllaDB (no JVM, shard-per-core) and put Rust data services in front that
    coalesce concurrent requests for the same data and route by channel, cutting the cluster to 72
    nodes and making p99 latency far more stable.

??? question "Why is a queue table (insert, then delete when processed) an anti-pattern?"
    Each processed item leaves a tombstone, and the consumer repeatedly scans the head of the
    partition, which is exactly where the tombstones accumulate. Reads slow down, hit tombstone
    warning and failure thresholds, and the tombstones cannot be purged until `gc_grace_seconds`
    passes and compaction runs. Use a log or queue system instead (see
    [Queues, Pub/Sub & Logs](../building-blocks/messaging.md)).

## Sources

- Lakshman, Malik. "Cassandra — A Decentralized Structured Storage System." LADIS 2009; reprinted
  in ACM SIGOPS Operating Systems Review 44(2), 2010.
  [PDF](https://www.cs.cornell.edu/projects/ladis2009/papers/lakshman-ladis2009.pdf)
- DeCandia et al. "Dynamo: Amazon's Highly Available Key-value Store." SOSP 2007.
  [PDF](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)
- Chang et al. "Bigtable: A Distributed Storage System for Structured Data." OSDI 2006.
  [USENIX](https://www.usenix.org/conference/osdi-06/bigtable-distributed-storage-system-structured-data)
- Apache Cassandra documentation: Dynamo-style architecture, compaction, repair.
  [Dynamo](https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html) ·
  [Compaction](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/compaction/index.html) ·
  [Repair](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/repair.html)
- Apache Cassandra [downloads](https://cassandra.apache.org/_/download.html) (release status), and
  Instaclustr, "Apache Cassandra 6: Accord transactions." 2026.
  [instaclustr.com](https://www.instaclustr.com/blog/apache-cassandra-6-accord-transactions-what-you-need-to-know/)
- Discord Engineering. "How Discord Stores Billions of Messages." 2017.
  [discord.com](https://discord.com/blog/how-discord-stores-billions-of-messages)
- Discord Engineering. "How Discord Stores Trillions of Messages." 2023.
  [discord.com](https://discord.com/blog/how-discord-stores-trillions-of-messages)
