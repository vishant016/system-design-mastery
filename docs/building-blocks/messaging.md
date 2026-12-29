# Queues, Pub/Sub & Logs

!!! abstract "In one minute"
    Messaging decouples producers from consumers in time, rate and failure. There are three shapes:
    a **point-to-point queue** (each message goes to one worker, then is deleted), **pub/sub**
    (each message is copied to every subscriber), and a **partitioned log** (messages are appended
    to an ordered, retained file; consumers track their own position). Queues are best for task
    distribution, logs for event streams that many teams replay. Every broker gives you
    at-least-once delivery cheaply; "exactly-once" is always a property of the *end-to-end
    pipeline* (idempotent writes, deduplication, or transactions), never of the wire alone. The core
    trade-off is ordering versus parallelism: you get order only inside a partition or message group.

## Why it matters

Almost every large system has an asynchronous spine. Order placement publishes `OrderPlaced`;
email, fraud, inventory and analytics react on their own schedule. That spine buys you:

- **Load leveling.** A 10x traffic spike becomes a growing backlog that workers drain at their
  own pace, instead of a 10x spike on the database.
- **Failure isolation.** If the email service is down for an hour, orders still succeed; mail goes
  out when it recovers.
- **Fan-out without coupling.** The producer does not know or care how many consumers exist.
- **Replay.** With a retained log, a new service can bootstrap from last month's events, and a bug
  fix can be re-run over history.

It also introduces the hardest bugs you will debug in production: duplicates, reordering, poison
messages that loop forever, and a consumer lag that silently grows for days. This page is about
designing so those bugs cannot hurt you.

## Core ideas

### Three shapes of messaging

```mermaid
flowchart LR
    subgraph Q["Point-to-point queue"]
        P1["Producer"] --> QU["Queue"]
        QU -->|"msg 1"| W1["Worker A"]
        QU -->|"msg 2"| W2["Worker B"]
    end
    subgraph PS["Pub/Sub topic"]
        P2["Publisher"] --> T["Topic"]
        T -->|"copy"| S1["Sub: email"]
        T -->|"copy"| S2["Sub: fraud"]
    end
    subgraph LG["Partitioned log"]
        P3["Producer"] -->|"hash(key)"| L0["Partition 0<br/>offsets 0..N"]
        P3 -->|"hash(key)"| L1["Partition 1<br/>offsets 0..M"]
        L0 --> G1["Group billing<br/>offset 812"]
        L0 --> G2["Group search<br/>offset 640"]
        L1 --> G1
        L1 --> G2
    end
```

| | Point-to-point queue | Pub/Sub (fan-out) | Partitioned log |
|---|---|---|---|
| Delivery | Each message to **one** consumer | Each message to **every** subscription | Each message to one consumer **per group** |
| After consumption | Deleted on ack | Deleted per subscription on ack | **Retained** until time/size limit or compaction |
| Consumer state | Broker tracks per-message state (in flight, acked) | Broker tracks per-subscription state | Consumer tracks a single **offset** per partition |
| Ordering | Weak (best effort) unless FIFO/group feature | Per-subscription, often unordered | Strict **within a partition** |
| Replay | No (once acked it is gone) | Limited (seek/snapshot on some systems) | Yes: rewind the offset |
| Parallelism | Add workers freely | Add workers per subscription | Capped at partition count per group |
| Typical systems | SQS, RabbitMQ queues, Celery | SNS, Google Pub/Sub, RabbitMQ fanout exchange | Kafka, Pulsar, Kinesis, Redpanda |
| Best for | Jobs, tasks, work distribution | Notifications, decoupled fan-out | Event streams, CDC, analytics, event sourcing |

The important mental shift with a log: the broker does not track which messages you have
processed. It stores a file and answers "give me bytes from offset X". That is why a log can serve
fifty consumer groups at almost no extra cost, and why a single partition is strictly ordered. The
price is that one slow message blocks everything behind it in that partition (head-of-line
blocking), and parallelism is capped at the number of partitions.

### Delivery semantics

Delivery semantics describe what happens when something crashes between "message sent" and
"effect applied". There are only three outcomes, and you choose which failure you prefer.

