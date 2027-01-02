# Consistency Models

!!! abstract "In one minute"
    A consistency model is a contract: which orderings of reads and writes a client is allowed to
    observe. Stronger models (linearizability, strict serializability) make a replicated system behave
    like one machine but require coordination, which costs latency and availability. Weaker models
    (causal, session guarantees, eventual) stay fast and available but let clients see stale or
    reordered data. Two axes are routinely confused: *linearizability* is about single objects and
    real time; *serializability* is about multi-object transactions and has no notion of real time.
    Strict serializability is both. Pick the weakest model that keeps each operation's invariant safe.

## Why it matters

"Strongly consistent" and "eventually consistent" are the two most overused phrases in system design.
Neither is precise enough to decide anything. A principal engineer asks questions like: *can a user
fail to see their own comment after posting it?* (read-your-writes), *can a reply appear before the
message it replies to?* (causal), *can two transactions both pass a check and jointly break an
invariant?* (write skew under snapshot isolation), *can a transaction that committed earlier in real
time appear to have happened later?* (serializable but not strict). Each answer maps to a named model,
a cost, and a set of databases that provide it.

## Core ideas

### The hierarchy

The diagram is simplified from the Jepsen consistency map. An arrow from A to B means "A implies B":
every history allowed by A is allowed by B, so A is stronger. Colors on the Jepsen map show which models
can remain available during a network partition; here the split is noted in the labels.

```mermaid
flowchart TB
    SS["Strict serializable<br/>(unavailable under partition)"]
    SER["Serializable"]
    LIN["Linearizable<br/>(unavailable under partition)"]
    SI["Snapshot isolation"]
    RR["Repeatable read"]
    RC["Read committed<br/>(totally available)"]
    SEQ["Sequential"]
    CAU["Causal<br/>(sticky available)"]
    PRAM["PRAM / FIFO"]
    WFR["Writes follow reads"]
    MR["Monotonic reads"]
    MW["Monotonic writes"]
    RYW["Read your writes<br/>(sticky available)"]
    EV["Eventual<br/>(liveness only)"]
    SS --> SER
    SS --> LIN
    SER --> SI
    SER --> RR
    SI --> RC
    RR --> RC
    LIN --> SEQ
    SEQ --> CAU
    CAU --> PRAM
    CAU --> WFR
    PRAM --> MR
    PRAM --> MW
    PRAM --> RYW
    MR --> EV
```

The left branch (serializable and below) is about **transactions**: groups of operations over many
objects. The right branch (linearizable and below) is about **single-object operations** across
replicas. Strict serializability sits on top of both. One subtlety: the arrow from serializable to
snapshot isolation follows Jepsen's generalized (Adya-style) definition of SI. Under the classic
definition, where the snapshot is taken at the transaction's start time, SI and serializability are
*incomparable*: SI allows write skew, and serializability allows histories SI forbids.

### Linearizability

Every operation appears to take effect atomically at a single instant (its *linearization point*)
somewhere between its invocation and its response, and the order of those instants respects real time:
if operation A completes before operation B starts, A appears before B. Herlihy and Wing defined it in
1990.

Consequences you can rely on:

- Once any read returns a new value, every later read (by anyone, anywhere) returns that value or a
  newer one. No "flip-flopping".
- A compare-and-set or a lock built on a linearizable register is safe. Uniqueness constraints
  ("username is free"), leader election and fencing all need it.
- It composes: if each object is linearizable, the whole system of objects is linearizable (for
  single-object operations).

```mermaid
sequenceDiagram
    participant A as Client A
    participant R as Replicated register x
    participant B as Client B
    participant C as Client C
    A->>R: write x = 1 (starts)
    B->>R: read x
    R-->>B: 1
    C->>R: read x (starts after B's read returned)
    R-->>C: 0
    R-->>A: write ok
    Note over B,C: Violation - B already saw 1, so C, which started later in real time, must not see 0
```

Note that B seeing 1 *before* A's write returned is fine: the write's linearization point can be any
instant inside its interval. The violation is that C, strictly later, went backwards.

### Sequential consistency

All processes see one total order of operations, and that order respects each process's own program
order, but **not** real time across processes. Lamport defined it in 1979 for multiprocessors.

