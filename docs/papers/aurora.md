# Amazon Aurora: The Log Is the Database

!!! abstract "Why read this"
    Aurora is the paper that made "separate compute from storage" the default architecture for cloud
    relational databases. Its central observation is that in the cloud the bottleneck is no longer CPU
    or disk but the **network**, so a database should send as little over the network as possible.
    Aurora sends only **redo log records** to a purpose-built, multi-tenant storage service that keeps
    six copies across three Availability Zones and turns the log into pages itself. The 2017 paper
    explains the architecture and the quorum reasoning; the 2018 follow-up explains how Aurora avoids
    running a consensus protocol on every write, commit and membership change. Read them to learn
    quorum sizing against correlated failures, why segment size controls durability, and how
    monotonic log positions plus epochs can replace much of what people reach for Paxos to do.

**Papers:** Alexandre Verbitski, Anurag Gupta, Debanjan Saha, Murali Brahmadesam, Kamal Gupta, Raman
Mittal, Sailesh Krishnamurthy, Sandor Maurice, Tengiz Kharatishvili, Xiaofeng Bao (AWS). *Amazon
Aurora: Design Considerations for High Throughput Cloud-Native Relational Databases.* SIGMOD 2017. The
same team plus James Corey: *Amazon Aurora: On Avoiding Distributed Consensus for I/Os, Commits, and
Membership Changes.* SIGMOD 2018.

## Context — the problem they faced

The standard highly available MySQL on AWS was a primary writing to replicated block storage (EBS)
plus a synchronous standby in another Availability Zone (AZ) with its own EBS. For each logical write
the engine writes the **redo log**, the **binlog**, the **modified data pages**, a second copy of each
page to guard against torn writes (the **double-write buffer**), and metadata files. Each is mirrored
within EBS, shipped to the standby, and mirrored again, with several steps sequential and synchronous,
so latency adds up and the slowest I/O sets commit time.

The paper's thesis is that once storage is decoupled and spread across a fleet, **the network becomes
the constraint**, both in packets per second and in the jitter of synchronous round trips. At fleet
scale, failures are constant **background noise**, and they are **correlated**: a whole AZ can fail
from power, flooding or a bad deployment. The goals: cut network I/O per transaction, survive an AZ
failure plus background failures without data loss, make recovery and failover fast, and remove
checkpoint and page-write stalls.

## Key ideas / architecture

### Quorums sized for correlated failure: why six copies

Many replicated systems use three copies with a write quorum of 2 and a read quorum of 2. Place one
copy in each of three AZs and you tolerate one AZ failure. Aurora argues this is not enough: if AZ C
burns down while an unrelated disk in AZ A is being repaired, you have lost two of three copies and
cannot even determine whether the survivor is current. The design target is stricter:

- **AZ+1 for data:** lose an entire AZ *and* one more node without losing data.
- **AZ for writes:** lose an entire AZ and still accept writes.

Aurora keeps **six copies, two per AZ**, with V = 6 votes, a **write quorum of 4** and a **read quorum of
3**. The quorum rules hold: \( V_w + V_r = 7 > 6 \) so every read quorum overlaps every write quorum,
and \( 2V_w = 8 > 6 \) so two conflicting writes cannot both succeed.

```mermaid
flowchart LR
    DB["Writer instance"]
    subgraph AZA["AZ a"]
        S1["Segment copy 1"]
        S2["Segment copy 2"]
    end
    subgraph AZB["AZ b"]
        S3["Segment copy 3"]
        S4["Segment copy 4"]
    end
    subgraph AZC["AZ c"]
        S5["Segment copy 5"]
        S6["Segment copy 6"]
    end
    DB -->|"redo"| S1
    DB -->|"redo"| S2
    DB -->|"redo"| S3
    DB -->|"redo"| S4
    DB -->|"redo"| S5
    DB -->|"redo"| S6
```

Work through the failure cases:

| Failure | Copies left | Writes (need 4) | Reads/repair (need 3) |
| --- | --- | --- | --- |
| One node | 5 | Yes | Yes |
| One AZ | 4 | Yes | Yes |
| One AZ plus one node (AZ+1) | 3 | No | Yes, so the data is safe and write quorum can be rebuilt by adding copies |
| Two AZs | 2 | No | No |

The key is the last column of the AZ+1 row: a read quorum survives, and a read quorum is enough to
rebuild new copies and restore write availability. You can explore overlapping quorums yourself in the
[quorum lab](../labs/quorum.md).

### Small segments shrink the window of vulnerability