| Semantics | What can go wrong | How you get it |
|---|---|---|
| **At-most-once** | Messages lost on crash, never duplicated | Commit the offset / ack **before** processing; producer sends without retry |
| **At-least-once** | Never lost, may be duplicated | Producer retries until acked; consumer acks **after** processing |
| **Effectively-once** | Duplicates happen on the wire but have no visible effect | At-least-once delivery **plus** idempotent processing or an atomic "process + record offset" |

At-most-once is acceptable for metrics samples or presence pings where a lost data point does not
matter. Nearly everything else should be at-least-once with idempotent consumers. The canonical
recipe:

1. The producer assigns a stable **message ID** (or business key such as `order_id`) at creation.
2. The consumer, in the same database transaction as its side effect, inserts that ID into a
   `processed_messages` table with a unique constraint (an *inbox*).
3. A duplicate delivery hits the unique constraint; the consumer skips the work and acks.

!!! warning "Exactly-once delivery does not exist across a network"
    The two-generals problem means a sender can never be sure a receiver got a message without an
    ack, and the ack itself can be lost. What vendors call "exactly-once" is always
    *exactly-once processing* inside a boundary they control. When the side effect leaves that
    boundary (sending an email, charging a card, calling a partner API), you are back to
    at-least-once plus idempotency keys.

### Ordering

Total order across a whole topic requires funneling every message through one sequencer (a single
partition, consumed by a single reader), which caps throughput at one machine. Real systems order a smaller scope:

- **Per partition** (Kafka, Kinesis, Pulsar). All messages with the same key hash to the same
  partition, so all events for `account-42` are in order relative to each other.
- **Per message group** (SQS FIFO `MessageGroupId`, Pub/Sub ordering keys, Pulsar Key_Shared).
  The broker delivers one group's messages in order while different groups proceed in parallel.
- **None** (standard SQS, most pub/sub). Consumers must tolerate reordering, usually with
  version numbers or timestamps on the entity ("apply only if `event.version > row.version`").

Three things break ordering even when you think you have it:

1. **Producer retries with multiple in-flight requests.** Batch 1 fails, batch 2 succeeds, batch 1
   is retried and lands after 2. Kafka's idempotent producer fixes this by sequence-numbering
   batches per partition.
2. **Changing the partition count.** `hash(key) mod N` changes when N changes, so a key's new
   events land on a different partition than its old ones. Over-provision partitions up front.
3. **Parallel processing inside a consumer.** If one consumer thread pool processes a partition's
   messages concurrently, you have reintroduced reordering. Parallelize *by key* within the
   consumer instead.

### Consumer groups, offsets and rebalancing

A **consumer group** is a set of processes sharing the work of one logical subscriber. In Kafka
each partition is assigned to exactly one member of the group, so a group of 12 consumers on a
24-partition topic has 2 partitions per consumer; grow it to 24 consumers and each owns one, and
a 25th consumer would sit idle.

Each member periodically **commits** its offset (the next offset to read) to an internal topic.
On restart, it resumes from the last committed offset. Everything between the last commit and the
crash is re-delivered, which is exactly why processing must be idempotent.

**Rebalancing** reassigns partitions when members join, leave or are deemed dead (missed
heartbeats, or exceeded `max.poll.interval.ms` because processing a batch took too long). The
classic "eager" protocol revoked *all* partitions from *all* members first, pausing the whole
group. Modern Kafka offers cooperative incremental rebalancing (only moved partitions pause),
static membership (a restarting pod keeps its assignment for a session timeout instead of
triggering a rebalance), and a newer broker-driven group protocol (KIP-848). If you run consumers
on Kubernetes with rolling deploys, these features are the difference between a deploy that
causes a few seconds of lag and one that causes a rebalance storm.

### Acknowledgments, visibility timeouts and redelivery

Queues track per-message state instead of offsets. In SQS, a received message becomes
**invisible** for a *visibility timeout* (30 s default). If the consumer deletes it in time, it is
gone; if the consumer crashes or is slow, the message reappears and another worker gets it.

```mermaid
stateDiagram-v2
    [*] --> Available: send
    Available --> InFlight: receive
    InFlight --> Deleted: ack or delete
    InFlight --> Available: visibility timeout expires
    InFlight --> Available: nack or change visibility to 0
    Available --> DeadLetter: receive count over maxReceiveCount
    Deleted --> [*]
```

