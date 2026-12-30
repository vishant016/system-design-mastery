# Learning Roadmap

!!! abstract "In one minute"
    The curriculum runs in five stages: **Fundamentals → Building blocks → Distributed theory → Design at
    scale → Staff/Principal judgment.** Each stage lists goals, pages, labs, case studies to practice and
    an exit test you should pass before moving on. Below the stages you will find a week-by-week 12-week
    plan, a compressed 4-week interview sprint, and a skills matrix to assess where you are today. Do not
    treat the stages as strictly sequential reading: you will revisit earlier stages constantly, and you
    should start timed case-study practice in Stage 1, not Stage 4.

## How to use this roadmap

1. Take the [skills matrix](#self-assessment-skills-matrix) at the bottom first. Mark each row honestly.
2. Start at the earliest stage where you cannot pass the exit test.
3. For each stage: read the pages, do the labs (predict before you click), then do the case studies
   **timed, before reading them**, using [the design framework](framework.md).
4. Use the [flashcards](../practice/flashcards.md) daily (10 minutes) and record progress in the
   [progress tracker](../practice/progress.md).
5. Retake the skills matrix every four weeks.

```mermaid
flowchart LR
    S1["Stage 1<br/>Fundamentals"] --> S2["Stage 2<br/>Building blocks"]
    S2 --> S3["Stage 3<br/>Distributed theory"]
    S3 --> S4["Stage 4<br/>Design at scale"]
    S4 --> S5["Stage 5<br/>Staff/Principal judgment"]
    S1 -.->|"timed mocks from week 1"| S4
```

## Stage 1: Fundamentals

**Goal:** acquire the quantitative toolkit. You can reason about time, throughput, capacity and
availability with numbers instead of adjectives, and you have a repeatable process for any design problem.

**Read**

- [The design framework](framework.md)
- [Latency numbers](../foundations/latency-numbers.md)
- [Back-of-the-envelope estimation](../foundations/estimation.md)
- [Availability, SLIs, SLOs & SLAs](../foundations/availability-slos.md)
- [Networking for architects](../foundations/networking.md)
- [API design](../foundations/api-design.md)
- [Concurrency & queueing theory](../foundations/concurrency-queueing.md)

**Labs:** [estimation calculator](../labs/estimation-calculator.md),
[availability calculator](../labs/availability.md), [queueing & latency](../labs/queueing.md).

**Case studies to practice:** [URL shortener](../case-studies/url-shortener.md),
[unique ID generator](../case-studies/unique-id-generator.md).

**Exit test — you can:**

- [ ] Recite the latency ladder (L1, DRAM, NVMe, datacenter RTT, cross-continent RTT) within an order of magnitude and explain what each gap implies.
- [ ] Turn "50M DAU, 20 actions each" into average and peak QPS, yearly storage with replication, and a server count, in under 5 minutes.
- [ ] Compute the availability of a path with serial and parallel components, and explain why ten 99.9% dependencies give ~99%.
- [ ] Explain why latency explodes as utilization approaches 100% (Little's law, queueing).
- [ ] Compare REST, gRPC and WebSockets for a given use case and design an idempotent create endpoint.
- [ ] Walk through the 7 framework steps on a simple problem in 45 minutes.

## Stage 2: Building blocks

**Goal:** know each standard component deeply enough to explain its internals, its failure modes, and
when you would *not* use it.

**Read**

- [Load balancing](../building-blocks/load-balancing.md) and [CDN & edge](../building-blocks/cdn.md)
- [Caching](../building-blocks/caching.md)
- [Relational databases & storage engines](../building-blocks/databases-relational.md) and [NoSQL databases](../building-blocks/databases-nosql.md)
- [Replication](../building-blocks/replication.md) and [partitioning & consistent hashing](../building-blocks/partitioning.md)
- [Queues, pub/sub & logs](../building-blocks/messaging.md)
- [Search & inverted indexes](../building-blocks/search.md) and [object & blob storage](../building-blocks/object-storage.md)
- [Rate limiting](../building-blocks/rate-limiting.md), [unique ID generation](../building-blocks/id-generation.md), [probabilistic data structures](../building-blocks/probabilistic.md)
- [API gateway, service discovery & mesh](../building-blocks/gateway-discovery.md)

**Labs:** [load balancer algorithms](../labs/load-balancer.md), [cache eviction](../labs/cache-eviction.md),
[consistent hashing](../labs/consistent-hashing.md), [rate limiter algorithms](../labs/rate-limiter.md),
[Bloom filter](../labs/bloom-filter.md), [sharding & hot keys](../labs/sharding.md),
[LSM-tree compaction](../labs/lsm-tree.md).

**Case studies to practice:** [distributed rate limiter](../case-studies/rate-limiter.md),
[distributed cache](../case-studies/distributed-cache.md), [web crawler](../case-studies/web-crawler.md),
[notification system](../case-studies/notification-system.md),
[search autocomplete](../case-studies/typeahead.md), [comments & voting](../case-studies/comments-voting.md).

**Exit test — you can:**

- [ ] Explain B-tree vs LSM-tree storage engines and predict which wins for a given read/write mix.
- [ ] Choose a cache strategy (cache-aside, write-through, write-back) and handle invalidation, stampedes and hot keys.
- [ ] Explain leader-follower, multi-leader and leaderless replication and the anomalies each allows.
- [ ] Pick a partition key for a given access pattern and spot the hot-partition risk.
- [ ] Explain why a partitioned log (Kafka-style) gives high throughput and what ordering it guarantees.
- [ ] Compare token bucket, leaky bucket, fixed and sliding window rate limiting.
- [ ] Size a Bloom filter for a target false-positive rate.

## Stage 3: Distributed theory

**Goal:** understand the theory that explains *why* the building blocks behave as they do, and read the
papers that defined the field.

**Read**

- [CAP & PACELC](../distributed/cap-pacelc.md) and [consistency models](../distributed/consistency-models.md)
- [Time, clocks & ordering](../distributed/time-clocks.md)
- [Consensus (Paxos, Raft)](../distributed/consensus.md)
- [Distributed transactions](../distributed/distributed-transactions.md)
- [Failure modes & detection](../distributed/failure-modes.md)
- [CRDTs & conflict resolution](../distributed/crdts.md)
- Papers: [GFS & MapReduce](../papers/gfs-mapreduce.md), [Bigtable](../papers/bigtable.md),
  [Dynamo](../papers/dynamo.md), [Cassandra](../papers/cassandra.md), [Spanner](../papers/spanner.md),
  [Chubby & ZooKeeper](../papers/chubby-zookeeper.md), [Kafka](../papers/kafka.md),
  [Aurora](../papers/aurora.md)

**Labs:** [quorum explorer](../labs/quorum.md), [Raft leader election](../labs/raft.md),
[gossip & failure detection](../labs/gossip.md), [CRDT playground](../labs/crdt.md).

**Case studies to practice:** [key-value store](../case-studies/key-value-store.md),
[distributed message queue](../case-studies/distributed-message-queue.md),
[distributed job scheduler](../case-studies/job-scheduler.md),
[payment system](../case-studies/payment-system.md), [ticket booking](../case-studies/ticket-booking.md),
[workflow orchestration engine](../case-studies/workflow-engine.md),
[container orchestrator](../case-studies/container-orchestrator.md).

**Exit test — you can:**

- [ ] State precisely what CAP does and does not say, and use PACELC to describe a real database.
- [ ] Order linearizability, sequential, causal, read-your-writes and eventual consistency, with an example anomaly for each weaker level.
- [ ] Explain why wall clocks cannot order events safely, and how Lamport clocks, vector clocks and TrueTime help.
- [ ] Walk through Raft leader election and log replication, including what happens on a network partition.
- [ ] Compare two-phase commit, sagas and the outbox pattern, and pick one for a payment flow.
- [ ] Choose N, R and W for a leaderless store and explain what consistency you get.
- [ ] Explain when a CRDT removes the need for coordination and what it costs.

## Stage 4: Design at scale

**Goal:** design complete systems at hundreds of millions of users, combining building blocks and
theory, and present an evolution path from v1 to v3.

**Read**

- [Monoliths, microservices & DDD](../patterns/microservices.md)
- [Event-driven, CQRS & event sourcing](../patterns/event-driven.md)
- [Resilience patterns](../patterns/resilience.md)
- [Multi-region & cell-based architecture](../patterns/multi-region-cells.md)
- [Data pipelines (batch & streaming)](../patterns/data-pipelines.md)
- Real world: [Netflix](../real-world/netflix.md), [Uber](../real-world/uber.md),
  [Discord](../real-world/discord.md), [WhatsApp](../real-world/whatsapp.md),
  [Figma](../real-world/figma.md), [Slack](../real-world/slack.md)

**Labs:** [tail latency & hedging](../labs/tail-latency.md), [autoscaling](../labs/autoscaling.md).

**Case studies to practice:** [news feed](../case-studies/news-feed.md),
[chat system](../case-studies/chat-system.md), [video streaming](../case-studies/video-streaming.md),
[file sync](../case-studies/file-sync.md), [web search engine](../case-studies/search-engine.md),
[collaborative editor](../case-studies/collaborative-editor.md),
[ride hailing](../case-studies/ride-hailing.md), [proximity service](../case-studies/proximity-service.md),
[metrics & monitoring](../case-studies/metrics-monitoring.md),
[object store](../case-studies/object-store.md), [leaderboard & top-K](../case-studies/leaderboard-top-k.md),
[ad click aggregation](../case-studies/ad-click-aggregation.md),
[LLM inference platform](../case-studies/llm-serving.md),
[video conferencing](../case-studies/video-conferencing.md),
[multiplayer game backend](../case-studies/multiplayer-game.md),
[fraud detection](../case-studies/fraud-detection.md), [data lakehouse](../case-studies/data-lakehouse.md).

**Exit test — you can:**

- [ ] Design any case study in the list above in 45 minutes, with estimates that drive decisions and at least two well-argued deep dives.
- [ ] Explain fan-out on write vs fan-out on read and when to use a hybrid.
- [ ] Design a geospatial index (geohash, quadtree, or S2-style cells) and justify the choice.
- [ ] Build a streaming aggregation with exactly-once effects and handle late events.
- [ ] Describe how the design changes at 10x and 100x, and which component breaks first.
- [ ] Produce a failure table (failure, impact, detection, mitigation) for your design.

## Stage 5: Staff and principal judgment

**Goal:** move from "a good design" to "the right design for this organization, now, with a path to
later." You reason about cost, operability, risk, ownership, migration and reversibility, and you can
lead a design review.

**Read**

- [Observability](../operations/observability.md), [SRE practices](../operations/sre.md),
  [deployment & release engineering](../operations/deployment.md),
  [capacity, performance & cost](../operations/capacity-cost.md),
  [security architecture](../operations/security.md)
- [Thinking like a Staff+ architect](../interview/staff-principal.md) and [signals by level](../interview/level-signals.md)
- Papers: [Borg](../papers/borg.md), [TAO & Memcache at Facebook](../papers/tao-memcache.md)
- Real world: [Amazon Builders' Library](../real-world/amazon.md), [Stripe](../real-world/stripe.md),
  [Shopify](../real-world/shopify.md)
- Every **Principal's lens** box on the site, on a second pass

**Practice:** take three case studies you have already done and present only sections 8–10 (scaling and
evolution, failure modes, trade-offs) as if to a review board. Write a 2-page design doc each week for a
real system you know, including alternatives considered, rollout plan, rollback plan, and cost.
The platform case studies are good material for this stage, because their hard parts are operability,
trust and tier-0 availability rather than raw scale: [logging](../case-studies/logging-platform.md),
[distributed tracing](../case-studies/distributed-tracing.md),
[authentication & SSO](../case-studies/auth-sso.md),
[authorization](../case-studies/authorization-service.md) and
[experimentation](../case-studies/experimentation-platform.md).

**Exit test — you can:**

- [ ] Write a design doc that a skeptical reviewer cannot poke a major hole in: goals and non-goals, numbers, alternatives with reasons, risks, rollout and rollback.
- [ ] Define SLIs and SLOs for a service, an error budget policy, and burn-rate alerts.
- [ ] Estimate the monthly cloud cost of a design and name its three biggest cost drivers.
- [ ] Plan a zero-downtime migration (e.g., monolith to services, or one database to a sharded one) with reversible steps.
- [ ] Identify which decisions in a design are one-way doors and slow down only for those.
- [ ] Explain how team structure and ownership shape the architecture, and propose boundaries that reduce coordination.
- [ ] Run a blameless postmortem and turn findings into architectural changes, not only action items.

## The 12-week plan

About 8–10 hours per week: roughly 4 hours reading, 2 hours of labs and flashcards, and 2–4 hours of
timed design practice.

| Week | Focus | Read | Labs | Timed practice (design first, then read) |
|---|---|---|---|---|
| 1 | Method and numbers | [Start](index.md), [framework](framework.md), [latency](../foundations/latency-numbers.md), [estimation](../foundations/estimation.md) | [Estimation calculator](../labs/estimation-calculator.md) | [URL shortener](../case-studies/url-shortener.md) |
| 2 | Foundations | [Availability](../foundations/availability-slos.md), [networking](../foundations/networking.md), [API design](../foundations/api-design.md), [queueing](../foundations/concurrency-queueing.md) | [Availability](../labs/availability.md), [queueing](../labs/queueing.md) | [Unique ID generator](../case-studies/unique-id-generator.md) |
| 3 | Edge and caching | [Load balancing](../building-blocks/load-balancing.md), [CDN](../building-blocks/cdn.md), [caching](../building-blocks/caching.md) | [Load balancer](../labs/load-balancer.md), [cache eviction](../labs/cache-eviction.md) | [Distributed cache](../case-studies/distributed-cache.md) |
| 4 | Storage | [Relational](../building-blocks/databases-relational.md), [NoSQL](../building-blocks/databases-nosql.md), [replication](../building-blocks/replication.md), [partitioning](../building-blocks/partitioning.md) | [Consistent hashing](../labs/consistent-hashing.md), [LSM-tree](../labs/lsm-tree.md) | [Key-value store](../case-studies/key-value-store.md) |
| 5 | Async and specialized blocks | [Messaging](../building-blocks/messaging.md), [search](../building-blocks/search.md), [object storage](../building-blocks/object-storage.md), [rate limiting](../building-blocks/rate-limiting.md), [IDs](../building-blocks/id-generation.md), [probabilistic](../building-blocks/probabilistic.md), [gateways](../building-blocks/gateway-discovery.md) | [Rate limiter](../labs/rate-limiter.md), [Bloom filter](../labs/bloom-filter.md) | [Rate limiter](../case-studies/rate-limiter.md), [notification system](../case-studies/notification-system.md) |
| 6 | Consistency and time | [CAP & PACELC](../distributed/cap-pacelc.md), [consistency models](../distributed/consistency-models.md), [clocks](../distributed/time-clocks.md), [Dynamo](../papers/dynamo.md) | [Quorum explorer](../labs/quorum.md) | [Web crawler](../case-studies/web-crawler.md) |
| 7 | Agreement and transactions | [Consensus](../distributed/consensus.md), [distributed transactions](../distributed/distributed-transactions.md), [failure modes](../distributed/failure-modes.md), [CRDTs](../distributed/crdts.md), [Spanner](../papers/spanner.md), [Chubby & ZooKeeper](../papers/chubby-zookeeper.md) | [Raft](../labs/raft.md), [gossip](../labs/gossip.md) | [Payment system](../case-studies/payment-system.md), [ticket booking](../case-studies/ticket-booking.md) |
| 8 | Architecture patterns | [Microservices](../patterns/microservices.md), [event-driven](../patterns/event-driven.md), [resilience](../patterns/resilience.md), [Kafka](../papers/kafka.md) | Revisit [queueing](../labs/queueing.md), [tail latency](../labs/tail-latency.md) | [News feed](../case-studies/news-feed.md), [chat](../case-studies/chat-system.md) |
| 9 | Scale and data | [Multi-region & cells](../patterns/multi-region-cells.md), [data pipelines](../patterns/data-pipelines.md), [GFS & MapReduce](../papers/gfs-mapreduce.md), [Bigtable](../papers/bigtable.md) | — | [Video streaming](../case-studies/video-streaming.md), [ad click aggregation](../case-studies/ad-click-aggregation.md) |
| 10 | Operations | [Observability](../operations/observability.md), [SRE](../operations/sre.md), [deployment](../operations/deployment.md), [capacity & cost](../operations/capacity-cost.md), [security](../operations/security.md) | Revisit [availability](../labs/availability.md), [autoscaling](../labs/autoscaling.md) | [Metrics & monitoring](../case-studies/metrics-monitoring.md), [ride hailing](../case-studies/ride-hailing.md) |
| 11 | Real systems | [Real world](../real-world/index.md) pages, [Borg](../papers/borg.md), [TAO](../papers/tao-memcache.md), [Aurora](../papers/aurora.md), [Cassandra](../papers/cassandra.md) | — | [File sync](../case-studies/file-sync.md), [collaborative editor](../case-studies/collaborative-editor.md), [LLM serving](../case-studies/llm-serving.md) |
| 12 | Interview and judgment | [Interview](../interview/index.md) section, [Staff+ page](../interview/staff-principal.md), [cheat sheet](../reference/cheatsheet.md) | All labs: predict-then-verify review | Three mixed mocks from the [question bank](../interview/question-bank.md), one with a partner |

Remaining case studies ([typeahead](../case-studies/typeahead.md),
[search engine](../case-studies/search-engine.md), [proximity](../case-studies/proximity-service.md),
[object store](../case-studies/object-store.md), [job scheduler](../case-studies/job-scheduler.md),
[message queue](../case-studies/distributed-message-queue.md),
[leaderboard](../case-studies/leaderboard-top-k.md), and the newer
[video conferencing](../case-studies/video-conferencing.md),
[multiplayer game](../case-studies/multiplayer-game.md),
[comments & voting](../case-studies/comments-voting.md), [fraud detection](../case-studies/fraud-detection.md),
[workflow engine](../case-studies/workflow-engine.md),
[container orchestrator](../case-studies/container-orchestrator.md),
[logging](../case-studies/logging-platform.md), [tracing](../case-studies/distributed-tracing.md),
[authentication & SSO](../case-studies/auth-sso.md), [authorization](../case-studies/authorization-service.md),
[experimentation](../case-studies/experimentation-platform.md) and
[data lakehouse](../case-studies/data-lakehouse.md)) make good extra sessions in any week after their
building blocks are covered. Do the [sharding](../labs/sharding.md) and [CRDT](../labs/crdt.md) labs
alongside weeks 4 and 7.

## The 4-week interview sprint

About 10–12 hours per week. The emphasis shifts from reading to timed practice quickly.

| Week | Days 1–2 | Days 3–4 | Days 5–7 |
|---|---|---|---|
| 1 — Toolkit | [Framework](framework.md), [latency](../foundations/latency-numbers.md), [estimation](../foundations/estimation.md) + [lab](../labs/estimation-calculator.md) | [Availability](../foundations/availability-slos.md), [load balancing](../building-blocks/load-balancing.md), [caching](../building-blocks/caching.md), [CDN](../building-blocks/cdn.md) | [Relational](../building-blocks/databases-relational.md) and [NoSQL](../building-blocks/databases-nosql.md); mock: [URL shortener](../case-studies/url-shortener.md) |
| 2 — Data at scale | [Replication](../building-blocks/replication.md), [partitioning](../building-blocks/partitioning.md) + [lab](../labs/consistent-hashing.md) | [Messaging](../building-blocks/messaging.md), [CAP & PACELC](../distributed/cap-pacelc.md), [rate limiting](../building-blocks/rate-limiting.md) | Mocks: [rate limiter](../case-studies/rate-limiter.md), [news feed](../case-studies/news-feed.md), [chat](../case-studies/chat-system.md) |
| 3 — Breadth | Mocks: [video streaming](../case-studies/video-streaming.md), [typeahead](../case-studies/typeahead.md) | Mocks: [ride hailing](../case-studies/ride-hailing.md), [notification system](../case-studies/notification-system.md) | Mocks: [ticket booking](../case-studies/ticket-booking.md), [payment system](../case-studies/payment-system.md), [web crawler](../case-studies/web-crawler.md) |
| 4 — Polish | [Playbook](../interview/playbook.md), [level signals](../interview/level-signals.md), [mock transcript](../interview/mock-interview.md) | [Trade-off cheat sheet](../interview/tradeoffs-cheatsheet.md), [common mistakes](../interview/common-mistakes.md), [resilience](../patterns/resilience.md) | Daily mixed mocks from the [question bank](../interview/question-bank.md); final review with the [cheat sheet](../reference/cheatsheet.md) |

Sprint rules: every mock is timed at 45 minutes and done **before** reading the case study; after each,
write three things you missed. Do flashcards for 10 minutes every day. If you are interviewing for staff
level or above, replace two week-3 mocks with [multi-region & cells](../patterns/multi-region-cells.md)
and the [Staff+ page](../interview/staff-principal.md).

## Self-assessment skills matrix

Rate yourself on each row. Most strong senior engineers are "competent" across the board and "expert" in
two or three rows; staff and principal engineers are expert in most and can teach all of them.

| Topic | Novice | Competent | Expert |
|---|---|---|---|
| **Estimation** | Avoids numbers or gets units wrong | Produces QPS, storage and bandwidth correctly in 5 minutes | Uses numbers to kill options early; estimates cost and identifies the assumption that matters most |
| **Requirements and scoping** | Starts drawing immediately | Asks good clarifying questions and writes requirements | Finds the real problem behind the prompt; defines non-goals that simplify the design |
| **Data modeling and store choice** | Picks a database by familiarity | Derives the store from access patterns; names a partition key | Anticipates hot spots, schema evolution and migration costs; chooses per data type |
| **Caching** | "Add Redis" | Chooses a pattern, TTLs and invalidation; handles stampedes | Reasons about consistency of cached data, hit-rate economics and cold-start failure modes |
| **Replication and partitioning** | Knows the words | Explains leader-follower vs leaderless and consistent hashing | Designs rebalancing, handles skew, and reasons about lag-induced anomalies |
| **Consistency and consensus** | Treats CAP as "pick two" | Chooses consistency per operation; explains quorums and Raft | Proves invariants hold under partitions; knows where consensus is and is not needed |
| **Messaging and async design** | Uses queues as magic buffers | Handles ordering, retries, idempotency and dead-letter queues | Designs exactly-once effects end to end, back-pressure, and replay/migration strategies |
| **API design** | CRUD endpoints only | Pagination, idempotency keys, versioning, error models | Designs for evolution and backward compatibility across many clients and teams |
| **Reliability and SLOs** | "It should be highly available" | Computes availability, defines SLIs/SLOs, adds redundancy | Designs blast-radius isolation, error budget policies, graceful degradation |
| **Observability and operations** | Logs everything, alerts on CPU | Metrics, traces, SLO-based alerts, runbooks | Designs for debuggability; operational cost is a first-class design input |
| **Scaling and evolution** | Designs the end state only | Explains what breaks at 10x and the fix | Plans reversible migrations from v1 to v3 with rollouts, dual writes and backfills |
| **Cost** | Ignores it | Estimates storage, compute and egress cost | Makes cost trade-offs explicit and finds order-of-magnitude savings |
| **Security and privacy** | Mentions HTTPS | Authn/authz, encryption, secrets, PII handling | Threat-models the design; designs tenant isolation and data deletion |
| **Communication** | Monologue or silence | Structured, checks in, uses diagrams and tables | Drives alignment across teams via written design docs; handles disagreement with evidence |

!!! tip "Principal's lens"
    The matrix rows near the bottom — evolution, cost, security, communication — are what separate staff
    and principal engineers from strong seniors, and they are the rows people neglect because they feel
    "soft." They are not: a migration plan, a cost model and a design doc are concrete artifacts you can
    practice producing every week. Budget at least a quarter of your study time for them once you pass
    the Stage 2 exit test.