Example: P1 writes `x = 1` and the write completes at 10:00:00. At 10:00:05, P2 reads `x = 0`. Under
sequential consistency this is allowed, because the order "P2 read, then P1 write" is a valid total
order consistent with each process's program order. Under linearizability it is forbidden. In
practice, sequential consistency appears where a system has one total order (a log) but replicas apply
it with lag, as in ZooKeeper reads.

### Causal consistency

Operations that are *causally related* (one could have influenced the other: same process in order,
or a read that observed a write) are seen by everyone in the same order. Concurrent operations, with
no causal link, may be seen in different orders by different replicas.

The classic anomaly it prevents:

1. Alice posts "I lost my ring."
2. Alice posts "Found it, never mind!"
3. Bob reads post 2 and replies "Glad to hear!"
4. Carol's replica receives Bob's reply but not yet Alice's post 2. Carol sees "I lost my ring" →
   "Glad to hear!" Under causal consistency this cannot happen: Bob's reply causally depends on post 2.

Causal consistency is attractive because it is close to the strongest model that remains available
during a partition (with "sticky" clients that keep talking to the same replica). The cost is
metadata: each write carries its dependencies (vector clocks or explicit dependency lists, see
[Time, Clocks & Ordering](time-clocks.md)), and a replica must delay making a write visible until its
dependencies are visible.

### PRAM / FIFO consistency

Writes from a single process are seen by everyone in the order they were issued, but writes from
different processes can be seen in different orders, even when causally related. It is the
combination of monotonic writes, monotonic reads and read-your-writes, and is what you get naturally
from a per-producer ordered channel such as one Kafka partition per producer key.

### Eventual consistency

If writes stop, all replicas eventually converge to the same value. That is a **liveness** property
only: it says nothing about what you read in the meantime. A store that returns arbitrary garbage
until writes stop is technically eventually consistent. In practice you always want to add
*convergence* (replicas that have seen the same writes have the same state, see [CRDTs](crdts.md)) and
some session guarantees.

### Session guarantees

Terry et al. (1994) defined four guarantees scoped to a single client session. They are cheap, can be
provided on top of an eventually consistent store, and fix most user-visible weirdness.

| Guarantee | Promise | Anomaly it prevents | Typical implementation |
|---|---|---|---|
| Read your writes | A read reflects all earlier writes in the same session | You post a comment, refresh, it is gone | Route reads to the leader for N seconds after a write, or carry the write's log position and read only from replicas that have applied it |
| Monotonic reads | Successive reads never go back in time | A comment appears, then disappears on the next refresh | Stick the session to one replica, or carry the highest log position seen |
| Monotonic writes | A session's writes are applied in issue order everywhere | Password change applied after the "log out other sessions" write | Per-session sequence numbers, single ordered channel |
| Writes follow reads | A write is ordered after the writes its session previously read | A reply is replicated somewhere before the post it answers | Attach read dependencies to the write |

Azure Cosmos DB makes this explicit: its five levels are *strong*, *bounded staleness*, *session*,
*consistent prefix* and *eventual*, and *session* (the default) is implemented with a session token
the client passes back on each request.

### Serializability, linearizability and strict serializability

These three are the most confused terms in interviews. They answer different questions.

| | Linearizability | Serializability | Strict serializability |
|---|---|---|---|
| Unit | Single operation on a single object | Transaction over many objects | Transaction over many objects |
| Promise | Operations appear atomic at one instant within their real-time interval | The outcome equals *some* serial order of the transactions | The outcome equals a serial order that **also respects real time** |
| Real-time order? | Yes | No: a transaction committed yesterday may be ordered after one started today | Yes |
| Typical source | Single-leader register with quorum reads, Raft-backed KV (etcd) | Single-node databases with 2PL or SSI; many distributed SQL databases | Spanner ("external consistency"), FoundationDB, single-node 2PL databases |
| Anomaly allowed | Multi-object atomicity issues (it does not define transactions) | Stale reads, "time travel": a read-only transaction may miss a write that committed before it started | None in this family |
| Cost | Quorum or leader round trip per operation | Concurrency control (locks, validation, aborts) | Both, plus a real-time ordering mechanism (TrueTime commit wait, a single timestamp oracle) |

Peter Bailis's summary is the one to remember: linearizability is a single-object, real-time
guarantee; serializability is a multi-object guarantee without real time; strict serializability is
the conjunction.

