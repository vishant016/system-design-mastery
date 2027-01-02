# Kafka: The Log as a Messaging System

!!! abstract "Why read this"
    The 2011 Kafka paper is short and blunt: LinkedIn needed to move hundreds of gigabytes of activity
    and metrics data per day, and the enterprise message queues of the time could not keep up. Their
    answer was to stop building a queue and build a **partitioned, append-only log** that consumers
    read by offset. Almost every modern streaming system (Kafka itself, Pulsar, Kinesis, Redpanda,
    the write-ahead logs inside databases) is an elaboration of that idea. Pair it with Jay Kreps'
    2013 essay *The Log*, which explains why the same abstraction also sits at the center of
    databases, replication and data integration. If you understand why this design is fast and what
    it gives up, you can reason about any event pipeline an interviewer throws at you.

**Paper:** Jay Kreps, Neha Narkhede, Jun Rao (LinkedIn). *Kafka: a Distributed Messaging System for
Log Processing.* NetDB workshop, Athens, June 2011.
**Essay:** Jay Kreps. *The Log: What every software engineer should know about real-time data's
unifying abstraction.* LinkedIn Engineering blog, December 2013.

## Context — the problem they faced

Around 2010 LinkedIn had two very different consumers of "log" data:

- **Offline consumers**: Hadoop and the data warehouse, which wanted every page view, click and search
  event in bulk, hours later, for reporting and model training.
- **Online consumers**: features such as search relevance, recommendations, ad targeting and
  operational monitoring, which wanted the same events within seconds.

