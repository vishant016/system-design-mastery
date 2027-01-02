# One-Page Cheat Sheet

!!! abstract "In one minute"
    Everything you should be able to recall without looking, compressed onto one page: estimation
    constants, latency and availability numbers, the interview framework, a building-block
    selector, consistency models, a database matrix, caching, messaging and resilience patterns,
    the top 20 trade-offs, and common capacity numbers. Print it (browser print works well), read
    it before every mock, and try to redraw it from memory every few weeks. All numbers are
    order-of-magnitude rules of thumb consistent with the rest of the site; measure before you bet
    a production design on them.

## Estimation constants

| Quantity | Use this | Notes |
|---|---|---|
| 1 day | 86,400 s ≈ **10⁵ s** | Rounding up by ~15% is fine for estimates |
| 1 month | ≈ **2.5 × 10⁶ s** | |
| 1 year | ≈ **3 × 10⁷ s** | |
| 1M requests/day | ≈ **12 RPS** average | 100M/day ≈ 1,200 RPS; 1B/day ≈ 12K RPS |
| Peak | **2–3× average** | Unless the domain says otherwise (flash sales, live events: 10×+) |
| Read:write ratio | Ask; social and content apps often 10:1 to 100:1 | Drives cache and replica decisions |
| Replication factor | **3** | Multiply raw storage by 3 (or ~1.5 with erasure coding) |
| KB, MB, GB, TB, PB | 10³, 10⁶, 10⁹, 10¹², 10¹⁵ bytes | Close enough to powers of two for estimates |
| 2¹⁰, 2²⁰, 2³⁰, 2⁴⁰ | ≈ 1 thousand, 1 million, 1 billion, 1 trillion | 2³² ≈ 4.3 billion; 2⁶⁴ ≈ 1.8 × 10¹⁹ |

**Formulas.** QPS ≈ daily requests ÷ 10⁵ (dividing by the exact 86,400 gives the ~12 RPS per
million/day above; either is fine as long as you are consistent). Storage/year = writes/day × object size × 365 ×
replication. Bandwidth = QPS × payload size. Cache size ≈ 20% of the data read per day (the
80/20 rule). Servers = peak QPS ÷ per-server QPS × headroom (1.5–2×). Little's law:
\( L = \lambda W \), so concurrency = RPS × latency in seconds. See
[Estimation](../foundations/estimation.md) and the [Estimation lab](../labs/estimation-calculator.md).

## Latency numbers (short version)

| Operation | Rough latency |
|---|---|
| L1 cache reference | ~1 ns |
| Main memory reference | **~100 ns** |
| Compress 1 KB with a fast codec | ~1–3 µs |
| SSD random read | **~20–100 µs** |
| Read 1 MB sequentially from NVMe SSD | ~0.15–0.3 ms |
| Round trip within one datacenter | **~0.5 ms** |
| Round trip between availability zones in a region | ~0.5–2 ms |
| Disk (HDD) seek | **~2–10 ms** |
| Read 1 MB sequentially from HDD | ~5–10 ms |
| Round trip within a continent | ~20–80 ms |
| Cross-continent round trip | **~70–150 ms** |
| New TLS connection across an ocean | 2–3 round trips ≈ 150–450 ms |

Rules: memory is ~200–1,000× faster than SSD random reads, which are roughly 100× faster than HDD seeks.
Network inside a datacenter is cheap; across oceans it is the dominant cost. Avoid sequential
cross-region calls on the request path. See [Latency Numbers](../foundations/latency-numbers.md).

## Availability table

| Availability | Downtime per year | Per month (30 days) | Per day |
|---|---|---|---|
| 99% ("two nines") | ~3.65 days | ~7.2 hours | ~14.4 min |
| 99.9% | ~8.8 hours | ~43 min | ~1.4 min |
| 99.95% | ~4.4 hours | ~22 min | ~43 s |
| 99.99% | ~53 min | ~4.3 min | ~8.6 s |
| 99.999% | ~5.3 min | ~26 s | ~0.9 s |

**Composition.** Dependencies in series multiply: three 99.9% services in a chain give about
99.7%. Redundant copies in parallel: \( 1 - (1-a)^n \), so two independent 99% replicas give
99.99%, but only if failures are truly independent. Availability ≈ MTBF / (MTBF + MTTR).
See [Availability and SLOs](../foundations/availability-slos.md) and the
[Availability lab](../labs/availability.md).

## The framework (45-minute interview)

| Step | Minutes | Output |
|---|---|---|
| 1. Clarify requirements | 5 | Functional scope, users, scale, consistency and latency needs, out of scope |
| 2. Estimate | 3–5 | Peak QPS, read:write, storage over time, bandwidth, memory for hot set |
| 3. API | 3 | Core endpoints with request and response sketches, idempotency for writes |
| 4. Data model | 5 | Entities, keys, access patterns, store choice with a reason |
| 5. High-level design | 8–10 | Diagram; walk the write path and the read path end to end |
| 6. Deep dives | 10–15 | The 2–3 hardest problems; at least two options each, a decision and its cost |
| 7. Failures, scaling, wrap-up | 5 | What breaks at 10×, failure modes, monitoring, what you would do next |