Quorums only protect you if a second failure is unlikely to happen before the first is repaired. You
cannot do much about mean time to failure, so Aurora attacks **mean time to repair (MTTR)**. The
database volume is cut into **10 GB segments**. Each segment is replicated six ways into a **protection
group (PG)**, and a volume is a concatenation of PGs spread across a large fleet of storage nodes with
local SSDs (the paper's limit was 64 TB per volume). A 10 GB segment can be re-replicated in about 10
seconds over a 10 Gbps link. To lose quorum you would need two independent segment failures in the same
PG within the same 10-second window, plus an AZ failure that does not contain either of them.

This has a valuable operational side effect. Because the system tolerates losing segments, operators
can deliberately mark a segment on a hot disk or a node being patched as failed and let repair move
it. Heat management, OS patching and storage software upgrades become routine background events.

### The log is the database

Here is the central move. A traditional engine applies redo records to pages in its buffer cache and
eventually writes the dirty pages to disk; the log exists for recovery. Aurora pushes the **log
applicator** down into the storage tier:

- The database instance writes **only redo log records** across the network. It never writes data
  pages: not for checkpoints, not for cache eviction, not in the background.
- Storage nodes apply redo records to produce pages, in the background or on demand when a page is
  read. Materialized pages are, in the paper's framing, just a cache of log applications.

```mermaid
flowchart TB
    subgraph MIRROR["Mirrored MySQL: per write"]
        M1["Primary"] -->|"redo, binlog, pages,<br/>double-write, metadata"| E1["EBS + EBS mirror"]
        M1 -->|"sync block mirroring"| M2["Standby"]
        M2 --> E2["EBS + EBS mirror"]
    end
    subgraph AUR["Aurora: per write"]
        A1["Writer"] -->|"redo records only<br/>ack on 4 of 6"| SN["Storage fleet<br/>6 copies in 3 AZs"]
        A1 -->|"redo stream"| RR["Read replicas"]
        SN -->|"background"| S3B["S3 backups"]
    end
```

The paper's benchmark (SysBench write-only, 100 GB data set, 30 minutes) compared mirrored MySQL with
Aurora with replicas: Aurora completed **35 times more transactions**, and the database node issued
**7.7 times fewer I/Os per transaction** (0.95 versus 7.4), even though Aurora writes six copies of
each log record. Each storage node, seeing only its share, processed 46 times fewer I/Os than the
mirrored setup required at its storage tier.

**What a storage node does.** It queues an incoming batch, persists it and **acknowledges**; only
those steps are on the critical path. In the background it sorts records and finds gaps, **gossips**
with peer segments to fill them, coalesces records into page versions, backs up to S3,
garbage-collects old versions and validates checksums, postponing that work under load.

**Crash recovery mostly disappears.** A traditional database must replay the log from the last
checkpoint before opening. In Aurora, redo application happens continuously across the storage fleet,
and any page that is behind is brought current when read. After a crash the instance only needs to
re-establish its consistency points (below) and can open; undo of in-flight transactions runs in the
background while users are connected.

### Consistency without consensus on the hot path

The 2018 paper's contribution is showing how Aurora avoids two-phase commit or Paxos rounds for
ordinary I/O. The trick is that a **single writer** allocates every Log Sequence Number (LSN), so it
has a total order for free and can track completeness locally from acknowledgements.

- Each log record carries a backlink to the previous record for its PG. A storage segment can therefore
  compute its **Segment Complete LSN (SCL)**: the highest LSN below which it has every record for that
  PG, and it gossips to fill holes.
- From write-quorum acknowledgements the writer computes, per PG, the point below which a quorum has
  everything, and across all PGs the **Volume Complete LSN (VCL)**.
- The engine marks the last record of each **mini-transaction** (an atomic group of page changes, such
  as a B-tree split) as a **Consistency Point LSN (CPL)**. The **Volume Durable LSN (VDL)** is the
  highest CPL at or below VCL. Recovery truncates everything above VDL, so a half-applied
  mini-transaction never survives.
- **Commits are asynchronous.** A committing thread records its transaction's commit LSN and moves
  on to other work. When VDL passes that LSN, a separate thread acknowledges the client. No flush, no
  vote, no worker blocked.
- **Reads do not use read quorums.** The writer knows each segment's SCL, so it sends a page read to
  one segment that is known to be complete up to the read point. Quorum reads happen only during
  recovery, when the writer's in-memory state has been lost.
- **Back-pressure is built in.** The writer refuses to allocate LSNs more than a fixed distance (the
  LSN Allocation Limit, 10 million in the paper) above VDL, so it cannot run far ahead of storage.

Storage nodes do not vote on whether to accept a write; locking, constraints and transaction logic all
live in the database tier, and storage simply accepts records. That is what makes this simpler than
general consensus.

```mermaid
sequenceDiagram
    participant C as Client
    participant W as Writer
    participant P as Protection group (6 segments)
    C->>W: COMMIT txn 42
    W->>P: redo batch up to commit LSN 1000
    Note over W: worker thread moves on
    P-->>W: acks from 4 of 6 segments
    Note over W: VCL and VDL advance to 1000
    W-->>C: commit acknowledged
```

### Recovery, epochs and fencing

When a writer crashes, a new instance contacts a **read quorum of every PG**, which is guaranteed to
include any record that could have reached a write quorum. It recomputes VDL, writes a truncation
range for anything above it, and increments a **volume epoch** that it records in a write quorum of
every PG. Every subsequent request carries the epoch, and storage nodes reject requests from stale
epochs. The old writer, if it is merely partitioned rather than dead, is fenced out immediately. The
2018 paper contrasts this with leases: instead of waiting for a lease to expire, Aurora "changes the
locks on the door."

### Membership changes with quorum sets

Replacing a failed segment is a membership change, which many systems pause I/O to perform. Aurora
uses **quorum sets** and a **membership epoch**. To replace suspect segment F with G, it moves in two
reversible steps:

```mermaid
stateDiagram-v2
    S1: Epoch 1, members ABCDEF
    S2: Epoch 2, write 4/6 of ABCDEF AND 4/6 of ABCDEG
    S3: Epoch 3, members ABCDEG
    S1 --> S2: F suspected, G added and hydrating
    S2 --> S3: F confirmed failed, G caught up
    S2 --> S1: F recovers, drop G
```

During the transition a write must reach 4 of 6 in *both* member sets, and a read needs 3 of 6 in
*either*. I/O never stops, the change can be reversed if F comes back, and a second failure in the
middle is handled by composing another quorum set. The same epoch mechanism grows volumes (a geometry
epoch per added PG) and can even change the quorum model, for example to 3 of 4 during an extended AZ
outage.

**Cost: full and tail segments.** Six full copies would mean six times the storage. Aurora makes three
**full segments** (log plus materialized pages) and three **tail segments** (log only). The write
quorum becomes "4 of any 6 OR all 3 full," and the read quorum "3 of any 6 AND at least 1 full."
Since pages dominate space, cost is closer to three copies while keeping the AZ+1 guarantee.

### Read replicas that share storage

Up to 15 read replicas can mount the same storage volume as the writer, so replicas add no storage cost
and no extra disk writes. The writer streams its redo log to replicas as well as to storage; a replica
applies a record only if the page is already in its buffer cache (otherwise it discards it, because a
later read will fetch the current page from storage), applies only records at or below VDL, and applies
each mini-transaction atomically. The paper reports replica lag growing from about 2.6 ms to about
5.4 ms as write load rose from 1,000 to 10,000 writes per second, versus MySQL binlog replica lag
growing from under a second to 300 seconds on the same range. Because replicas share storage, a
failover to a replica loses no committed data and does not need to copy anything.

## What was clever

1. **Choosing what crosses the network.** Shipping only redo records cuts network I/O by an order of
   magnitude and makes six-way replication affordable. The same principle applies to any
   disaggregated system: send intent (log), not materialized state (pages).
2. **Designing quorums against correlated failures.** AZ+1 is a precise, testable requirement. The
   6/4/3 configuration follows from it, and the argument that 2-of-3 is insufficient at fleet scale is
   one of the clearest pieces of reliability reasoning in the literature.
3. **Engineering MTTR instead of MTTF.** Small segments with fast parallel repair turn durability from a
   hardware problem into a software one, and make failure a tool for operations.
4. **Local oases of consistency.** A single writer that owns LSN allocation can compute durability and
   commit points from acknowledgements, so consensus is needed only for rare events (recovery,
   membership). The 2018 paper's framing is that databases are about managing state, and that state
   can replace much of the work consensus protocols do from first principles.
5. **Epochs as fencing.** Volume epochs fence stale writers and membership epochs version quorum
   changes. Both are monotonic integers checked at the storage node: cheap, simple, and safe.

## What they got wrong or what changed later

The papers are mostly forthright about limits rather than mistakes, and later developments show where
the design boundaries were.

- **Single writer.** Everything above relies on one writer allocating LSNs. Write throughput is bounded
  by one instance. AWS's two answers leave this design rather than stretch it:
    - **Aurora PostgreSQL Limitless Database** (generally available October 2024) shards tables inside
      one managed cluster: routers parse SQL and send it to shards, each of which is a writer.
    - **Aurora DSQL** (generally available May 2025) splits the engine into independent services.
      Stateless query processors read at a timestamp without coordination. Transactions run
      optimistically, and only commit coordinates: *adjudicators* check for conflicts and a replicated
      *journal* makes the commit durable. It gives snapshot isolation and active-active writes across
      regions. Clients must retry on conflict, so hot rows are its weak spot.
- **Write latency includes a cross-AZ round trip.** A commit waits for 4 of 6 acknowledgements, and
  each AZ holds only two copies, so the quorum always spans at least two AZs. That round trip is usually
  around a millisecond, but it is
  a floor a local-disk database does not have, and quorum acknowledgements make p99 depend on the
  fourth-fastest of six nodes rather than the fastest.
- **Cost model surprises.** Because I/O happens in a shared storage service, Aurora historically billed
  storage I/O separately, and I/O-heavy workloads could cost far more than expected; AWS added an
  I/O-inclusive configuration, Aurora I/O-Optimized, in May 2023 and suggests it when I/O exceeds about
  25% of Aurora spend. When you disaggregate, the cost of each layer becomes visible and
  billable.
- **Customer expectations beyond the engine.** The 2017 lessons section is about operations: SaaS
  customers with a schema per tenant (instances with over 150,000 tables were common), traffic spikes,
  frequent schema migrations, and little tolerance for patch downtime, which led to zero-downtime
  patching (swap the engine at an instant with no active transactions, preserving sessions). The
  paper's 64 TB volume limit has also grown, to 256 TiB on recent engine versions (July 2025).

**Influence.** The pattern of a stateless (or cache-only) SQL compute tier over a log-structured,
replicated storage service that understands the database's log is now common. Microsoft's Socrates
(the architecture behind Azure SQL Hyperscale), Alibaba's PolarDB, Google's AlloyDB, and Neon for
PostgreSQL all separate a log service or log-processing storage tier from compute, with page servers
materializing pages from the log. The details differ (where consensus lives, whether the log service is
separate from page storage, how object storage is used), but the core claim from Aurora carries
through: replicate the log, not the pages.

## Lessons you can reuse

1. **State your failure model, then size quorums from it.** Write "survive AZ+1 without data loss,
   survive AZ without losing writes" and derive copies and quorums. Do not default to three replicas
   just because everyone does.
2. **Shrink MTTR by shrinking the unit of repair.** Smaller shards or segments repair faster and in
   parallel across many nodes. This applies to Kafka partitions, Cassandra token ranges and object
   storage chunks as much as to databases.
3. **Ship the log, materialize lazily.** When replicating state across a network, send the change log
   and let receivers build their own views. It is smaller, ordered, and doubles as an audit and
   recovery stream ([event-driven patterns](../patterns/event-driven.md)).
4. **Keep the critical path minimal.** Acknowledge after durable append; push sorting, compaction,
   backups and validation to the background, and let background work yield under load.
5. **Use a single sequencer plus monotonic watermarks before reaching for consensus.** If one node can
   own ordering, track "complete up to" and "durable up to" points from acknowledgements. Reserve
   consensus for leadership and membership changes.
6. **Fence with epochs and change membership through joint configurations.** Bump and persist an
   epoch on every leadership or membership change, have storage reject stale epochs, and transition
   through "old AND new" quorums (as Raft's joint consensus does) so changes never block I/O.

!!! tip "Principal's lens"
    Aurora is an argument about where to put complexity: redo processing, backup, repair and page
    materialization move into a shared storage service run by specialists, so every database gets
    simpler. The costs are failure coupling (many databases share one storage fleet, so its bugs have
    a huge blast radius) and new economics (I/O becomes a metered network service). When you propose
    disaggregation, present both the gains and these changes.

## Where it shows up in interviews

- **Database choice and replication:** "how would you make this database survive an AZ outage?"
  Strong answers compare async replicas, synchronous standby, and quorum-replicated storage, and
  reason about RPO and RTO for each. See [replication](../building-blocks/replication.md) and
  [relational databases and storage engines](../building-blocks/databases-relational.md).
- **Quorum math:** expect "why 4 and 3 out of 6?" or "what quorum would you pick for 5 replicas across 3
  zones?" Derive from overlap (\( W + R > N \), \( 2W > N \)) and from the failure model. Contrast
  with leaderless quorums in [Dynamo](dynamo.md) and Paxos-replicated storage in
  [Spanner](spanner.md).
- **Storage system designs** such as the [key-value store](../case-studies/key-value-store.md) and
  [object store](../case-studies/object-store.md) benefit from the segment-size and repair-time
  argument; for cross-region concerns see
  [multi-region and cell-based architecture](../patterns/multi-region-cells.md).

## Check yourself

??? question "Why isn't three replicas across three AZs with 2/3 quorums enough for Aurora?"
    At fleet scale some nodes are always failed or being repaired. If one AZ fails while an
    unrelated node in another AZ is down, only one of three copies remains, so neither a write quorum
    nor a read quorum of 2 exists, and you cannot tell whether the survivor is up to date. Aurora wants
    to survive an AZ plus one more failure without data loss, which requires more copies.

??? question "Why does Aurora use 10 GB segments rather than, say, replicating each whole volume?"
    Durability depends on a second failure not arriving before the first is repaired. A 10 GB segment
    can be re-replicated in roughly 10 seconds on a 10 Gbps link, and many segments repair in parallel
    across the fleet. Replicating a multi-terabyte volume as a unit would take hours, leaving a long
    window for a double fault. Small segments also let operators move load and patch nodes by simply
    failing segments.

??? question "How does an Aurora commit become durable without two-phase commit or Paxos?"
    The single writer assigns LSNs and sends redo records to each protection group. As acknowledgements
    arrive from 4 of 6 segments, it advances completeness points locally, then the Volume Durable LSN
    (the highest mini-transaction boundary below which everything is durable). A commit is acknowledged
    once VDL reaches its commit LSN. Storage nodes do not vote, they just persist, so no agreement round
    is needed; consensus-like work happens only in recovery via read quorums and epochs.

??? question "A partitioned old writer is still alive after a new writer took over. What stops it from corrupting the volume?"
    Volume epochs. During recovery the new writer increments the volume epoch and records it in a write
    quorum of every protection group. Every read and write carries the sender's epoch, and storage nodes
    reject stale ones, so the old writer can no longer reach any quorum. No lease expiry wait is needed.

??? question "What does Aurora give up compared with a single MySQL server on local NVMe?"
    Every commit pays a cross-AZ round trip because 4 acknowledgements cannot all come from one AZ
    (each AZ holds two copies), so commit latency has a floor that local disk does not, and tail latency depends on the
    fourth-fastest of six replicas. Write throughput is limited to one writer. Storage I/O is a metered
    network service, so cost behaves differently. In return you get AZ+1 durability, near-instant crash
    recovery, cheap read replicas and fast failover.

## Sources

- Verbitski et al. [Amazon Aurora: Design Considerations for High Throughput Cloud-Native Relational Databases](https://www.amazon.science/publications/amazon-aurora-design-considerations-for-high-throughput-cloud-native-relational-databases), SIGMOD 2017 ([ACM DL](https://dl.acm.org/doi/10.1145/3035918.3056101)).
- Verbitski et al. [Amazon Aurora: On Avoiding Distributed Consensus for I/Os, Commits, and Membership Changes](https://www.amazon.science/publications/amazon-aurora-on-avoiding-distributed-consensus-for-i-os-commits-and-membership-changes), SIGMOD 2018 ([ACM DL](https://dl.acm.org/doi/10.1145/3183713.3196937)).
- Werner Vogels. [Amazon Aurora ascendant: How we designed a cloud-native relational database](https://www.allthingsdistributed.com/2019/03/amazon-aurora-design-cloud-native-relational-database.html), All Things Distributed, 2019.
- Antonopoulos et al. [Socrates: The New SQL Server in the Cloud](https://www.microsoft.com/en-us/research/publication/socrates-the-new-sql-server-in-the-cloud/), SIGMOD 2019 (a related disaggregated design).
- Werner Vogels. [Just make it scale: an Aurora DSQL story](https://www.allthingsdistributed.com/2025/05/just-make-it-scale-an-aurora-dsql-story.html), All Things Distributed, 2025.
- Brooker et al. [Aurora DSQL: Scalable, Multi-Region OLTP](https://arxiv.org/abs/2607.13276), 2026.
- AWS announcements: [Aurora PostgreSQL Limitless Database](https://aws.amazon.com/about-aws/whats-new/2024/10/amazon-aurora-postgresql-limitless-database-generally-available) (2024), [Aurora I/O-Optimized](https://aws.amazon.com/about-aws/whats-new/2023/05/amazon-aurora-i-o-optimized) (2023), [256 TiB cluster volumes](https://aws.amazon.com/about-aws/whats-new/2025/07/amazon-aurora-mysql-database-clusters-256-tib-storage) (2025).
