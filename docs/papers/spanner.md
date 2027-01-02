# Spanner

!!! abstract "Why read this"
    Spanner (OSDI 2012, best paper) is the first system to offer **externally consistent
    distributed transactions at global scale**, and it got there with an idea that sounds like
    cheating: instead of pretending clocks are synchronized, measure **how unsynchronized they are**
    and wait out the uncertainty. The **TrueTime** API, **commit wait**, **Paxos groups per data
    split**, **two-phase commit across groups** and **lock-free snapshot reads at a timestamp**
    combine into a database that behaves like a single machine to its users. Spanner reversed a
    decade of "NoSQL because transactions don't scale" thinking, powers Google's ads backend (F1),
    and inspired CockroachDB, YugabyteDB and others. Read it to understand what strict
    serializability actually costs and the hardware you need to make it cheap.

## Context — the problem they faced

By 2010 Google had Bigtable (scalable, but single-row transactions and eventually consistent
cross-datacenter replication) and Megastore (synchronous Paxos replication and transactions within
entity groups, but poor write throughput and a constraining data model). Many teams used Megastore
anyway because they wanted transactions and synchronous replication. Google's advertising business
ran on a **manually sharded MySQL** deployment whose resharding had become a multi-year, high-risk
operation.

The authors (James Corbett, Jeffrey Dean, Michael Epstein, Andrew Fikes, Christopher Frost, JJ
Furman, Sanjay Ghemawat, Wilson Hsieh, Sebastian Kanthak and many others) wanted a database that:

- **Shards automatically** across many data centers and rebalances without downtime.
- **Replicates synchronously** with Paxos, with applications controlling placement (which data
  centers, how many replicas, how far from users).
- **Supports general-purpose transactions and a SQL-like query language** over a schematized,
  semi-relational data model.
- Provides **externally consistent** reads and writes and **globally consistent reads at a
  timestamp**, so backups, MapReduces and schema changes see a consistent snapshot of the whole
  database without locking it.

The paper's stated reason for transactions is worth remembering: it is better for application
programmers to deal with performance problems caused by overusing transactions than to always code
around their absence.

## Key ideas / architecture

### Organization: zones, spanservers, Paxos groups

```mermaid
flowchart TB
    subgraph Z1["Zone A (datacenter 1)"]
        SS1["Spanserver<br/>Paxos leader, group G1"]
        SS2["Spanserver<br/>replica, group G2"]
    end
    subgraph Z2["Zone B (datacenter 2)"]
        SS3["Spanserver<br/>replica, group G1"]
        SS4["Spanserver<br/>Paxos leader, group G2"]
    end
    subgraph Z3["Zone C (datacenter 3)"]
        SS5["Spanserver<br/>replica, group G1"]
        SS6["Spanserver<br/>replica, group G2"]
    end
    COL[("Colossus<br/>per zone")]
    PD["Placement driver<br/>moves directories"]
    SS1 <-->|"Paxos G1"| SS3
    SS3 <-->|"Paxos G1"| SS5
    SS4 <-->|"Paxos G2"| SS2
    SS4 <-->|"Paxos G2"| SS6
    SS1 -.-> COL
    PD -.-> Z1
    PD -.-> Z2
```

- A Spanner deployment (a **universe**) is divided into **zones**, the unit of physical isolation,
  roughly one or more per data center.
- Each zone has hundreds to thousands of **spanservers**. A spanserver serves 100 to 1,000
  **tablets**, each a bag of `(key, timestamp) -> value` mappings stored on Colossus (the successor
  to GFS; see [GFS & MapReduce](gfs-mapreduce.md)).
- **Each tablet's replicas form one Paxos group** spanning zones. Writes go through the group's
  **leader**, which holds a time-based leader lease (10 seconds by default) and runs a **lock table**
  for two-phase locking and a **transaction manager** for cross-group transactions.
- Data is bucketed into **directories** (later called splits): contiguous key ranges sharing a
  prefix, which are the unit of placement and movement. A background task moves directories between
  Paxos groups to balance load or move data closer to users, without blocking transactions.

The data model is **semi-relational**: tables with schemas and primary keys, where child tables can
be **interleaved** in a parent (`INTERLEAVE IN PARENT`) so that a customer row and its orders sit in
the same directory. That interleaving is how applications express locality, and it decides whether a
transaction touches one Paxos group (cheap) or several (two-phase commit).

