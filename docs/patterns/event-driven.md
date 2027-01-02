# Event-Driven Architecture, CQRS & Event Sourcing

!!! abstract "In one minute"
    In an event-driven system, services announce facts ("OrderPlaced") instead of telling each other
    what to do, so producers stop needing to know their consumers. That one inversion buys loose
    coupling, easy fan-out and temporal decoupling, and it costs you eventual consistency, harder
    debugging and a new class of bugs (duplicates, reordering, poison messages). "Event-driven" is
    really four different patterns: event notification, event-carried state transfer, CQRS and event
    sourcing. They have very different costs; event sourcing in particular is powerful for audit-heavy
    domains and painful almost everywhere else. Make every consumer idempotent, publish through an
    outbox, version your schemas, and never adopt event sourcing system-wide.

## Why it matters

Synchronous call graphs couple services in time: if the callee is down, so is the caller. Events
decouple them: the order service writes "OrderPlaced" to a log and moves on; fulfillment, email,
analytics and fraud each consume it at their own pace, and a new consumer can be added next quarter
without touching the producer.

At scale, a durable event log also becomes the organization's integration backbone: the same stream
feeds services, search indexes, caches, the data warehouse and ML features. Getting the contracts,
ordering and delivery semantics right is what separates a clean event backbone from a swamp of
undocumented topics that nobody dares to change.

## Core ideas

### Events, commands and queries

| Message type | Intent | Naming | Who decides | Coupling | Example |
|---|---|---|---|---|---|
| Command | "Please do this" | Imperative | Sender expects a specific receiver to act and may be refused | Sender knows receiver | `ReserveStock(sku, qty)` |
| Event | "This happened" | Past tense | Receivers decide what to do; the fact cannot be refused | Producer does not know consumers | `StockReserved(sku, qty, orderId)` |
| Query | "Tell me" | Question | Receiver answers, no side effects | Caller knows receiver | `GetStockLevel(sku)` |

