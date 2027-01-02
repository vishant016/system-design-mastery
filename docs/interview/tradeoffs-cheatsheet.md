# Trade-off Cheat Sheet

!!! abstract "In one minute"
    Every system design decision is a trade-off, and interviewers listen for whether you can argue
    both sides. This page covers 40 decisions that come up repeatedly. For each: the options, when
    to choose each, and a "magic phrase" — a one-sentence statement of the underlying mechanism
    that tells an interviewer you understand *why*, not just *what*. Do not recite the phrases;
    understand them well enough to say them in your own words, then follow the link to the page
    that teaches the mechanism.

## How to use a trade-off in an interview

A good trade-off statement has four parts. Practice until it is automatic:

1. **The decision:** "For the timeline store, I'm choosing a wide-column store over Postgres."
2. **The driving requirement:** "because writes are 50K per second and the access pattern is always
   'latest N items for user X'."
3. **The cost:** "We give up multi-row transactions and ad-hoc queries."
4. **Why the cost is acceptable, or when you'd switch:** "Timelines don't need transactions, and if
   product wants ad-hoc analysis we feed a warehouse from the change stream."

A decision stated without part 3 is the most common way strong candidates lose trade-off signal.
See [Common Mistakes](common-mistakes.md).

!!! tip "The meta-trade-off"
    Almost every entry below is a variation on a handful of underlying tensions: **latency vs
    consistency**, **read cost vs write cost**, **simplicity vs flexibility**, **coordination vs
    independence**, and **cost vs headroom**. When you meet an unfamiliar decision, ask which of
    those it is.

## Quick index

