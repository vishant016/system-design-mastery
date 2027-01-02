# Replication

!!! abstract "In one minute"
    Replication keeps copies of the same data on several machines. You do it for availability (a
    node dies and service continues), durability (a disk dies and data survives), read scale, and
    latency (copies near users). There are three topologies. **Single-leader** sends all writes
    through one node. **Multi-leader** accepts writes in several places and reconciles them.
    **Leaderless** writes to and reads from quorums of replicas. The central trade-off is
    **when a write is acknowledged**: wait for replicas (synchronous) and pay latency and
    availability, or don't wait (asynchronous) and accept a window of possible data loss and
    stale reads. Nearly every replication bug comes from that window.

## Why it matters

Every stateful system you design is replicated. "We'll have a replica" is only the start of the
design. You also have to answer:

- When the leader dies, **how many committed writes can you lose?** That is your RPO, and with
  asynchronous replication it is not zero.
- When the leader dies, **who decides the new leader**, and what stops the old one from
  accepting writes when it comes back? That is the split-brain question.
- When a user writes and then reads from a replica, **do they see their own write**?
- When two regions accept writes to the same record, **which one wins**, and is losing the
  other acceptable?

Most data-loss incidents in production databases happen during failover, not during normal
operation. This page is about getting the failover path right.

## Core ideas

### Three topologies

=== "Single-leader"

    One replica, the **leader** (primary), accepts all writes and streams changes to
    **followers** (replicas). Reads can go to the leader (fresh) or followers (possibly stale).

    ```mermaid
    flowchart LR
        C["Clients"] -->|"writes"| L["Leader"]
        C -->|"reads"| F1["Follower 1"]
        C -->|"reads"| F2["Follower 2"]
        L -->|"replication log"| F1
        L -->|"replication log"| F2
    ```

    **Strengths:** simple. There is one total order of writes, so there are no write conflicts,
    and strong consistency is available by reading from the leader.

    **Weaknesses:** the leader caps write throughput and is the failover hot spot. Writers far
    from the leader pay cross-region latency.

    **Examples:** PostgreSQL streaming replication, MySQL replication, MongoDB replica sets, Redis
    replicas, Kafka partitions (leader per partition), and every consensus-based system
    (Raft/Paxos leaders).

=== "Multi-leader"

    Several leaders, typically one per region, each accept writes and replicate asynchronously to
    the others.

    ```mermaid
    flowchart LR
        subgraph US["Region us-east"]
            CU["Clients"] --> LU["Leader US"]
        end
        subgraph EU["Region eu-west"]
            CE["Clients"] --> LE["Leader EU"]
        end
        LU <-->|"async, conflicts possible"| LE
    ```

    **Strengths:** local write latency in every region, and each region keeps accepting writes
    during an inter-region network partition.

    **Weaknesses:** **write conflicts**. The same record edited in two regions must be
    reconciled. Constraints such as uniqueness and "balance ≥ 0" cannot be enforced globally
    without coordination.

    **Examples:** multi-region active-active setups with bidirectional MySQL replication,
    Postgres BDR-style extensions, CouchDB, DynamoDB global tables in their default mode
    (last-writer-wins across regions; a newer
    [strong-consistency mode](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/V2globaltables_HowItWorks.html)
    replicates synchronously across exactly three regions instead), and offline-first clients (each device is a leader). Collaborative editors
    are the extreme case.

=== "Leaderless"

    Clients (or a coordinator node acting for them) send each write to all N replicas and treat
    it as successful when W acknowledge. Reads query replicas and succeed when R respond. The
    newest version wins.

    ```mermaid
    flowchart LR
        C["Client / coordinator"] -->|"write v7"| R1["Replica A"]
        C -->|"write v7"| R2["Replica B"]
        C -.->|"write v7, timed out"| R3["Replica C"]
        R1 -->|"ack"| C
        R2 -->|"ack"| C
    ```

    **Strengths:** no failover at all. Any replica can serve, and you tune latency against
    consistency per request.

    **Weaknesses:** concurrent writes need conflict resolution (last-write-wins or versions).
    Reads can still be stale in edge cases. Repair work runs in the background.

    **Examples:** Amazon's Dynamo, Cassandra, ScyllaDB, Riak, Voldemort. See [Dynamo](../papers/dynamo.md).

### Synchronous, asynchronous and semi-synchronous

