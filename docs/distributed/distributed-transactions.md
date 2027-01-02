# Distributed Transactions

!!! abstract "In one minute"
    When one business operation must change data in several shards or services, you need all of the
    changes to happen or none of them. Inside one database that spans shards, the answer is an
    atomic commit protocol: **two-phase commit** made fault tolerant by running each participant (and
    the coordinator) on a consensus group, as Spanner and CockroachDB do, or a **Percolator**-style
    protocol over a key-value store with a timestamp oracle. Across independently owned services,
    holding locks across a network is usually the wrong trade, so you use **sagas** (local
    transactions plus compensations), the **transactional outbox** to publish events reliably, and
    **idempotency keys** so retries are harmless. "Exactly-once" in practice means at-least-once
    delivery plus idempotent processing.

## Why it matters

Moving from a monolith to microservices, or from one database to a sharded one, removes the single
`BEGIN ... COMMIT` that used to protect invariants for free. A checkout that reserves inventory,
charges a card and creates a shipment now spans three services and a payment provider. Every one of
those calls can time out with an unknown outcome. Without a deliberate design you get double charges,
orphaned reservations and orders that were paid but never shipped. Interviewers probe this in every
payment, booking and e-commerce question; this page gives you the full menu and the decision rule.

## Core ideas

### The atomicity problem

Atomic commit requires that all participants reach the same decision (commit or abort), that commit
happens only if every participant voted yes, and that the decision is eventually reached and applied
by all. It differs from consensus in one important way: **any single participant can veto**. A
consensus group can decide with a majority; an atomic commit needs unanimity, so one unreachable
participant can stall it.

### Two-phase commit (2PC)

A coordinator (often the service or database node that started the transaction) runs:

1. **Prepare phase.** Send `PREPARE` to every participant. Each participant makes its changes durable
   in a *prepared* state (writes them and the locks to its log) and replies `YES`, promising it can
   commit no matter what happens next, or `NO`.
2. **Commit phase.** If all voted yes, the coordinator writes `COMMIT` to its own log (this write is the
   commit point), then sends `COMMIT` to all. Otherwise it sends `ABORT`. Participants apply the
   decision, release locks and acknowledge.

```mermaid
sequenceDiagram
    participant C as Coordinator
    participant A as Participant A (orders shard)
    participant B as Participant B (inventory shard)
    C->>A: PREPARE T1
    C->>B: PREPARE T1
    A-->>C: YES (prepared, locks held)
    B-->>C: YES (prepared, locks held)
    Note over C: Force-write COMMIT T1 to log. This is the commit point.
    C->>A: COMMIT T1
    C->>B: COMMIT T1
    A-->>C: ack, locks released
    B-->>C: ack, locks released
```

**The blocking problem.** After a participant votes yes, it has given up the right to decide alone.
If the coordinator crashes before sending the decision, the participant is **in doubt**: it cannot
commit (someone may have voted no) and cannot abort (the coordinator may have committed and told
others). It must hold its locks until the coordinator recovers and reads its log. Rows stay locked for
minutes or hours; other transactions pile up behind them. Asking other participants (the cooperative
termination protocol) helps only if one of them already knows the outcome: it received the decision,
or it voted no or has not voted yet, in which case aborting is safe. If every reachable participant
is also prepared and in doubt, everyone waits.

Other costs:

- At least two round trips and several forced log writes per transaction (participant prepare,
  coordinator decision, then commit records).
- Locks are held across the network for the whole protocol, so contention scales with latency. A
  cross-region 2PC with ~80 ms RTT holds locks for at least ~160 ms; a hot row then supports only a
  handful of conflicting transactions per second.
- Every participant must support the protocol (XA for heterogeneous resources), and in XA
  deployments the transaction manager becomes a single point of failure with in-doubt transactions
  that operators must resolve by hand. PostgreSQL exposes this as `PREPARE TRANSACTION` and warns that
  forgotten prepared transactions hold locks and block cleanup indefinitely.