Why "serializable but not strict" matters: suppose transaction T1 sets `balance = 100` and commits.
The user then starts read-only transaction T2 on another node, which returns the old `balance = 50`.
A serial order "T2 then T1" explains this, so it is serializable. A user who just saw "payment
received" and then sees the old balance will not care that it is serializable. CockroachDB documents
that it provides serializability with "no stale reads" but not full strict serializability (the
"causal reverse" anomaly between unrelated transactions is possible).

### Snapshot isolation versus serializable

Snapshot isolation (SI): each transaction reads from a consistent snapshot taken at its start and can
commit only if no other transaction committed a write to the same keys since that snapshot
(first-committer-wins). It prevents dirty reads, non-repeatable reads and lost updates, and readers
never block writers, which is why so many databases use it. It is not serializable, because it allows
**write skew**: two transactions read overlapping data, write *disjoint* keys, and jointly violate an
invariant.

```mermaid
sequenceDiagram
    participant T1 as Txn T1 (Alice)
    participant DB as Database (snapshot isolation)
    participant T2 as Txn T2 (Bob)
    Note over DB: Invariant - at least one doctor on call. Alice and Bob are both on call.
    T1->>DB: SELECT count on_call (snapshot sees 2)
    T2->>DB: SELECT count on_call (snapshot sees 2)
    T1->>DB: UPDATE alice SET on_call = false
    T2->>DB: UPDATE bob SET on_call = false
    T1->>DB: COMMIT (no write-write conflict)
    T2->>DB: COMMIT (no write-write conflict)
    Note over DB: Zero doctors on call. Each txn was fine alone, the pair is not serializable.
```