The naming matters because it encodes ownership. A command has one handler and can fail ("insufficient
stock"). An event is a fact in the past; consumers cannot reject it, only react to it. A common smell
is a "command disguised as an event": `SendWelcomeEmailRequested` published by the account service,
which means the account service still knows about email. Publish `AccountCreated` and let the email
service decide.

### Fowler's four patterns

Martin Fowler's
[What do you mean by "Event-Driven"?](https://martinfowler.com/articles/201701-event-driven.html)
untangles four patterns that people conflate:

| Pattern | What the event carries | Consumer behavior | Benefit | Cost |
|---|---|---|---|---|
| Event notification | Just an ID and type: "Order 42 changed" | Calls back the producer to get details | Minimal payload, simple | Callback load on producer; producer must be up; hidden sync coupling |
| Event-carried state transfer | The full relevant state | Keeps a local copy, no callback | Consumers fully decoupled and fast | Data duplicated; consumers see stale data; bigger payloads |
| Event sourcing | Every state change, as the source of truth | State is a fold over events | Full history, audit, temporal queries, replay | Schema evolution, rebuild time, unfamiliar to most engineers |
| CQRS | (not about events per se) separate write and read models | Reads from purpose-built views | Each side optimized independently | Two models, projection lag |

You can use event-carried state transfer without event sourcing (most companies do), and CQRS
without event sourcing (very common). Event sourcing almost always implies CQRS, because querying a
log of events directly is impractical.

### Choreography vs orchestration

When a business process spans several services (place order, reserve stock, charge card, ship), you
coordinate it in one of two ways.

```mermaid
flowchart LR
    subgraph Chor["Choreography: services react to each other's events"]
        O1["Orders"] -->|"OrderPlaced"| I1["Inventory"]
        I1 -->|"StockReserved"| P1["Payments"]
        P1 -->|"PaymentCaptured"| S1["Shipping"]
        P1 -->|"PaymentFailed"| I1
    end
    subgraph Orch["Orchestration: one workflow drives the steps"]
        W["Order workflow<br/>(Temporal / Step Functions)"]
        W -->|"1. reserve"| I2["Inventory"]
        W -->|"2. charge"| P2["Payments"]
        W -->|"3. ship"| S2["Shipping"]
        W -->|"compensate: release"| I2
    end
```

| Dimension | Choreography | Orchestration |
|---|---|---|
| Coupling | Low: each service knows only the events it consumes | Orchestrator knows every participant |
| Visibility of the process | Implicit; spread across services. "Where is order 42?" is hard | Explicit: workflow state is queryable |
| Changing the process | Touch several services, coordinate deploys | Change one workflow definition |
| Failure handling and compensation | Each service must handle failure events; easy to miss a case | Centralized retries, timeouts, compensation |
| Risk | Cyclic event chains, "pinball" architectures | Orchestrator becomes a bottleneck or god-service |
| Best for | Simple fan-out, few steps, independent reactions | Multi-step business processes with compensation and timeouts |

A practical rule: **choreograph between bounded contexts, orchestrate within one.** Notifications,
analytics and search react to `OrderPlaced` by choreography; the checkout saga that must reserve,
charge and compensate on failure is an orchestrated workflow owned by the ordering team.

Orchestration engines worth knowing:

- **[Temporal](https://docs.temporal.io/)** (which grew out of Uber's Cadence project): you write the
  workflow as ordinary code; the engine persists every step's result in an event history and, after a
  crash, *replays* the code against that history to rebuild state. The price is that workflow code
  must be deterministic: no direct clock reads, random numbers or I/O outside "activities".
- **[AWS Step Functions](https://docs.aws.amazon.com/step-functions/latest/dg/welcome.html)**: a
  managed state machine defined in JSON (Amazon States Language). Great for AWS-native glue; you pay
  per state transition, which matters at high volume.
- Others: Camunda/Zeebe (BPMN), [Conductor](https://github.com/conductor-oss/conductor) (community-run
  since Netflix stopped maintaining it in December 2023), Airflow (for batch data workflows rather than
  business transactions; see [data pipelines](data-pipelines.md)).

For the saga pattern's consistency details (compensations, semantic locks, pivot steps) see
[distributed transactions](../distributed/distributed-transactions.md).

### CQRS: separate models for writes and reads

Command Query Responsibility Segregation splits a domain into a **write model** (enforces invariants,
normalized, small transactions) and one or more **read models** (denormalized, shaped exactly like the
screens or APIs that read them). Changes flow from write to read side asynchronously, through events
or [change data capture](data-pipelines.md).

```mermaid
flowchart LR
    C["Client"] -->|"command"| WM["Write model<br/>(aggregates, invariants)"]
    WM --> WDB[("Write store<br/>Postgres")]
    WDB -->|"events / CDC"| LOG["Event log"]
    LOG --> PR1["Projector: order history"]
    LOG --> PR2["Projector: search"]
    LOG --> PR3["Projector: seller dashboard"]
    PR1 --> R1[("Key-value<br/>per customer")]
    PR2 --> R2[("Search index")]
    PR3 --> R3[("Columnar store")]
    C -->|"query"| R1
```

**When CQRS pays off:**

- Reads and writes have very different shapes or volumes (100:1 read/write, or reads need joins across
  five aggregates while writes touch one).
- You need several read representations of the same data (a search index, a per-user timeline, an
  analytics cube).
- The write side has complex invariants you want to keep in a small, clean model.

**When it does not:** simple CRUD with a single UI over the data. Then CQRS is two models and a
pipeline where one table would do. Fowler's [CQRS note](https://martinfowler.com/bliki/CQRS.html)
warns that it adds risky complexity for most systems.

**Projection lag and the user experience.** Read models trail the write model, usually by tens of
milliseconds to a few seconds, and by minutes during incidents or rebuilds. The classic bug: a user
submits a form, is redirected to a list page served by the read model, and their item is not there.
Fixes, from simplest:

1. **Return the result of the command** and render it directly (the client already has the new state).
2. **Optimistic UI**: show the change locally, reconcile later.
3. **Read-your-writes via version token**: the command returns the new version (or log offset); the
   query passes it, and the read side waits briefly (or falls back to the write store) until it has
   caught up to that version.
4. **Route that user's reads to the write model** for a few seconds after a write.

Monitor lag as a first-class SLI: the age of the newest event applied by each projector.

### Event sourcing in depth

In event sourcing, you do not store current state. You store the sequence of state-changing events,
and current state is a left fold over them:

$$
\text{state}_n = \text{apply}(\text{apply}(\ldots\text{apply}(\text{state}_0, e_1)\ldots), e_n)
$$

A bank account is the textbook example: the balance is derived from deposits and withdrawals; the
ledger, not the balance, is the truth. See Fowler's
[Event Sourcing](https://martinfowler.com/eaaDev/EventSourcing.html).

**The event store.** Events are grouped into streams, usually one per aggregate (`account-123`).
The single essential operation is a conditional append:

```text
append(stream = "account-123",
       expectedVersion = 17,
       events = [MoneyWithdrawn{amount: 50, ...}])
-> ok (new version 18)
-> or ConcurrencyConflict if someone else already appended version 18
```

`expectedVersion` gives you optimistic concurrency per aggregate: two concurrent withdrawals both read
version 17, one appends successfully, the other gets a conflict, reloads and re-checks the balance
invariant. That is how an event-sourced system enforces invariants without locks. You can build an
event store on a relational table with a unique index on `(stream_id, version)`, on a purpose-built
store like [KurrentDB](https://docs.kurrent.io/) (formerly EventStoreDB), or on DynamoDB with a conditional write. Kafka alone is a poor event store
for aggregates: it has no per-key conditional append, and reading one aggregate's events means
scanning a partition.

**Snapshots.** Loading an aggregate replays its stream. An account with 50,000 events at roughly
200 bytes each is 10 MB to read and fold on every command. A snapshot stores the folded state at
version N; loading becomes "read latest snapshot, then apply events after N". Snapshot every few
hundred events, or when load time exceeds a budget. Snapshots are a cache: you must be able to delete
them all and rebuild.

**Replays and projections.** Any read model can be rebuilt by replaying events from the start through
new projection code. This is the superpower: you can add a new view of history that you did not
anticipate. It is also the hidden cost: replaying 2 billion events at 50,000 events/s on one consumer
takes

$$
\frac{2 \times 10^9}{5 \times 10^4} = 4 \times 10^4 \text{ s} \approx 11 \text{ hours}
$$

so rebuilds must be parallelized by partition and planned like migrations.

**Schema evolution and upcasting.** Events are immutable and live forever, so every version of every
event type you ever emitted must remain readable. Techniques:

- **Additive changes only** where possible (new optional fields with defaults).
- **Upcasting**: when reading, transform old event versions into the current shape in a pipeline
  stage (`OrderPlaced_v1 -> OrderPlaced_v2` adds `currency = "USD"`). Domain code only sees the latest
  version.
- **New event types** for semantic changes rather than mutating an old type's meaning.
- **Copy-and-transform** the store (rewrite history into a new stream) as a last resort; it is a big
  migration and breaks the "immutable history" promise for auditors.

Greg Young's [Versioning in an Event Sourced System](https://leanpub.com/esversioning) is the
standard reference.

**The GDPR deletion problem.** "Immutable forever" collides with the right to erasure. Options:

- **Crypto-shredding**: encrypt personal data in events with a per-subject key stored separately;
  deleting the key renders the data unreadable everywhere, including backups and downstream copies.
- **Keep personal data out of events**: store it in a mutable side store and put only a reference in
  the event.
- **Rewrite the stream** with redacted events (operationally heavy).

Whatever you choose, remember that projections, caches, search indexes and the data lake copied the
data too. Erasure is a fan-out problem.

**Why event sourcing is hard, honestly:**

- Every engineer must think in events and folds; onboarding is slower.
- Querying "all accounts with balance > X" requires a projection; ad hoc queries need tooling.
- Mistakes are permanent: a buggy event emitted to production must be compensated by another event,
  never deleted.
- Eventual consistency between write and read sides becomes visible in the UX.
- Schema evolution debt accumulates with every release.

Use it where history *is* the domain: ledgers, payments, order lifecycles, inventory movements,
regulatory audit trails. Do not use it for a user-profile service.

### Schema registry and compatibility

At scale, a topic's schema is a contract between teams that never meet. A **schema registry** stores
versioned schemas (Avro, Protobuf, JSON Schema) per topic; producers register the schema and embed a
schema ID in each message; consumers fetch the schema by ID. The registry rejects incompatible changes
at publish time instead of letting them break consumers at 3 a.m.

| Mode | Guarantee | Safe upgrade order | Allowed changes (Avro-style) |
|---|---|---|---|
| BACKWARD | New schema can read data written with the previous schema | Upgrade consumers first | Delete fields; add optional fields with defaults |
| FORWARD | Old schema can read data written with the new schema | Upgrade producers first | Add fields; delete optional fields |
| FULL | Both directions | Any order | Add or delete optional fields with defaults |
| \*_TRANSITIVE | Same, checked against all previous versions, not just the last | As above | As above |
| NONE | No checks | Coordinate manually | Anything (avoid for shared topics) |

Use FULL_TRANSITIVE for long-retention or event-sourced topics, because consumers may replay data
written under any historical version. See Confluent's
[schema evolution docs](https://docs.confluent.io/platform/current/schema-registry/fundamentals/schema-evolution.html).

### Ordering and idempotent consumers

Brokers give you ordering only within a partition (see [messaging](../building-blocks/messaging.md)).
Choose the partition key so that **events that must be ordered share a key**: all events for
`order-42` go to the same partition, so `OrderPlaced` precedes `OrderCancelled` for that order.
There is no ordering across keys, and you should not need it.

Even within a partition, consumers see **duplicates**: delivery is at-least-once because a consumer
can process a message and crash before committing its offset. So every consumer must be idempotent.
Three standard techniques:

1. **Natural idempotency**: the effect is a set, not an increment (`status = SHIPPED`, upsert by key).
2. **Dedup table in the same transaction**: record `event_id` in a `processed_events` table inside
   the same database transaction as the side effect; a unique constraint rejects the replay.
3. **Version check**: store the aggregate version with the projected row and apply an event only if
   `event.version > row.version`. This also handles out-of-order delivery after a rebalance or a
   cross-partition merge.

```sql
-- idempotent, order-tolerant projection update
UPDATE order_view
SET status = :status, version = :event_version
WHERE order_id = :order_id
  AND version < :event_version;
```

External side effects (sending an email, charging a card) cannot join your database transaction, so
pass the event ID as an idempotency key to the downstream API. See the
[payment system](../case-studies/payment-system.md) case study.

### The outbox pattern

The **dual-write problem**: a service must update its database and publish an event. If it writes the
DB then publishes, a crash in between loses the event. If it publishes then writes, a failed write
leaves a phantom event. There is no ordering of two independent writes that is safe.

The **transactional outbox** fixes this by making the event part of the same local transaction:

```mermaid
sequenceDiagram
    participant S as Order service
    participant DB as Postgres
    participant R as Relay (CDC or poller)
    participant K as Kafka
    participant C as Consumer
    S->>DB: BEGIN
    S->>DB: INSERT INTO orders ...
    S->>DB: INSERT INTO outbox (event_id, type, payload)
    S->>DB: COMMIT
    R->>DB: read new outbox rows (WAL or polling)
    R->>K: publish with key = order_id
    K-->>R: ack
    R->>DB: mark published (or advance WAL position)
    K->>C: deliver (at least once)
    C->>C: dedup on event_id
```

The relay is either a **poller** (simple; adds load and latency proportional to the poll interval, and
must select unpublished rows rather than "id greater than the last one seen", because transactions can
commit out of ID order) or
**log-based CDC** such as Debezium reading the write-ahead log (low latency, no polling load, more
infrastructure; Debezium ships an
[outbox event router](https://debezium.io/documentation/reference/stable/transformations/outbox-event-router.html)).
The relay can still publish twice (crash after publish, before marking), so the outbox gives you
at-least-once, and the consumer's idempotency finishes the job. See
[microservices.io: transactional outbox](https://microservices.io/patterns/data/transactional-outbox.html).

### Event storming

Event storming (Alberto Brandolini, [eventstorming.com](https://www.eventstorming.com/)) is a
workshop technique for discovering a domain: domain experts and engineers put orange sticky notes for
every domain event on a long wall in time order, then add commands, actors, policies ("whenever X,
do Y") and external systems. Clusters of events that share language become candidate
[bounded contexts](microservices.md); hot spots of confusion become the questions you must answer
before designing. It is cheap (a day or two) and front-loads the most expensive mistakes.

## How it works under the hood

A healthy event-driven backbone has these layers:

- **Durable, partitioned log** (Kafka, Pulsar, Kinesis, Pub/Sub) with retention sized for your
  slowest realistic consumer plus your replay needs. See the [Kafka paper page](../papers/kafka.md).
- **Schema registry** with compatibility enforcement in CI.
- **Topic ownership**: each topic has exactly one producing service, which owns its schema. Consumers
  never write to another team's topic.
- **Consumer groups** with committed offsets; lag per group is exported and alerted on.
- **Retry topics and a dead-letter queue (DLQ)**: a message that fails processing goes to
  `orders.retry.1m`, then `orders.retry.10m`, then `orders.dlq`, so one bad message does not block the
  partition. This gives up per-key ordering for the retried message, so pair it with the version check
  above, or park every later event for that key as well.
- **Tracing context in headers** (trace ID, causation ID, correlation ID) so you can reconstruct
  "which event caused which".

Event envelope fields worth standardizing across the company: `event_id` (UUID, for dedup),
`event_type`, `schema_version`, `occurred_at` (event time), `producer`, `aggregate_id`,
`aggregate_version`, `correlation_id`, `causation_id`.

## Trade-offs

| Choice | Pick A when | Pick B when |
|---|---|---|
| Sync call vs event | The caller needs the answer to proceed | The caller only needs to announce a fact |
| Notification vs state transfer | Payload is large or sensitive; consumers rarely need details | Consumers need data to act; you want them independent of producer uptime |
| Choreography vs orchestration | Few steps, independent reactions | Multi-step process with compensation, timeouts and visibility needs |
| CQRS vs single model | Read/write shapes diverge; multiple views | CRUD over one view |
| Event sourcing vs state storage | History is the domain; audit and temporal queries matter | Anything else |
| Kafka vs queue (SQS, RabbitMQ) | Replay, multiple consumer groups, ordering per key, high throughput | Per-message acks, delays, priority, simple work distribution |

The last row is less sharp than it was. **Share groups** ("queues for Kafka"), production-ready since
[Kafka 4.2](https://kafka.apache.org/blog/2026/02/17/apache-kafka-4.2.0-release-announcement/) in February
2026, let many consumers read one partition with per-message acknowledgment and delivery counts. You lose
ordering within the partition, so use them for independent work items and keep consumer groups for
ordered streams.

## Numbers to remember

- **End-to-end event latency** in a healthy Kafka pipeline: single-digit to tens of milliseconds;
  projection lag in practice: under a second normally, minutes during incidents.
- **Consumer parallelism** is capped by partition count: 12 partitions means at most 12 active
  consumers in a consumer group (share groups remove this cap along with ordering). Choose partitions for peak throughput: at 5 MB/s per consumer and 60 MB/s
  peak, you need at least 12, so pick 24–48 for headroom.
- **Retention sizing**: 50,000 events/s × 1 KB × 7 days ≈ \( 5 \times 10^4 \times 10^3 \times 6 \times 10^5 \)
  bytes ≈ 30 TB per replica, 90 TB with replication factor 3.
- **Replay time** = events ÷ (per-consumer rate × partitions). Know it before you need it.
- **Snapshot interval**: every 100–1,000 events per aggregate is typical.

## Failure modes and gotchas

- **Poison events.** A malformed or unexpected event makes the consumer throw, it is redelivered, it
  throws again, and the partition is stuck forever while lag climbs. Bound retries, then park the
  event in a DLQ with the error, alert, and continue. Have a tool to inspect and replay DLQ entries.
- **Out-of-order delivery.** Happens across partitions, after producer retries without idempotence,
  when merging topics, or when events for one entity use different keys. Use per-aggregate versions
  and the version-check update shown above.
- **Duplicates.** Guaranteed eventually (producer retries, consumer crash before commit, relay
  re-publish). Idempotent consumers are not optional.
- **Replay storms.** Rebuilding a projection from offset zero re-triggers every side effect wired to
  that consumer (millions of emails), and the burst floods downstream stores. Separate pure projectors
  from side-effecting handlers, mark replays in headers, and rate-limit rebuild consumers.
- **Lost events from dual writes.** Any code path that writes the DB and publishes separately will
  eventually diverge. Use the outbox or CDC.
- **Event-chain spaghetti.** A emits, B reacts and emits, C reacts and emits back to A. Nobody can
  explain the business process. Draw the flows; if the process matters, orchestrate it.
- **Leaky events.** Publishing your internal table rows via raw CDC makes your schema a public API.
  Publish curated domain events through an outbox; keep raw CDC for analytics.
- **Unbounded fan-out cost.** One `ProductUpdated` consumed by 40 services that each call back the
  producer ("notification" style) creates a thundering herd on the producer. Carry state in the event.

## In the real world

- **LMAX**, a retail trading exchange, built its core on an in-memory, event-sourced business-logic
  processor that rebuilds state by replaying an input event log; Fowler's
  [LMAX Architecture](https://martinfowler.com/articles/lmax.html) explains it.
- **LinkedIn** created Kafka to turn its activity data and database changes into a unified log
  consumed by many systems; see the [Kafka paper page](../papers/kafka.md).
- **Debezium's outbox pattern write-up** shows a concrete implementation with Postgres and Kafka
  ([Reliable Microservices Data Exchange With the Outbox Pattern](https://debezium.io/blog/2019/02/19/reliable-microservices-data-exchange-with-the-outbox-pattern/)).
- **Payments and ledgers** are the canonical event-sourcing domain; see the
  [payment system case study](../case-studies/payment-system.md) and [Stripe](../real-world/stripe.md).

!!! tip "Principal's lens"
    Events are APIs, and they are harder to change than REST endpoints because you cannot see who
    consumes them and the old versions live on in retention and replays. A principal engineer treats
    the event catalog as a product: one owning producer per topic, schemas reviewed like public APIs,
    compatibility enforced in CI, documented semantics (is this event a fact, a snapshot, or a
    delta?), and a deprecation process. They also cap the blast radius of event sourcing: use it in
    the one or two contexts where history is the business, and use plain state plus an outbox
    everywhere else. Finally, they ask the uncomfortable operational questions up front: how long does
    a full rebuild take, who gets paged on consumer lag, and how do we honor a deletion request
    across every copy?

## Interview angle

Events show up whenever a design has fan-out (notifications, feeds), multi-step workflows (checkout,
ride booking), or derived views (search, analytics). Interviewers probe for duplicates, ordering and
the dual-write problem.

Strong answers:

- Distinguish commands from events and say which interactions are which.
- Name the partition key and what ordering it guarantees.
- Say "at-least-once delivery, idempotent consumers" and explain the dedup mechanism.
- Use an outbox or CDC instead of dual writes, unprompted.
- Address projection lag in the UX.
- Treat event sourcing as a targeted choice with known costs, not a default.

Sample questions:

1. Design the order-processing flow for an e-commerce site. How do you make sure an order is never
   charged without being recorded?
2. A consumer occasionally applies a "cancelled" status before "placed". Why, and how do you fix it?
3. When would you choose event sourcing, and how do you handle a GDPR deletion request?
4. You need to add a field to an event consumed by 20 teams. Walk through the rollout.
5. Choreography or orchestration for a travel-booking saga (flight, hotel, car)? Why?

## Check yourself

??? question "Why is 'write to the database, then publish to Kafka' unsafe, and what are two fixes?"
    The two writes are not atomic: a crash between them loses the event, and reordering them creates
    events for writes that never committed. Fix with a transactional outbox (event row written in the
    same DB transaction, relayed later) or log-based CDC from the database's write-ahead log. Both give
    at-least-once delivery, so consumers must also be idempotent.

??? question "Your schema registry is in BACKWARD mode. Should you deploy the new producer or the new consumers first?"
    Consumers first. BACKWARD means a consumer on the new schema can read data written with the old
    schema, so upgraded consumers handle both old and new messages. If you upgraded producers first,
    old consumers might receive data they cannot read. FORWARD mode is the reverse (producers first);
    FULL allows either order.

??? question "How does an event-sourced aggregate prevent two concurrent withdrawals from overdrawing an account?"
    Each command loads the stream at version N, checks the invariant, and appends with
    `expectedVersion = N`. The store accepts only one append at version N+1; the loser gets a
    concurrency conflict, reloads (now seeing the first withdrawal) and re-checks the balance. This is
    optimistic concurrency per stream, with no locks.

??? question "A user creates an item and the list page does not show it. What is happening and what are your options?"
    The list is served by a read model that has not yet applied the event (projection lag). Options:
    render the command's result directly; optimistic UI; pass a version token so the read side waits
    or falls back to the write store until caught up; or pin that user's reads to the write model for a
    short window after a write.

??? question "What makes a replay of an event-sourced system dangerous, and how do you make it safe?"
    Replays re-run handlers, so side-effecting handlers (email, payments, webhooks) fire again, and the
    burst can overload downstream stores. Make it safe by separating pure projectors from side-effect
    handlers, flagging replay mode, making all effects idempotent with event-ID keys, and throttling
    rebuild consumers. Also estimate replay time (events / throughput) before relying on it.

??? question "When is choreography the wrong choice?"
    When the process has many steps, needs compensation on failure, has timeouts ("cancel if not paid
    in 15 minutes"), or someone needs to answer "where is this order right now?". Choreography spreads
    that logic across services implicitly; an orchestrator makes it explicit, testable and observable.

## Further reading

- Martin Fowler, [What do you mean by "Event-Driven"?](https://martinfowler.com/articles/201701-event-driven.html)
- Martin Fowler, [Event Sourcing](https://martinfowler.com/eaaDev/EventSourcing.html) and
  [CQRS](https://martinfowler.com/bliki/CQRS.html).
- Microsoft Azure Architecture Center, [Event Sourcing pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/event-sourcing)
  and [CQRS pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/cqrs).
- Greg Young, [Versioning in an Event Sourced System](https://leanpub.com/esversioning).
- Confluent, [Schema Evolution and Compatibility](https://docs.confluent.io/platform/current/schema-registry/fundamentals/schema-evolution.html).
- Confluent, [Event sourcing, CQRS, stream processing and Apache Kafka: what's the connection?](https://www.confluent.io/blog/event-sourcing-cqrs-stream-processing-apache-kafka-whats-connection/)
- [Temporal documentation: Workflows](https://docs.temporal.io/workflows).
- Martin Kleppmann, [Designing Data-Intensive Applications](https://dataintensive.net/) (2nd edition, 2026), the
  stream processing chapters.