```mermaid
sequenceDiagram
    participant C as Client
    participant L as Leader
    participant F as Follower
    C->>L: COMMIT
    L->>L: write WAL, fsync
    alt Synchronous
        L->>F: ship log record
        F-->>L: ack (durable)
        L-->>C: committed
    else Asynchronous
        L-->>C: committed
        L->>F: ship log record (later)
    end
```

| Mode | Commit latency | Durability if the leader dies | Availability impact |
|---|---|---|---|
| Asynchronous | Local fsync only | **Lose the replication-lag window** | None from replicas |
| Semi-synchronous (≥1 replica received it) | + 1 RTT to the nearest replica | No loss if any acknowledged replica survives and is promoted | Leader stalls if no replica acks, unless it falls back to async |
| Synchronous to all | + RTT to the slowest replica | No loss | Any replica failure blocks writes |
| Quorum (majority of N) | + RTT to the median replica | No loss with a majority intact | Survives a minority of failures |

**The data-loss window, quantified.** A primary commits 5,000 transactions/s and asynchronous
replicas run 500 ms behind. If the primary dies and a replica is promoted, about 5,000 × 0.5 =
**2,500 acknowledged transactions are lost**. Under a load spike, lag can grow to tens of
seconds, and the loss with it. RPO for async replication is "the lag at the moment of failure",
not zero.

Real systems offer the knobs:

- **PostgreSQL** `synchronous_commit` together with `synchronous_standby_names`: `remote_write`
  (standby received it), `on` (standby flushed it), or `remote_apply` (standby applied it, so
  reads there see it). You can require `ANY 1 (s1, s2)` or `FIRST 2 (...)`
  ([docs](https://www.postgresql.org/docs/current/warm-standby.html#SYNCHRONOUS-REPLICATION)).
- **MySQL semi-sync** waits until at least one replica has the transaction in its relay log
  (received, not yet applied). With the default `AFTER_SYNC` mode, the source waits for the ack
  before committing to clients, so no client sees a transaction that no replica has. If no
  replica acks within a timeout (10 s by default), it silently **falls back to async**, so
  monitor for that
  ([docs](https://dev.mysql.com/doc/refman/9.7/en/replication-semisync.html)).
- **Quorum storage:** Amazon Aurora writes 6 copies across 3 availability zones and acknowledges
  at 4 of 6. It reads at 3 of 6 when it needs to, so it survives losing a whole AZ plus one more
  node for reads ([Aurora](../papers/aurora.md)).
- **Consensus:** Raft and Paxos commit when a majority has the entry. That is the most principled
  form of "synchronous to enough replicas" ([Consensus](../distributed/consensus.md)).

### What gets replicated: log formats

| Format | What ships | Pros | Cons | Examples |
|---|---|---|---|---|
| Statement-based | SQL text (`UPDATE ... WHERE ...`) | Compact | Nondeterminism (`NOW()`, `RAND()`, `LIMIT` without `ORDER BY`, triggers) makes replicas diverge | Old MySQL default (`binlog_format=STATEMENT`; the setting is now deprecated) |
| Physical (WAL shipping) | Byte-level page changes | Exact copy, low CPU on replicas | Tied to engine version and on-disk format (no cross-major-version replication), verbose, all-or-nothing | PostgreSQL streaming replication, Aurora's storage log |
| Logical / row-based | Before/after images of changed rows | Version-independent, filterable, readable by other systems | Larger for bulk updates | MySQL `ROW` binlog (default since 5.7.7), Postgres logical replication |
| Change data capture (CDC) | Logical changes exported as events | Feeds caches, search, warehouses, other services | One more pipeline to run; ordering and schema evolution to manage | Debezium, DynamoDB Streams, MongoDB change streams |

The physical vs logical choice has consequences beyond replication. Physical replication makes
zero-downtime major-version upgrades hard, which was one reason Uber cited in its 2016 move from
Postgres to MySQL
([Uber](https://www.uber.com/blog/postgres-to-mysql-migration/)). Logical replication is what
makes blue/green upgrades and CDC-driven cache invalidation possible (see
[Caching](caching.md)).

### Replication lag and its anomalies

With async followers, a read from a follower can return old data. That is fine in many places,
but three specific anomalies confuse users, and each has a targeted fix. The formal names and
the hierarchy of guarantees are in [Consistency Models](../distributed/consistency-models.md).

**1. Read-your-writes (read-after-write).** A user updates their profile, the page reloads from
a lagging replica, and the edit has "vanished".

```mermaid
sequenceDiagram
    participant U as User
    participant L as Leader
    participant F as Follower (lagging)
    U->>L: UPDATE bio = new
    L-->>U: ok (LSN 1042)
    U->>F: GET profile
    F-->>U: bio = old (applied up to LSN 1030)
    Note over U,F: Fix: route to leader, or wait until follower LSN is at least 1042
```

Fixes:

- Read **user-owned data from the leader** (your own profile, your own settings), and everything
  else from followers.
- Read from the leader for **N seconds after a write** by that user (track last-write time in the
  session).
- **Causal tokens.** Return the commit position (LSN, GTID, timestamp) on write. On read, send
  the token, and have the follower either wait until it has applied that position or forward the
  read to the leader. MySQL's `WAIT_FOR_EXECUTED_GTID_SET`, MongoDB's causally consistent
  sessions and, from version 19, PostgreSQL's
  [`WAIT FOR LSN`](https://www.postgresql.org/docs/current/sql-wait.html) implement this.

**2. Monotonic reads.** A user refreshes twice. The first read hits a fresh replica and shows a
new comment; the second hits a staler replica and the comment disappears. Time appears to go
backward. Fix: **pin each user to one replica** (hash the user ID), or carry a "minimum position
seen" token as above.

**3. Consistent prefix reads.** Writes that are causally related arrive out of order. An
observer sees the answer before the question because they were written to different partitions
replicating at different speeds. Fix: write causally related data to the **same partition**, or
track causal dependencies (version vectors, hybrid logical clocks; see
[Time, Clocks & Ordering](../distributed/time-clocks.md)).

### Failover

Leader failover has four steps, and each one can go wrong:

1. **Detect** that the leader is dead. You only ever see timeouts, so you cannot tell "dead" from
   "slow" from "network partitioned". A short timeout (a few seconds) means faster recovery but
   more false failovers during GC pauses or load spikes. A long timeout (30 s+) means longer
   outages.
2. **Choose a new leader**, ideally the most up-to-date replica, to minimize loss. Use consensus
   (etcd, ZooKeeper, Raft inside the database) or a failover manager such as Patroni for
   Postgres, or VTOrc (in Vitess) or Orchestrator for MySQL. The original Orchestrator repository was
   archived in 2025; [Percona maintains a fork](https://github.com/percona/orchestrator).
3. **Reconfigure.** Clients, proxies and other replicas must point at the new leader: update
   DNS or service discovery, re-point the proxy, re-point replicas.
4. **Fence the old leader.** If it was only partitioned, it may still believe it is the leader.

**Split brain** is two nodes both accepting writes as leader. The defenses:

- **Majority quorum for leadership:** a leader must hold a lease granted by a majority. A
  partitioned minority cannot elect a leader or keep one. That is why clusters have 3 or 5
  voting members (see [Raft lab](../labs/raft.md)).
- **Fencing tokens:** every leadership term gets a monotonically increasing number, and the
  storage layer rejects writes carrying an older term. This is the only defense that works when
  the old leader is paused (GC, VM freeze) and wakes up still believing it holds the lease. See
  [Failure Modes & Detection](../distributed/failure-modes.md).
- **STONITH** ("shoot the other node in the head"): physically power off or network-isolate the
  old leader before promoting. It is crude, but effective in classic HA pairs.

**Data loss on async failover.** Promoting an async replica discards whatever it had not yet
received. Worse, when the old leader comes back, it holds writes the new leader never saw. They
must be discarded or reconciled by hand, and anything that consumed them (caches, other
services, emails sent) is now inconsistent.

!!! example "Real incident: GitHub, October 2018"
    Routine maintenance broke connectivity between GitHub's US East Coast network hub and its
    primary East Coast data center for **43 seconds**. During that window, Orchestrator, using
    Raft consensus among the West Coast and East Coast cloud nodes, failed MySQL clusters over to
    the West Coast. Writes accepted on the East Coast primaries in the brief window had not
    replicated west. After connectivity returned, the application wrote to the new West Coast
    primaries, so **both sides held writes the other lacked**. Failing back would have lost the
    West Coast writes. GitHub chose to fail forward and preserve data integrity over a fast
    recovery, and service was degraded for **24 hours and 11 minutes**. One busy cluster alone had
    954 writes in the affected window that needed reconciliation from binlogs. Lessons: failover
    automation must understand topology and cross-region latency, and a 43-second blip can turn
    into a day of reconciliation
    ([GitHub post-incident analysis](https://blog.github.com/news-insights/company-news/oct21-post-incident-analysis/)).

### Multi-leader conflict handling

When two leaders accept conflicting writes, you have four options, roughly in order of
preference:

1. **Avoid conflicts.** Give each record a **home region** (a user's data is written only in
   their home region) so multi-leader becomes single-leader per record. This is the most
   common production answer.
2. **Last-writer-wins (LWW).** Attach a timestamp, and the highest one wins. It is simple and
   convergent, but it **silently discards** concurrent writes, and clock skew decides which.
   Accept it only for data where losing a concurrent update is harmless (presence, "last seen").
3. **Merge automatically with CRDTs** or operational transforms. Counters, sets and collaborative
   text can merge without loss by construction. See [CRDTs & Conflict Resolution](../distributed/crdts.md).
4. **Keep siblings and let the application resolve.** Dynamo stored conflicting versions of a
   shopping cart and merged them on read (union of items), accepting that deleted items might
   reappear.

To even know that two writes conflict, rather than one superseding the other, you need
**version vectors**: one counter per replica, so you can tell "happened before" from
"concurrent". Wall-clock timestamps cannot tell them apart.

### Leaderless quorums: N, R, W

Each key is stored on **N** replicas. A write succeeds when **W** replicas acknowledge, and a read
waits for **R** replicas and takes the newest version. If

$$
R + W > N
$$

then every read set overlaps every write set in at least one replica, so a read sees the latest
**successful** write. Common configurations with N = 3:

| N, W, R | Overlap? | Behavior |
|---|---|---|
| 3, 2, 2 | Yes | Balanced; tolerates 1 replica down for both reads and writes |
| 3, 3, 1 | Yes | Fast reads; writes fail if any replica is down |
| 3, 1, 3 | Yes | Fast, highly available writes; reads need all 3 |
| 3, 1, 1 | **No** | Fastest; reads may be stale; eventual consistency |

**Availability math.** If each replica is independently up with probability p = 0.99:

- A write with W = 2 of 3 succeeds when at least 2 are up:
  \( 3p^2(1-p) + p^3 = 3(0.9801)(0.01) + 0.9703 \approx 0.9997 \).
- With W = 3 of 3 it needs all three: \( p^3 \approx 0.9703 \). That is roughly 100× more
  unavailability.
- A read with R = 1 fails only if all three are down: \( 1 - 0.01^3 = 0.999999 \).

**Latency math.** A quorum waits for the W-th fastest response, not the slowest, so quorums also
hide tail latency. With N = 3 and W = 2, one slow replica does not slow writes. Try the trade-offs
interactively in the [Quorum Explorer lab](../labs/quorum.md).

**R + W > N is not linearizability.** Even with overlapping quorums, reads can be stale or
inconsistent when:

- A write reaches fewer than W replicas and is reported as failed, but is **not rolled back**.
  Later reads may or may not return it.
- Two writes are concurrent and resolved by **LWW with skewed clocks**, so the "latest" write is
  lost.
- A read runs concurrently with a write: one reader sees the new value, a later reader sees the
  old one (no read repair in between).
- **Sloppy quorums** (next point) are in use.

Making leaderless reads linearizable requires synchronous read repair before returning, and even
then it cannot do linearizable compare-and-set. Cassandra uses Paxos for its lightweight
transactions for this reason.

### Sloppy quorums and hinted handoff

If some of a key's N "home" replicas are unreachable, a strict quorum fails the write. A
**sloppy quorum** instead writes to other healthy nodes that are not normally responsible for
the key, and those nodes keep a **hint** to hand the data back when the home replica recovers
(**hinted handoff**). This keeps writes available during failures, which is exactly what
Dynamo wanted for shopping carts. The cost: R + W > N no longer guarantees overlap, because the
W nodes may not be among the N that a reader asks. It is a durability-and-availability
mechanism, not a consistency mechanism.

### Read repair and anti-entropy

Replicas drift: hints expire, nodes are down longer than the hint window, writes partially fail.
Two mechanisms converge them:

- **Read repair:** when a read sees replicas disagree, the coordinator writes the newest value
  back to the stale ones. It is cheap and targeted, but only repairs keys that get read.
- **Anti-entropy with Merkle trees:** a background process compares replicas without shipping
  all the data. Each replica builds a hash tree over its key ranges: leaves hash small ranges of
  keys, and parents hash their children. Two replicas compare root hashes. If they are equal,
  they are done. If not, they descend only into the subtrees whose hashes differ.

```mermaid
flowchart TB
    ROOT["Root hash<br/>differs"] --> L["Left subtree<br/>equal, skip"]
    ROOT --> RR["Right subtree<br/>differs"]
    RR --> RL["Range 3<br/>equal, skip"]
    RR --> RX["Range 4<br/>differs: stream keys"]
```

The math: with 100M keys per node split into about 1M leaf ranges, a binary tree is about 20
levels deep. If only a handful of ranges differ, the replicas exchange a few hundred hashes
instead of 100M keys, then stream only the differing ranges. Cassandra's `nodetool repair`
builds these trees. Repair must run within `gc_grace_seconds`, or deleted data can "resurrect"
from a replica that missed the tombstone.

### Chain replication

Replicas form a chain. Writes enter at the **head** and propagate down. The **tail** acknowledges
once a write has reached it, and **reads are served by the tail**. Because the tail holds only
fully replicated writes, reads are strongly consistent, and the load is split (head takes writes,
tail takes reads)
([van Renesse and Schneider, OSDI '04](https://www.usenix.org/conference/osdi-04/chain-replication-supporting-high-throughput-and-availability)).

```mermaid
flowchart LR
    W["Writes"] --> H["Head"]
    H --> M["Middle"]
    M --> T["Tail"]
    T -->|"ack"| W
    RD["Reads"] --> T
```

Trade-offs: write latency is the sum of the chain's hops rather than the slowest of parallel
sends, and the tail is a read bottleneck. **CRAQ** (chain replication with apportioned queries)
lets any node serve reads of "clean" objects and asks the tail only about "dirty" ones that
have in-flight writes. A separate configuration service, typically consensus-based, manages
chain membership. Chain replication shows up in storage systems where strong consistency and
high read throughput matter, such as object and block stores.

## How it works under the hood

A single-leader database's replication pipeline is: commit → append to log (WAL/binlog) →
sender process streams log records to each replica over TCP → replica writes them to its local
log (relay log) → replica applies them → replica reports positions back (received, flushed,
applied).

Replicas lag for predictable reasons:

- **Apply is slower than commit.** The leader commits transactions in parallel; older replicas
  apply them single-threaded. Modern MySQL applies in parallel based on commit groups, but a
  single huge transaction still applies serially.
- **Big transactions.** A 10M-row `UPDATE` is shipped and applied as one unit, so lag grows by
  its full duration.
- **Replica resource contention.** Analytical queries on a replica compete with apply for I/O,
  and in Postgres long queries can conflict with replay (`max_standby_streaming_delay`).
- **Network.** Cross-region links add 70–150 ms RTT and have bandwidth limits. A burst of WAL
  (index builds, vacuum, full-page writes after a checkpoint) saturates them.

Monitor lag as **time** (seconds behind) and as **position** (bytes or GTIDs behind), alert on
both, and remove replicas from read rotation when lag exceeds what the product tolerates.

## Trade-offs

| | Single-leader | Multi-leader | Leaderless |
|---|---|---|---|
| Write conflicts | None | Yes, must resolve | Concurrent writes resolved by version or LWW |
| Write availability during leader/region loss | Gap until failover | Other leaders keep going | Continues if W replicas reachable |
| Strong consistency possible | Yes (read leader, sync or consensus) | Not across leaders | Limited (quorums ≠ linearizable) |
| Write latency for remote users | High (cross-region to leader) | Low (local leader) | Depends on W and replica placement |
| Operational complexity | Lowest; failover is the hard part | High: conflict handling, topology | Repair, tombstones, tuning |
| Typical use | Most OLTP databases | Multi-region active-active, offline clients | High-write, always-writable KV stores |

| Ack mode | RPO | Write latency | Use when |
|---|---|---|---|
| Async | Lag at failure (seconds) | Lowest | Losing seconds of writes is acceptable; read replicas, analytics |
| Semi-sync | ~0 with a correctly chosen promotion | + 1 nearby RTT | Default for important single-leader OLTP |
| Majority / consensus | 0 | + median replica RTT | Metadata, money, anything you cannot lose |

## Numbers to remember

- Same-AZ replica RTT ~0.1–0.5 ms; cross-AZ ~0.5–2 ms; cross-continent 70–150 ms. That is the
  floor for synchronous commit to that replica.
- Async replica lag: typically milliseconds to a second in steady state; tens of seconds to
  minutes during spikes or big transactions.
- Data lost on async failover ≈ write rate × lag (5K tx/s × 0.5 s = 2,500 transactions).
- Quorums: N = 3 with R = W = 2 tolerates 1 failure; N = 5 with R = W = 3 tolerates 2.
- Aurora: 6 copies across 3 AZs, write quorum 4/6, read quorum 3/6.
- MySQL semi-sync falls back to async after `rpl_semi_sync_source_timeout`, 10 s by default.
- Failover detection timeouts: typically 5–30 s, a trade-off between false failovers and
  outage length.

## Failure modes and gotchas

- **Silent fallback to async.** Semi-sync times out, the database keeps committing
  asynchronously, and you discover it only after losing data on failover. Alert on the semi-sync
  status variable.
- **Promoting the wrong replica.** Promoting a replica that is not the most caught-up loses more
  writes than necessary, and other replicas may hold data the new leader lacks. Use GTIDs or LSNs
  to pick the most advanced replica, and re-point the others carefully.
- **Split brain after a network partition.** Two leaders, two divergent histories. Require
  majority quorum for leadership and fencing tokens at the storage layer.
- **Flapping failover.** An aggressive timeout triggers failover during a GC pause, the old
  leader recovers, and failover triggers again. Add hysteresis and limit automatic failovers
  per time window.
- **Cascading replica overload.** One replica fails, and its read traffic shifts onto the others,
  which then lag and fail. Keep N+1 replica capacity and a lag-aware load balancer.
- **Read-after-failover staleness.** After promotion, a cache or service may hold data from the
  old leader's lost writes. Invalidate caches derived from the lost window, or design consumers
  to be idempotent and reconcilable.
- **Tombstone resurrection.** In leaderless stores, if repair does not run within the tombstone
  grace period, a replica that missed a delete can bring the data back.
- **Replicating a mistake.** Replication copies `DROP TABLE` instantly. Replicas are not backups.
  Keep point-in-time recovery, and consider a delayed replica (for example 1 hour behind) as a
  quick undo.

## In the real world

- **GitHub's 2018 outage** is a detailed account of cross-region MySQL failover going wrong:
  [post-incident analysis](https://blog.github.com/news-insights/company-news/oct21-post-incident-analysis/).
- **Amazon Dynamo** combined consistent hashing, sloppy quorums, hinted handoff, vector clocks and
  Merkle-tree anti-entropy:
  [SOSP 2007](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf); see
  [Dynamo](../papers/dynamo.md).
- **Amazon Aurora** replicates the redo log to a 6-way quorum storage tier instead of shipping
  pages: [Aurora](../papers/aurora.md).
- **Chain replication** is the original paper:
  [van Renesse and Schneider, OSDI '04](https://www.usenix.org/conference/osdi-04/chain-replication-supporting-high-throughput-and-availability).
- **MySQL semi-synchronous replication** and **PostgreSQL synchronous replication**: the official
  docs linked under Further reading show the exact durability semantics of each setting.

!!! tip "Principal's lens"
    - **RPO and RTO are business decisions; replication mode implements them.** Get a number from
      the product owner ("we can lose at most 0 payments, at most 5 s of chat messages") and
      choose the replication mode per dataset to match. One size for all data is usually too
      expensive or too weak.
    - **Automated failover is a distributed-systems program, and it will have bugs.** Test it with
      game days under realistic partitions, not just clean node kills. The scary scenarios are
      partial: asymmetric partitions, slow disks, a leader that is alive but cannot reach its
      replicas.
    - **Design the reconciliation path before you need it.** After an async failover, how do you
      find the lost writes, tell affected users, and replay or compensate? GitHub's incident
      took a day partly because that work was done live.
    - **Prefer avoiding conflicts over resolving them.** Home-region ownership gives you most of
      multi-region's latency benefit with single-leader simplicity per record.
    - **Replication is not backup.** Every replica faithfully copies corruption and mistakes.
      Budget separately for PITR, offsite backups and restore drills.

## Interview angle

Replication comes up as soon as you say "database" in a design: "What if the primary dies?",
"How do users see their own posts?", "How would this work in two regions?" Strong answers:

- Pick a topology per dataset and justify the **ack mode with an RPO**.
- Describe failover concretely: detection, election via consensus, fencing, client re-routing.
- Handle **read-your-writes** explicitly when you put reads on replicas.
- For multi-region, explain **conflict avoidance** (home region) before reaching for LWW or CRDTs.
- For leaderless stores, do the **N/R/W math** and know why quorums are not linearizable.

Sample questions:

1. Your primary in us-east fails. Walk through what happens in the next 60 seconds and what data
   could be lost.
2. A user posts a comment and refreshes, and the comment is gone. Explain and fix.
3. Design a multi-region user profile service with local writes. How do you handle two
   simultaneous edits?
4. With N = 5, which R and W would you choose for a write-heavy workload that needs read-your-writes?
5. What is split brain and how do fencing tokens prevent damage from it?

Related: [Key-Value Store](../case-studies/key-value-store.md),
[Multi-Region & Cell-Based Architecture](../patterns/multi-region-cells.md),
[Consensus](../distributed/consensus.md).

## Check yourself

??? question "A primary does 8,000 writes/s with async replicas 2 s behind. It crashes and a replica is promoted. What is lost, and what would have prevented it?"
    About 8,000 × 2 = 16,000 acknowledged writes that never reached the replica. Semi-synchronous
    replication (ack after at least one replica has the transaction, promoting that replica) or
    quorum or consensus commit would have prevented it, at the cost of an extra RTT per commit.

??? question "With N = 3, W = 2, R = 2, can a read ever return stale data? Give a scenario."
    Yes. Example: a write reaches only one replica, is reported as failed, but is not rolled
    back. A read hitting that replica plus one other may return it, and a later read hitting the
    other two will not. Concurrent writes resolved by LWW with clock skew can also lose the
    "latest" write. So can sloppy quorums, where the write set is not within the key's home
    replicas.

??? question "What is the difference between read-your-writes and monotonic reads? How do you provide each?"
    Read-your-writes: a user always sees their own earlier writes. Provide it by reading from the
    leader after a write, or with a causal token (the write's LSN) that a follower must reach
    before answering. Monotonic reads: a user never sees data go backward across successive reads.
    Provide it by pinning the user to one replica, or by carrying the highest position seen so far.

??? question "Why are fencing tokens needed even when leader election uses a majority quorum?"
    Election guarantees at most one leader per term, but an old leader can be paused (GC, VM
    stall) through its lease expiry and resume believing it still leads. A fencing token (a
    monotonic term number) attached to its writes lets the storage layer reject writes from the
    stale term. Without it, the paused leader corrupts data.

??? question "How does Merkle-tree anti-entropy avoid shipping all the data between replicas?"
    Each replica hashes key ranges into a tree. Replicas compare root hashes and descend only into
    subtrees whose hashes differ, so the work is proportional to the number of differing ranges
    times the tree depth. Only keys in the mismatched leaf ranges are streamed.

??? question "When would you pick chain replication over a leader-follower design?"
    When you want strong consistency with high read throughput and can tolerate higher write
    latency (sequential hops). Reads at the tail are always committed, and the head and tail
    split the load. A separate configuration service handles membership. CRAQ extends this to
    read from any node.

## Further reading

- [Dynamo: Amazon's Highly Available Key-value Store (SOSP 2007)](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)
- [Chain Replication for Supporting High Throughput and Availability (OSDI '04)](https://www.usenix.org/conference/osdi-04/chain-replication-supporting-high-throughput-and-availability)
- [PostgreSQL docs: Synchronous Replication](https://www.postgresql.org/docs/current/warm-standby.html#SYNCHRONOUS-REPLICATION)
- [MySQL docs: Semisynchronous Replication](https://dev.mysql.com/doc/refman/9.7/en/replication-semisync.html)
- [GitHub: October 21 post-incident analysis](https://blog.github.com/news-insights/company-news/oct21-post-incident-analysis/)
- [Jepsen: consistency models](https://jepsen.io/consistency)
- [Designing Data-Intensive Applications (book site)](https://dataintensive.net/)