### Three-phase commit (3PC) and why you rarely see it

3PC inserts a *pre-commit* phase so that no participant can be in doubt while another has already
committed, which lets participants decide among themselves after a coordinator crash. The catch is
that its non-blocking guarantee assumes a synchronous network with bounded delay and crash-stop
failures. Under network partitions it can reach inconsistent decisions, and it costs an extra round
trip. Production systems instead keep 2PC and make the coordinator and participants highly available
by replicating them with consensus.

### Making 2PC non-blocking: consensus-replicated participants

If each participant is not a single node but a **Paxos or Raft group**, and the coordinator's
decision is also written to a consensus log, then a crash of any one machine no longer leaves anyone
in doubt: a new leader of the same group picks up the prepared state or the decision from the
replicated log. This is the architecture of Spanner, CockroachDB, YugabyteDB and TiDB (Gray and
Lamport formalized the idea as *Paxos Commit*). 2PC still requires unanimity among *groups*, but each
group stays available as long as a majority of its replicas does.

### Spanner-style transactions

Spanner combines three ingredients:

- **Two-phase locking** within each Paxos group (the group leader holds the lock table).
- **2PC across groups**, where one participant group's leader acts as coordinator and every
  prepare and commit record is replicated by Paxos.
- **TrueTime commit wait**, so that commit timestamps respect real time (external consistency, see
  [Time, Clocks & Ordering](time-clocks.md)).

Read-only transactions take no locks: they pick a timestamp and read a consistent snapshot from any
sufficiently up-to-date replica. The price is write latency: Paxos replication within each group,
the 2PC round, and commit wait, which across regions sums to tens to hundreds of milliseconds. See
[our Spanner page](../papers/spanner.md).

### Percolator-style transactions

Google's Percolator (2010) added cross-row, cross-machine snapshot-isolation transactions on top of
Bigtable, which only offered single-row atomicity. TiDB/TiKV use the same model. The ingredients:

- A **timestamp oracle (TSO)** hands out strictly increasing timestamps (batched, so one server can
  serve millions per second). Each transaction gets a start timestamp and a commit timestamp.
- Each data cell has extra columns: `data`, `lock` and `write` (commit record pointing to a data
  version).
- One written key is chosen as the **primary**; all other locks point to it.

```mermaid
sequenceDiagram
    participant T as Client txn
    participant O as Timestamp oracle
    participant P as Primary row
    participant S as Secondary row
    T->>O: get start_ts
    O-->>T: start_ts = 100
    T->>P: prewrite data at 100, lock = primary (fail if newer write or any lock)
    T->>S: prewrite data at 100, lock points to primary
    T->>O: get commit_ts
    O-->>T: commit_ts = 110
    T->>P: single-row txn - write record at 110, remove lock
    Note over T,P: Commit point - the primary's commit record makes the whole txn committed
    T->>S: write record at 110, remove lock (can be lazy)
```

Clever parts: the single-row atomic commit of the primary is the global commit point, so no separate
coordinator log is needed. If a client crashes, a later reader that hits a leftover lock on a
secondary checks the primary: if the primary is committed, it rolls the secondary forward; if the
primary's lock is stale (client presumed dead), it rolls back. Costs: two extra round trips to the
oracle, the oracle as a central dependency (fine in one region, a latency problem across regions),
and lock-cleanup latency when clients die.

### Deterministic databases (Calvin)