### TrueTime: time with error bars

TrueTime is a tiny API:

| Method | Returns |
|---|---|
| `TT.now()` | An interval `[earliest, latest]` guaranteed to contain the true absolute time |
| `TT.after(t)` | True if `t` has definitely passed |
| `TT.before(t)` | True if `t` has definitely not arrived |

The **uncertainty** \( \epsilon \) is half the interval's width. Google built it with a set of
**time masters** in each data center, most with GPS receivers and some with atomic clocks (the
paper calls these "Armageddon masters"), because the two have uncorrelated failure modes. Every
machine runs a daemon that polls several masters, rejects liars, and between polls widens its
uncertainty by a conservatively assumed worst-case local clock drift. The result is a sawtooth: in
the paper's production environment \( \epsilon \) typically varied from about 1 ms to 7 ms over each
30-second poll interval, averaging around 4 ms. Machines whose clocks drift beyond bounds are
evicted.

The point is not that clocks are accurate; it is that the **error is bounded and known**. With a
known bound, you can turn time into a correctness tool by **waiting**.

### Read-write transactions and commit wait

Read-write transactions use **two-phase locking** at Paxos leaders (with wound-wait to avoid
deadlock) and buffer writes at the client until commit. At commit, the leader (or the coordinator,
for multi-group transactions) chooses a commit timestamp **s** no smaller than `TT.now().latest`,
and then performs **commit wait**: it does not release locks or make the write visible until
`TT.after(s)` is true.

```mermaid
sequenceDiagram
    participant C as Client
    participant L as Paxos leader
    participant R as Replicas
    C->>L: commit (writes, locks held)
    L->>L: s = TT.now().latest
    par Replicate
        L->>R: Paxos write at timestamp s
        R-->>L: majority ack
    and Commit wait
        L->>L: wait until TT.after(s)
    end
    Note over L: Both done, so s is now in the past everywhere
    L->>L: apply, release locks
    L-->>C: committed at s
```

