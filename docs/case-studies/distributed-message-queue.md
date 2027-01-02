# Design a Distributed Message Queue (Kafka-like)

!!! abstract "The problem in one minute"
    Design a durable, horizontally scalable messaging system that ingests on the order of a million
    messages per second, keeps them for days, and lets many independent consumer groups read the same
    data at their own pace. The winning design is not a "queue" that deletes messages on delivery but a
    **partitioned, replicated, append-only log**: producers append to the tail, consumers track their own
    offsets, and the broker's job reduces to sequential disk writes and page-cache reads. You trade
    global ordering (you only get order **per partition**), per-message acknowledgment and
    priority/delay features for enormous throughput, replayability and simple broker logic.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
| --- | --- | --- |
| Queue semantics (each message to one worker) or pub/sub (many readers)? | Both: consumer groups give queue semantics within a group, pub/sub across groups | Drives the log + offset design |
| Throughput? | 1 GB/s average ingress (≈1M messages/s at ~1 KB), 2 GB/s peak | Broker count, partitions, network |
| Fan-out? | ~3 consumer groups read each message on average | Egress is 3x ingress |
| Retention? | 7 days by default, some topics forever (compacted) | Storage dominates cost |
| Ordering? | Per key (e.g., per user or per order), not global | Partition by key |
| Durability? | No acknowledged message may be lost if one broker or one zone fails | Replication factor 3 across zones, `acks=all` |
| Latency? | p99 publish-to-consume under ~50 ms within a region | Batching limits |
| Delivery semantics? | At-least-once default, exactly-once for stream-processing pipelines | Idempotent producer, transactions |
| Multi-tenant? | Yes, hundreds of teams | Quotas, isolation |

## 2. Requirements

**Functional**

- Create topics with N partitions and a replication factor.
- Produce messages (key, value, headers, timestamp) to a topic; the key chooses the partition.
- Consume from any offset; consumer groups share partitions among their members and commit offsets.
- Retention by time and size, plus **log compaction** (keep the latest value per key).
- Exactly-once read-process-write within the system (transactions).

**Non-functional**

- **Durability:** acknowledged writes survive the loss of any single broker, disk or availability zone.
- **Availability:** a partition becomes writable again within seconds of its leader failing.
- **Throughput:** linear scaling with brokers and partitions; sequential I/O only on the hot path.
- **Latency:** single-digit milliseconds at p50 for produce, tens of milliseconds at p99.
- **Operability:** add brokers, move partitions and upgrade without downtime; per-tenant quotas.

**Out of scope:** per-message TTLs, priorities, delayed delivery, server-side filtering, and
cross-region active-active ordering (we will discuss mirroring).

## 3. Back-of-the-envelope estimates

**Storage.** Using 1 day ≈ \(10^5\) s:

$$
1 \text{ GB/s} \times 10^5 \text{ s} = 100 \text{ TB/day (one copy)}
$$

$$
100 \text{ TB/day} \times 3 \text{ replicas} \times 7 \text{ days} = 2.1 \text{ PB on broker disks}
$$

With ~20% headroom for skew and growth: **~2.5 PB**.

**Network.** Every produced byte is received once from the producer and copied to two followers.
Every byte is read by the two followers and by ~3 consumer groups.

| Direction | Average | Peak (2x) |
| --- | --- | --- |
| Cluster ingress = producer + replication in | 1 + 2 = 3 GB/s | 6 GB/s |
| Cluster egress = replication out + consumers | 2 + 3 = 5 GB/s | 10 GB/s |
| Disk writes (all replicas) | 3 GB/s | 6 GB/s |

**Broker count.** Take a broker with a 25 Gbps NIC (~3 GB/s each way) and 12 × 16 TB HDDs (192 TB
raw, ~135 TB usable at 70% fill):

- **Network-bound:** keep egress ≤ 50% of the NIC at peak so a broker failure (whose load moves to
  others) does not saturate links: \( 10 \text{ GB/s} / 1.5 \text{ GB/s} \approx 7 \) brokers.
- **Storage-bound:** \( 2.5 \text{ PB} / 135 \text{ TB} \approx 19 \) brokers.