See [The Design Framework](../start/framework.md) and [The 45-Minute Playbook](../interview/playbook.md).

## Building-block selector: need X, reach for Y

| Need | Reach for | Watch out for |
|---|---|---|
| Spread stateless traffic across servers | [L4 or L7 load balancer](../building-blocks/load-balancing.md) | LB itself must be redundant; health-check design |
| Serve static or cacheable content globally | [CDN](../building-blocks/cdn.md) | Invalidation latency, cache-key design, origin protection |
| Cut read latency and database load | [Cache](../building-blocks/caching.md) (cache-aside) | Invalidation, stampedes, cold starts |
| Transactions, joins, flexible queries | [Relational database](../building-blocks/databases-relational.md) | Write scaling beyond one primary |
| Massive writes with simple key access | [Wide-column or key-value store](../building-blocks/databases-nosql.md) | Query patterns must be designed up front |
| Scale reads | [Read replicas](../building-blocks/replication.md) | Replication lag, read-your-writes |
| Scale writes or storage | [Partitioning](../building-blocks/partitioning.md) | Hot keys, cross-partition queries, rebalancing |
| Decouple producer from consumer, absorb spikes | [Queue](../building-blocks/messaging.md) | Unbounded backlog, poison messages |
| Many consumers of the same events, replay | [Partitioned log (Kafka-like)](../building-blocks/messaging.md) | Ordering only per partition, retention sizing |
| Text search, relevance ranking | [Inverted index](../building-blocks/search.md) | Indexing lag, reindexing cost |
| Store large files, images, video | [Object storage](../building-blocks/object-storage.md) + CDN | Not a filesystem; use presigned URLs for uploads |
| Protect capacity, enforce fairness | [Rate limiter](../building-blocks/rate-limiting.md) | Distributed counter accuracy vs latency |
| Unique, sortable IDs without coordination | [Snowflake-style IDs](../building-blocks/id-generation.md) | Clock skew, machine-ID assignment |
| Membership test, distinct counts, top-K in little memory | [Bloom filter, HyperLogLog, count-min sketch](../building-blocks/probabilistic.md) | Approximation error must be acceptable |
| Leader election, locks, config | [Consensus service (ZooKeeper, etcd)](../distributed/consensus.md) | Low write throughput; use fencing tokens |
| Atomic change across services | [Saga + outbox](../distributed/distributed-transactions.md) | Compensations must be designed per step |
| Real-time push to clients | WebSockets or SSE ([Networking](../foundations/networking.md)) | Stateful connections, reconnect storms |
| Proximity search | Geohash, quadtree or S2 cells ([Proximity Service](../case-studies/proximity-service.md)) | Cell-boundary neighbors, density skew |
| Cross-cutting auth, routing, limits at the edge | [API gateway](../building-blocks/gateway-discovery.md) | Becomes a shared bottleneck and SPOF |
| Serve a large language model | [Inference platform](../case-studies/llm-serving.md): continuous batching, prefix caching, token quotas | KV-cache memory caps concurrency; slow cold starts |
| Answer questions over private documents | [RAG](../case-studies/rag-platform.md): hybrid retrieval plus reranking | Permission filtering, evaluation, prompt injection |
| Search by meaning or similarity | [Vector index](../case-studies/vector-database.md) (HNSW, IVF-PQ) | Recall drift, selective filters, memory cost |
| Large-scale analytics | Columnar warehouse or data lake ([Data Pipelines](../patterns/data-pipelines.md)) | Freshness vs cost; data governance |

## Consistency models in one line each

| Model | One line |
|---|---|
| Linearizable | Every operation appears to happen at one instant between call and return; everyone sees the latest write. |
| Sequential | One global order that respects each client's own order, but not real time. |
| Causal | Causally related operations are seen in order by all; concurrent ones may differ. Can stay available during a network partition. |
| Read-your-writes | You always see your own updates. |
| Monotonic reads | You never see time go backwards. |
| Consistent prefix | You never see an answer before its question. |
| Bounded staleness | Reads lag by at most T seconds or K versions. |
| Eventual | If writes stop, replicas converge eventually; no promise about meanwhile. |
| Serializable (transactions) | Concurrent transactions behave as if run one at a time. |
| Snapshot isolation | Each transaction reads a consistent snapshot; allows write skew. |
| Strict serializable | Serializable and respects real-time order (Spanner-style external consistency). |

See [Consistency Models](../distributed/consistency-models.md) and [CAP & PACELC](../distributed/cap-pacelc.md).