| # | Trade-off | Underlying tension |
|---|---|---|
| 1 | [SQL vs NoSQL](#1-sql-vs-nosql) | Flexibility vs scale-out |
| 2 | [Consistency vs availability](#2-consistency-vs-availability-under-network-partition) | Correctness vs uptime |
| 3 | [Latency vs consistency](#3-latency-vs-consistency-normal-operation) | Speed vs correctness |
| 4 | [Strong vs eventual consistency](#4-strong-vs-eventual-consistency) | Correctness vs cost |
| 5 | [Normalization vs denormalization](#5-normalization-vs-denormalization) | Write cost vs read cost |
| 6 | [Vertical vs horizontal scaling](#6-vertical-vs-horizontal-scaling) | Simplicity vs headroom |
| 7 | [Push vs pull](#7-push-vs-pull) | Freshness vs control |
| 8 | [Fan-out on write vs read](#8-fan-out-on-write-vs-fan-out-on-read) | Write cost vs read cost |
| 9 | [Sync vs async](#9-synchronous-vs-asynchronous-communication) | Simplicity vs decoupling |
| 10 | [Polling vs WebSockets vs SSE](#10-polling-vs-long-polling-vs-websockets-vs-sse) | Simplicity vs real-time |
| 11 | [Cache write policies](#11-cache-aside-vs-write-through-vs-write-back) | Freshness vs latency |
| 12 | [LSM tree vs B-tree](#12-lsm-tree-vs-b-tree) | Write cost vs read cost |
| 13 | [Batch vs stream](#13-batch-vs-stream-processing) | Simplicity vs freshness |
| 14 | [Monolith vs microservices](#14-monolith-vs-microservices) | Simplicity vs independence |
| 15 | [REST vs gRPC vs GraphQL](#15-rest-vs-grpc-vs-graphql) | Reach vs efficiency |
| 16 | [UUID vs sequence vs Snowflake](#16-uuid-vs-database-sequence-vs-snowflake-style-ids) | Coordination vs ordering |
| 17 | [Client-side vs server-side LB](#17-client-side-vs-server-side-load-balancing) | Control vs simplicity |
| 18 | [L4 vs L7 LB](#18-l4-vs-l7-load-balancing) | Speed vs intelligence |
| 19 | [Leader-based vs leaderless](#19-leader-based-vs-leaderless-replication) | Simplicity vs availability |
| 20 | [Sync vs async replication](#20-synchronous-vs-asynchronous-replication) | Durability vs latency |
| 21 | [2PC vs saga](#21-two-phase-commit-vs-saga) | Atomicity vs availability |
| 22 | [Hash vs range partitioning](#22-hash-vs-range-partitioning) | Balance vs scans |
| 23 | [Delivery semantics](#23-at-least-once-vs-at-most-once-vs-effectively-once) | Duplicates vs loss |
| 24 | [Queue vs log](#24-message-queue-vs-log) | Work distribution vs replay |
| 25 | [Optimistic vs pessimistic locking](#25-optimistic-vs-pessimistic-concurrency-control) | Throughput vs contention |
| 26 | [Stateless vs stateful services](#26-stateless-vs-stateful-services) | Operability vs locality |
| 27 | [Precompute vs on-demand](#27-precompute-vs-compute-on-demand) | Storage vs latency |
| 28 | [TTL vs event-driven invalidation](#28-ttl-vs-event-driven-cache-invalidation) | Simplicity vs freshness |
| 29 | [Active-passive vs active-active](#29-active-passive-vs-active-active-multi-region) | Simplicity vs availability |
| 30 | [CDN push vs pull](#30-cdn-push-vs-pull) | Control vs simplicity |
| 31 | [Rate limiting algorithms](#31-token-bucket-vs-sliding-window-rate-limiting) | Burst tolerance vs precision |
| 32 | [Exact vs approximate](#32-exact-vs-approximate-computation) | Accuracy vs memory |
| 33 | [Build vs buy](#33-build-vs-buy-self-hosted-vs-managed) | Control vs focus |
| 34 | [Throughput vs latency](#34-throughput-vs-latency-batching) | Efficiency vs responsiveness |
| 35 | [Read replicas vs cache](#35-read-replicas-vs-cache) | Consistency vs speed |
| 36 | [Event sourcing vs state storage](#36-event-sourcing-vs-current-state-storage) | Auditability vs simplicity |
| 37 | [Orchestration vs choreography](#37-orchestration-vs-choreography) | Visibility vs coupling |
| 38 | [Offset vs cursor pagination](#38-offset-vs-cursor-pagination) | Flexibility vs stability |
| 39 | [RAG vs long context vs fine-tuning](#39-rag-vs-long-context-vs-fine-tuning) | Freshness and control vs simplicity |
| 40 | [LLM workflow vs agent](#40-llm-workflow-vs-agent) | Predictability vs flexibility |

---

## Data storage and modeling

### 1. SQL vs NoSQL

| | Relational (Postgres, MySQL) | NoSQL (key-value, wide-column, document) |
|---|---|---|
| **Choose when** | Data is relational, you need multi-row transactions, ad-hoc queries, strong integrity constraints; size fits one primary plus replicas (up to several TB, ~10K writes/s) | Access patterns are known and simple (lookup by key, range by partition), write volume or data size exceeds one node, you want built-in horizontal partitioning |
| **Cost** | Sharding is manual and painful; schema changes need care at scale | No joins; denormalization is your job; secondary indexes are limited or eventually consistent |

**Magic phrase:** "NoSQL doesn't remove the schema; it moves it from the database into the access
patterns. I'd choose it when I know my queries up front and need to partition by a key."

Go deeper: [Relational Databases](../building-blocks/databases-relational.md),
[NoSQL Databases](../building-blocks/databases-nosql.md).

### 5. Normalization vs denormalization

| | Normalized | Denormalized |
|---|---|---|
| **Choose when** | Write-heavy, data changes often, integrity matters (billing, inventory) | Read-heavy, latency-sensitive, data rarely changes after write (feeds, product pages) |
| **Cost** | Joins at read time; hard to shard across join boundaries | Updates must touch every copy; risk of inconsistency between copies |

**Magic phrase:** "Denormalization trades write amplification and update anomalies for read
locality. It's right when reads outnumber updates to that field by orders of magnitude."

Go deeper: [Relational Databases](../building-blocks/databases-relational.md),
[News Feed](../case-studies/news-feed.md).

### 12. LSM tree vs B-tree

| | LSM tree (RocksDB, Cassandra) | B-tree (InnoDB, Postgres) |
|---|---|---|
| **Choose when** | Write-heavy, append-like workloads: logs, metrics, messages, time series | Read-heavy or mixed workloads with point and range reads, in-place updates |
| **Cost** | Read amplification (check memtable plus several SSTables), compaction I/O and space amplification | Random writes, page splits, write amplification from rewriting whole pages |

**Magic phrase:** "An LSM turns random writes into sequential writes and pays for it later in
compaction and read amplification; bloom filters are what keep point reads cheap."

Go deeper: [Relational Databases & Storage Engines](../building-blocks/databases-relational.md),
[Bigtable](../papers/bigtable.md), [Bloom Filter lab](../labs/bloom-filter.md).

### 22. Hash vs range partitioning

| | Hash partitioning | Range partitioning |
|---|---|---|
| **Choose when** | Point lookups dominate, you want even load without tuning | Range scans matter (time series, ordered keys), you want locality |
| **Cost** | Range queries hit every partition | Hot spots on sequential keys (timestamps, auto-increment IDs); needs splitting |

**Magic phrase:** "Hashing buys uniform load by destroying key order. If I need range scans I'll
use range partitioning and salt or bucket the hot prefix."

Go deeper: [Partitioning & Consistent Hashing](../building-blocks/partitioning.md),
[Consistent Hashing lab](../labs/consistent-hashing.md).

### 36. Event sourcing vs current-state storage

| | Event sourcing | Current-state (CRUD) |
|---|---|---|
| **Choose when** | Audit trail is a requirement (ledgers, compliance), you need to rebuild projections, temporal queries matter | Most business entities; state history isn't needed or a simple audit table suffices |
| **Cost** | Event schema evolution, snapshotting, eventual consistency of read models, harder to reason about | History is lost unless captured separately |

**Magic phrase:** "Event sourcing makes the log the source of truth and every table a cache. It's
worth it when history is the product, not just a debugging aid."

Go deeper: [Event-Driven, CQRS & Event Sourcing](../patterns/event-driven.md),
[Payment System](../case-studies/payment-system.md).

---

## Consistency and replication

### 2. Consistency vs availability (under network partition)

| | CP | AP |
|---|---|---|
| **Choose when** | Wrong answers are worse than no answer: balances, inventory reservation, leader election, unique allocation | Stale answers are better than errors: feeds, carts, likes, presence, DNS |
| **Cost** | Minority side of a network partition refuses writes (and maybe reads) | Conflicts must be resolved later (last-writer-wins, CRDTs, app merge) |

**Magic phrase:** "CAP only bites during a network partition, so the real question is what this
piece of data should do on the minority side: refuse, or accept and reconcile."

Go deeper: [CAP & PACELC](../distributed/cap-pacelc.md), [CRDTs](../distributed/crdts.md).

### 3. Latency vs consistency (normal operation)

| | Favor consistency | Favor latency |
|---|---|---|
| **Choose when** | Read-your-writes or linearizability is user-visible and the cost of anomalies is high | Global users, tight latency SLOs, anomalies tolerable for seconds |
| **Cost** | Quorum or leader round trips, cross-region latency (~70–150 ms) on every write | Stale reads, anomalies users can notice |

**Magic phrase:** "PACELC: even with no network partition, every replicated system chooses between
latency and consistency on every request. Spanner pays commit-wait; Dynamo pays staleness."

Go deeper: [CAP & PACELC](../distributed/cap-pacelc.md), [Spanner](../papers/spanner.md),
[Dynamo](../papers/dynamo.md).

### 4. Strong vs eventual consistency

| | Strong (linearizable / serializable) | Eventual (plus session guarantees) |
|---|---|---|
| **Choose when** | Money, inventory, uniqueness constraints, permissions revocation, locks | Social content, counters, analytics, caches, search indexes |
| **Cost** | Coordination: latency, throughput ceiling, availability under network partition | Anomalies: stale reads, lost updates without care, user confusion |

**Magic phrase:** "I'd choose consistency per data type, not per system. Most of this system can
be eventual with read-your-writes; only the balance needs linearizability."

Go deeper: [Consistency Models](../distributed/consistency-models.md).

### 19. Leader-based vs leaderless replication

| | Single leader (or multi-leader) | Leaderless (Dynamo-style quorums) |
|---|---|---|
| **Choose when** | You need ordered writes, transactions, simple reasoning about conflicts | High write availability across failures, tolerating any node loss without failover |
| **Cost** | Failover window on leader loss; leader is the write bottleneck | Conflict resolution, read repair, sloppy quorums; no linearizability even with R+W>N in edge cases |

**Magic phrase:** "A leader serializes writes so conflicts can't happen; leaderless accepts writes
anywhere and makes conflicts a read-time problem."

Go deeper: [Replication](../building-blocks/replication.md), [Quorum lab](../labs/quorum.md),
[Dynamo](../papers/dynamo.md), [Cassandra](../papers/cassandra.md).

### 20. Synchronous vs asynchronous replication

| | Synchronous | Asynchronous |
|---|---|---|
| **Choose when** | Zero data loss on failover (RPO = 0) is required | Write latency matters more than losing the last few seconds on failover |
| **Cost** | Write latency includes the slowest replica in the quorum; availability depends on replicas | Failover can lose acknowledged writes; replicas serve stale reads |

**Magic phrase:** "Async replication means an acknowledged write can disappear on failover. I'd use
semi-sync: one nearby synchronous replica gives RPO near zero without cross-region latency."

Go deeper: [Replication](../building-blocks/replication.md), [Aurora](../papers/aurora.md).

### 21. Two-phase commit vs saga

| | 2PC (atomic commit) | Saga (local transactions + compensations) |
|---|---|---|
| **Choose when** | Few participants in one trust domain, short transactions, need atomicity (within one database cluster) | Long-running, cross-service business processes; participants are independent services or external partners |
| **Cost** | Blocking if the coordinator fails; locks held across round trips; availability is the product of all participants | No isolation: intermediate states are visible; compensations must be designed and idempotent |

**Magic phrase:** "2PC gives atomicity by holding locks across services; a saga gives up isolation
and replaces rollback with business-level compensation."

Go deeper: [Distributed Transactions](../distributed/distributed-transactions.md),
[Payment System](../case-studies/payment-system.md).

### 25. Optimistic vs pessimistic concurrency control

| | Optimistic (version check, CAS) | Pessimistic (locks, `SELECT ... FOR UPDATE`) |
|---|---|---|
| **Choose when** | Conflicts are rare; read-modify-write on mostly distinct rows | High contention on the same rows (flash sales, seat maps); retry cost is high |
| **Cost** | Retry storms under contention | Lock waits, deadlocks, throughput ceiling on hot rows |

**Magic phrase:** "Optimistic concurrency bets that conflicts are rare and pays on retry;
pessimistic pays on every request. Contention rate decides which bet wins."

Go deeper: [Ticket Booking](../case-studies/ticket-booking.md),
[Relational Databases](../building-blocks/databases-relational.md).

---

## Communication and data flow

### 7. Push vs pull

| | Push (server sends) | Pull (client or consumer fetches) |
|---|---|---|
| **Choose when** | Freshness matters, recipients are online, volume is bounded (chat, notifications) | Consumers have different speeds, you want backpressure for free, or targets are many and ephemeral (metrics scraping, Kafka consumers) |
| **Cost** | Sender must track recipients and handle slow ones; risk of overwhelming them | Polling latency and wasted requests when nothing changed |

**Magic phrase:** "Pull gives the consumer control of its own rate, so backpressure is built in;
push needs explicit flow control."

Go deeper: [Queues, Pub/Sub & Logs](../building-blocks/messaging.md),
[Metrics & Monitoring](../case-studies/metrics-monitoring.md).

### 8. Fan-out on write vs fan-out on read

| | Fan-out on write (push model) | Fan-out on read (pull model) |
|---|---|---|
| **Choose when** | Read-heavy, most users have modest follower counts, feed latency matters | Authors with millions of followers, inactive users, highly personalized ranking |
| **Cost** | Write amplification: one post becomes N inserts; wasted work for inactive followers | Read latency: merge many sources at read time |

**Magic phrase:** "Fan-out on write precomputes the read at the cost of write amplification
proportional to follower count, so I'd go hybrid: push for normal users, pull for celebrities."

Go deeper: [News Feed](../case-studies/news-feed.md), [TAO & Memcache](../papers/tao-memcache.md).

### 9. Synchronous vs asynchronous communication

| | Synchronous (RPC) | Asynchronous (queue, event) |
|---|---|---|
| **Choose when** | Caller needs the result to proceed; the user is waiting on it; low latency | Work can complete later, spiky load, multiple consumers, failure isolation |
| **Cost** | Temporal coupling: availability is the product of the call chain; cascading failures | Eventual completion, harder debugging, need for idempotency and dead-letter handling |

**Magic phrase:** "A synchronous chain of five 99.9% services is 99.5% available. Moving
non-critical work onto a queue removes it from the availability equation."

Go deeper: [Queues, Pub/Sub & Logs](../building-blocks/messaging.md),
[Availability lab](../labs/availability.md), [Resilience Patterns](../patterns/resilience.md).

### 10. Polling vs long polling vs WebSockets vs SSE

| | Short polling | Long polling | Server-Sent Events | WebSockets |
|---|---|---|---|---|
| **Choose when** | Updates are infrequent and seconds of delay are fine | Need near-real-time, limited infrastructure | Server-to-client streaming only (feeds, LLM tokens, dashboards) | Bidirectional, low-latency (chat, games, collaboration) |
| **Cost** | Wasted requests, delay up to the interval | Connection churn, held server resources | One direction; HTTP/1.1 connection limits per domain | Stateful connections: sticky routing, connection-aware deploys, heartbeat |

**Magic phrase:** "WebSockets turn a stateless fleet into a stateful one; the hard part is not the
protocol, it's routing messages to the server holding the connection and draining on deploy."

Go deeper: [Networking for Architects](../foundations/networking.md),
[Chat System](../case-studies/chat-system.md).

### 15. REST vs gRPC vs GraphQL

| | REST/JSON | gRPC | GraphQL |
|---|---|---|---|
| **Choose when** | Public APIs, browsers, broad tooling, cacheable resources | Internal service-to-service, streaming, strict contracts, high RPS | Many clients with differing data needs (mobile, web), aggregating many backends |
| **Cost** | Verbose payloads, over/under-fetching, loose contracts | Browser support needs a proxy, binary is harder to debug | Query cost is hard to bound, HTTP caching is harder, N+1 resolver risk |

**Magic phrase:** "REST optimizes for reach, gRPC for efficiency and contracts between services
we control, GraphQL for letting clients shape responses at the cost of server-side query control."

Go deeper: [API Design](../foundations/api-design.md).

### 23. At-least-once vs at-most-once vs effectively-once

| | At-most-once | At-least-once | Effectively-once |
|---|---|---|---|
| **Choose when** | Loss is acceptable, duplicates are harmful and can't be deduped (rare metrics) | Default for most pipelines | Money, counters that must be exact, billing |
| **Cost** | Data loss | Duplicates | Idempotent consumers or transactional sinks; more state |

**Magic phrase:** "Exactly-once delivery doesn't exist over an unreliable network; exactly-once
*processing* comes from at-least-once delivery plus idempotent or transactional consumers."

Go deeper: [Queues, Pub/Sub & Logs](../building-blocks/messaging.md),
[Distributed Message Queue](../case-studies/distributed-message-queue.md),
[Kafka](../papers/kafka.md).

### 24. Message queue vs log

| | Queue (SQS, RabbitMQ) | Log (Kafka, Pulsar, Kinesis) |
|---|---|---|
| **Choose when** | Work distribution: each message processed by one worker, per-message ack, delays and retries | Event streams with multiple independent consumers, replay, ordering per key |
| **Cost** | No replay; ordering typically weak; one consumer group | Ordering only per partition; head-of-line blocking per partition; retention sizing |

**Magic phrase:** "A queue deletes a message once it's handled; a log keeps it and lets each
consumer track its own offset, which is what makes replay and new consumers cheap."

The boundary has blurred: Kafka's share groups, production-ready since 4.2 (2026), add per-message acknowledgement
to a log by giving up per-partition ordering.

Go deeper: [Queues, Pub/Sub & Logs](../building-blocks/messaging.md), [Kafka](../papers/kafka.md).

### 37. Orchestration vs choreography

| | Orchestration (central coordinator) | Choreography (services react to events) |
|---|---|---|
| **Choose when** | Multi-step workflows with clear business ownership, need for visibility, timeouts and compensations | Loosely related reactions to a fact (send email when order placed), many independent consumers |
| **Cost** | Coordinator is a dependency and can become a god service | Process logic is scattered; hard to see or change end-to-end flow |

**Magic phrase:** "Choreography is great for fan-out of facts, but once a process has steps that
must happen in order with compensations, I want one place that owns the state machine."

Go deeper: [Event-Driven, CQRS & Event Sourcing](../patterns/event-driven.md),
[Distributed Transactions](../distributed/distributed-transactions.md).

### 38. Offset vs cursor pagination

| | Offset/limit | Cursor (keyset) |
|---|---|---|
| **Choose when** | Small, static datasets; admin UIs that need "jump to page 50" | Large or changing datasets, infinite scroll, APIs |
| **Cost** | Deep offsets scan and discard rows; items shift between pages as data changes | No random page access; cursor must encode a stable sort key |

**Magic phrase:** "Offset pagination costs O(offset) and shifts under concurrent inserts; a cursor
seeks directly via the index and is stable."

Go deeper: [API Design](../foundations/api-design.md).

---

## Caching and computation

### 11. Cache-aside vs write-through vs write-back

| | Cache-aside | Write-through | Write-back (write-behind) |
|---|---|---|---|
| **Choose when** | Default for read-heavy workloads; cache failure must not block writes | Reads right after writes must hit cache; data is read soon after write | Write-heavy with tolerance for loss (counters, metrics) |
| **Cost** | Miss penalty; race between invalidation and fill can leave stale data | Every write pays cache latency; caches data that may never be read | Data loss if cache dies before flush |

**Magic phrase:** "With cache-aside, delete on write instead of updating; and lease or version the
fill so a slow reader can't put a stale value back after the delete."

Go deeper: [Caching](../building-blocks/caching.md), [TAO & Memcache](../papers/tao-memcache.md),
[Cache Eviction lab](../labs/cache-eviction.md).

### 27. Precompute vs compute on demand

| | Precompute (materialize) | On demand |
|---|---|---|
| **Choose when** | Read latency is critical, inputs change slowly, the result set is bounded (top-K, feeds, dashboards) | Long tail of rarely requested combinations, inputs change constantly, personalization explodes the space |
| **Cost** | Storage, wasted work for results never read, staleness | Read latency and compute per request |

**Magic phrase:** "Precompute the head, compute the tail: materialize what's popular and fall back
to on-demand for the long tail."

Go deeper: [Leaderboard & Top-K](../case-studies/leaderboard-top-k.md),
[Search Autocomplete](../case-studies/typeahead.md).

### 28. TTL vs event-driven cache invalidation

| | TTL expiry | Event-driven invalidation |
|---|---|---|
| **Choose when** | Staleness of seconds or minutes is acceptable; simple systems | Staleness must be bounded tightly (prices, permissions) |
| **Cost** | Stale for up to TTL; synchronized expiry can stampede | Invalidation pipeline can lag or lose messages; complexity |

**Magic phrase:** "I'd use event-driven invalidation for correctness and a TTL as the safety net,
so a lost invalidation is stale for minutes, not forever."

Go deeper: [Caching](../building-blocks/caching.md).

### 32. Exact vs approximate computation

| | Exact | Approximate (HyperLogLog, Count-Min, Bloom) |
|---|---|---|
| **Choose when** | Billing, financial reporting, anything audited | Unique counts, heavy hitters, membership tests at huge scale |
| **Cost** | Memory and compute proportional to cardinality | Bounded error you must explain to stakeholders |

**Magic phrase:** "HyperLogLog counts a billion distinct items in about 12 KB with under 1%
standard error. I'd use it for the dashboard and an exact batch job for billing."

Go deeper: [Probabilistic Data Structures](../building-blocks/probabilistic.md),
[Ad Click Aggregation](../case-studies/ad-click-aggregation.md).

### 35. Read replicas vs cache

| | Read replicas | Cache |
|---|---|---|
| **Choose when** | Queries are varied (not just key lookups), need SQL semantics, moderate read scale | Hot keys, simple lookups, sub-millisecond latency, very high read scale |
| **Cost** | Replication lag; each replica is a full copy | Invalidation complexity; cold-start stampedes |

**Magic phrase:** "Replicas scale queries, caches scale keys. If 80% of reads are the same 1% of
keys, a cache wins; if reads are diverse queries, replicas do."

Go deeper: [Replication](../building-blocks/replication.md), [Caching](../building-blocks/caching.md).

---

## Processing and pipelines

### 13. Batch vs stream processing

| | Batch | Stream |
|---|---|---|
| **Choose when** | Results can be hours old, need exact recomputation over full history, cost efficiency | Freshness in seconds: fraud, alerting, real-time dashboards |
| **Cost** | Latency | State management, late and out-of-order events, harder correctness, always-on cost |

**Magic phrase:** "Streaming's hard problem is time: event time vs processing time, watermarks, and
what to do with late data. Batch gets correctness for free by waiting."

Go deeper: [Data Pipelines](../patterns/data-pipelines.md),
[Ad Click Aggregation](../case-studies/ad-click-aggregation.md),
[GFS & MapReduce](../papers/gfs-mapreduce.md).

### 34. Throughput vs latency (batching)

| | Optimize latency | Optimize throughput |
|---|---|---|
| **Choose when** | User-facing request paths, interactive work | Ingestion, replication, ML inference, log shipping |
| **Cost** | Per-request overhead, lower utilization | Waiting to fill a batch adds latency |

**Magic phrase:** "Batching amortizes fixed per-request cost; I'd bound it by both size and time
so we flush after N items or T milliseconds, whichever comes first."

Go deeper: [Concurrency & Queueing Theory](../foundations/concurrency-queueing.md),
[LLM Inference Platform](../case-studies/llm-serving.md), [Queueing lab](../labs/queueing.md).

---

## Scaling and infrastructure

### 6. Vertical vs horizontal scaling

| | Vertical (bigger box) | Horizontal (more boxes) |
|---|---|---|
| **Choose when** | Early stage, stateful components that are hard to distribute (a primary database), headroom exists | Stateless tiers, workloads beyond one machine, need for fault tolerance |
| **Cost** | Ceiling, price grows super-linearly at the top end, single failure domain | Distributed-systems complexity: partitioning, coordination, rebalancing |

**Magic phrase:** "Scale up until you can't, because one machine has no network partitions. A
large server today has hundreds of cores and terabytes of RAM; many 'big data' problems fit."

Go deeper: [Capacity, Performance & Cost](../operations/capacity-cost.md).

### 14. Monolith vs microservices

| | Modular monolith | Microservices |
|---|---|---|
| **Choose when** | Small or single team, domain boundaries still unclear, speed of iteration matters | Many teams that need to deploy independently, clear bounded contexts, divergent scaling needs |
| **Cost** | Shared deploys, one team's bug affects all, scaling is all-or-nothing | Network calls instead of function calls, distributed transactions, observability and platform overhead |

**Magic phrase:** "Microservices solve an organizational scaling problem more than a technical one.
I'd split along bounded contexts when team coordination cost exceeds the cost of a network boundary."

Go deeper: [Monoliths, Microservices & DDD](../patterns/microservices.md),
[Shopify](../real-world/shopify.md).

### 16. UUID vs database sequence vs Snowflake-style IDs

| | Random UUID (v4) | Database sequence | Snowflake-style (time + node + seq) |
|---|---|---|---|
| **Choose when** | IDs generated anywhere with no coordination, no ordering needed | Single database, small scale, compact IDs | Distributed generation with rough time ordering, 64-bit IDs |
| **Cost** | 128 bits; random inserts fragment B-tree indexes | Central bottleneck; leaks business volume | Clock dependence; node IDs must be assigned uniquely |

**Magic phrase:** "Random UUIDs scatter inserts across a B-tree; time-ordered IDs (Snowflake,
UUIDv7) keep inserts append-like and give you sort-by-time for free."

Go deeper: [Unique ID Generation](../building-blocks/id-generation.md),
[Unique ID Generator](../case-studies/unique-id-generator.md),
[Time, Clocks & Ordering](../distributed/time-clocks.md).

### 17. Client-side vs server-side load balancing

| | Client-side (library or sidecar) | Server-side (dedicated LB) |
|---|---|---|
| **Choose when** | Internal service-to-service at high RPS, need smart algorithms (least-loaded, zone-aware) | External traffic, heterogeneous clients you don't control, simple setup |
| **Cost** | Logic in every client or a sidecar mesh; needs service discovery | Extra hop; LB capacity and availability to manage |

**Magic phrase:** "Client-side balancing removes a hop and lets each caller see backend health
directly; a service mesh gives you that without putting the logic in every language's library."

Go deeper: [Load Balancing](../building-blocks/load-balancing.md),
[API Gateway, Service Discovery & Mesh](../building-blocks/gateway-discovery.md),
[Load Balancer lab](../labs/load-balancer.md).

### 18. L4 vs L7 load balancing

| | L4 (TCP/UDP) | L7 (HTTP) |
|---|---|---|
| **Choose when** | Raw throughput, non-HTTP protocols, TLS passthrough, front tier of a large edge | Routing by path or header, retries, auth, canaries, per-request balancing over HTTP/2 |
| **Cost** | No request-level visibility; long-lived connections balance poorly | Terminates TLS, more CPU per request, higher latency |

**Magic phrase:** "L4 balances connections; L7 balances requests. With HTTP/2 or gRPC, one
connection carries thousands of requests, so L4 alone produces hot backends."

Go deeper: [Load Balancing](../building-blocks/load-balancing.md).

### 26. Stateless vs stateful services

| | Stateless | Stateful |
|---|---|---|
| **Choose when** | Default for request handling; easy autoscaling and deploys | Data locality matters (connection servers, game sessions, in-memory aggregation, caches) |
| **Cost** | Every request fetches state from somewhere else | Sticky routing, rebalancing on scale events, careful deploys |

**Magic phrase:** "Push state to the edges of the system, into stores designed to hold it, so the
middle can scale and deploy freely; keep state in-process only when locality is the point."

Go deeper: [Load Balancing](../building-blocks/load-balancing.md),
[Chat System](../case-studies/chat-system.md).

### 29. Active-passive vs active-active multi-region

| | Active-passive | Active-active |
|---|---|---|
| **Choose when** | RTO of minutes acceptable, strong consistency needed, simpler operations | Region loss must be near-invisible, users served from nearest region |
| **Cost** | Idle capacity, untested failover paths, RPO > 0 with async replication | Write conflicts or per-key home regions, double capacity planning, complex data layer |

**Magic phrase:** "Active-active is a data problem, not a traffic problem: either partition writes
by home region or accept conflict resolution. And an untested failover is not a failover."

Go deeper: [Multi-Region & Cell-Based Architecture](../patterns/multi-region-cells.md).

### 30. CDN push vs pull

| | Pull (origin fetch on miss) | Push (pre-populate edge) |
|---|---|---|
| **Choose when** | Default; large catalogs with long tails | Known-hot content before a launch, large files, predictable demand |
| **Cost** | First request per edge is slow; miss storms on new popular content | Must manage what's stored where; storage cost for unused content |

**Magic phrase:** "Pull lets demand decide what's cached; push lets you pay storage to avoid the
first-request penalty and origin thundering herds for content you know will be hot."

Go deeper: [CDN & Edge](../building-blocks/cdn.md),
[Video Streaming Platform](../case-studies/video-streaming.md).

### 31. Token bucket vs sliding window rate limiting

| | Token bucket | Sliding window (log or counter) | Fixed window |
|---|---|---|---|
| **Choose when** | Allow bursts up to a cap with a steady average rate (most APIs) | Smooth enforcement without boundary bursts | Simplest; coarse limits |
| **Cost** | Two parameters to tune | Log variant uses memory per request; counter variant is approximate | Up to 2× burst at window boundaries |

**Magic phrase:** "A token bucket separates burst size from sustained rate. For a distributed
limiter I'd accept slight over-admission with local buckets synced periodically rather than a
central round trip on every request."

Go deeper: [Rate Limiting](../building-blocks/rate-limiting.md),
[Distributed Rate Limiter](../case-studies/rate-limiter.md),
[Rate Limiter lab](../labs/rate-limiter.md).

### 33. Build vs buy (self-hosted vs managed)

| | Build / self-host | Buy / managed |
|---|---|---|
| **Choose when** | It's your core differentiator, scale makes managed pricing prohibitive, or requirements are unusual | Commodity capability, small team, speed to market |
| **Cost** | Engineering and on-call forever | Vendor lock-in, pricing at scale, limited control over failure modes |

**Magic phrase:** "Buy commodity, build differentiators. The cost of building isn't the first
version; it's the on-call rotation for the next five years."

Go deeper: [Thinking Like a Staff+ Architect](staff-principal.md#build-vs-buy),
[Capacity, Performance & Cost](../operations/capacity-cost.md).

---

## AI systems

### 39. RAG vs long context vs fine-tuning

| | RAG | Long context | Fine-tuning |
|---|---|---|---|
| **Choose when** | Facts are large in volume, change often, need citations or per-user permissions | A small, stable set of documents fits in the prompt and is reused across requests | You need consistent behavior (format, tone, a narrow skill), or a smaller model to match a larger one on one task |
| **Cost** | An ingestion and search system to run; answers are only as good as retrieval | Input tokens on every request (prompt caching softens this); higher time to first token | Training data, evaluation and retraining per model version; facts go stale and can't be access-controlled |

**Magic phrase:** "Retrieval changes what the model knows; fine-tuning changes how it behaves. I'd start with
prompting plus retrieval and fine-tune only when evaluation shows a behavior gap."

Go deeper: [RAG & Vector Search Platform](../case-studies/rag-platform.md),
[LLM Inference Platform](../case-studies/llm-serving.md).

### 40. LLM workflow vs agent

| | Workflow (code decides the steps) | Agent (model decides the steps) |
|---|---|---|
| **Choose when** | Steps are known: classify, retrieve, draft, check | Steps can't be listed in advance: debugging, open-ended research |
| **Cost** | Fails on cases nobody anticipated | Variable cost and latency, compounding errors, larger security surface, harder testing |

**Magic phrase:** "An agent buys flexibility with predictability. I'd bound it with step and spend limits, make
every tool call idempotent, and keep a person on the irreversible ones."

Go deeper: [Workflow Orchestration Engine](../case-studies/workflow-engine.md),
[Building Effective Agents](https://www.anthropic.com/engineering/building-effective-agents).

---

!!! tip "Principal's lens"
    Many trade-offs are decided once per organization, not once per system: which database is
    the default, sync vs async between teams, the RPC framework, the multi-region posture.
    Principals spend more energy on making the *default* right and the exceptions cheap than on
    individual choices. In an interview, saying "I'd use the company's standard store unless the
    access pattern forces otherwise" is a sign you understand that consistency of choices has
    operational value of its own.

## Check yourself

??? question "State the fan-out trade-off for a news feed in one sentence."
    Fan-out on write precomputes each follower's feed at a write cost proportional to follower
    count, which is ideal for normal users and ruinous for celebrities, so production systems use
    a hybrid: push for most authors, pull-and-merge for high-follower accounts.

??? question "Why is 'exactly-once delivery' a red flag phrase, and what should you say instead?"
    Over an unreliable network a sender cannot distinguish a lost message from a lost
    acknowledgment, so it must either risk loss or risk duplicates. Say "at-least-once delivery
    with idempotent consumers gives effectively-once processing".

??? question "When would you choose pessimistic locking over optimistic concurrency?"
    When contention on the same rows is high, such as a flash sale on a few items or seat
    selection for a popular event. Optimistic control would produce retry storms; locks (or a
    queue serializing access per item) give predictable throughput.

??? question "Why do L4 load balancers produce hot backends with gRPC?"
    gRPC multiplexes many requests over one long-lived HTTP/2 connection. An L4 balancer assigns
    connections, not requests, so a client sending most of its traffic over one connection pins it
    to one backend. An L7 balancer or client-side balancing distributes per request.

??? question "Give a one-sentence argument for a modular monolith in a design interview."
    With one team and unclear domain boundaries, a modular monolith gives function-call latency,
    simple transactions and one deploy, while module boundaries keep the option to extract
    services once team or scaling pressure justifies a network boundary.
