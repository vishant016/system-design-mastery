# Distributed Locks & Leases

!!! abstract "In one minute"
    A distributed lock lets one process at a time act on a shared resource when processes run on
    different machines. Because a lock holder can crash, every practical distributed lock expires,
    which makes it a **lease**: "you own this until time T unless you renew". A lease cannot stop a
    holder that pauses (GC, VM migration, a slow disk) past its expiry and then acts as if it still
    owned the resource. The only robust fix is a **fencing token**, a number that increases with
    every grant and that the protected resource checks on each write. Decide first whether you need
    the lock for **efficiency** (duplicate work is merely wasteful) or **correctness** (duplicate
    work corrupts data). Efficiency locks can be cheap and best-effort. Correctness locks need a
    consensus-backed lock service plus fencing, or better, a design that needs no lock at all.

## Why it matters

Locks appear everywhere a system wants exactly one actor: one scheduler firing a cron job, one
worker processing a file, one leader per shard accepting writes, one process running a database
migration, one checkout claiming the last unit of inventory. On a single machine, a mutex works
because the kernel guarantees two things: the lock holder cannot be partitioned from the lock, and
if the holder dies, the lock is released or the whole process is gone.

Neither guarantee exists across machines. The lock service and the holder communicate over a network
that delays, drops and reorders messages. The holder can stop for an unbounded time without dying:
stop-the-world garbage collection, a VM live migration, swapping, a blocked disk write, or a
`SIGSTOP`. Clocks on different machines drift and occasionally jump. A lock service that never
releases a lock from a silent holder blocks forever when the holder dies. A lock service that does
release it after a timeout will sometimes release it from a holder that is merely slow. **You cannot
tell slow from dead**, which is the same impossibility that shapes
[consensus](../distributed/consensus.md) and [failure detection](../distributed/failure-modes.md).