## Database choice matrix

| Type | Examples | Strengths | Weaknesses | Typical use |
|---|---|---|---|---|
| Relational (single primary) | PostgreSQL, MySQL | ACID, joins, mature tooling, flexible queries | Write scaling past one primary needs sharding | Orders, users, payments, anything relational |
| Distributed SQL | Spanner, CockroachDB | SQL and transactions with horizontal scale | Higher write latency (consensus), cost, complexity | Global ledgers, multi-region strong consistency |
| Key-value | DynamoDB, Redis/Valkey | Predictable low latency, simple scaling | Access by key only, limited queries | Sessions, carts, caching, feature data |
| Wide-column | Cassandra, Bigtable, HBase | Very high write throughput, time-ordered rows | Query-driven modeling, limited transactions | Messages, time series, activity logs |
| Document | MongoDB | Flexible schema, nested data | Cross-document transactions and joins are weaker or costlier | Catalogs, content, user profiles |
| Search engine | Elasticsearch, OpenSearch | Full-text relevance, faceting | Not a source of truth; indexing lag | Search, log analytics |
| Time-series | Prometheus, InfluxDB | Compression, range queries, downsampling | Cardinality limits | Metrics, monitoring |
| Graph | Neo4j, TAO-like stores | Multi-hop traversals | Hard to partition | Social graphs, fraud rings |
| Object store | S3, GCS | Cheap, durable, huge scale | High per-request latency, no in-place update | Media, backups, data lakes |
| Columnar warehouse | BigQuery, Snowflake, ClickHouse | Fast scans and aggregations | Poor for point updates | Analytics, reporting |

See [Relational Databases](../building-blocks/databases-relational.md) and [NoSQL Databases](../building-blocks/databases-nosql.md).

## Caching patterns

| Pattern | How it works | Use when | Risk |
|---|---|---|---|
| Cache-aside | App reads cache, on miss loads DB and fills cache; writes go to DB and delete the cache key | Default choice | Stale data from races; stampedes |
| Read-through | Cache loads from DB itself on miss | You want the cache library to own loading | Same as cache-aside |
| Write-through | Write cache and DB synchronously | Reads must be fresh after writes | Higher write latency; caches unread data |
| Write-back | Write cache now, flush to DB later | Write-heavy, loss-tolerant counters | Data loss if cache dies |
| Write-around | Write DB only; cache fills on read | Data rarely read soon after write | First read is always a miss |
| Refresh-ahead | Refresh hot keys before they expire | Predictably hot keys | Wasted refreshes |

Eviction: LRU (default), LFU (scan-resistant), TTL (bounded staleness). Stampede defenses:
request coalescing, a lock per key, jittered TTLs, stale-while-revalidate. A drop in hit ratio
from 99% to 98% doubles database load. See [Caching](../building-blocks/caching.md) and the
[Cache Eviction lab](../labs/cache-eviction.md).

## Messaging semantics

| Concept | One line |
|---|---|
| At-most-once | Never retried; may lose messages. Fine for telemetry. |
| At-least-once | Retried until acknowledged; duplicates possible. The practical default. |
| Exactly-once (effect) | At-least-once delivery plus idempotent consumers or transactional writes. |
| Queue | Each message to one consumer; deleted on ack. Work distribution. |
| Pub/sub | Each subscriber gets a copy. Fan-out notifications. |
| Partitioned log | Durable, replayable, ordered per partition; consumers track offsets. |
| Ordering | Only within a partition or key; choose the partition key to match the ordering you need. |
| Dead letter queue | Park messages that fail repeatedly so they do not block the rest. |
| Outbox | Write the event in the same DB transaction as the state change; relay later. |
| Backpressure | Bounded queues and consumer lag alerts; never infinite buffers. |

See [Queues, Pub/Sub & Logs](../building-blocks/messaging.md) and [Event-Driven Architecture](../patterns/event-driven.md).

## Resilience patterns

| Pattern | What it prevents | Key setting |
|---|---|---|
| Timeout | Threads stuck forever on slow dependencies | Slightly above dependency p99, within caller's deadline |
| Retry with exponential backoff and jitter | Transient failures becoming errors | Cap attempts (2–3) and use a retry budget (~10%) |
| Circuit breaker | Hammering a failing dependency | Error-rate threshold, open duration, half-open probes |
| Bulkhead | One dependency exhausting shared pools | Separate pools per dependency or tenant |
| Load shedding | Overload collapse | Reject early by priority when queue or latency is high |
| Rate limiting | Abusive or runaway clients | Per key, per tier |
| Hedged requests | Tail latency | Send a duplicate after ~p95 |
| Graceful degradation | Total failure when an optional dependency fails | Defined fallback per feature |
| Idempotency keys | Duplicate side effects from retries | Store results by key for the retry window |
| Cells and shuffle sharding | Large blast radius | Cell size, customers per cell |
| Static stability | Data plane failing when control plane fails | Data plane runs on last known good config |