Storage wins by ~3x: you would run ~20 brokers mostly to hold old data that nobody reads. That
observation motivates **tiered storage** (section 7.6): keep ~12 hours locally and the rest in object
storage. Local storage drops to \( 300 \text{ TB/day} \times 0.5 = 150 \text{ TB} \), so network
becomes the constraint again (segment uploads add ~1–2 GB/s of egress, so ~8 brokers' worth), and you
run ~10–12 brokers (8 plus failure and rebalancing headroom).

**Page cache.** Spreading peak writes of 6 GB/s over 12 brokers gives 0.5 GB/s per broker. With
~128 GB of page cache, each broker keeps the last ~4 minutes in memory. Consumers within 4 minutes of
the tail never touch disk; a consumer replaying from yesterday does, which is why lagging consumers can
hurt everybody's latency (section 9).

**Partitions.** If one partition comfortably handles ~10 MB/s of writes (a conservative planning figure;
the real limit depends on message size and hardware), 2 GB/s peak needs at least **200 partitions**
across all topics. In practice you size each topic for the **consumer parallelism** you need: a topic
with 64 partitions can be consumed by at most 64 members of one consumer group (share groups, section 7.5,
lift that cap by giving up ordering).

## 4. API design

The wire protocol is a binary, request/response protocol over long-lived TCP connections, versioned
per API. The logical operations:

```text
Produce(topic, partition, records[], acks, transactional_id?, producer_id, epoch, base_sequence)
    -> {base_offset, log_append_time, error}

Fetch(replica_id | -1 for consumers, max_wait_ms, min_bytes,
      [{topic, partition, fetch_offset, max_bytes}], isolation_level)
    -> [{topic, partition, high_watermark, last_stable_offset, records[]}]

Metadata(topics[])                       -> brokers[], partitions[{leader, replicas, isr}]
FindCoordinator(group_id)                -> coordinator broker
JoinGroup / SyncGroup / Heartbeat / LeaveGroup  (classic group protocol)
OffsetCommit(group_id, generation, [{topic, partition, offset, metadata}])
OffsetFetch(group_id, partitions[])      -> committed offsets
InitProducerId / AddPartitionsToTxn / EndTxn       (transactions)
CreateTopics / DeleteTopics / AlterPartitionReassignments (admin)
```

A client library hides this behind `producer.send(topic, key, value)` and
`consumer.poll()`. Two design choices worth naming: **Fetch is a long poll** (`max_wait_ms`,
`min_bytes`), so the same API serves low latency and high throughput; and **followers use the same
Fetch API as consumers**, so replication is just another reader.

## 5. Data model

**Logical model.** A topic is a set of partitions. A partition is an ordered, immutable sequence of
records, each identified by a monotonically increasing 64-bit **offset**. A record is
`(offset, timestamp, key, value, headers)`, grouped into **record batches** that are the unit of
compression, replication and transfer.

**Physical layout.** Each partition replica is a directory of **segments**:

```mermaid
flowchart LR
    subgraph P["Partition orders-7 on broker 3"]
        S1["Segment base 0<br/>closed, read-only"]
        S2["Segment base 4,000,000<br/>closed, read-only"]
        S3["Active segment base 8,000,000<br/>append here"]
    end
    S3 --> F1["00000000000008000000.log<br/>record batches"]
    S3 --> F2["00000000000008000000.index<br/>sparse offset to file position"]
    S3 --> F3["00000000000008000000.timeindex<br/>timestamp to offset"]
```

- The **`.log`** file holds record batches back to back. Segments roll at a size (default 1 GiB) or age.
- The **`.index`** file is **sparse**: one entry per ~4 KB of log (`log.index.interval.bytes`),
  mapping a relative offset to a byte position. It is memory-mapped and small enough to stay in RAM.
- The **`.timeindex`** maps timestamps to offsets for "seek to 3 hours ago" and time-based retention.

**Locating offset 8,123,456:** binary-search the segment list by base offset → open segment 8,000,000
→ binary-search its index for the largest entry ≤ 123,456 → read forward from that byte position at
most ~4 KB. Two in-memory binary searches and one short sequential read.

**Retention** deletes whole segments, never individual records, so it is an `unlink()` of old files
rather than random I/O.

**Metadata** (topics, partitions, replica assignments, leaders, ISR sets, configs, ACLs, quotas) lives in
a replicated **metadata log** managed by a controller quorum (section 7.4). **Consumer offsets** are
records in an internal compacted topic (`__consumer_offsets`), keyed by `(group, topic, partition)`.

## 6. High-level design

```mermaid
flowchart TB
    subgraph Producers["Producers"]
        PA["Service A<br/>client library"]
        PB["Service B<br/>client library"]
    end
    subgraph Ctrl["Controller quorum (Raft)"]
        C1["Controller 1 (active)"]
        C2["Controller 2"]
        C3["Controller 3"]
    end
    subgraph Brokers["Brokers across 3 zones"]
        B1["Broker 1<br/>leader orders-0"]
        B2["Broker 2<br/>follower orders-0"]
        B3["Broker 3<br/>follower orders-0"]
    end
    subgraph Groups["Consumer groups"]
        G1["Group billing<br/>3 members"]
        G2["Group search-indexer<br/>6 members"]
    end
    TS[("Object storage<br/>tiered segments")]
    PA -->|"produce batches"| B1
    PB -->|"produce batches"| B1
    B2 -->|"fetch (replicate)"| B1
    B3 -->|"fetch (replicate)"| B1
    G1 -->|"fetch from offset"| B1
    G2 -->|"fetch from offset"| B2
    C1 -->|"metadata log"| B1
    C1 -->|"metadata log"| B2
    C1 -->|"metadata log"| B3
    B1 -->|"upload closed segments"| TS
```

**Write path.** The producer library partitions each record (`hash(key) mod partitions`, or a sticky
partitioner for keyless records), accumulates per-partition **batches**, compresses them, and sends one
Produce request per broker containing batches for all partitions that broker leads. The leader validates
the batch, assigns offsets, appends to the active segment (a write into the page cache, not an fsync), and
waits until all **in-sync replicas** have fetched it before acknowledging when `acks=all`.

**Read path.** A consumer asks the group coordinator which partitions it owns, fetches its committed
offsets, then issues long-poll Fetch requests. The broker reads from the page cache (or disk) and ships
bytes with `sendfile()` straight to the socket. Consumers may only read below the **high watermark**:
the boundary up to which all in-sync replicas have the data. Optionally (rack-aware fetching), a consumer reads from the
follower in its own zone to save cross-zone transfer cost.

```mermaid
sequenceDiagram
    autonumber
    participant P as Producer
    participant L as Leader (broker 1)
    participant F1 as Follower (broker 2)
    participant F2 as Follower (broker 3)
    P->>L: Produce batch, pid 42, seq 100-149, acks=all
    L->>L: check sequence, assign offsets 5000-5049, append to page cache
    F1->>L: Fetch from offset 5000 (long poll)
    F2->>L: Fetch from offset 5000 (long poll)
    L-->>F1: records 5000-5049
    L-->>F2: records 5000-5049
    F1->>L: Fetch from offset 5050 (acknowledges 5000-5049)
    F2->>L: Fetch from offset 5050
    L->>L: advance high watermark to 5050
    L-->>P: ack, base offset 5000
    Note over L,F2: Consumers can now read up to offset 5049
```

Notice that followers acknowledge by **asking for the next offset**: there is no separate ack message.
That is why replication latency is roughly one follower fetch round trip.

## 7. Deep dives

### 7.1 Why an append-only log is fast

Four mechanisms, each with a cost:

| Mechanism | Why it is fast | What it costs |
| --- | --- | --- |
| Sequential appends | HDDs do 100–200 MB/s sequentially vs ~100–200 random IOPS; SSDs also prefer large sequential writes | No in-place updates, no per-message delete |
| OS page cache instead of an application cache | No double buffering, survives broker process restarts, zero GC pressure for data | Durability relies on replication, not fsync (see 7.3) |
| Batching end to end | One request, one compression pass, one disk write and one network send per batch of hundreds of records | Adds up to `linger.ms` of latency at the producer |
| Zero-copy (`sendfile`) | Bytes go from page cache to NIC without being copied into user space | Lost with TLS when encryption happens in user space; message format must be identical on disk and on the wire |

The last point is a subtle one: brokers **do not decompress or re-encode** batches on the hot path. The
on-disk format equals the wire format, so a fetch is a file-range send. If you enable TLS, the broker
must read data into user space to encrypt it, and CPU usage rises noticeably; size for it.

### 7.2 Producers: batching, acks and idempotence

**Batching.** Two knobs: `batch.size` (bytes per partition batch) and `linger.ms` (how long to wait for
a batch to fill). At 1M messages/s spread over 200 partitions, each partition sees 5,000 msg/s, so a 5 ms
linger (the Kafka client default since 4.0; it was 0 before) collects ~25 messages (25 KB) per batch, which
is a reasonable compression and syscall amortization. Low-volume topics never fill batches; `linger.ms` bounds their added latency.

**Acks.**

| `acks` | Ack when | Loses data if | Latency |
| --- | --- | --- | --- |
| `0` | Sent on the socket | Anything fails | Lowest |
| `1` | Leader appended | Leader dies before followers copy | Low |
| `all` | All in-sync replicas appended | All ISR members fail together | +1 follower fetch RTT |

`acks=all` alone is not enough: if the ISR shrinks to just the leader, "all" means one. Pair it with
`min.insync.replicas=2` (with RF=3), so the leader rejects writes when fewer than 2 replicas are in sync.
That converts a silent durability loss into a visible availability loss, which is the right default for
data you cannot regenerate.

**Idempotent producer.** Retries after a timeout can duplicate a batch (the first attempt succeeded but
the ack was lost). The broker assigns each producer a **producer id (PID)** and an **epoch**; the
producer numbers batches per partition with a **sequence number**. The leader remembers the last few
sequence numbers per PID per partition (enough for up to 5 in-flight requests) and discards duplicates
or rejects gaps. This gives exactly-once *appends* per partition per producer session, and also preserves
ordering with multiple in-flight requests. It is on by default in Kafka clients since 3.0.

**Transactions** extend this across partitions: a **transaction coordinator** (a broker, with state in an
internal topic) runs a two-phase commit over the partitions a transaction touched, writing **commit or
abort markers** into each. Consumers with `isolation.level=read_committed` read only up to the **last stable
offset** (LSO), skipping aborted records. A stream processor that reads, processes, writes output and
commits input offsets inside one transaction gets exactly-once **within the log system**. The epoch fences
zombie instances: a restarted processor with the same `transactional.id` bumps the epoch, and the old
instance's writes are rejected.

### 7.3 Replication: leader, followers, ISR and the high watermark

Each partition has one leader and RF−1 followers placed in **different zones**. Followers pull from
the leader using Fetch. The leader tracks for each replica its **log end offset (LEO)**.

- **ISR (in-sync replicas):** replicas that have caught up to the leader's LEO within
  `replica.lag.time.max.ms` (30 s by default in recent versions). A replica that falls behind is removed;
  when it catches up it rejoins.
- **High watermark (HW):** one past the last offset replicated to every ISR member (the next offset
  to commit). Only offsets below HW are "committed" and visible to consumers. A record above HW may disappear if the leader fails.
- **Why not majority quorum?** A Raft-style majority with RF=3 tolerates 1 failure. ISR with RF=3 and
  `min.insync.replicas=2` also tolerates 1 failure for writes, but a partition can keep serving from a
  single in-sync replica if two die (with `min.insync.replicas=1`), and leader election chooses from the ISR
  rather than requiring a majority vote. The cost is that the controller must manage ISR membership
  centrally.

**Leader failure.** The controller detects the broker loss (missed heartbeats), picks a new leader from
the ISR, bumps the **leader epoch**, and publishes the change in the metadata log. Followers of the old
leader **truncate** their logs to the point where they agree with the new leader, using the leader epoch
history rather than the HW (the HW-based approach had edge cases that could lose or diverge data, fixed
by KIP-101).

**Unclean leader election.** If every ISR member is dead, you can wait (unavailable) or elect an
out-of-sync replica (available, but committed records are lost). Default: wait. Make this a per-topic
decision: a metrics topic may prefer availability; a payments topic never does.

**Why no fsync per write?** Durability comes from having the data in the memory of 3 machines in 3
zones, not from one disk. A correlated power loss across zones is the failure mode you accept; if you
cannot, set flush policies for that topic and pay the latency.

### 7.4 Controller and metadata via consensus

Somebody must decide partition leaders, track ISR changes, assign replicas and store topic configs.
Older Kafka used ZooKeeper for this, with one broker acting as controller and caching ZooKeeper's
state; it worked, but controller failover required reloading all metadata from ZooKeeper, which got
slow with hundreds of thousands of partitions, and operators ran two distributed systems instead of one.

The modern design (**KRaft**, KIP-500; ZooKeeper support was removed in Kafka 4.0) stores metadata as an
**event log replicated with a Raft-based protocol** among 3 or 5 controller nodes:

- The active controller is the Raft leader. It appends metadata records (`PartitionChangeRecord`,
  `TopicRecord`, …) to the metadata log.
- Brokers **fetch the metadata log** like followers and apply it to an in-memory image, so every broker
  has an up-to-date copy and controller failover is instant (the standby already has the log).
- Brokers send heartbeats to the controller; a broker that stops heartbeating is fenced and its
  partitions move.

This is the same pattern you see in [consensus](../distributed/consensus.md) and
[ZooKeeper/Chubby](../papers/chubby-zookeeper.md): use a small strongly consistent quorum for
**metadata**, and a cheaper, faster replication scheme for the **data plane**. Do not run consensus on
every message.

### 7.5 Consumer groups and offsets

A consumer group is a set of consumers sharing a `group.id`. Each partition is assigned to exactly one
member, so a group behaves like a work queue and different groups behave like pub/sub.

```mermaid
sequenceDiagram
    autonumber
    participant M1 as Consumer 1
    participant M2 as Consumer 2 (new)
    participant GC as Group coordinator
    participant B as Partition leaders
    M2->>GC: JoinGroup(billing)
    GC-->>M1: rebalance in progress (via heartbeat)
    M1->>GC: JoinGroup with owned partitions 0-5
    GC-->>M1: you are leader, members M1 M2
    M1->>GC: SyncGroup with plan M1 gets 0-2, M2 gets 3-5
    M2->>GC: SyncGroup (follower, no plan)
    GC-->>M2: assignment 3-5
    M2->>GC: OffsetFetch for 3-5
    GC-->>M2: committed offsets 9120, 4410, 7781
    loop poll loop
        M2->>B: Fetch partitions 3-5 from committed offsets
        B-->>M2: records
        M2->>M2: process
        M2->>GC: OffsetCommit
    end
```

**Offset storage.** Offsets are written as records to the compacted `__consumer_offsets` topic, whose
partition is chosen by hashing the group id; the leader of that partition is the group's
**coordinator**. Compaction keeps only the latest offset per key, so the topic stays small.

**Rebalancing** is the operational pain point. The original "eager" protocol made all members revoke
all partitions on every membership change (a stop-the-world pause). **Cooperative incremental
rebalancing** moves only the partitions that need to move. The broker-driven protocol (KIP-848,
generally available since Kafka 4.0; consumers opt in with `group.protocol=consumer`) moves assignment logic to
the coordinator and avoids the global synchronization barrier. Use **static
membership** (`group.instance.id`) so rolling restarts do not trigger rebalances.

**Share groups: queue semantics on the same log.** In a consumer group, one slow record blocks its whole
partition, and members beyond the partition count sit idle. Kafka's **share groups** (KIP-932,
[production-ready since 4.2](https://kafka.apache.org/blog/2026/02/17/apache-kafka-4.2.0-release-announcement/), February 2026)
let many consumers read the same partition: the broker locks individual records for a member, tracks
per-record acknowledgments and delivery counts, and redelivers on timeout. Kafka
[4.4](https://kafka.apache.org/blog/2026/10/22/apache-kafka-4.4.0-release-announcement/) (October 2026) added
broker-side dead-letter topics. The cost is more broker state per record and **no per-key ordering**, so use
them for independent tasks (send an email, resize an image) and keep consumer groups for ordered streams.

**Commit semantics** decide delivery guarantees:

| Pattern | Guarantee | Failure behavior |
| --- | --- | --- |
| Commit before processing | At-most-once | Crash after commit loses records |
| Process, then commit | At-least-once | Crash before commit reprocesses records; make processing idempotent |
| Transactional read-process-write | Exactly-once within the log system | Output and offsets commit atomically |
| Process into external DB storing offset in the same DB transaction | Exactly-once effect in that DB | On restart, seek to the offset stored in the DB |

**Lag** (log end offset − committed offset) is the single most important consumer SLI. Alert on lag
*time* (how old is the oldest unconsumed record) rather than lag count, because counts mean different
things on different topics.

### 7.6 Retention, compaction and tiered storage

**Delete retention** removes segments older than `retention.ms` or beyond `retention.bytes`. Cheap and
predictable.

**Log compaction** keeps at least the latest record for each key. A background cleaner thread rewrites
old segments, dropping records superseded by a later one with the same key. A record with a null value
(a **tombstone**) deletes the key after a grace period (`delete.retention.ms`, default one day) so
consumers that are catching up still see the deletion. Use it for changelogs and state: "current address
per user", a table's change stream, consumer offsets themselves. Cost: cleaner I/O and the rule that
ordering guarantees only hold for the latest value per key.

**Tiered storage** (KIP-405) uploads closed segments to object storage and serves old reads from there.
From section 3: local disks shrink from ~2.5 PB to ~0.2 PB, and the remote tier stores ~700 TB
(one logical copy; the object store provides its own durability). Benefits: brokers become
lighter (faster to replace and rebalance, since moving a partition copies hours of data instead of days),
and retention becomes a cost decision instead of a hardware decision. Cost: cold reads have
object-store latency (tens of ms per request), and you depend on a second system's availability for
historical reads. See [object storage](../building-blocks/object-storage.md) and
[object store design](object-store.md).

## 8. Scaling and evolution

| Stage | Load | Shape | What breaks first |
| --- | --- | --- | --- |
| v1 | 10 MB/s, a few topics | 3 brokers, RF=3, one zone | A single hot partition; disk fills because nobody set retention |
| v2 | 100 MB/s, dozens of teams | 6–12 brokers across 3 zones, quotas per client, rack-aware placement, monitoring of lag and under-replicated partitions | Partition count growth, rebalance storms, noisy neighbors |
| v3 | 1–2 GB/s | KRaft controllers, tiered storage, follower fetching for cross-zone cost, automated partition rebalancing (e.g., Cruise Control) | Cross-zone network bills; metadata size; upgrades |
| v4 | Many regions | One cluster per region (never stretch a cluster across distant regions), asynchronous mirroring between them, global topic catalog | Offset translation on failover, duplicate handling across regions |

Two rules of thumb: **scale partitions ahead of consumers** (adding partitions later changes
`hash(key) mod N` and breaks per-key ordering for in-flight keys), and **split clusters by blast radius**
rather than growing one cluster forever. Several 20-broker clusters are easier to upgrade and reason about
than one 200-broker cluster.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
| --- | --- | --- | --- |
| Broker crash | Its leader partitions unavailable for seconds | Controller heartbeat timeout; under-replicated partitions metric | Fast leader election from ISR; RF=3 across zones; preferred leader rebalancing after recovery |
| Zone outage | One third of replicas gone | Zone health, URP spike | Rack-aware replica placement guarantees other zones hold ISR members; `min.insync.replicas=2` keeps writes going |
| Slow follower (bad disk) | ISR shrinks; with `min.insync=2` and another failure, writes stop | ISR shrink rate, replica lag | Replace disk; throttle replication on recovery so catch-up does not starve clients |
| All ISR lost | Partition offline | Offline partitions metric | Wait for an ISR member; unclean election only for topics that allow loss |
| Controller quorum loses majority | No leader changes, no topic changes (data plane continues for existing leaders) | Controller metrics | 3 or 5 controllers across zones; dedicated nodes |
| Hot partition | One broker saturates while others idle | Per-partition bytes-in skew | Better keys (add salt for hot keys at the cost of per-key ordering), more partitions, split the topic |
| Lagging consumer reading old data | Evicts page cache, raises disk I/O and latency for tail readers | Disk read throughput, lag | Tiered storage, fetch quotas, separate cluster for replay-heavy consumers |
| Rebalance storm | Consumption pauses repeatedly | Rebalance rate, group state | Cooperative or broker-driven protocol, static membership, tune session and poll timeouts |
| Poison message | Consumer crashes in a loop at the same offset | Lag stuck on one partition | Dead-letter topic after N attempts; skip with an audit record |
| Disk full | Broker cannot append, goes offline | Disk usage alarms | Size-based retention as a backstop, quotas, capacity alarms at 70% |
| Producer retries without idempotence | Duplicates | Duplicate rate at consumers | Enable idempotent producer; consumers dedupe by business key anyway |

## 10. Trade-offs and alternatives

| Choice | Log (Kafka-style) | Broker-managed queue (RabbitMQ, SQS) | Separated storage (Pulsar + BookKeeper) |
| --- | --- | --- | --- |
| Consumer state | Offset per partition per group, held by consumer side | Per-message acks, held by broker | Cursor per subscription |
| Replay | Yes, any offset within retention | No (once acked, gone) | Yes |
| Ordering | Per partition | Per queue, weakened by competing consumers and redelivery | Per partition |
| Per-message features (delay, priority, TTL) | Weak (share groups add per-record acks and dead-lettering, not delay or priority) | Strong | Moderate |
| Scaling consumers | Up to partition count; beyond it with share groups, without ordering | Unlimited competing consumers | Shared subscriptions allow more |
| Broker statefulness | Brokers own data on local disk | Brokers own queues | Brokers stateless, storage nodes separate |
| Best for | Event streaming, CDC, logs, high fan-out | Task queues, RPC-style work distribution | Multi-tenant platforms needing elastic brokers |

Other axes: **managed (Kinesis, Confluent Cloud, MSK) vs self-run** is usually decided by team size, not
technology; **object-storage-native designs** (brokers write directly to object storage, accepting higher
latency for much lower cross-zone replication cost) are an increasingly common choice for
latency-tolerant, high-volume pipelines. Several Kafka-compatible products ship this today; in Apache Kafka
itself, "diskless topics" ([KIP-1150](https://aiven.io/blog/kip-1150-accepted-and-the-road-ahead)) were accepted
in principle in March 2026 but are not in a release as of 4.4. See [queues, pub/sub and logs](../building-blocks/messaging.md).

!!! tip "Principal's lens"
    - **The log is an organizational interface.** Once 50 teams consume a topic, its schema is a public API.
      Enforce a schema registry with compatibility rules, and treat breaking changes like API version bumps.
    - **Cost follows the cross-zone network**, not the brokers. Replication and consumer traffic across
      zones can dominate the bill; follower fetching and zone-aware producers are cost features.
    - **Partition count is a one-way door for keyed topics.** Over-provision partitions up front
      (within metadata limits), because repartitioning later breaks ordering guarantees for consumers.
    - **Exactly-once ends at the system boundary.** Transactions protect Kafka-to-Kafka pipelines; any
      external side effect needs idempotency keys at the sink. Say this before the interviewer does.
    - **Isolation beats sharing at scale.** Quotas help, but critical flows (payments, security events)
      deserve their own cluster so a runaway analytics consumer cannot hurt them.

## 11. Interview follow-ups

??? question "How do you guarantee ordering for all events of a single order?"
    Use the order id as the message key so all its events hash to the same partition, keep
    `max.in.flight` ≤ 5 with the idempotent producer (sequence numbers preserve order across retries),
    and have a single consumer per partition. Ordering is per partition only; you never get global order
    without a single partition, which caps throughput at one broker's capacity.

??? question "A producer gets a timeout. Was the message written? What happens on retry?"
    It may or may not have been written. With idempotence enabled, the retry carries the same PID and
    sequence number; the leader recognizes a duplicate and returns success without appending again.
    Without idempotence, the retry may append a duplicate, so consumers must dedupe by a business key.

??? question "Why does Kafka not fsync every message, and is that safe?"
    Fsync per message would cap throughput at the disk's sync rate. Durability comes from replication
    to multiple zones before acknowledging (`acks=all`, `min.insync.replicas=2`). The residual risk is a
    simultaneous power loss across zones before the OS flushes pages; you accept that or pay for
    per-topic flush policies.

??? question "What is the high watermark and why can't consumers read past it?"
    It is the boundary of the committed log: every offset below it has been replicated to all in-sync
    replicas (the HW itself is the next offset to commit). Records at or above it exist only on some
    replicas and may be truncated if the leader fails and a follower without them becomes leader. If
    consumers read them, they could see records that later vanish, which breaks the log's immutability
    promise.

??? question "Consumers of one group are falling behind. What are your options?"
    First find out why: per-partition lag (a hot partition or a poison message) or uniform lag (not
    enough processing capacity). Add consumers up to the partition count; beyond that, add partitions
    (accepting key remapping), switch to a share group if order does not matter, or parallelize inside a consumer with per-key ordering preserved (e.g.,
    hashing keys to worker threads). Check that processing is not blocked on a slow downstream
    dependency; scaling consumers then just moves the bottleneck.

??? question "How would you replicate topics to another region for disaster recovery?"
    Run independent clusters per region and mirror asynchronously (MirrorMaker 2 or a managed equivalent).
    Offsets differ between clusters, so you need offset translation (checkpoints) for consumers to fail
    over, and you will reprocess some records (RPO > 0), so consumers must be idempotent. Never stretch one
    cluster across distant regions: replication on the write path would add cross-region RTT to every ack.

??? question "How many partitions would you give a new topic?"
    Max of (peak throughput / per-partition throughput) and (target consumer parallelism), rounded up
    with growth headroom, e.g., 2–3 years of growth, because increasing the count later breaks key
    ordering. Avoid thousands of partitions per topic without reason: each one costs file handles,
    memory, metadata and recovery time.

## References

- Kreps, Narkhede, Rao — [Kafka: a Distributed Messaging System for Log Processing (NetDB 2011)](https://notes.stephenholiday.com/Kafka.pdf)
- Jay Kreps — [The Log: What every software engineer should know about real-time data's unifying abstraction](https://web.archive.org/web/2023/https://engineering.linkedin.com/distributed-systems/log-what-every-software-engineer-should-know-about-real-time-datas-unifying)
- Apache Kafka documentation — [Design section](https://kafka.apache.org/documentation/#design)
- [KIP-500: Replace ZooKeeper with a self-managed metadata quorum](https://cwiki.apache.org/confluence/display/KAFKA/KIP-500%3A+Replace+ZooKeeper+with+a+Self-Managed+Metadata+Quorum)
- [KIP-98: Exactly once delivery and transactional messaging](https://cwiki.apache.org/confluence/display/KAFKA/KIP-98+-+Exactly+Once+Delivery+and+Transactional+Messaging)
- [KIP-101: Use leader epoch rather than high watermark for truncation](https://cwiki.apache.org/confluence/display/KAFKA/KIP-101+-+Alter+Replication+Protocol+to+use+Leader+Epoch+rather+than+High+Watermark+for+Truncation)
- [KIP-405: Kafka tiered storage](https://cwiki.apache.org/confluence/display/KAFKA/KIP-405%3A+Kafka+Tiered+Storage)
- [KIP-848: The next generation of the consumer rebalance protocol](https://cwiki.apache.org/confluence/display/KAFKA/KIP-848%3A+The+Next+Generation+of+the+Consumer+Rebalance+Protocol)
- [KIP-932: Queues for Kafka (share groups)](https://cwiki.apache.org/confluence/display/KAFKA/KIP-932%3A+Queues+for+Kafka)
- LinkedIn Engineering — [Benchmarking Apache Kafka: 2 million writes per second (on three cheap machines)](https://engineering.linkedin.com/kafka/benchmarking-apache-kafka-2-million-writes-second-three-cheap-machines)

**Related pages on this site:** [Queues, pub/sub and logs](../building-blocks/messaging.md) ·
[Kafka paper notes](../papers/kafka.md) · [Replication](../building-blocks/replication.md) ·
[Partitioning](../building-blocks/partitioning.md) · [Consensus](../distributed/consensus.md) ·
[Event-driven architecture](../patterns/event-driven.md) · [Data pipelines](../patterns/data-pipelines.md) ·
[Raft lab](../labs/raft.md) · [Queueing lab](../labs/queueing.md) · [Payment system](payment-system.md)