Teams get this wrong constantly. "Use a Redis lock" is one of the most common answers in design
reviews and interviews, and one of the most common sources of rare, unreproducible data corruption.
The [etcd 3.4.3 Jepsen analysis](https://jepsen.io/analyses/etcd-3.4.3) showed multiple clients
holding the same etcd lock at once, even on a healthy cluster, and concluded that a lock alone
cannot guarantee mutual exclusion: the protected resource has to check something like a fencing
token.

## Core ideas

### Locks become leases

A distributed lock must expire, or a crashed holder blocks everyone forever. A lock with an expiry is
a **lease**, introduced by Gray and Cheriton for cache consistency
([SOSP 1989](https://dl.acm.org/doi/10.1145/74850.74870)): the grantor promises not to grant the
resource to anyone else until time T, and the holder promises to stop using it before T unless it
renews.

The holder's half of that promise depends on assumptions:

- **Bounded clock drift.** The holder measures "time until T" on its own clock. If its clock runs
  slow, or the lock server's runs fast, the holder believes it still owns a lease that has already
  expired. Wall-clock jumps (an NTP step, a manual change) are worse than drift. Use a monotonic
  clock for lease timing; see [Time, Clocks & Ordering](../distributed/time-clocks.md).
- **Bounded pauses.** The holder checks "is my lease still valid?" and then acts. Any pause between
  the check and the action can outlast the lease. No amount of checking closes this window, because
  the pause can happen after the last check.
- **Bounded network delay.** A write sent while the lease was valid can sit in a socket buffer or a
  retransmit queue and arrive after the lease expired and someone else took over.

Leases are still the right tool, because they bound how long a dead holder blocks everyone. They are
just not, by themselves, a mutual-exclusion guarantee.

### The failure that matters: a paused holder

```mermaid
sequenceDiagram
    participant C1 as Client 1
    participant L as Lock service
    participant C2 as Client 2
    participant S as Storage
    C1->>L: acquire lock
    L-->>C1: granted, lease 10 s, token 33
    Note over C1: stop-the-world GC pause, 15 s
    Note over L: lease expires at 10 s
    C2->>L: acquire lock
    L-->>C2: granted, lease 10 s, token 34
    C2->>S: write X, token 34
    S-->>C2: ok, highest token is now 34
    Note over C1: wakes up, still believes it holds the lock
    C1->>S: write X, token 33
    S-->>C1: rejected, 33 is below 34
```

Without the token, storage accepts client 1's stale write and silently overwrites client 2's. Both
clients followed the protocol; the bug is in the protocol. This is the core of
[Martin Kleppmann's analysis](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html).

### Fencing tokens

A **fencing token** is a number that strictly increases with every lock grant. The holder sends it
with every operation on the protected resource, and the resource **remembers the highest token it
has seen and rejects anything lower**. Now the lock service no longer has to guarantee that only one
client *believes* it holds the lock, which it cannot. The resource guarantees that only the newest
holder's writes take effect.

Where tokens come from:

| Lock service | Natural fencing token |
|---|---|
| Chubby | A **sequencer**: lock name, mode and generation number, checked by servers |
| ZooKeeper | The lock znode's sequence number, or its creation transaction id (`czxid`) |
| etcd | The lock key's create revision (cluster-wide, monotonically increasing) |
| Consul | The key's `LockIndex`, incremented on each successful acquisition |
| Raft or Paxos leadership | The term or epoch number |
| A relational table | A `version` or `epoch` column incremented in the acquiring transaction |

What the resource must do:

```sql
-- storage-side check: accept the write only from the newest lock holder
UPDATE jobs
SET    state = :new_state, fence = :token
WHERE  id = :job_id AND fence <= :token;
-- 0 rows updated means a newer holder exists: abort and do not retry
```

The catch: **the resource must cooperate**. A database row, a storage server or a Kafka-style log
with producer epochs can check a token. An external payment API, an email provider, or a legacy
system you cannot change cannot. For those, fencing is impossible, so you fall back to
**idempotency keys** (the external system deduplicates by key, so a second attempt is harmless) or
you accept a small chance of duplicates.

### Efficiency locks vs correctness locks

Kleppmann's most useful distinction is about *why* you want the lock:

| | Efficiency lock | Correctness lock |
|---|---|---|
| Purpose | Avoid doing the same work twice | Prevent corrupted or inconsistent state |
| Cost of two holders | Wasted compute, a duplicate email or report | Lost update, double spend, split brain |
| Acceptable implementation | Single Redis `SET NX PX`, a DB row with TTL, anything cheap | Consensus-backed service (ZooKeeper, etcd, Chubby) **plus fencing**, or a transactional database |
| Failure handling | Let it happen occasionally; make the work idempotent | Must be impossible or detected; storage enforces it |
| Examples | Cache warm-up, deduplicating cron jobs, thumbnail generation | Shard leadership, ledger updates, inventory decrements, schema migrations |

Ask the question explicitly in every design. Most lock uses turn out to be efficiency locks, and for
those an elaborate multi-node algorithm buys nothing. The rest usually turn out not to need a lock at
all once the write path uses conditional updates.

## How it works under the hood

### ZooKeeper: ephemeral sequential znodes

The [ZooKeeper lock recipe](https://zookeeper.apache.org/doc/r3.9.5/recipes.html) is the canonical
correct design:

```mermaid
flowchart TB
    A["Client creates<br/>/locks/res/lock-  EPHEMERAL + SEQUENTIAL"] --> B["Server assigns<br/>lock-0000000042"]
    B --> C["getChildren /locks/res"]
    C --> D{"Is my node<br/>the lowest?"}
    D -->|"yes"| E["Lock held<br/>token = 42"]
    D -->|"no"| F["Watch only the next-lower node<br/>lock-0000000041"]
    F -->|"deleted event"| C
    E --> G["Work, sending token 42 with writes"]
    G --> H["Delete own node<br/>or session expires"]
```

- **Ephemeral** means the znode disappears when the client's session expires, so a crashed holder
  releases the lock automatically. The session timeout is the lease. By default it is negotiated
  between 2 and 20 times the server's `tickTime` (2 s by default), so 4–40 s.
- **Sequential** gives each waiter a position in a fair FIFO queue and a monotonically increasing
  number usable as a fencing token.
- **Watch only your predecessor** to avoid the herd effect. If every waiter watched the lock holder,
  each release would wake all N waiters to race for it, costing O(N) requests. Watching the
  predecessor wakes exactly one.
- **A subtle case**: the create succeeds on the server but the response is lost. On reconnect, the
  client must find its own node (the recipe embeds a client GUID in the name) instead of creating a
  second one.

ZooKeeper is a [consensus](../distributed/consensus.md)-replicated log (ZAB), so the lock state
survives any minority of server failures. See [Chubby & ZooKeeper](../papers/chubby-zookeeper.md) for
the design history.

### etcd: leases and revisions

etcd builds the same thing from two primitives. A **lease** has a TTL and is kept alive by the client;
keys attached to it are deleted when it expires. Every write gets a cluster-wide **revision** number.
The [concurrency API](https://etcd.io/docs/v3.7/dev-guide/api_concurrency_reference_v3/) lock:

1. Grant a lease (say a 10 s TTL) and start a keep-alive stream.
2. In one transaction, create key `/lock/res/<lease-id>` attached to the lease.
3. The owner is the key under `/lock/res/` with the **lowest create revision**. If that is not you,
   wait for the key with the next-lower create revision to be deleted.
4. Your key's create revision is your fencing token.

etcd also lets you guard writes **inside etcd** with a transaction: "apply this write only if my lock
key still exists with create revision R". That is fencing done by the lock service itself, and it is
safe because the check and the write are one atomic operation. The Jepsen etcd analysis is a reminder
of where this stops: once the protected resource lives *outside* etcd, the lock alone is not enough,
and the external resource has to check the revision.

### Consul sessions

Consul ties locks to a **session**, which is bound to node health checks and an optional TTL. A KV
`acquire` with a session succeeds only if no other session holds the key. When the session is
invalidated (node failure, failed health check, TTL expiry), the lock is released and a **lock-delay**
(15 s by default, configurable up to 60 s) blocks re-acquisition, giving the old holder time to
notice and stop. Lock-delay is a pragmatic mitigation, not a guarantee: a pause longer than the delay
still breaks it. The key's `LockIndex` serves as a fencing token. See
[Consul sessions](https://developer.hashicorp.com/consul/docs/automate/session).

### Database locks: the underrated option

If the data you are protecting lives in a relational database, **lock it in that database**:

```sql
BEGIN;
SELECT qty FROM inventory WHERE sku = 'A-17' FOR UPDATE;   -- row lock until commit
UPDATE inventory SET qty = qty - 1 WHERE sku = 'A-17';
COMMIT;
```

This avoids the fencing problem entirely, because the lock and the data are in **the same
transactional system**. If the client pauses for 30 s, the row stays locked and other transactions
wait (or time out); nothing slips in between. If the connection dies, the transaction aborts and
its writes vanish with the lock. There is no window in which a stale holder's write can land.

Useful variants:

- `SELECT ... FOR UPDATE SKIP LOCKED` turns a table into a work queue: each worker claims rows nobody
  else holds, without blocking. It is the backbone of many Postgres-based job systems.
- `FOR UPDATE NOWAIT` fails immediately instead of waiting, for "try-lock" semantics.
- **Advisory locks** in PostgreSQL (`pg_advisory_lock(key)`, `pg_try_advisory_lock`,
  `pg_advisory_xact_lock`) lock an application-defined 64-bit key rather than a row
  ([PostgreSQL docs](https://www.postgresql.org/docs/current/explicit-locking.html#ADVISORY-LOCKS)).
  They are handy for "only one migration runner" or "one leader among app instances". Two traps:
  session-level advisory locks are tied to a connection, so they break behind a transaction-pooling
  proxy such as PgBouncer, which does not support them in that mode
  ([PgBouncer features](https://www.pgbouncer.org/features.html)); and they protect only actions
  taken *through that database session*. If the leader also writes to S3 or calls an API, you are
  back to needing fencing.

The cost is throughput and coupling. A hot row lock serializes every transaction that touches it,
and long-held locks block vacuum, replication and schema changes. Keep lock hold times in
milliseconds.

### Redis: `SET NX PX` and Redlock

The single-instance Redis lock is simple
([Redis distributed locks](https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/)):

```text
SET lock:res <random-token> NX PX 30000     # acquire if absent, auto-expire in 30 s
# release only if still ours (atomic compare-and-delete via a Lua script):
if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end
```

Newer versions replace the script with one command: `DELEX lock:res IFEQ <random-token>` from Redis
8.4, and [`DELIFEQ lock:res <random-token>`](https://valkey.io/commands/delifeq/) from Valkey 9.0.

The random value prevents a client from deleting a lock that has since passed to someone else.
This is a fine **efficiency lock**. It is not a correctness lock, for two reasons. First, Redis
replication is asynchronous: the primary can acknowledge the `SET`, crash before replicating it, and
the promoted replica grants the same lock to a second client. Second, nothing generates a fencing
token.

**Redlock** addresses the first problem with N independent Redis primaries (typically 5, no
replication between them). A client:

1. Records the start time and tries `SET NX PX` with the same key and random value on all N nodes,
   with a short per-node timeout (milliseconds, much less than the TTL).
2. Considers the lock acquired only if it got a majority (3 of 5) **and** the elapsed time is less
   than the TTL.
3. Uses a validity time of TTL − elapsed − drift allowance. With a 10 s TTL, 40 ms to acquire, and a
   drift allowance of 1% of the TTL plus 2 ms (102 ms), validity is
   \(10{,}000 - 40 - 102 = 9{,}858\) ms.
4. On failure, releases on all nodes.

### The Redlock debate, fairly

In 2016, Martin Kleppmann published
[How to do distributed locking](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html),
and Redis's author Salvatore Sanfilippo (antirez) replied with
[Is Redlock safe?](http://antirez.com/news/101). Both are worth reading in full. The core arguments:

=== "Kleppmann's critique"
    - **No fencing tokens.** Redlock has no counter that increases with each grant, so it cannot
      protect a resource from a paused holder. The random value is unique but not ordered, so
      storage cannot tell which holder is newer.
    - **Timing assumptions.** Redlock's safety depends on bounded network delay, bounded process
      pauses and bounded clock error. If one node's clock jumps forward (say an NTP step), its key
      expires early, another client can win a majority including that node, and two clients hold the
      lock. Consensus algorithms such as Raft and Paxos keep safety under arbitrary timing and use
      timing only for liveness.
    - **Wrong tool either way.** For efficiency, a single Redis node is enough and Redlock's five nodes
      add cost. For correctness, use a consensus-based system and fencing.

=== "antirez's response"
    - **Fencing presumes a stronger resource.** If the resource can reject stale tokens, it can
      usually serialize access by itself with check-and-set, and the unique random value can serve
      that role for many uses.
    - **Clocks need to advance at similar rates, not agree.** Redlock relies on bounded drift of
      elapsed time, not synchronized wall clocks, which he considers a realistic model. He agreed
      that implementations should use monotonic time so that clock steps do not matter.
    - **Delays before acquisition are detected.** The client checks elapsed time after acquiring,
      so a long delay during acquisition invalidates the lock. A pause *after* acquisition affects
      every lock with automatic release, including ZooKeeper's, so it is not specific to Redlock.
    - **Persistence is optional.** Delaying a crashed node's restart by more than the maximum TTL
      preserves safety without fsync on every write.

Where the dust settled: both sides agree that a paused holder after acquisition is a problem for
**every** lease-based lock, and that lease timing should use monotonic clocks. They disagree on
whether Redlock's timing model is acceptable for correctness-critical mutual exclusion. Redis's own
documentation now tells correctness-sensitive users to **implement fencing tokens** and notes that
Redis key expiry is not based on a monotonic clock. The practical position most principal engineers
take: use single-node Redis for efficiency locks; for correctness, put the guarantee in the resource
(fencing, conditional writes or transactions) and use a consensus-backed coordinator if you need a
lock service at all.

### Leader election is a lock

Electing a leader is acquiring a lock named "leader" and holding it with a lease. Everything above
applies: a deposed leader that paused can keep acting as leader. Well-designed systems fence leaders
with an **epoch**:

- Raft followers reject messages from a leader with an older **term**. See
  [Consensus](../distributed/consensus.md) and the [Raft lab](../labs/raft.md).
- HDFS NameNode high availability uses a quorum of JournalNodes that accept edits only from the writer
  with the highest epoch, so a deposed NameNode cannot corrupt the edit log.
- Kafka brokers reject requests carrying a stale controller epoch, and producers are fenced by
  producer epochs.

For a deeper treatment of election strategies and their pitfalls, the Amazon Builders' Library article
[Leader election in distributed systems](https://aws.amazon.com/builders-library/leader-election-in-distributed-systems/)
is excellent. The [Job Scheduler](../case-studies/job-scheduler.md) case study applies leases,
fencing and dedupe keys to firing each job exactly once.

### Alternatives that need no lock

The best distributed lock is often none:

| Alternative | How it works | Good for | Limits |
|---|---|---|---|
| **Optimistic concurrency** | Read a version, write with "only if version is still V" (SQL `WHERE version = V`, DynamoDB condition expressions, etcd transactions) | Low-contention updates to one record or key | Retries under contention; one record or partition at a time |
| **Single-writer partitioning** | Route all operations for a key to one owner (a Kafka partition consumer, a shard leader, an actor) | High-throughput, per-key serialization | Needs a fenced owner per partition; rebalancing pauses |
| **Idempotency** | Make repeat execution harmless with idempotency keys or deterministic outputs | Side effects on external systems, retries | Requires a dedupe store or idempotent target |
| **Database constraints** | Unique index or check constraint rejects the second writer | "Only one booking per seat", "unique username" | Only invariants the database can express |
| **Queue with visibility timeout** | Deliver a message to one consumer at a time, redeliver if not acknowledged | Distributing work items | At-least-once delivery, so consumers must be idempotent |
| **CRDTs or commutative updates** | Design operations so order does not matter | Counters, sets, collaborative state | Not every invariant can be expressed |

A [Ticket Booking](../case-studies/ticket-booking.md) system, for example, prevents double booking
with a conditional update on the seat row, not with a lock service. Idempotent consumers are covered
in [Event-Driven Architecture](../patterns/event-driven.md).

## Trade-offs

| Implementation | Safety under failover | Fencing token | Latency to acquire | Throughput | Operational cost | Use for |
|---|---|---|---|---|---|---|
| Redis `SET NX PX`, single node | Lost on failover (async replication) | No | Sub-millisecond | Very high | Low | Efficiency locks |
| Redlock (5 independent Redis) | Depends on timing assumptions | No | ~1–3 ms in one region | High | Medium | Contested; prefer one of the other options |
| ZooKeeper recipe | Consensus-replicated | Yes (sequence number) | A consensus write, a few ms | Thousands of acquisitions/s | High (run an ensemble) | Correctness locks, leader election |
| etcd lock / election | Consensus-replicated | Yes (revision) | A consensus write, a few ms | Thousands of acquisitions/s | Medium (often already in Kubernetes) | Correctness locks, leader election |
| Consul session | Consensus-replicated | Yes (`LockIndex`) | A consensus write | Moderate | Medium | Service-level leadership with health checks |
| DB `SELECT ... FOR UPDATE` | As durable as the DB | Not needed when data is in the same DB | Sub-ms to ms | Limited by row contention | None extra | Protecting rows in that database |
| Postgres advisory lock | Released on session loss | No (add a version column) | Sub-ms | High | None extra | Singleton jobs, migrations |
| No lock (OCC, partitioning) | Inherent | Version is the token | None | Highest | Design effort | The default for correctness |

## Numbers to remember

- **Maximum throughput of one lock** is \(1 / (\text{hold time} + \text{handoff time})\). With a
  10 ms critical section and a 5 ms handoff (release write, watch notification, next client's
  acquire), one lock supports about \(1{,}000 / 15 \approx 66\) acquisitions per second, no matter
  how many machines you add. Hot locks are serialization points.
- ZooKeeper default `tickTime` is 2 s; session timeouts are negotiated between 4 s and 40 s.
- Consul lock-delay defaults to 15 s, configurable from 0 to 60 s.
- Redlock: N = 5, majority 3. Validity = TTL − acquisition time − drift allowance.
- A consensus write (ZooKeeper, etcd) costs a quorum round trip plus an fsync: low single-digit
  milliseconds within a region, 100+ ms across continents.
- Stop-the-world GC pauses, VM migrations and blocked disk I/O can last seconds; plan as if any
  pause length is possible, because the tail is unbounded.
- Lease TTL is a trade-off: a 10 s TTL means up to 10 s of unavailability after a holder crashes;
  a 1 s TTL means any 1 s pause or network blip loses the lock.

## Failure modes and gotchas

- **No fencing on a correctness lock.** The paused-holder scenario corrupts data rarely and silently.
  If the resource cannot check a token, the lock is an efficiency lock, whatever you call it.
- **Releasing someone else's lock.** `DEL lock` without checking the value releases a lock that
  expired and was re-granted to another client. Always compare-and-delete.
- **Renewal threads that outlive the work.** A background thread keeps renewing the lease while the
  main thread is deadlocked, so the lock is never released. Tie renewal to progress (heartbeat from
  the worker loop), and cap total hold time.
- **Wall-clock lease timing.** An NTP step forward expires leases early; a step backward extends
  them. Use monotonic clocks on both client and server.
- **TTL shorter than the work.** A job that takes 45 s under a 30 s lease will overlap with the next
  holder on every slow run. Renew, or size the lease from the work's p99.9 duration plus margin.
- **Thundering herd on release.** All waiters poll or watch the same key and stampede on release.
  Use queue-ordered locks (ZooKeeper sequential nodes, etcd revisions) or jittered backoff.
- **Lock service as a hidden single point of failure.** When ZooKeeper or etcd is unavailable, every
  component that needs a lock stops. Decide what each component does when it cannot reach the lock
  service: stop safely, or continue in a degraded mode.
- **Session locks behind connection poolers.** Postgres session-level advisory locks silently
  misbehave with transaction pooling, because consecutive statements may run on different server
  connections.
- **Fine-grained locks on a coordination service.** Using ZooKeeper or etcd as a per-request mutex
  (thousands of distinct locks per second) overloads a system designed for coarse-grained
  coordination. Chubby's paper made the same point: it was built for locks held for hours or days.

## In the real world

- **Google Chubby** provided coarse-grained locks with sequencers for fencing, used by GFS and
  Bigtable to elect masters: [OSDI 2006](https://research.google/pubs/pub27897/); see
  [Chubby & ZooKeeper](../papers/chubby-zookeeper.md).
- **Apache ZooKeeper** documents the lock, leader election and barrier recipes:
  [ZooKeeper recipes](https://zookeeper.apache.org/doc/r3.9.5/recipes.html).
- **etcd** provides lock and election APIs on top of leases, used heavily by Kubernetes
  controllers: [etcd concurrency API](https://etcd.io/docs/v3.7/dev-guide/api_concurrency_reference_v3/).
- **Jepsen** found that etcd 3.4.3 locks allowed concurrent holders and that lock services in
  general need fencing for safety: [Jepsen etcd 3.4.3](https://jepsen.io/analyses/etcd-3.4.3).
- **AWS** published a DynamoDB-based lock client that uses conditional writes and lease durations:
  [amazon-dynamodb-lock-client](https://github.com/awslabs/amazon-dynamodb-lock-client).
- **Redis** documents single-instance locks, Redlock, and links both sides of the debate:
  [Redis distributed locks](https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/).

!!! tip "Principal's lens"
    - **Move the guarantee to the resource.** A lock service can only say who *should* act. The
      resource decides whose writes count. Designs where storage enforces the invariant (fencing,
      conditional writes, constraints) stay correct when the lock misbehaves; designs that trust the
      lock do not.
    - **Every lock is a latent availability dependency.** Ask what happens to each component when the
      lock service is down or slow. A cluster of 500 workers that all block on one etcd cluster has
      turned that etcd cluster into a tier-0 dependency.
    - **Prefer ownership to locking.** Assigning each key to a single owner (partitioned single
      writer) scales and is easy to reason about. Per-operation locks serialize, contend and fail in
      subtle ways. Use locks for coarse, long-lived ownership (leadership, shard assignment), not
      per-request coordination.
    - **Classify locks in design reviews.** Require every lock to be labeled efficiency or
      correctness, with the fencing mechanism named for the latter. This one question catches most
      lock bugs before they ship.
    - **Reuse the coordinator you already operate.** If you run Kubernetes, you already run etcd and
      have lease-based leader election in client libraries. Adding ZooKeeper for one lock is rarely
      worth the operational load.

## Interview angle

Locks come up in job schedulers, ticket booking, inventory, payment processing, leader election and
"make sure only one worker processes X". Strong answers:

- Ask whether the lock is for **efficiency or correctness** before choosing an implementation.
- Explain **why a lease alone is unsafe** (GC pause, clock jump, delayed packet) and how a **fencing
  token** fixes it, including that the resource must check it.
- Name a correct implementation (ZooKeeper sequential nodes, etcd revision, DB transaction) and its
  token.
- Offer **lock-free alternatives**: conditional writes, unique constraints, single-writer
  partitioning, idempotency keys.
- Discuss the Redlock debate in balanced terms, not as a slogan.

Sample questions:

1. Design a scheduler that runs each job exactly once across 50 workers.
2. Two users try to book the last seat. Do you need a distributed lock? What would you do instead?
3. Your leader election uses a Redis lock with a 10 s TTL. What can go wrong, and how do you fix it?
4. Explain fencing tokens. Where does the token come from in ZooKeeper and in etcd?
5. When is Postgres `SELECT ... FOR UPDATE` a better lock than ZooKeeper?

## Check yourself

??? question "A worker holds a 30 s lease, checks that it is still valid, then experiences a 40 s GC pause before writing to storage. Why can't more frequent lease checks fix this?"
    The pause can occur after the last check and before the write, and there is no bound on its
    length. Any check-then-act sequence has that window. Only the resource can reject the late
    write, by comparing the writer's fencing token against the highest token it has seen.

??? question "Why is a random lock value (as in Redis) not a fencing token?"
    A fencing token must be ordered, so storage can tell that holder 34 is newer than holder 33 and
    reject 33. Random values are unique but unordered: storage can check "is this the current value?"
    only if it can consult the lock state atomically with the write, which external storage
    generally cannot.

??? question "Why does `SELECT ... FOR UPDATE` on the row you are changing not need a fencing token?"
    The lock and the data live in the same transactional system. The lock is held until the
    transaction commits or aborts, regardless of client pauses, and if the client's connection dies,
    the transaction aborts and its writes vanish. There is no moment when the lock has passed to
    someone else but the old holder's write can still land.

??? question "Your critical section takes 20 ms and lock handoff takes 5 ms. Traffic needs 200 operations/s on the same key. What happens, and what do you do?"
    One lock supports at most 1,000 / 25 = 40 operations per second, so the queue grows without
    bound and latency explodes. Locking cannot fix this. Remove the lock from the hot path: use
    single-writer partitioning (one owner applies operations in order, batching them), atomic
    conditional or commutative updates, or split the key (salted sub-counters) so operations no
    longer serialize.

??? question "In the ZooKeeper lock recipe, why does each waiter watch only its predecessor, and why does the lock use ephemeral nodes?"
    Watching the predecessor means a release wakes exactly one client instead of all N waiters
    (avoiding the herd effect and O(N) requests per release). Ephemeral nodes are deleted when the
    holder's session expires, so a crashed holder releases the lock automatically; the session
    timeout acts as the lease.

??? question "State one point Kleppmann and antirez agree on and one they disagree on."
    They agree that a holder pausing after acquiring a lease affects every auto-expiring lock, and
    that lease timing should use monotonic clocks. They disagree on whether Redlock's assumptions of
    bounded delay, pause and drift are acceptable for correctness-critical mutual exclusion, and on
    whether fencing tokens are a reasonable requirement.

## Further reading

- [How to do distributed locking — Martin Kleppmann](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)
- [Is Redlock safe? — antirez](http://antirez.com/news/101)
- [Distributed Locks with Redis (Redlock) — Redis docs](https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/)
- [The Chubby lock service for loosely-coupled distributed systems — Burrows, OSDI 2006](https://research.google/pubs/pub27897/)
- [ZooKeeper recipes and solutions](https://zookeeper.apache.org/doc/r3.9.5/recipes.html)
- [etcd concurrency API reference](https://etcd.io/docs/v3.7/dev-guide/api_concurrency_reference_v3/)
- [Jepsen: etcd 3.4.3](https://jepsen.io/analyses/etcd-3.4.3)
- [Leases: An efficient fault-tolerant mechanism for distributed file cache consistency — Gray and Cheriton, SOSP 1989](https://dl.acm.org/doi/10.1145/74850.74870)