Fixes, from narrowest to broadest: materialize the conflict (a row both transactions must update, such
as a per-shift counter), take explicit locks (`SELECT ... FOR UPDATE` on the rows read), add a
database constraint, or use a truly serializable level. PostgreSQL's `SERIALIZABLE` uses Serializable
Snapshot Isolation (SSI), which tracks read-write dependencies and aborts one transaction of a
dangerous pair; its `REPEATABLE READ` is plain SI. Some databases label SI as "serializable", so read
the documentation and the [Hermitage](https://github.com/ept/hermitage) test results rather than the
level's name.

**What you get if you set nothing** (as of January 2027). Most teams run on the default, so this table
decides which anomalies reach production:

| Database | Default level | What that means |
|---|---|---|
| PostgreSQL, Oracle, SQL Server | Read committed | Lost updates and write skew are possible; lock rows or raise the level. SQL Server uses locks for reads unless `READ_COMMITTED_SNAPSHOT` is on |
| MySQL InnoDB | Repeatable read | Plain reads use a snapshot, but updates act on the latest row, so a read-then-write can still lose an update |
| CockroachDB | [Serializable](https://www.cockroachlabs.com/docs/stable/transactions) | Clients must retry serialization errors; read committed is available |
| Google Spanner | [Serializable](https://docs.cloud.google.com/spanner/docs/isolation-levels) with external consistency | Strict serializable; repeatable read (snapshot isolation) is an option for fewer aborts |
| Amazon Aurora DSQL | [Snapshot isolation](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/working-with-concurrency-control.html) | Write skew is possible; `SELECT ... FOR UPDATE` turns the reads you depend on into conflicts at commit |
| YugabyteDB | [Read committed](https://docs.yugabyte.com/stable/explore/transactions/isolation-levels/) on new v2025.2+ deployments | Earlier versions ran it as snapshot isolation unless a flag was set, so check after an upgrade |

The anomalies each level allows are worked through in
[Relational Databases](../building-blocks/databases-relational.md#isolation-levels-and-anomalies).

## How it works under the hood

| Model | Mechanism | Per-operation cost |
|---|---|---|
| Linearizable write | Leader appends to a replicated log and waits for a majority | 1 quorum round trip + fsync |
| Linearizable read | Leader confirms it is still leader (ReadIndex heartbeat round) or holds a time-based lease; or, leaderless, a quorum read that synchronously writes the latest value back to a quorum before returning (ABD) | 0 extra round trips (lease) to 1 quorum round trip (2 for the ABD read with write-back) |
| Strict serializable (global) | Timestamps with real-time meaning: TrueTime commit wait, or one timestamp oracle | Commit wait ~ clock uncertainty (a few ms in the 2012 Spanner paper) or an extra RTT to the oracle |
| Serializable | Two-phase locking, optimistic validation, or SSI | Lock waits and aborts under contention |
| Snapshot isolation | Multi-version storage with start and commit timestamps | Version storage and garbage collection; aborts on write-write conflicts |
| Causal | Dependency metadata on every write; delay visibility until dependencies arrive | Metadata bytes per write; visibility lag |
| Session guarantees | Client carries a token (log position or version) | A few bytes per request; occasional redirect to a fresher replica |
| Eventual | Async replication plus anti-entropy | None on the request path |

## Trade-offs

### Choosing per use case

| Use case | Minimum model | Reasoning |
|---|---|---|
| Bank transfer, inventory decrement | Serializable (often strict) | Invariants span multiple rows; anomalies cost money |
| Unique username, leader lock, config flag | Linearizable | One object, everyone must agree on the latest value |
| User edits profile then views it | Read your writes | Only the author notices staleness |
| Comment threads, chat | Causal | Replies must not precede their parents |
| Like counts, view counts | Eventual with convergent counters | Nobody can tell 1,203 from 1,207 |
| Analytics dashboard | Bounded staleness or consistent prefix | Must not show a total from the future of one shard and the past of another |
| Search index, feed | Eventual, monotonic reads per session | Staleness of seconds is fine; flicker is not |

### Strength versus cost

| | Strong (linearizable, strict serializable) | Middle (causal, session) | Weak (eventual) |
|---|---|---|---|
| Latency | Quorum RTT; cross-region tens to hundreds of ms | Local reads; occasional waits | Local |
| Availability under partition | Minority side unavailable | Available if sticky | Available |
| Programmer burden | Low: reason as if single machine | Medium: think about concurrency | High: conflicts, anomalies, compensations |
| Throughput ceiling | Leader or coordination bound | High | Highest |

## Numbers to remember

- A linearizable write in one AZ: ~1–5 ms. Across three regions: ~one cross-region RTT, 60–150 ms.
- Spanner's commit wait is on the order of the TrueTime uncertainty, reported as a few milliseconds.
- Typical async replication lag inside a region: milliseconds normally, seconds to minutes under load
  or during a replica rebuild. Session guarantees exist because of the tail, not the median.
- A session token (log sequence number or hybrid timestamp) costs 8–16 bytes per request.

## Failure modes and gotchas

- **Read-after-write via a cache.** The database is linearizable, but the read hits a cache populated
  before the write. The system's effective model is whatever the cache provides.
- **Replica reads behind a load balancer.** Each refresh lands on a different replica, violating
  monotonic reads. Users see data appear and disappear.
- **"Serializable" that is actually snapshot isolation.** Write skew ships to production because the
  level name was trusted. Test with a known write-skew scenario.
- **Linearizable store, non-linearizable client.** A client library that retries a CAS after a
  timeout may apply it twice, or observe its own earlier success as a failure.
- **Cross-service consistency.** Each service is serializable, yet the user sees order state from
  service A that is newer than payment state from service B. Models do not compose across separately
  coordinated systems.
- **Replicas weaken a level you trust.** Jepsen found in 2025 that
  [Amazon RDS for PostgreSQL Multi-AZ clusters](https://jepsen.io/analyses/amazon-rds-for-postgresql-17.4)
  do not give snapshot isolation when reads go to replicas: two readers can see two commits in
  opposite orders. AWS explained that community PostgreSQL replicas behave the same way. Send
  transactions that rely on SI to the primary.
- **Leases and clock pauses.** Lease-based linearizable reads assume bounded clock drift; a VM pause
  or a clock jump can let a deposed leader serve a stale read. See [Time, Clocks & Ordering](time-clocks.md).

## In the real world

- **Jepsen** maintains the [consistency map](https://jepsen.io/consistency) with a page per model,
  for example [linearizable](https://jepsen.io/consistency/models/linearizable) and
  [strict serializable](https://jepsen.io/consistency/models/strict-serializable), and
  [tests real databases](https://jepsen.io/analyses) against their claims.
- **Google Spanner** provides external consistency (strict serializability) using TrueTime; see
  [TrueTime and external consistency](https://docs.cloud.google.com/spanner/docs/true-time-external-consistency)
  and [our Spanner page](../papers/spanner.md).
- **CockroachDB** explains why it is serializable with no stale reads but not strictly serializable
  in [CockroachDB's consistency model](https://www.cockroachlabs.com/blog/consistency-model/).
- **etcd** documents linearizable and serializable read modes in its
  [API guarantees](https://etcd.io/docs/v3.7/learning/api_guarantees/).
- **PostgreSQL** documents SI and SSI in [Transaction Isolation](https://www.postgresql.org/docs/current/transaction-iso.html).
- **Azure Cosmos DB** exposes five [consistency levels](https://learn.microsoft.com/en-us/azure/cosmos-db/consistency-levels),
  a useful real menu between strong and eventual.

!!! tip "Principal's lens"
    The expensive mistake is not choosing a weak model; it is choosing one implicitly. Write the
    required model next to each read and write path in the design doc, then check every hop (cache,
    replica, queue, search index) against it, because the weakest hop wins. Second-order: strong
    consistency concentrates load on leaders and makes cross-region latency a product decision, while
    weak consistency moves cost into application code and support tickets. Session guarantees are
    the highest-leverage tool in the middle: they remove most user-visible anomalies for a few bytes
    per request, without global coordination.

## Interview angle

Expect this when you say "strongly consistent" or "eventually consistent". Strong answers name the
precise model, justify it with an invariant, and explain the mechanism and its cost.

1. What is the difference between linearizability and serializability? Give an anomaly each allows.
2. A user updates their display name and still sees the old one. Which guarantee is missing and how
   would you add it with minimal cost?
3. Show a write-skew anomaly under snapshot isolation and three ways to prevent it.
4. Why is causal consistency attractive for geo-replicated social apps?
5. Your design reads from replicas behind a round-robin load balancer. What can a user observe?

## Check yourself

??? question "Is a serializable database automatically linearizable for single-row reads?"
    No. Serializability allows any serial order, including one where a read-only transaction is placed
    before a write that committed earlier in real time, so a read can be stale. You need strict
    serializability (or a "no stale reads" guarantee) for that.

??? question "Why is sequential consistency weaker than linearizability? Give a concrete history."
    Sequential consistency only requires one total order respecting each process's program order.
    History: P1 writes x = 1 and gets an acknowledgment; afterwards, in real time, P2 reads x = 0. The
    order "P2 read, P1 write" is valid sequentially but violates linearizability's real-time rule.

??? question "Which session guarantee does sticky routing to one replica provide, and which does it not?"
    It provides monotonic reads (one replica never goes backwards) and, if writes also go through
    that replica, read-your-writes. It breaks on failover to another replica, so robust systems carry
    a log position token instead of relying on stickiness.

??? question "What is write skew, and why does first-committer-wins not catch it?"
    Two transactions read overlapping data and write disjoint rows, together breaking an invariant
    that depended on what they read. First-committer-wins only detects write-write conflicts on the
    same keys; here the write sets do not overlap.

??? question "Why can causal consistency remain available during a partition but linearizability cannot?"
    Causal consistency only requires a client to see its own causal past, which a replica on its side
    of the partition can provide. Linearizability requires seeing the latest write anywhere, which may
    be on the other side, so the replica must block or fail.

??? question "What is the cheapest way to fix 'my comment vanished after refresh' in a leader-follower setup?"
    Read-your-writes: after a write, return the write's log position to the client (in a cookie or
    header) and route subsequent reads to any replica whose applied position is at least that value,
    falling back to the leader. Cost: a few bytes per request and occasional leader reads.

## Further reading

- [Jepsen consistency models map](https://jepsen.io/consistency)
- [Linearizability: a correctness condition for concurrent objects (Herlihy and Wing, 1990)](https://dl.acm.org/doi/10.1145/78969.78972)
- [Linearizability versus Serializability (Bailis)](http://www.bailis.org/blog/linearizability-versus-serializability/)
- [A Critique of ANSI SQL Isolation Levels (Berenson et al.)](https://arxiv.org/abs/cs/0701157)
- [Highly Available Transactions: Virtues and Limitations (Bailis et al.)](https://arxiv.org/abs/1302.0309)
- [Session Guarantees for Weakly Consistent Replicated Data (Terry et al.)](https://www.cs.cornell.edu/courses/cs734/2000FA/cached%20papers/SessionGuaranteesPDIS_1.html)
- [Strong consistency models (Kingsbury)](https://aphyr.com/posts/313-strong-consistency-models)
- [Hermitage: testing transaction isolation levels (Kleppmann)](https://github.com/ept/hermitage)