Why does this give **external consistency** (if T1 commits before T2 starts, then T1's timestamp
is smaller than T2's)? T1 does not report success until its timestamp \( s_1 \) is guaranteed to be
in the past. Any T2 that starts afterward picks \( s_2 \geq \) `TT.now().latest` at a moment that is
already later than \( s_1 \), so \( s_2 > s_1 \). Timestamp order therefore matches real-time order,
and the database is **strictly serializable**. See
[Consistency Models](../distributed/consistency-models.md) and
[Time, Clocks & Ordering](../distributed/time-clocks.md).

The expected commit wait is about \( 2\epsilon \) (one \( \epsilon \) because `TT.now().latest`
overshoots true time, one because `TT.after` waits until `earliest` passes it). With an average
\( \epsilon \) of ~4 ms that is under 10 ms, and it overlaps with the Paxos round trip, which for
cross-region replicas is usually longer anyway. That overlap is why commit wait is affordable: the
**clock uncertainty hides inside the replication latency you already pay**.

### Two-phase commit across Paxos groups

When a transaction touches several groups, one group's leader becomes the **coordinator** and the
others are **participants**:

```mermaid
sequenceDiagram
    participant C as Client
    participant CO as Coordinator leader (G1)
    participant P as Participant leader (G2)
    C->>P: prepare (writes for G2)
    C->>CO: commit (writes for G1, list of participants)
    P->>P: acquire write locks, choose prepare ts, log prepare via Paxos
    P-->>CO: prepared at ts_p
    CO->>CO: s = max(prepare ts, TT.now().latest), log commit via Paxos
    CO->>CO: commit wait until TT.after(s)
    CO-->>C: committed at s
    CO->>P: commit at s
    P->>P: log commit via Paxos, release locks
```

The classic objection to two-phase commit is that a crashed coordinator blocks participants
indefinitely. Spanner sidesteps it because **every participant and the coordinator is itself a
Paxos group**: a "crash" of the coordinator is just a leader failover, and the prepare and commit
records survive in the replicated log. You pay in latency (several Paxos rounds, some across
regions), not in availability. See
[Distributed Transactions](../distributed/distributed-transactions.md) and
[Consensus](../distributed/consensus.md).

### Lock-free reads at a timestamp

Because every committed write has a globally meaningful timestamp, reads do not need locks:

- **Read-only transactions** pick a timestamp \( s_{read} \) (by default `TT.now().latest`) and read
  a consistent snapshot at that time from **any sufficiently up-to-date replica**, never blocking
  writers.
- **Snapshot reads** take a client-chosen timestamp in the past, or a staleness bound ("data at
  most 10 seconds old"), and can be served by the nearest replica with no leader round trip.

Each replica tracks a **safe time** \( t_{safe} \): the highest timestamp at which it knows it has
seen every write. It is the minimum of what its Paxos log has applied and the earliest prepare
timestamp of any in-flight transaction. A replica can serve a read at \( t \) if \( t \leq t_{safe} \),
otherwise it waits. This is how a snapshot read in Sydney can be served without talking to a leader in
Iowa, as long as the local replica is caught up. A **strong read** (the latest data) is different: in
today's Spanner a non-leader replica first asks the leader which timestamp to read at, a small message,
and then serves the data locally
([replication docs](https://docs.cloud.google.com/spanner/docs/replication)).

### Schema changes and F1

Atomic schema changes across thousands of servers are normally impossible without downtime. In
Spanner, a schema change is a transaction **assigned a timestamp in the future**; reads and writes
below that timestamp proceed under the old schema, and those after it use the new one. Because
timestamps are global, every server agrees on the switch-over point.

**F1**, the ads database (VLDB 2013), is a SQL layer built on Spanner that replaced the sharded
MySQL. F1 added a full SQL engine, secondary indexes, and an asynchronous schema-change protocol.
Its experience pushed Spanner itself toward SQL, described in "Spanner: Becoming a SQL System"
(SIGMOD 2017), and it became a public Google Cloud service in 2017.

## What was clever

- **Exposing uncertainty instead of hiding it.** Every distributed database has clock error;
  Spanner is the first to make it an explicit, bounded quantity in the API and design correctness
  around it.
- **Waiting as a consistency mechanism.** A few milliseconds of commit wait replaces cross-region
  coordination for ordering.
- **Paxos underneath two-phase commit.** Making each 2PC participant highly available removes 2PC's
  blocking failure mode.
- **Multi-version storage plus global timestamps** gives lock-free consistent snapshots, which
  makes backups, analytics and schema changes non-disruptive.
- **Investing in hardware to simplify software.** GPS and atomic clocks in every data center are
  cheap compared with the engineering cost of a weaker consistency model across thousands of
  applications.

## What they got wrong or what changed later

**Write latency is high by design.** A write commits only after a Paxos majority acknowledges; with
replicas spread across regions that is tens of milliseconds, plus commit wait, plus two-phase
commit for multi-group transactions. Applications must design schemas (interleaving, key choice)
so that common transactions touch one group and leaders sit near writers. Spanner's regional
configurations exist partly because many applications do not need cross-region synchronous writes.

**CAP did not go away.** Eric Brewer's 2017 note "Spanner, TrueTime and the CAP Theorem" explains
that Spanner is technically a CP system: during a network partition, the minority side cannot
commit. It is "effectively CA" only because Google's private network and operations make partitions
rare enough that availability in practice exceeds five nines. See
[CAP & PACELC](../distributed/cap-pacelc.md).

**The data model evolved.** The 2012 paper presents a SQL-like query language and directories;
later Spanner became a full SQL database with a SQL query processor, and directories were
generalized into splits that can be divided by load.

**TrueTime was Google-only for a decade.** Open-source systems inspired by Spanner had to find another
path, which is the most instructive part of the story. Bounded clocks have since become easier to get:

- **Aurora DSQL** (2025) builds coordination-free snapshot reads on the precise clocks AWS offers in
  its data centers (see [Aurora](aurora.md)).
- **Spanner Omni** (generally available September 2026) is Spanner you run yourself, without GPS or atomic
  clocks. A daemon on each host syncs with a primary time server and derives its uncertainty interval
  from the round-trip time and a drift bound. The algorithm is unchanged; only the size of
  \( \epsilon \), and so the commit wait, depends on your network.

### The alternative: CockroachDB and hybrid logical clocks

CockroachDB runs on commodity clocks synchronized by NTP, with a configured **maximum clock
offset** (500 ms by default). It uses **hybrid logical clocks (HLC)**: a timestamp that combines
physical time with a logical counter, so causally related events are always ordered even if
physical clocks lag.

| Aspect | Spanner | CockroachDB |
|---|---|---|
| Clock source | TrueTime (GPS + atomic, \( \epsilon \) of a few ms) | NTP plus HLC, max offset ~500 ms |
| How uncertainty is handled | Writer waits \( \approx 2\epsilon \) before acknowledging (commit wait) | Reader treats values within its uncertainty window as ambiguous and **restarts** at a higher timestamp |
| Guarantee | Strict serializability (external consistency) | Serializable by default, with linearizable reads and writes per key; not strict serializability across unrelated keys |
| Cost profile | Small, fixed write latency tax | Occasional read restarts and retries under contention; no hardware dependency |
| Clock failure handling | Evict machines with bad clocks | Nodes shut themselves down if their offset from peers approaches the maximum |

Commit wait with a 500 ms bound would be unusable, so CockroachDB moves the cost to readers, who
only pay it when they encounter a recent write from a node whose clock may have been ahead. The
trade-off is that two transactions on **disjoint keys** can be observed in an order that differs
from real time, an anomaly most applications never notice. The engineering post "Living Without
Atomic Clocks" explains the reasoning in detail. Better clocks (for example, cloud providers'
precise time services) shrink the uncertainty window for both approaches.

## Lessons you can reuse

1. **Bound your uncertainty and design around the bound.** Whether it is clock skew, replication
   lag or cache staleness, a known worst case lets you build correctness by waiting or by checking.
   Unknown bounds force you to give up guarantees.
2. **Hide fixed costs inside costs you already pay.** Commit wait overlaps with the Paxos round
   trip. Look for latency you can run in parallel with unavoidable work.
3. **Make transaction participants fault-tolerant rather than avoiding transactions.** Two-phase
   commit is fine when each participant is a replicated state machine; it is dangerous when a
   participant is a single machine.
4. **Design keys and hierarchy for single-group transactions.** Interleave children with parents,
   keep a tenant's or user's data in one split, and place leaders near writers. Cross-group
   transactions should be the exception.
5. **Use timestamped snapshots for reads that do not need the latest data.** Bounded-staleness
   reads from the nearest replica are cheap, consistent and lock-free; reserve strong reads for
   decisions that need them.
6. **Make schema and configuration changes take effect at a timestamp.** "From version V or time T
   onward" is a reusable pattern for coordinated changes without global locks.
7. **Price the hardware against the software complexity.** Specialized infrastructure (clocks,
   networks) can be cheaper than pushing weak consistency onto every application team.

## Where it shows up in interviews

- **"Design a payment system / ticket booking / inventory system across regions."** Strong answers
  explain when you need strict serializability (no double booking, no double spend) and what it
  costs in write latency; they choose between a Spanner-like store, a single-region primary with
  async replicas, or partitioning by region. See [Payment System](../case-studies/payment-system.md)
  and [Ticket Booking](../case-studies/ticket-booking.md).
- **"How do you order events across data centers?"** Lamport clocks, vector clocks, HLC, TrueTime:
  know what each guarantees. See [Time, Clocks & Ordering](../distributed/time-clocks.md).
- **"Is Spanner CA?"** The Brewer answer: CP, with availability so high in practice it looks like
  CA. See [CAP & PACELC](../distributed/cap-pacelc.md).
- **"How would you make two-phase commit not block?"** Replicate the coordinator and participants
  with consensus. See [Distributed Transactions](../distributed/distributed-transactions.md).
- **Multi-region architecture questions** draw on leader placement and read-only replicas. See
  [Multi-Region & Cell-Based Architecture](../patterns/multi-region-cells.md).

## Check yourself

??? question "Why does commit wait guarantee external consistency? Explain in three sentences."
    A transaction picks commit timestamp s at least `TT.now().latest`, so s is not earlier than true
    time at commit, and it does not report success until `TT.after(s)`, so s is definitely in the
    past when anyone learns of the commit. Any transaction that starts afterward chooses its own
    timestamp from `TT.now().latest` at a later true time, which is therefore greater than s. So
    timestamp order agrees with real-time order.

??? question "If TrueTime's epsilon doubled, what would happen to Spanner's performance and correctness?"
    Correctness would be unaffected as long as the bound is still true, because commit wait adapts
    to whatever epsilon TrueTime reports. Write latency would rise, since commit wait is about two
    epsilon, and reads at `TT.now().latest` might wait longer for safe time. If the bound were
    violated (clocks worse than TrueTime claims), external consistency could break, which is why
    machines with drifting clocks are evicted.

??? question "How can a replica far from the leader serve a strongly consistent read without contacting it?"
    The read is assigned a timestamp, and the replica serves it once its safe time is at or beyond
    that timestamp, meaning it has applied every Paxos write up to that point and no in-flight
    prepared transaction could commit below it. If the replica is behind, it waits, or the read can
    be routed elsewhere. No locks are taken, and writers are never blocked.

??? question "Why doesn't Spanner's two-phase commit have the classic blocking problem?"
    Classic 2PC blocks if the coordinator crashes after participants prepare, because they cannot
    know the outcome. In Spanner, the coordinator and each participant are Paxos groups; prepare and
    commit records are replicated, and a failed leader is replaced by another replica that reads the
    log and continues. The protocol still costs several consensus rounds, but it does not block on a
    single machine failure.

??? question "CockroachDB doesn't have TrueTime. How does it avoid stale reads, and what guarantee does it give up?"
    It bounds clock skew by configuration (500 ms default) and uses hybrid logical clocks. When a
    read encounters a value whose timestamp is above the read timestamp but within the uncertainty
    window, it cannot tell whether that write happened before the read started, so it restarts at a
    higher timestamp. This keeps single-key reads linearizable and transactions serializable, but it
    does not guarantee strict serializability across unrelated keys.

??? question "Your Spanner-backed service has 80 ms p50 write latency. What would you check first?"
    Where the leaders are relative to the writers, and how many Paxos groups each transaction
    touches. Cross-region quorums, leaders far from clients, and transactions spanning several splits
    (2PC) are the usual causes. Fixes include choosing a regional or nearer leader configuration,
    interleaving child tables with their parent so the transaction stays in one group, and moving
    read-only work to stale or snapshot reads.

## Sources

- Corbett et al. "Spanner: Google's Globally-Distributed Database." OSDI 2012.
  [USENIX](https://www.usenix.org/conference/osdi12/technical-sessions/presentation/corbett) ·
  [research.google](https://research.google/pubs/spanner-googles-globally-distributed-database-2/)
- Shute et al. "F1: A Distributed SQL Database That Scales." VLDB 2013.
  [research.google](https://research.google/pubs/f1-a-distributed-sql-database-that-scales/)
- Bacon et al. "Spanner: Becoming a SQL System." SIGMOD 2017.
  [research.google](https://research.google/pubs/spanner-becoming-a-sql-system/)
- Brewer. "Spanner, TrueTime and the CAP Theorem." 2017.
  [research.google](https://research.google/pubs/spanner-truetime-and-the-cap-theorem/)
- Google Cloud documentation. "Spanner: TrueTime and external consistency."
  [cloud.google.com](https://cloud.google.com/spanner/docs/true-time-external-consistency)
- Google Cloud. "Spanner Omni" general availability (2026) and its time documentation.
  [Announcement](https://cloud.google.com/blog/products/databases/spanner-omni-deploy-anywhere-version-of-spanner-is-now-ga) ·
  [TrueTime in Spanner Omni](https://docs.cloud.google.com/spanner-omni/true-time-external-consistency)
- Kulkarni et al. "Logical Physical Clocks and Consistent Snapshots in Globally Distributed
  Databases" (hybrid logical clocks). 2014.
  [PDF](https://cse.buffalo.edu/tech-reports/2014-04.pdf)
- Cockroach Labs. "Living Without Atomic Clocks."
  [cockroachlabs.com](https://www.cockroachlabs.com/blog/living-without-atomic-clocks/) ·
  [Transaction layer docs](https://www.cockroachlabs.com/docs/stable/architecture/transaction-layer)