Choose the timeout from your p99 processing time, not the average: if p99 is 40 s and the timeout
is 30 s, *more* than 1% of messages (every one slower than 30 s) are processed twice
*concurrently*. For long jobs, extend the lease
with a heartbeat (`ChangeMessageVisibility` in SQS, `modifyAckDeadline` in Pub/Sub) rather than
setting a huge timeout, which would delay recovery from real crashes.

RabbitMQ uses per-channel **prefetch** (`basic.qos`) to cap unacked messages per consumer;
unacked messages are redelivered when the channel closes. Pub/Sub uses an ack deadline
(10 s default, extendable).

### Poison messages and dead-letter queues

A **poison message** is one that always fails: malformed payload, a reference to a deleted entity,
a bug triggered by an edge case. Without protection it is redelivered forever, burning CPU and, in
an ordered log, blocking the whole partition.

The standard defense is a **dead-letter queue (DLQ)**: after N failed attempts (SQS
`maxReceiveCount`, Pub/Sub `maxDeliveryAttempts`), move the message aside. In Kafka there is no
built-in DLQ; consumers publish failures to a `topic.DLQ` themselves, often via a chain of retry
topics with increasing delays (`retry-1m`, `retry-10m`, `dlq`).

Good DLQ hygiene:

- Classify errors. **Transient** (timeout, 503) gets retried with backoff; **permanent** (schema
  validation failure) goes straight to the DLQ. Retrying a permanent error is pure waste.
- Store context with the dead message: original topic/partition/offset, error, stack trace,
  attempt count, consumer version.
- Alert on DLQ depth > 0 for critical flows, and build a **redrive** tool before you need it.
- In an ordered stream, decide explicitly: skip the poison message (and break order for that key)
  or halt the partition (and break availability). Payments usually halt; analytics usually skips.

### Backpressure and consumer lag

**Consumer lag** is the distance between the newest message and the consumer's position. In
Kafka it is `log-end-offset - committed-offset` per partition; for queues it is queue depth and
age of the oldest message. Lag in *time* (how old is the message I am processing now) is the SLI
that matters to users, because 1 million messages of lag might be 2 seconds or 2 hours depending
on throughput.

If arrival rate exceeds processing rate, lag grows without bound. Time to drain is the backlog
divided by your *spare* capacity (processing rate minus arrival rate): a backlog of 36 M messages with spare capacity of 2,000 msg/s takes
\( 36 \times 10^6 / 2{,}000 = 18{,}000 \) s, or 5 hours. Ways to respond:

- **Scale consumers**, up to the partition count. Autoscale on lag, not CPU.
- **Shed or sample** low-value work (drop debug events, coalesce updates to the same key).
- **Backpressure** upstream: brokers with bounded queues (RabbitMQ flow control, bounded
  in-memory channels) slow producers down; logs usually do not, they just keep accepting.