Calvin (2012) inverts the problem: a sequencing layer first agrees, via a replicated log, on a global
**order** of transaction requests, and then every replica executes them deterministically in that
order. Since every replica reaches the same result, there is no need for 2PC's vote: nothing can
abort for nondeterministic reasons like a node crash. The constraint is that a transaction's read and
write sets must be known before execution (or discovered with a reconnaissance step and re-checked),
which rules out highly interactive transactions. Fauna was the best-known commercial database built on
this idea; its hosted service [shut down in May 2025](https://web.archive.org/web/20250516151057/https://docs.fauna.com/fauna/current/eol-faq/) (archived FAQ; the Fauna site is offline),
so treat Calvin today as a design to learn from rather than a product to buy.

### Sagas

A saga (Garcia-Molina and Salem, 1987) breaks a long transaction into a sequence of **local
transactions** \( T_1, T_2, \ldots, T_n \), each committed independently in its own service, with
**compensating transactions** \( C_1, \ldots, C_{n-1} \) that semantically undo earlier steps if a later
step fails. Atomicity becomes "eventually all or eventually nothing" and **isolation is given up**.

Steps fall into three kinds (terminology from Chris Richardson's work on microservice sagas):

- **Compensatable** steps can be undone (reserve inventory, then release it).
- The **pivot** step is the point of no return (capture the payment, ship the parcel). If it succeeds
  the saga runs to completion; if it fails the saga compensates.
- **Retriable** steps come after the pivot and must eventually succeed, so they are retried until
  they do (send confirmation email, update loyalty points).

Order your steps so that hard-to-undo actions come last, and so that the pivot is a single,
idempotent, well-defined call.

#### Orchestration versus choreography

```mermaid
flowchart LR
    subgraph ORC["Orchestration"]
        O["Order saga<br/>orchestrator"] -->|"1 reserve"| I1["Inventory"]
        O -->|"2 authorize"| P1["Payment"]
        O -->|"3 create"| S1["Shipping"]
        O -->|"on failure: release, void"| I1
    end
    subgraph CHO["Choreography"]
        OS["Order service"] -->|"OrderCreated"| BUS["Event bus"]
        BUS -->|"OrderCreated"| I2["Inventory"]
        I2 -->|"StockReserved"| BUS
        BUS -->|"StockReserved"| P2["Payment"]
        P2 -->|"PaymentAuthorized"| BUS
        BUS -->|"PaymentAuthorized"| S2["Shipping"]
    end
```

| | Orchestration | Choreography |
|---|---|---|
| Control | A central orchestrator (a state machine, often in a workflow engine) commands each step | Each service reacts to events and emits its own |
| Visibility | One place shows saga state, easy to debug and audit | State is spread across services; needs tracing to reconstruct |
| Coupling | Orchestrator knows every participant | Services know only events; adding a step can be done without touching others |
| Failure handling | Explicit compensation logic in one place | Each service must listen for failure events and compensate |
| Risk | Orchestrator becomes a "god service" | Cyclic event dependencies, hard-to-see flows |
| Best for | Business-critical flows with many steps (payments, orders) | Simple, short flows (2–3 steps) or broadcast reactions |

Durable workflow engines (Temporal, AWS Step Functions and similar) are, in effect, orchestrators
that persist saga state, timers and retries for you.

#### Compensations are not rollbacks

A compensation is a new business action that counteracts a previous one, and the world may have moved
on in between: a refund is not an un-charge (the customer saw the charge, fees may apply), a cancelled
email cannot be unsent. Compensations must be **idempotent** (they will be retried), **commutative
with retries of the forward step** (a late-arriving "reserve" after "release" must not resurrect the
reservation; use a per-saga id and a tombstone), and must never fail permanently, so design them to
retry until they succeed and alert a human when they cannot.

#### Isolation anomalies and countermeasures

Because each local transaction commits immediately, other transactions see intermediate states:

- **Lost updates:** saga A's compensation overwrites saga B's change made in between.
- **Dirty reads:** another flow reads inventory reserved by a saga that later compensates.
- **Fuzzy (non-repeatable) reads:** a saga reads a value twice and sees different results across
  steps.

Countermeasures:

| Countermeasure | Idea | Example |
|---|---|---|
| Semantic lock | Mark records with a pending state; others treat pending as a soft lock | Order status `APPROVAL_PENDING`; other operations wait or fail fast |
| Commutative updates | Design updates so order does not matter | Debit and credit as deltas, not "set balance to X" |
| Pessimistic view | Reorder steps so risky reads happen after the pivot or dirty states are not exposed | Increase available credit only after the saga completes |
| Reread value | Before updating, re-check that the record has not changed (optimistic check) | Version column with compare-and-set |
| Version file | Record operations as they arrive so out-of-order ones can be reordered | Cancel arriving before create is stored and applied later |
| By value | Pick the mechanism per request risk | Low-value orders as sagas, high-value ones through a stronger path |

### TCC: Try-Confirm/Cancel

TCC is a reservation-based variant. **Try** checks business rules and reserves resources (holds
funds, puts seats on hold) without making the effect final; **Confirm** turns the reservations into
real effects; **Cancel** releases them. Compared with a saga, intermediate states are visible only as
*reservations*, which gives better isolation (nobody sees a completed-but-to-be-undone booking), and
cancel is simpler than a semantic undo. The cost: every participant must implement a reservation
model with timeouts, and Confirm and Cancel must be idempotent and must tolerate arriving before Try
("empty cancel") or after a reservation has expired. Card authorization followed by capture or void
is TCC in the real world.

### The dual-write problem and the transactional outbox

A service that writes to its database and then publishes an event to a broker has a **dual write**:
if it crashes between the two, the database and the event stream disagree forever. Publishing first
has the mirror problem.

The **transactional outbox** fixes this: in the *same local transaction* as the business change,
insert the event into an `outbox` table. A separate relay reads the outbox and publishes to the
broker, marking or deleting rows once published.

```mermaid
flowchart LR
    API["Order service"] -->|"one local txn"| DB[("Orders DB<br/>orders + outbox tables")]
    DB -->|"CDC from WAL/binlog"| CDC["Debezium or relay"]
    CDC -->|"publish"| K["Kafka topic order-events"]
    K -->|"consume"| C1["Payment service<br/>inbox dedupe"]
    K -->|"consume"| C2["Email service<br/>inbox dedupe"]
```

Relay options:

- **Polling publisher:** query `SELECT ... FROM outbox WHERE published = false ORDER BY id`. Simple;
  adds load and latency (poll interval); watch out for ordering with concurrent transactions whose ids
  commit out of order.
- **Log tailing / CDC:** read the database's replication log (PostgreSQL WAL, MySQL binlog) with a tool
  like Debezium, which has a dedicated outbox event router. Lower latency and load, preserves commit
  order, but adds infrastructure.

The relay can publish an event more than once (crash after publish, before marking), so the outbox
gives **at-least-once** delivery. Consumers must deduplicate.

### Inbox and deduplication

The consumer-side mirror of the outbox: on receiving a message, the consumer, in one local
transaction, inserts the message id into a `processed_messages` (inbox) table with a unique
constraint and applies the business change. A duplicate fails the unique constraint and is skipped.
Retain ids for longer than the maximum redelivery window (broker retention plus replay horizon).
When the side effect is external (sending an email, calling a payment provider), pass a stable
idempotency key derived from the message id instead.

### Idempotency keys

An idempotency key lets a client safely retry a non-idempotent request (like "charge $20") after a
timeout with an unknown outcome:

1. The client generates a unique key per logical operation (a UUID) and sends it with every retry.
2. The server, atomically with the operation, stores `(key, request fingerprint, status, response)`.
3. A retry with the same key returns the stored response instead of executing again; a retry while the
   first attempt is still running gets a "conflict, try later"; the same key with a different request
   body is rejected.
4. Keys expire after a window longer than any realistic retry period (Stripe documents pruning keys
   after at least 24 hours).

```sql
-- One local transaction: claim the key, do the work, store the response.
BEGIN;
INSERT INTO idempotency_keys (key, request_hash, status)
VALUES ($1, $2, 'in_progress');          -- unique violation => replay or conflict
UPDATE accounts SET balance = balance - 2000 WHERE id = $3 AND balance >= 2000;
-- if 0 rows updated: store an "insufficient funds" response instead of the ledger entry
INSERT INTO ledger_entries (...) VALUES (...);
UPDATE idempotency_keys SET status = 'done', response = $4 WHERE key = $1;
COMMIT;
```

### "Exactly-once" is at-least-once plus idempotence

No protocol can guarantee a message is *delivered* exactly once over an unreliable network: the
sender cannot distinguish a lost message from a lost acknowledgment, so it must either retry
(possible duplicates) or not (possible loss). What systems actually provide is **exactly-once
effect**: at-least-once delivery combined with idempotent or deduplicated processing. Kafka's
exactly-once semantics (idempotent producers plus transactions that atomically commit output records
and consumer offsets) are real, but they hold for Kafka-to-Kafka processing; once a consumer writes
to an external database or calls an API, that side needs its own idempotency. See
[Queues, Pub/Sub & Logs](../building-blocks/messaging.md).

## How it works under the hood: a payments example

A checkout must reserve inventory, charge the customer through an external payment service provider
(PSP), and create a shipment. The PSP is not under your control and does not join your transactions.

```mermaid
sequenceDiagram
    participant U as Client
    participant O as Order orchestrator
    participant I as Inventory
    participant P as Payment service
    participant X as External PSP
    participant S as Shipping
    U->>O: POST /orders (Idempotency-Key k1)
    O->>I: reserve items (saga id s1)
    I-->>O: reserved (TTL 15 min)
    O->>P: authorize (key s1-auth)
    P->>X: authorize with idempotency key s1-auth
    X-->>P: authorized
    P-->>O: authorized
    O->>P: capture (key s1-capture) - pivot step
    P->>X: capture with key s1-capture
    X-->>P: captured
    P-->>O: captured
    O->>S: create shipment (retriable until success)
    O-->>U: order confirmed
    Note over O,S: If capture fails - void authorization, release inventory (compensations)
```

Design decisions and why:

- **Orchestration**, because money is involved and you want one auditable state machine per order,
  persisted after every step.
- **Reservations with TTL** (TCC-style) in inventory, so an orchestrator crash cannot leak stock
  forever.
- **Authorize then capture**: authorization is a reservation on the card; capture is the pivot.
  Everything before it is compensatable (void, release); everything after it is retriable.
- **Idempotency keys derived from the saga id and step** (`s1-auth`, `s1-capture`), so retries after
  timeouts never double-charge, even if the orchestrator restarts on another node.
- **Unknown outcomes are resolved, not guessed**: on a PSP timeout, retry with the same key or query
  the PSP's status endpoint; never compensate an action whose outcome is unknown.
- **Outbox** in the order service to publish `OrderConfirmed` for email, analytics and loyalty, with
  inbox dedupe in each consumer.
- **Reconciliation job** that compares the internal ledger with PSP settlement reports daily; it is
  the safety net for every bug above. See [Payment System](../case-studies/payment-system.md) and
  [Stripe](../real-world/stripe.md).

## Trade-offs

### Which mechanism to use

| Situation | Use | Why | Cost |
|---|---|---|---|
| Multiple rows in one database | Local ACID transaction | Free atomicity and isolation | None; prefer designs that keep invariants inside one database |
| Multiple shards of one distributed SQL database | Built-in 2PC over consensus groups (Spanner, CockroachDB, TiDB) | Correct and transparent | Higher write latency, contention across regions |
| Cross-row transactions on a KV store you own | Percolator-style with timestamp oracle | SI on top of single-row atomicity | Oracle dependency, lock cleanup |
| Several services, short-lived, all supporting XA | 2PC/XA | Strong atomicity | Blocking, coupling, operational pain; rarely worth it |
| Several services owned by different teams | Saga (orchestrated) + outbox + idempotency | No distributed locks, services stay autonomous | No isolation, compensation logic, eventual consistency |
| Scarce resources needing holds | TCC | Reservations isolate intermediate state | Participants must implement reserve/confirm/cancel with timeouts |
| Publish an event when data changes | Transactional outbox + CDC | Removes dual-write inconsistency | Relay infrastructure, at-least-once duplicates |
| Retried client requests | Idempotency keys | Safe retries on unknown outcomes | Key storage, TTL, request fingerprinting |
| High-contention, pre-declared transactions | Deterministic ordering (Calvin-style) | No 2PC aborts, high throughput under contention | Read/write sets known in advance |

### 2PC versus sagas

| | 2PC (consensus-backed) | Saga |
|---|---|---|
| Atomicity | Yes, at commit | Eventually, via compensations |
| Isolation | Yes (locks or MVCC) | No; needs countermeasures |
| Latency | Locks held for 2+ RTTs | Each step commits locally and quickly |
| Availability | All participants must be reachable to commit | Steps can be retried later; flow continues when services recover |
| Coupling | Shared protocol and transaction manager | Only messages or APIs |
| Developer burden | Low (database does it) | High: compensations, idempotency, state machine |

## Numbers to remember

- 2PC: 2 round trips plus forced log writes. Same AZ: a few ms. Cross-region: ~2 × 70–150 ms, with
  locks held throughout.
- A hot row under cross-region locking supports roughly 1 / (lock hold time) conflicting
  transactions per second: at 200 ms, about 5/s.
- A timestamp oracle that batches can serve millions of timestamps per second but adds one RTT per
  transaction start and commit.
- Idempotency key retention: at least 24 hours is a common baseline; size it as
  keys/day × bytes/key, e.g. 10M requests/day × 200 bytes ≈ 2 GB/day.
- Inbox retention must exceed the maximum redelivery horizon, often days to weeks when replays are
  possible.

## Failure modes and gotchas

- **In-doubt transactions** after a coordinator crash hold locks indefinitely. Monitor prepared
  transactions; never run XA without an operational runbook.
- **Compensating an unknown outcome.** On a timeout, the forward step may have succeeded. Compensate
  only after confirming failure, or make the compensation safe either way.
- **Non-idempotent compensations** that run twice refund twice.
- **Reordered messages:** "cancel" arrives before "reserve". Record tombstones keyed by saga id.
- **Outbox ordering:** polling by auto-increment id can skip rows from transactions that commit late;
  CDC from the log avoids this.
- **Idempotency key scope:** a key reused across different users or endpoints, or regenerated on each
  retry by a buggy client, silently disables the protection.
- **Dedupe store and side effect in different transactions:** if the consumer records the message id
  and then crashes before applying the change (or vice versa), you lose or duplicate work. Put both in
  one local transaction.
- **Exactly-once claims across systems.** A stream processor with exactly-once semantics still
  produces duplicates in the external database it writes to, unless that write is idempotent.

## In the real world

- **Google Spanner** uses 2PC over Paxos groups with TrueTime; see the
  [OSDI 2012 paper](https://www.usenix.org/conference/osdi12/technical-sessions/presentation/corbett).
- **Google Percolator** introduced cross-row SI transactions on Bigtable:
  [Large-scale Incremental Processing Using Distributed Transactions and Notifications](https://research.google/pubs/large-scale-incremental-processing-using-distributed-transactions-and-notifications/).
  TiKV explains its implementation in [Percolator in TiKV](https://tikv.org/deep-dive/distributed-transaction/percolator/).
- **CockroachDB** documents its parallel-commit, consensus-backed transaction layer in
  [Transaction layer](https://www.cockroachlabs.com/docs/stable/architecture/transaction-layer).
- **Amazon DynamoDB** offers multi-item ACID transactions within a region; see
  [DynamoDB transactions](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transactions.html).
  Global tables with multi-Region strong consistency
  [do not support them](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/global-tables-mrsc.html),
  so you choose between strong reads across regions and multi-item atomicity.
- **Stripe** explains idempotency keys in [Designing robust and predictable APIs with idempotency](https://stripe.com/blog/idempotency).
- **Debezium** ships an [outbox event router](https://debezium.io/documentation/reference/stable/transformations/outbox-event-router.html)
  for CDC-based outboxes.
- **Pat Helland's** [Life beyond Distributed Transactions](https://queue.acm.org/detail.cfm?id=3025012)
  is the classic argument for entity-scoped transactions plus messaging at scale.

!!! tip "Principal's lens"
    The best distributed transaction is the one you design away. Before reaching for sagas, ask
    whether the invariant can live inside one entity, one shard or one service (aggregate
    boundaries in DDD terms). When it cannot, choose by who owns the data: inside one database
    platform, let the database run consensus-backed 2PC; across teams, use orchestrated sagas whose
    state machine is a product artifact that support, finance and on-call can read. Budget for the
    unglamorous half: reconciliation jobs, dead-letter handling, a manual-repair console and runbooks
    for stuck sagas. Those, not the happy path, determine whether money is lost at 3 a.m.

## Interview angle

Expect this in payments, booking, e-commerce, wallets and any microservices discussion. Strong
answers identify the invariant, choose the mechanism by data ownership, place the pivot step
deliberately, use idempotency keys on every external call, and describe reconciliation.

1. Why not use 2PC between the order, payment and inventory microservices?
2. Design the checkout saga. What is the pivot, and what happens if the payment call times out?
3. How do you publish an event reliably when the database commit succeeds?
4. What does "exactly-once" mean in your pipeline, precisely?
5. Two sagas modify the same inventory item concurrently. What anomalies can occur and how do you
   prevent them?

## Check yourself

??? question "Why can a participant in 2PC not simply abort after the coordinator disappears?"
    Once it voted yes, the coordinator may already have decided commit and told other participants,
    who have committed. Aborting unilaterally would break atomicity. It must wait for the decision.

??? question "How does Spanner avoid 2PC's blocking problem?"
    Participants and the coordinator are Paxos groups, not single machines. Prepare and commit
    records are replicated, so if a leader fails, a new leader of the same group continues the
    protocol from the replicated log. Blocking happens only if a group loses its majority.

??? question "In Percolator, what is the commit point of a multi-row transaction?"
    Writing the commit record (and removing the lock) on the primary row, which is a single-row
    atomic operation in Bigtable. Secondary rows can be committed lazily, because anyone who finds a
    secondary lock checks the primary to learn the outcome.

??? question "What is a pivot transaction in a saga, and where should it go?"
    The step after which the saga can no longer be compensated and must complete. Place it as late
    as possible, after all compensatable steps (reservations), and make everything after it
    retriable until success.

??? question "Your consumer writes to Postgres and Kafka redelivers a message. How do you avoid double processing?"
    In the same local transaction as the business change, insert the message id into an inbox table
    with a unique constraint. A redelivery hits the constraint and is skipped. Or make the write
    itself idempotent (upsert keyed by a business id).

??? question "Why is 'exactly-once delivery' impossible but 'exactly-once processing' achievable?"
    The sender cannot distinguish a lost message from a lost ack, so it must retry and risk
    duplicates or not retry and risk loss. Duplicates can, however, be made harmless by idempotent or
    deduplicated processing, so the effect happens once.

## Further reading

- [Sagas (Garcia-Molina and Salem, 1987)](https://dl.acm.org/doi/10.1145/38713.38742)
- [Saga pattern (microservices.io)](https://microservices.io/patterns/data/saga.html) and [Transactional outbox](https://microservices.io/patterns/data/transactional-outbox.html)
- [Large-scale Incremental Processing Using Distributed Transactions and Notifications (Percolator)](https://research.google/pubs/large-scale-incremental-processing-using-distributed-transactions-and-notifications/)
- [Calvin: Fast Distributed Transactions for Partitioned Database Systems](https://dl.acm.org/doi/10.1145/2213836.2213838)
- [Designing robust and predictable APIs with idempotency (Stripe)](https://stripe.com/blog/idempotency)
- [Life beyond Distributed Transactions (Helland)](https://queue.acm.org/detail.cfm?id=3025012)
- [PostgreSQL PREPARE TRANSACTION](https://www.postgresql.org/docs/current/sql-prepare-transaction.html)