See [Resilience Patterns](../patterns/resilience.md) and [Multi-Region & Cells](../patterns/multi-region-cells.md).

## Top 20 trade-offs in one line each

1. **Consistency vs availability** during a network partition: refuse requests or serve possibly stale data.
2. **Latency vs consistency** in normal operation: synchronous replication is safe but adds round trips.
3. **SQL vs NoSQL**: query flexibility and transactions vs horizontal write scale and predictable access.
4. **Normalize vs denormalize**: write simplicity and integrity vs read speed.
5. **Fan-out on write vs on read**: fast reads with write amplification vs cheap writes with slow reads; hybrid for celebrities.
6. **Push vs pull**: freshness and server cost vs client control and simplicity.
7. **Cache vs no cache**: lower latency and load vs staleness and another failure mode.
8. **Sync vs async processing**: simple and immediate vs resilient and decoupled but eventually consistent.
9. **Queue vs log**: per-message work distribution vs replayable, ordered streams for many consumers.
10. **Strong vs eventual consistency per feature**: pay for coordination only where users would notice.
11. **Monolith vs microservices**: simplicity and in-process calls vs independent deploys and team scaling.
12. **Batch vs streaming**: throughput, simplicity and exactness vs freshness.
13. **Hash vs range partitioning**: even load vs efficient range scans.
14. **Leader-follower vs leaderless vs multi-leader**: simplicity vs write availability vs local writes with conflicts.
15. **Exactly-once vs at-least-once**: correctness by construction vs simplicity plus idempotent consumers.
16. **Precompute vs compute on demand**: storage and staleness vs latency.
17. **Build vs buy (managed service)**: control and cost at scale vs speed and operational burden.
18. **Vertical vs horizontal scaling**: simplicity vs no ceiling and fault isolation.
19. **Accuracy vs memory**: exact counts vs probabilistic structures with known error.
20. **Over-provision vs autoscale**: cost vs risk of being too slow to react to spikes.

See the [Trade-off Cheat Sheet](../interview/tradeoffs-cheatsheet.md) for phrasing and examples.

## Common capacity numbers

| Thing | Rough capacity |
|---|---|
| Single modern server, cached key-value workload | ~10K–100K simple RPS |
| Single well-indexed relational primary | ~5K–20K writes/s; tens of thousands of simple reads/s |
| In-memory key-value node (Redis-like) | ~100K+ simple ops/s per node |
| Stateless API server doing real work | ~1K–10K RPS, depending on work per request |
| Concurrent mostly-idle WebSocket connections per server | ~100K–1M with tuning; memory per connection is the limit |
| Datacenter network interface | 10–100 Gbit/s (≈ 1.25–12.5 GB/s) |
| NVMe SSD | ~3–14 GB/s sequential; ~500K+ random read IOPS at high queue depth |
| HDD | ~100–250 MB/s sequential; ~100–200 random IOPS |
| Server memory | Typically 64 GB–1 TB |
| Kafka-style broker | Tens to hundreds of MB/s of produce; throughput scales with partitions and brokers |
| Object storage price | Roughly $0.02/GB-month for standard tier; internet egress is often several times that per GB transferred |

**Typical object sizes.** Short text post with metadata ~200 B–1 KB. User profile row ~1–5 KB.
Feed-sized compressed photo ~100–500 KB (a phone original is several MB). 1080p video at ~5 Mbit/s ≈ 40 MB per minute. A log line
~200 B–1 KB. A metric sample is 16 bytes raw and ~1–2 bytes compressed.

**LLM serving.** End-to-end latency ≈ time to first token + output tokens × inter-token latency. Weights at
16-bit = parameters × 2 bytes (70B ≈ 140 GB). KV cache ≈ 0.33 MB per token for a 70B-class model, so a 4K-token
sequence holds ~1.3 GB. Cost = input tokens × input price + output tokens × output price, with output priced
several times higher and cached input discounted. See [LLM Inference Platform](../case-studies/llm-serving.md).

**Quick sanity checks.** 1 billion rows × 1 KB = 1 TB. 10K writes/s × 1 KB × 10⁵ s/day = 1 TB/day.
100K RPS × 10 KB response = 1 GB/s egress = 8 Gbit/s. A cache for 100M users × 1 KB = 100 GB:
a few cache nodes. See [Capacity, Performance & Cost](../operations/capacity-cost.md).

!!! tip "Principal's lens"
    The numbers on this page are for speed, not authority. In a real design review, replace each
    one with a measured value as soon as you can: benchmark your actual query, read your actual
    cloud bill, measure your actual hit ratio. The skill is knowing which number your design is
    most sensitive to and measuring that one first.