- **Prioritize fresh over stale** when old messages have lost their value (a 2-hour-old "driver
  location" is useless). AWS's Builders' Library article on queue backlogs discusses LIFO
  draining and separate queues per priority for exactly this reason.

### Retention versus compaction

Logs delete data by **retention** (time or size, per topic) or keep it by **compaction**:

- **Time/size retention**: keep 7 days or 1 TB, delete whole old segments. Good for event
  streams where history beyond the window has no value.
- **Log compaction**: keep at least the **latest value for every key**, discard older values for
  the same key. A record with a null value (a *tombstone*) deletes the key after a grace period.
  A compacted topic is a changelog you can replay to rebuild a full table, which is how Kafka
  Streams state stores and Kafka's own consumer-offset topic work.
- **Tiered storage**: keep recent segments on broker disks and older segments in object storage,
  so retention of months costs object-storage prices. Pulsar has done this for years; Kafka added
  it via KIP-405.

## How it works under the hood

### Why a log is fast

A Kafka partition is a directory of segment files (default 1 GB each) plus a sparse offset index.
Writes are sequential appends; reads are sequential scans, usually served from the OS page cache
because consumers read what was just written. The broker can send file bytes straight to the
socket with `sendfile` (zero-copy) when TLS is off. Producers batch and compress many messages
into one record batch, so the broker handles a few large writes instead of millions of small ones.
The design choice that enables all of this: **the broker does not track per-message state**.

### Replication and durability

Each partition has a leader and followers on different brokers. Followers fetch from the leader;
those caught up form the **in-sync replica set (ISR)**. With `acks=all` and
`min.insync.replicas=2` on a replication factor of 3, a write is acknowledged once it is on at
least 2 replicas, so you can lose one broker without losing acknowledged data, and you get an
error (not silent data loss) if two are down. `unclean.leader.election.enable=false` (the default)
prevents an out-of-sync replica from becoming leader and truncating acknowledged writes. Cluster
metadata, which used to live in ZooKeeper, now lives in a Raft-based controller quorum (KRaft);
Kafka 4.0 removed ZooKeeper mode entirely.

### Kafka's idempotent producer and transactions

**Idempotent producer** (default on since Kafka 3.0): the broker assigns each producer a producer
ID; the producer numbers each batch per partition. The broker rejects duplicates and out-of-order
sequence numbers, so producer retries can no longer create duplicates or reorder within a
partition. Scope: one producer session, one partition. A restarted producer gets a new ID unless
it uses a `transactional.id`.

**Transactions** extend this to atomic writes across partitions. A producer with a
`transactional.id` can write to several output partitions *and* commit consumer offsets in one
transaction. A transaction coordinator writes commit or abort markers into every involved
partition. Consumers with `isolation.level=read_committed` never see aborted data.

```mermaid
sequenceDiagram
    participant App as Stream app
    participant In as Input topic
    participant TC as Txn coordinator
    participant Out as Output topic
    participant Offs as Offsets topic
    App->>In: poll batch at offset 100
    App->>TC: beginTransaction
    App->>Out: produce results
    App->>Offs: sendOffsetsToTransaction offset 150
    App->>TC: commitTransaction
    TC->>Out: write COMMIT marker
    TC->>Offs: write COMMIT marker
    Note over Out,Offs: read_committed consumers see both or neither
```

What Kafka's exactly-once **covers**: a read-process-write loop whose input and output are both
Kafka topics (Kafka Streams with `processing.guarantee=exactly_once_v2`). The input offset and the
output records commit atomically, so a crash replays the batch and the replay's output replaces
the aborted output.

What it does **not** cover: any side effect outside Kafka. If your consumer writes to Postgres or
calls Stripe, a crash after the external write but before the Kafka commit replays the batch and
repeats the external write. For those, use the inbox pattern or idempotency keys. Transactions
also add latency (commit markers, coordinator round trips) and consumers in `read_committed` mode
cannot read past an open transaction, so a stuck producer can stall downstream consumers until
the transaction times out.

### Transactional outbox and inbox

The classic bug: a service updates its database and then publishes an event. If it crashes in
between, the database says "order placed" and no one is ever told. Publishing first is no better.
You cannot atomically commit to two systems without a distributed transaction (see
[Distributed Transactions](../distributed/distributed-transactions.md)).

The **transactional outbox** sidesteps this: write the business row *and* an `outbox` row in the
same local transaction, then have a separate relay publish outbox rows to the broker.

```mermaid
flowchart LR
    API["Order service"] -->|"1 single local txn"| DB[("Orders DB<br/>orders + outbox")]
    DB -->|"2 tail WAL or poll"| R["Relay<br/>Debezium or poller"]
    R -->|"3 publish"| K["Broker topic"]
    K -->|"4 deliver"| C["Consumer"]
    C -->|"5 insert msg id + effect<br/>in one txn"| CDB[("Consumer DB<br/>inbox table")]
```

The relay may publish a row twice (it crashes after publishing, before marking it sent), so the
outbox gives you at-least-once publication. The **inbox** on the consumer side closes the loop:
record each processed message ID in the same transaction as the effect. Together they give
effectively-once processing end to end, using only local transactions. Tailing the write-ahead log
with change data capture (Debezium's outbox event router, for example) avoids polling load and
preserves commit order.

## Trade-offs

### Broker comparison

| | Apache Kafka | RabbitMQ | Amazon SQS / SNS | Google Cloud Pub/Sub | Apache Pulsar |
|---|---|---|---|---|---|
| Model | Partitioned log | Smart broker, exchanges route to queues; also streams | SQS: queue. SNS: pub/sub fan-out to SQS/HTTP/Lambda | Topic + subscriptions (pub/sub with per-message ack) | Log with queue semantics; brokers stateless over BookKeeper |
| Ordering | Per partition | Per queue (single consumer) | Standard: none. FIFO: per message group | Per ordering key (opt-in) | Per partition, or per key (Key_Shared) |
| Retention / replay | Days to forever; compaction; tiered storage | Until acked (streams retain) | Up to 14 days, no replay after delete | Configurable retention, seek to timestamp/snapshot | Retention + tiered storage, replay by cursor reset |
| Per-message ack | No (offset); share groups add queue semantics | Yes | Yes | Yes | Yes (individual and cumulative) |
| Exactly-once story | Idempotent producer + transactions (Kafka-to-Kafka) | No; dedupe in consumer | FIFO: 5-minute dedup window on send | Exactly-once delivery option on pull subscriptions | Idempotent producer + transactions |
| Throughput sweet spot | Very high (GB/s per cluster) | Moderate (tens of thousands msg/s per node is typical) | Effectively unlimited for standard; FIFO has per-group/API limits | Very high, managed autoscaling | Very high |
| Operations | You run brokers, or use a managed service | You run it; quorum queues (Raft) for HA | Fully managed, zero ops | Fully managed, global | More moving parts (brokers + bookies + metadata store) |
| Choose when | Event streaming backbone, CDC, multiple replaying consumers | Complex routing, RPC-style work queues, priorities | Simple, reliable task queues on AWS with no ops | GCP-native fan-out at scale, global topics | Multi-tenancy, geo-replication, millions of topics |

A useful decision rule: if consumers need to **replay** or **many independent teams** read the same
stream, use a log. If you need **per-message** retries, delays, priorities and work stealing for
independent tasks, use a queue. Many architectures use both: Kafka as the event backbone and SQS
or RabbitMQ for job execution.

### Push versus pull

| | Push (broker sends to consumer) | Pull (consumer fetches) |
|---|---|---|
| Latency | Lowest when idle | Long-polling makes it close |
| Flow control | Broker must know consumer capacity (prefetch) | Natural: consumer asks when ready |
| Batching | Harder | Easy: fetch 1 MB at a time |
| Examples | RabbitMQ, Pub/Sub push to HTTPS endpoint | Kafka, SQS, Pub/Sub pull |

## Sizing a Kafka cluster

Worked example: an event platform ingests **100 MB/s** average (300 MB/s peak), read by
**3 consumer groups**, kept for **7 days**, replication factor **3**.

**Partitions.** Partition count is driven by the slower of producer and consumer throughput per
partition. A single partition can typically absorb tens of MB/s of writes; the usual bottleneck is
the consumer's processing rate. Suppose one consumer instance processes 5 MB/s.

$$
\text{partitions} \ge \frac{\text{peak throughput}}{\text{per-partition consumer rate}} = \frac{300}{5} = 60
$$

Round up for growth and even distribution across brokers: **96 or 120** partitions. Do not go
wildly higher: every partition costs file handles, memory for indexes, leader elections on
failover and longer rebalances. Thousands of partitions per broker is fine on modern Kafka;
hundreds of thousands per cluster needs care.

**Disk.** Using \(10^5\) s/day:

$$
100\ \text{MB/s} \times 10^5\ \text{s/day} \times 7\ \text{days} \times 3\ \text{replicas} = 210\ \text{TB}
$$

Keep disks under roughly 70% full for headroom and rebalancing: \(210 / 0.7 \approx 300\) TB raw.
With 12 TB of usable disk per broker, that is **25 brokers** for storage alone. Compression
(lz4/zstd often gets 3-5x on JSON) can shrink this dramatically, which is why compression is the
first cost lever.

**Network.** At peak, each byte in is written once by the leader, copied to 2 followers and read
by 3 consumer groups:

- Ingress: 300 MB/s from producers + 600 MB/s replication = 900 MB/s cluster-wide.
- Egress: 600 MB/s replication + 900 MB/s to consumers = 1.5 GB/s cluster-wide.

Spread over 25 brokers that is about 60 MB/s egress each, comfortable on 10 Gbps (about 1.2 GB/s)
NICs. Network rarely binds here; disk and partition count do. If a consumer group falls behind and
reads from disk instead of page cache, its read I/O competes with writes, which is the most common
way a lagging consumer degrades the whole cluster.

**Failure headroom.** Size so the cluster survives losing one broker (or one availability zone,
if you spread replicas across three zones with rack awareness) at peak load, because the
re-replication traffic after a failure lands on the survivors at the worst possible time.

## Numbers to remember

| Quantity | Typical value |
|---|---|
| Kafka end-to-end latency, `acks=all`, same region | single-digit to tens of ms |
| Per-partition throughput (planning figure) | ~5-10 MB/s with a real consumer behind it |
| Kafka segment size default | 1 GB |
| SQS visibility timeout | 30 s default, up to 12 h |
| SQS retention | 4 days default, up to 14 days |
| SQS FIFO deduplication window | 5 minutes |
| Pub/Sub ack deadline | 10 s default, up to 600 s |
| Replication factor for durable topics | 3, with `min.insync.replicas=2` |
| Typical compression ratio for JSON events | 3-5x |

## Failure modes and gotchas

- **Dual-write inconsistency.** DB commit and publish are not atomic. Use an outbox.
- **Rebalance storms.** Slow batch processing exceeds `max.poll.interval.ms`, the consumer is
  kicked out, the group rebalances, the batch is redelivered to someone else who is also slow.
  Fix with smaller batches, longer poll interval, or async processing with pause/resume.
- **Hot partitions.** A celebrity key (one huge tenant) sends 30% of traffic to one partition.
  Mitigate with key salting (`tenant-7#3`) for that key, at the cost of its ordering.
- **Silent lag.** Lag grows slowly for days, then retention deletes unread data. Alert on lag in
  seconds and on "lag approaching retention".
- **Duplicate side effects** after redelivery. Every consumer must be idempotent; test it by
  replaying a topic into staging.
- **Message too large.** Brokers have size limits (Kafka's default max message is about 1 MB).
  Store large payloads in [object storage](object-storage.md) and send a pointer (the "claim
  check" pattern).
- **Schema drift.** A producer adds a required field and breaks every consumer. Use a schema
  registry with compatibility rules (backward-compatible changes only).
- **Unbounded retry loops** with no backoff amplify an outage in the dependency the consumer calls.

## In the real world

- **LinkedIn** built Kafka to unify activity and operational data pipelines; Jay Kreps's essay
  [The Log](https://web.archive.org/web/2023/https://engineering.linkedin.com/distributed-systems/log-what-every-software-engineer-should-know-about-real-time-datas-unifying)
  is the best explanation of why a log is the right abstraction. See also the
  [Kafka paper page](../papers/kafka.md).
- **Confluent** documented how Kafka's idempotence and transactions work in
  [Exactly-once Semantics Are Possible](https://www.confluent.io/blog/exactly-once-semantics-are-possible-heres-how-apache-kafka-does-it/).
- **Amazon** describes LIFO draining, shuffle sharding and backlog management in
  [Avoiding insurmountable queue backlogs](https://aws.amazon.com/builders-library/avoiding-insurmountable-queue-backlogs/).
- **Debezium** implements the outbox pattern from the database WAL with its
  [outbox event router](https://debezium.io/documentation/reference/stable/transformations/outbox-event-router.html).

!!! tip "Principal's lens"
    The broker is the easy part. The hard parts are organizational: who owns the topic schema,
    what the compatibility contract is, who is paged when a consumer's lag breaches its SLO, and
    how a team replays a topic without double-charging customers. Treat topics as public APIs with
    owners, versioning and deprecation. Second, design for the replay you will inevitably need:
    if every consumer is idempotent and keyed by a stable event ID, a bad deploy becomes "rewind
    the offset" instead of a week of data repair. Third, beware the log as a distributed monolith:
    once fifty services depend on the shape of `OrderEvent`, changing it is as hard as changing a
    shared database table. Finally, check the bill: cross-zone replication traffic on a cloud
    Kafka cluster can cost more than the brokers themselves; rack-aware consumers that fetch from
    the closest replica (KIP-392) can cut it substantially.

## Interview angle

Messaging shows up in nearly every design: notification fan-out, order pipelines, feed fan-out,
analytics ingestion. Strong answers:

- Pick queue vs log deliberately and say why (replay? many consumers? per-message retries?).
- State the delivery guarantee and **how the consumer stays correct under duplicates**.
- Choose a partition key that matches the ordering requirement, and mention hot keys.
- Mention DLQs, lag monitoring, and the outbox for DB-plus-event writes.
- Estimate partitions and storage with numbers.

Sample questions:

1. Design the event pipeline for an e-commerce checkout so that no paid order is ever lost and no
   customer is charged twice.
2. How would you guarantee that per-user events are processed in order while still scaling to
   100K events/s?
3. A consumer is 6 hours behind. Walk through your diagnosis and response.
4. When would you choose SQS over Kafka?
5. Design a distributed message queue (see [the case study](../case-studies/distributed-message-queue.md)).

## Check yourself

??? question "Your consumer writes to Postgres and you enabled Kafka transactions. Are you exactly-once?"
    No. Kafka transactions make *Kafka* writes and offset commits atomic. The Postgres write is
    outside that boundary: if the consumer crashes after committing to Postgres but before
    committing the Kafka offset, the batch is replayed and Postgres sees it twice. Make the
    Postgres write idempotent (upsert by event ID or an inbox table), or store the Kafka offset in
    Postgres in the same transaction and seek to it on startup.

??? question "Why can't you add more consumers to fix lag on a 12-partition topic that already has 12 consumers?"
    In a consumer group, each partition is owned by at most one consumer. The 13th consumer gets no
    partitions. You must increase the partition count (which reshuffles keys across partitions and
    breaks per-key ordering during the transition), make each consumer faster, or parallelize by
    key within a consumer.

??? question "Your SQS jobs take 20 s on average but 90 s at p99. The visibility timeout is 60 s. What happens?"
    Roughly the slowest few percent of jobs become visible again while still being processed, so a
    second worker starts the same job concurrently. Duplicated side effects and wasted capacity
    follow. Either raise the timeout above p99 with margin or, better, have workers extend
    visibility with a heartbeat while they work.

??? question "What does log compaction guarantee, and what does it not?"
    It guarantees that the latest value for every key is retained (until a tombstone deletes it),
    so the topic can rebuild current state. It does not keep the history of intermediate values,
    does not guarantee *when* old values are removed, and does not make consumers see only the
    latest value: a consumer reading the uncompacted head still sees every update.

??? question "Why is the transactional outbox better than publishing after commit with retries?"
    Publishing after commit loses the event if the process crashes between the commit and the
    publish; no amount of retrying helps because the intent was only in memory. The outbox makes
    the intent durable in the same transaction as the state change, so a relay can always publish
    it later. The cost is a relay to operate, some extra write load, and at-least-once publication.

??? question "How do you choose between skipping and halting on a poison message in an ordered stream?"
    Ask what a gap costs versus what a stall costs. For a ledger or account state machine, applying
    later events without the failed one corrupts state, so halt that key (or partition), alert, and
    fix. For analytics or notifications, one lost event is tolerable, so dead-letter it and move
    on. A middle ground is to park only the affected key's subsequent messages while other keys
    continue.

## Further reading

- [Apache Kafka documentation: design section](https://kafka.apache.org/documentation/#design)
- [KIP-98: Exactly Once Delivery and Transactional Messaging](https://cwiki.apache.org/confluence/display/KAFKA/KIP-98+-+Exactly+Once+Delivery+and+Transactional+Messaging)
- [The Log: What every software engineer should know about real-time data's unifying abstraction](https://web.archive.org/web/2023/https://engineering.linkedin.com/distributed-systems/log-what-every-software-engineer-should-know-about-real-time-datas-unifying)
- [Amazon SQS visibility timeout](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html)
- [Google Cloud Pub/Sub: ordering messages](https://cloud.google.com/pubsub/docs/ordering)
- [RabbitMQ quorum queues](https://www.rabbitmq.com/docs/quorum-queues)
- [Pattern: Transactional outbox (microservices.io)](https://microservices.io/patterns/data/transactional-outbox.html)
- Related: [Kafka paper](../papers/kafka.md), [Distributed Message Queue case study](../case-studies/distributed-message-queue.md),
  [Event-Driven, CQRS & Event Sourcing](../patterns/event-driven.md)