The existing options each failed one side. Log aggregators (Facebook's Scribe, Yahoo's Data Highway,
Cloudera's Flume) shipped files into Hadoop in batches, which suited offline use only. Enterprise
brokers (ActiveMQ, RabbitMQ, anything JMS-shaped) offered real-time delivery but around an expensive
contract: per-message acknowledgement, broker-side tracking of what each consumer has seen, no
explicit batching, weak partitioning across machines, and performance that collapses when messages
pile up instead of being consumed immediately.

The authors made an explicit, unfashionable bet: **log data does not need rich delivery guarantees.**
Losing an occasional page view event is tolerable. Throughput, horizontal scale, and the ability to
serve both batch and real-time readers from one copy of the data are what matter. At publication,
LinkedIn's Kafka deployment was taking in close to a billion messages and hundreds of gigabytes per
day, with roughly 10 seconds of average end-to-end latency from a live data center into the offline
cluster.

## Key ideas / architecture

### The data model: topics, partitions, offsets

A **topic** is a named stream. Each topic is split into **partitions**, and each partition is a
single append-only log stored on one broker. A producer either picks a partition at random or
computes it from a key. A message never has a separately stored ID; it is identified by its
**offset** in the partition log.

```mermaid
flowchart LR
    P1["Producer A"] -->|"key hash"| T0
    P2["Producer B"] -->|"key hash"| T1
    subgraph TOPIC["Topic page-views"]
        T0["Partition 0<br/>offsets 0..9,812"]
        T1["Partition 1<br/>offsets 0..10,441"]
        T2["Partition 2<br/>offsets 0..9,977"]
    end
    subgraph G1["Consumer group: search-indexer"]
        C1["Consumer 1"]
        C2["Consumer 2"]
    end
    subgraph G2["Consumer group: hadoop-loader"]
        C3["Consumer 3"]
    end
    T0 --> C1
    T1 --> C1
    T2 --> C2
    T0 --> C3
    T1 --> C3
    T2 --> C3
```

Two consumption rules fall out of this model:

1. **Within a consumer group, each partition is read by exactly one consumer.** The partition is the
   unit of parallelism. If two consumers shared a partition, they would need locks to agree on who
   reads what. Instead, coordination happens only during rebalancing, which is rare. The paper
   recommends over-partitioning (many more partitions than consumers) so load can be spread evenly.
2. **Different consumer groups are completely independent.** The search indexer and the Hadoop loader
   each read every message at their own pace, from the same bytes on disk. That gives you pub/sub
   (many groups) and work-queue semantics (many consumers within a group) with one mechanism.

### Storage: segments and a sparse in-memory index

Physically, a partition is a directory of **segment files** of roughly equal size (the paper uses
1 GB as the example). Appends go to the last segment. The broker keeps an in-memory sorted list of
the starting offset of each segment, so locating an offset is a binary search followed by a
sequential read. There is no per-message index, no B-tree, and no random write anywhere on the hot
path. In the original design a message's ID was its byte position, so IDs increased but were not
consecutive; the next offset was the current offset plus the message length.

Deletion is equally simple. Because the broker does not know which consumers have read what, it
cannot delete "consumed" messages. It deletes whole segments by **time-based retention**, typically
seven days in the paper. Since throughput does not degrade as data accumulates, long retention is
cheap, and it unlocks a feature queues cannot offer: **replay**.

### Consumer-pulled offsets and a stateless broker

The broker keeps no per-consumer state. Each fetch request says "give me up to N bytes of partition
P starting at offset O." The consumer remembers where it is. This is the most important design
choice in the paper, and it has three consequences:

- The broker does no bookkeeping per message per subscriber, so adding consumer groups is close to
  free for the broker.
- Consumers can **rewind**. If a bug corrupts a downstream index, you fix the code and re-read the
  last day of events. If a consumer flushes to a store only periodically, it checkpoints the oldest
  unflushed offset and resumes there after a crash.
- **Pull fits heterogeneous consumers.** A real-time service and a nightly batch job read the same
  partition at wildly different rates, and neither can be overwhelmed by a push it did not ask for.

### Why it is fast: four mechanical choices

The performance argument in the paper is about mechanics, not algorithms.

| Choice | What it avoids | Why it matters |
| --- | --- | --- |
| Append-only segment files | Random writes, B-tree maintenance | Disks (even spinning ones) stream sequential I/O at hundreds of MB/s while random seeks cost milliseconds each |
| Rely on the OS page cache, no in-process cache | Double buffering, GC pressure in the JVM | Each byte lives once in RAM; cache stays warm across broker restarts; readers that trail writers slightly hit memory, helped by read-ahead |
| `sendfile` zero-copy transfer | Copying file data into user space and back into a socket buffer | The paper counts the usual path as 4 copies and 2 system calls; `sendfile` removes 2 copies and 1 call, which matters because each message is sent once per consumer group |
| Batching on produce and fetch | Per-message RPC overhead | One request carries many messages; the producer can fill a 1 Gb link |

### Coordination via ZooKeeper

There is no master node in the original design. Brokers and consumers register themselves in
[ZooKeeper](chubby-zookeeper.md) using ephemeral znodes (so a crashed process disappears
automatically). Each consumer group keeps an **ownership registry** (which consumer owns which
partition, also ephemeral) and an **offset registry** (the last consumed offset per partition,
persistent). When membership changes, every consumer in the group receives a watch notification,
reads the broker and consumer lists, deterministically range-partitions the partitions among the
consumers, and claims its share.

```mermaid
sequenceDiagram
    participant C as Consumer
    participant ZK as ZooKeeper
    participant B as Broker
    C->>ZK: register in consumer registry (ephemeral)
    ZK-->>C: watch fires on group change
    C->>ZK: read brokers, consumers, offsets
    Note over C: range-partition partitions, pick own chunk
    C->>ZK: claim partitions in ownership registry
    loop steady state
        C->>B: fetch(partition, offset, maxBytes)
        B-->>C: batch of messages (sendfile)
        C->>ZK: periodically commit consumed offset
    end
```

### Delivery semantics as published

The paper is explicit that Kafka offers **at-least-once** delivery. If a consumer crashes after
processing messages but before committing its offset, whoever takes over the partition re-reads them.
Applications that care must deduplicate using the offset or a key inside the message. Ordering is
guaranteed **only within a partition**. There was no replication: if a broker's disk died, any
unconsumed data on it was gone. The producer in the benchmark did not even wait for broker
acknowledgements. The authors called replication and stronger durability future work.

### The essay: why the log is the unifying abstraction

Kreps' 2013 essay generalizes the paper. A log is the simplest storage abstraction: an append-only,
totally ordered sequence of records, where position acts as a logical timestamp. The same structure
appears everywhere:

- **Databases** keep a write-ahead log; tables and indexes are materialized views of it.
- **Replication** follows the state machine principle: deterministic replicas applying the same log
  in the same order reach the same state, and [Paxos and Raft](../distributed/consensus.md) exist to
  agree on that log.
- **Data integration** becomes tractable when every system publishes changes to a central log: N
  sources and M sinks need N + M connectors instead of N × M pipelines.
- **Stream processing** is computation over logs, with local state rebuilt from a changelog.

The essay also describes **log compaction** (keep only the latest record per key) as a way to retain
a log of a table's state indefinitely, which is what lets a log double as a source of truth. These
ideas underpin [event sourcing and CQRS](../patterns/event-driven.md) and the "unbundled database"
view of [data pipelines](../patterns/data-pipelines.md).

## What was clever

1. **Reframing the problem.** Instead of making a queue faster, they asked what log data actually
   needs. Dropping per-message acknowledgement and broker-side delivery state removed most of the
   cost in one decision.
2. **One copy, many readers.** Because reads do not mutate anything, the marginal cost of a new
   consumer group is network bandwidth, not broker bookkeeping. That is what turned Kafka from a
   pipeline into a platform: teams could attach new consumers without asking the platform team.
3. **Letting the operating system do the work.** Trusting the page cache and `sendfile` is
   counterintuitive for a JVM system, but it removed garbage-collection pauses and double caching
   and kept the code small.
4. **Retention as the deletion policy.** Time-based retention turned "has everyone consumed this?"
   from a coordination problem into a cron job, and made replay a first-class feature.
5. **Auditing built in.** Producers periodically publish per-topic message counts per time window to
   a separate topic, and consumers reconcile against them: end-to-end loss detection that many
   pipelines still lack.

## What they got wrong or what changed later

Nearly every gap the paper admits was closed later, and how each was closed is instructive.

**Replication (0.8, 2013).** Each partition got a leader and followers. Followers fetch from the
leader exactly like consumers do. The leader tracks the **in-sync replica set (ISR)**: followers that
are caught up within a time bound. A write is committed once every member of the ISR has it, and
consumers only see messages below the **high watermark** (the highest committed offset). Producers
choose durability with `acks` (0, 1, or all), and `min.insync.replicas` makes `acks=all` refuse
writes when too few replicas are healthy. This is a pragmatic alternative to majority quorums: with
`f + 1` replicas you can tolerate `f` failures for committed data, at the cost of an external
controller deciding ISR membership and leader election. Setting `unclean.leader.election.enable` trades
availability against the risk of losing committed writes, which is a textbook
[CAP decision](../distributed/cap-pacelc.md).

**Offsets and rebalancing.** Byte-position IDs became consecutive per-message offsets, and consumer
offsets moved out of ZooKeeper (which handles write-heavy load poorly) into an internal compacted
topic managed by a broker-side group coordinator. The "stop the world" rebalance stayed a pain point
until cooperative rebalancing and a server-driven protocol (KIP-848, generally available in 4.0).

**Idempotent producers and transactions (KIP-98, Kafka 0.11, 2017).** At-least-once forces every
consumer to deduplicate. KIP-98 added:

- **Idempotent producer:** each producer gets an ID, and each message carries a per-partition sequence
  number. The broker rejects duplicates and out-of-order sequences, so producer retries no longer
  create duplicates.
- **Transactions:** a producer can write to multiple partitions and commit consumer offsets
  atomically, coordinated by a transaction coordinator and a transaction log, with commit and abort
  markers written into the partitions. Consumers in `read_committed` mode skip aborted data.

Together these give **exactly-once processing for read-process-write loops that stay inside Kafka**,
but not for external side effects (an email, a card charge), which still need idempotency at the
destination. Since Kafka 3.0 the producer defaults to `acks=all` with idempotence enabled: "log data
can be lossy" stopped being true once Kafka carried payments and orders instead of page views.

**KRaft replaces ZooKeeper (KIP-500).** Depending on ZooKeeper meant running and securing two
distributed systems, a metadata path whose size limited partition counts, and slow controller
failover because a new controller had to reload all metadata from ZooKeeper. KIP-500 moved metadata
into Kafka itself: a small quorum of controllers replicates an internal metadata log using a
Raft-based protocol, and brokers consume that log like any other. The log abstraction ended up
managing its own metadata. KRaft became production-ready for new clusters in the 3.x line, 3.9 was
the last release to support ZooKeeper, and Kafka 4.0 (March 2025) removed ZooKeeper entirely.

**Tiered storage (KIP-405).** Coupling retention to local broker disks made long retention expensive
and made broker replacement slow, because a new replica had to copy every byte of every partition it
hosted. Tiered storage keeps recent segments on local disk and moves older, closed segments to an
object store such as S3, while the broker still serves reads for them. It was declared
production-ready in Kafka 3.9. This separation of compute and storage parallels what
[Aurora](aurora.md) did for databases. The next step is **diskless topics** (KIP-1150), where brokers
write even new data straight to object storage, trading latency for the cost of copying data between
availability zones. The community accepted the proposal in March 2026, but it had not shipped as of
Kafka 4.4 (October 2026), so treat it as a direction, not a feature.

**Queue semantics, eventually.** The paper's rule that one partition maps to one consumer in a group
means parallelism is capped by partition count and a slow message blocks everything behind it in
that partition. **Share groups** (KIP-932) let multiple consumers cooperatively consume one partition
with per-message acknowledgement, the very feature the paper argued against, now offered as an option
on top of the log. They appeared as early access in Kafka 4.0, became production-ready in 4.2 (February
2026), and gained built-in dead-letter topics in 4.4 (October 2026). You give up per-partition
ordering, so use them for independent work items, not for event streams that must be replayed in order.

## Lessons you can reuse

1. **Write down the delivery contract before choosing technology.** At-most-once, at-least-once and
   effectively-once have very different costs. If the data tolerates loss or duplicates, say so in
   the design review and cash in the simplicity.
2. **Keep the server stateless about readers.** Make clients track their own position (offset,
   cursor, sequence number). It turns fan-out from an O(consumers) problem on the server into a
   bandwidth problem, and it makes replay free.
3. **Design for sequential I/O and batching.** When throughput matters, structure storage as
   append-only segments and APIs as batch operations. A 50-message batch improved Kafka's producer
   throughput by nearly an order of magnitude in the paper.
4. **Pick the partition key as carefully as a primary key.** Ordering is per partition only, so the
   key defines your ordering boundary (per user, per order, per account). A skewed key creates a hot
   partition that no amount of consumers can fix.
5. **Make consumers idempotent anyway.** Even with transactions, anything outside the log can see
   duplicates. Store processed offsets or message IDs alongside the side effect in the same
   transaction.
6. **Build reconciliation into pipelines.** Copy the auditing idea: producers publish counts per
   window, consumers verify. Silent data loss is the failure mode nobody notices until a quarterly
   report is wrong.

!!! tip "Principal's lens"
    Kafka's lasting impact is organizational: a durable, replayable log lets producers publish facts
    without knowing their consumers. That is also the risk. Once dozens of teams depend on a topic,
    its schema is a public API, retention is a contract, and the partition count is nearly impossible
    to change. Treat topics like service interfaces: schema compatibility rules, owners, consumer-lag
    SLOs, and a deprecation process.

## Where it shows up in interviews

- **Directly:** "Design a distributed message queue" is essentially "re-derive Kafka." See the
  [distributed message queue case study](../case-studies/distributed-message-queue.md) and the
  [messaging building block](../building-blocks/messaging.md).
- **As a component:** news feed fan-out, [ad click aggregation](../case-studies/ad-click-aggregation.md),
  [metrics and monitoring](../case-studies/metrics-monitoring.md), notification pipelines and
  change data capture all use a log as the buffer between write and read paths.
- **Strong answers** state the partition key and why, say what ordering guarantee the design needs
  and how the key provides it, size partitions from throughput (for example, 100 MB/s of ingest at
  an assumed 10 MB/s that one consumer can process per partition means at least 10 partitions, so pick 30 to 50 for
  headroom), choose `acks` and replication factor explicitly, and explain how consumers recover
  without double-applying side effects. Expect follow-ups on poison messages (dead-letter topic) and
  safe replay (idempotent sinks, a separate consumer group).

## Check yourself

??? question "Why did Kafka choose a pull model instead of having brokers push to consumers?"
    Pull lets each consumer read at its own rate, so a slow batch loader and a fast real-time service
    can share a topic without the broker tracking or throttling either. It also makes rewind trivial:
    the consumer just asks for an older offset. The broker stays stateless about readers, so adding
    a consumer group costs bandwidth, not bookkeeping. The cost is that idle consumers must poll;
    Kafka mitigates this with long polling (the fetch waits until data arrives or a timeout passes).

??? question "Kafka guarantees ordering per partition only. How do you guarantee all events for a single order are processed in sequence?"
    Use the order ID as the partition key so every event for that order lands in the same partition,
    and have exactly one consumer in the group own that partition at a time. Keep the producer
    idempotent with bounded in-flight requests so retries cannot reorder writes. Be aware that
    changing the partition count remaps keys and breaks ordering across the change, so plan the
    count up front or migrate through a new topic.

??? question "What does KIP-98 give you, and what does it not give you?"
    It gives idempotent produce (producer ID plus per-partition sequence numbers, so retries do not
    duplicate) and atomic multi-partition writes that can include consumer offset commits, so a
    consume-transform-produce loop inside Kafka is exactly-once. It does not make effects outside
    Kafka exactly-once: writing to a database or calling an API still needs idempotency keys or
    storing offsets in the same database transaction as the result.

??? question "Your topic retains 7 days of data. A consumer falls 8 days behind after an outage. What happens, and how should you have designed for it?"
    The oldest segments it needs have been deleted, so the consumer's committed offset is out of
    range; depending on `auto.offset.reset` it either jumps to the earliest available offset
    (silently losing a day) or fails. Design retention to exceed the worst-case recovery time plus
    margin, alert on consumer lag measured in time, and consider tiered storage so long retention is
    cheap. For critical pipelines, have a reconciliation job that detects gaps.

??? question "Why was removing ZooKeeper (KRaft) worth a multi-year migration?"
    ZooKeeper was a second distributed system to deploy, secure and monitor; its metadata model
    limited partition counts; and controller failover was slow because a new controller had to load
    all cluster metadata from ZooKeeper. With KRaft, metadata is an internal Raft-replicated log that
    standby controllers already have in memory and brokers consume incrementally, so failover is fast
    and the cluster scales to far more partitions with one system to operate.

## Sources

- Kreps, Narkhede, Rao. [Kafka: a Distributed Messaging System for Log Processing](https://people.csail.mit.edu/matei/courses/2015/6.S897/readings/kafka.pdf), NetDB 2011 (PDF).
- Jay Kreps. [The Log: What every software engineer should know about real-time data's unifying abstraction](https://web.archive.org/web/2023/https://engineering.linkedin.com/distributed-systems/log-what-every-software-engineer-should-know-about-real-time-datas-unifying), LinkedIn Engineering, 2013. Expanded into the short book [I Heart Logs](https://www.oreilly.com/library/view/i-heart-logs/9781491909379/) (O'Reilly, 2014).
- [Apache Kafka documentation: design](https://kafka.apache.org/documentation/#design) (persistence, efficiency, replication, ISR).
- [KIP-98: Exactly Once Delivery and Transactional Messaging](https://cwiki.apache.org/confluence/display/KAFKA/KIP-98+-+Exactly+Once+Delivery+and+Transactional+Messaging).
- [KIP-500: Replace ZooKeeper with a Self-Managed Metadata Quorum](https://cwiki.apache.org/confluence/display/KAFKA/KIP-500%3A+Replace+ZooKeeper+with+a+Self-Managed+Metadata+Quorum).
- [KIP-405: Kafka Tiered Storage](https://cwiki.apache.org/confluence/display/KAFKA/KIP-405%3A+Kafka+Tiered+Storage).
- [Apache Kafka 4.0.0 release announcement](https://kafka.apache.org/blog/2025/03/18/apache-kafka-4.0.0-release-announcement/) (ZooKeeper removed, KIP-848 GA, KIP-932 early access), [4.2.0](https://kafka.apache.org/blog/2026/02/17/apache-kafka-4.2.0-release-announcement/) (share groups production-ready) and [4.4.0](https://kafka.apache.org/blog/2026/10/22/apache-kafka-4.4.0-release-announcement/) (dead-letter queues for share groups).
- Aiven. [KIP-1150 accepted, and the road ahead](https://aiven.io/blog/kip-1150-accepted-and-the-road-ahead), 2026 (diskless topics).
- Confluent. [Exactly-once semantics are possible: here's how Apache Kafka does it](https://www.confluent.io/blog/exactly-once-semantics-are-possible-heres-how-apache-kafka-does-it/).
