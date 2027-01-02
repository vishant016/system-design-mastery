# Case Studies

!!! abstract "In one minute"
    Sixty end-to-end designs, each written as the answer a strong senior candidate would give in
    a 45-minute interview, plus the layer a principal architect adds on top: migration paths, cost,
    blast radius, and the decisions that are expensive to reverse. Every case study follows the same
    eleven-step skeleton, so after a few you will be able to run the skeleton on a problem you have
    never seen. Do not read them like blog posts. Attempt each one yourself first, then compare.

## How to use these case studies

Reading a polished design gives you the feeling of understanding without the ability to produce one.
The skill an interviewer tests is generative: given a vague prompt, can you choose what matters, size
it, and defend a design under pressure? You only build that by struggling first.

Use this loop for every case study:

1. **Attempt it cold for 45 minutes.** Set a timer. Use a blank page or whiteboard and follow
   [the design framework](../start/framework.md): clarify, requirements, estimates, API, data model,
   high-level diagram, two deep dives, failure modes. Say your reasoning out loud; it feels strange
   and it is exactly what the interview requires.
2. **Write down the three decisions you were least sure about.** These are your learning targets.
3. **Read the case study.** Compare section by section. Where you diverged, decide whether your
   choice was wrong or just different. Many choices are legitimately different; the test is
   whether you named the trade-off.
4. **Read the linked building-block pages** for any mechanism you could not explain from first
   principles (for example, why a token bucket needs atomic read-modify-write, or why a quorum of
   `R + W > N` gives read-your-writes only under certain failure conditions).
5. **Answer the interview follow-ups without peeking**, then expand the answers.
6. **Re-attempt the problem one week later** in 30 minutes. Spaced repetition is what converts a
   design you have read into a design you own. Track this on the
   [progress tracker](../practice/progress.md).

!!! tip "What each case study gives you"
    - A **clarification script**: the questions worth asking and the assumptions to state.
    - **Estimates with the arithmetic shown**, using the shared constants from
      [back-of-the-envelope estimation](../foundations/estimation.md) (1 day ≈ 10⁵ s, peak ≈ 2–3x
      average).
    - **Diagrams**: an architecture flowchart and at least one sequence diagram.
    - **Deep dives** where options are compared in a table and a decision is made, with the
      condition under which you would switch.
    - A **failure-mode table** (failure, impact, detection, mitigation).
    - A **Principal's lens** box: what separates a staff/principal answer from a senior one.
    - **Interview follow-ups** with collapsible answers.

## Suggested order

If you are new to system design interviews, start with the **Classics** in order: they introduce the
building blocks (hashing, caching, queues, quorums, fan-out, persistent connections) that every later
case study reuses. After that, pick sections by the roles you are targeting: infrastructure roles
lean on the **Infrastructure** and **Observability** sets, product roles on **Media & Content** and
**Location & Marketplace**, fintech roles on **Finance & Trading**, security and platform-identity
roles on **Identity & Security**, and ML-platform and data roles on **Data & AI**. Two Classics are
harder than their neighbors: leave the [social graph service](social-graph.md) and
[community chat](community-chat.md) until you are comfortable with the news feed and the chat system.

A good four-week plan for someone with a job, if you only want case studies (for the full site,
follow one of the [learning paths](../start/index.md#choose-a-learning-path)):

| Week | Case studies | Focus skill |
|---|---|---|
| 1 | URL shortener, Pastebin, unique ID generator, rate limiter, key-value store | Estimation, key design, partitioning, quorums |
| 2 | Notification system, news feed, chat system, web crawler | Fan-out, queues, persistent connections, politeness |
| 3 | Two from Media & Content, two from Location & Marketplace, one from Finance & Trading | Blob pipelines, geo-indexing, correctness under contention, ledgers |
| 4 | Two from Infrastructure or Observability, two from Data & AI, then mock interviews | Platform thinking, streaming aggregation, GPU economics |

If you have a fifth week, spend it on the problems that most often separate senior from staff answers:
the [workflow engine](workflow-engine.md) (durable execution and sagas), the
[container orchestrator](container-orchestrator.md) (reconciliation loops),
[authentication and SSO](auth-sso.md) with the [authorization service](authorization-service.md)
(tier-0 dependencies and revocation), and the [experimentation platform](experimentation-platform.md)
(trustworthy measurement).

## Difficulty and topic matrix

Difficulty reflects how much a typical 45-minute interview expects you to cover well, not how hard the
real system is to build (all of them are hard at scale). "Where it shows up" describes the kind of
company where the problem *type* is common; no claim is made about any specific company's question
bank.

| Case study | Difficulty | Key concepts tested | Where the problem type commonly shows up |
|---|---|---|---|
| [URL shortener](url-shortener.md) | Easy | Key generation, base62, read-heavy caching, 301 vs 302, TTL cleanup | Almost everywhere; common as a first or screening design round |
| [Pastebin](pastebin.md) | Medium | Random IDs sized by fill ratio for unlisted pastes, metadata vs object storage, TTL cleanup, CDN caching of immutable content, user-content domain, abuse scanning, GDPR crypto-shredding | Common early-round design; developer-tool, hosting and trust-and-safety teams |
| [Distributed rate limiter](rate-limiter.md) | Medium | Token bucket vs sliding window, atomic counters in Redis, fail-open, multi-region | API platforms, cloud providers, payments and developer-tool companies |
| [Key-value store](key-value-store.md) | Hard | Consistent hashing, N/R/W quorums, hinted handoff, vector clocks, LSM trees, gossip | Infrastructure and database teams at large tech companies |
| [Unique ID generator](unique-id-generator.md) | Easy | Snowflake layout, clock skew, worker-ID leasing, ordering guarantees | Common warm-up or sub-problem at large consumer tech companies |
| [Web crawler](web-crawler.md) | Medium | URL frontier, politeness, dedup with Bloom filters and SimHash, recrawl scheduling | Search, ads and data-platform companies |
| [Notification system](notification-system.md) | Medium | Multi-channel fan-out, preferences, idempotency, provider failover, scheduling | Consumer apps, marketplaces, fintech |
| [News feed](news-feed.md) | Medium | Fan-out on write vs read, celebrity problem, ranking pipeline, cursor pagination | Social and content platforms; very common at large consumer tech companies |
| [Social graph service (TAO-like)](social-graph.md) | Hard | Objects and associations, sharding edges by source, inverse edges, leader/follower cache tiers, read-after-write, celebrity fan-in, friends-of-friends | Social and professional networks; any product with follows, likes or memberships |
| [Chat system](chat-system.md) | Hard | WebSocket gateways, session registry, per-conversation ordering, presence, E2EE | Messaging, collaboration and social companies |
| [Community chat (Discord-like)](community-chat.md) | Hard | Guild-as-actor fan-out, passive sessions, read-state pointers, role-bitset permissions, lazy member lists, gateway resume | Community and collaboration platforms; large-audience real-time fan-out with permission-filtered delivery |
| [Video streaming platform](video-streaming.md) | Hard | Upload pipeline, transcoding DAG, adaptive bitrate, CDN strategy | Media and streaming companies, large consumer platforms |
| [File sync and storage](file-sync.md) | Hard | Chunking, content-addressed dedup, metadata vs blob split, sync conflicts | Productivity and cloud storage companies |
| [Search autocomplete](typeahead.md) | Medium | Tries, top-K precomputation, latency budget, freshness vs cost | Search, e-commerce and consumer apps |
| [Web search engine](search-engine.md) | Hard | Inverted index, sharding by document vs term, ranking, serving tree | Search and large consumer tech companies |
| [Collaborative editor](collaborative-editor.md) | Hard | OT vs CRDTs, presence, document sessions, offline edits | Productivity and design-tool companies |
| [Live streaming and live comments](live-streaming.md) | Hard | Real-time transcoding, LL-HLS latency tiers, segment request coalescing, layered pub/sub fan-out, comment sampling, ingest failover | Streaming, gaming and social platforms; live features in consumer apps |
| [Photo sharing (Instagram-like)](photo-sharing.md) | Medium | Presigned uploads, async image pipeline, content-addressed media, signed CDN URLs, sharded counters, 24-hour TTL stories | Social and content platforms; very common at large consumer tech companies |
| [Email service (Gmail-like)](email-service.md) | Hard | SMTP ingress, SPF/DKIM/DMARC, abuse pipeline, per-user partitioning, immutable bodies with mutable labels, search and sync, sender reputation | Large consumer tech, productivity and communications companies |
| [Calendar and scheduling](calendar.md) | Hard | RRULE expansion and exceptions, wall time plus IANA zone, DST and tzdata updates, free/busy, iTIP copies, sync tokens, reminder spikes, no double-booked rooms | Productivity, collaboration and enterprise SaaS companies |
| [Video conferencing](video-conferencing.md) | Hard | SFU vs mesh vs MCU, ICE/STUN/TURN, simulcast and SVC, congestion control, jitter buffers, cascaded SFUs, E2EE trade-offs | Communications, collaboration and social companies; any product with live calls |
| [Multiplayer game backend](multiplayer-game.md) | Hard | Matchmaking (skill vs queue time), authoritative tick-based servers, client-side prediction and lag compensation, UDP, per-match server fleets, ledger-grade inventory | Gaming companies and platforms; real-time infrastructure teams |
| [Comments and voting (Reddit-like)](comments-voting.md) | Medium | Adjacency-list trees assembled per thread, one vote per user, log-based count aggregation, hot and Wilson-score ranking, hot-thread caching, vote-ring detection | Social, community and content platforms |
| [Ride hailing](ride-hailing.md) | Hard | Geo-indexing, location ingestion, matching, state machines, surge | Mobility, delivery and logistics companies |
| [Proximity service](proximity-service.md) | Medium | Geohash, quadtrees, S2 cells, read-heavy geo queries | Local search, maps, delivery and travel companies |
| [Maps and navigation](maps-navigation.md) | Hard | Vector tile pyramid, contraction hierarchies and CRP, probe-to-speed traffic pipeline, ETAs, rerouting, offline maps | Maps, mobility, delivery and logistics companies |
| [Food delivery](food-delivery.md) | Hard | Three-party order state machine, dispatch and batching, prep-time and ETA prediction, payments and payouts, dinner-peak capacity | Delivery, mobility and marketplace companies |
| [Ticket booking](ticket-booking.md) | Medium | Inventory holds, contention on hot events, idempotency, virtual waiting rooms | Travel, ticketing and e-commerce companies |
| [Hotel reservation](hotel-reservation.md) | Medium | Per-night inventory counters, atomic multi-night holds, overbooking policy, channel-manager sync, search vs booking consistency, payment saga | Travel, hospitality and marketplace companies |
| [E-commerce checkout and inventory](ecommerce-checkout.md) | Hard | Reservation timing, never-oversell on a hot SKU, order saga, idempotent order creation, price consistency, flash-sale isolation | E-commerce, retail and marketplace companies |
| [Payment system](payment-system.md) | Hard | Idempotency keys, double-entry ledger, reconciliation, exactly-once effects | Fintech, payments and e-commerce companies |
| [Digital wallet](digital-wallet.md) | Hard | Partitioned double-entry ledger, cross-partition transfer sagas, event sourcing, hot accounts, reconciliation | Fintech, payments and super-app companies |
| [Stock exchange](stock-exchange.md) | Hard | Order book, price-time priority, single-threaded deterministic matching, sequencer and journal, hot standby, market data fan-out | Trading firms, exchanges and fintech; also infra teams that value low-latency design |
| [Fraud detection](fraud-detection.md) | Hard | Scoring inside a 100 ms authorization budget, velocity counters, feature store and skew, rules plus ML, cost-based thresholds, label delay and selection bias, fail-open fallback | Payments, fintech, marketplaces and e-commerce companies |
| [Distributed message queue](distributed-message-queue.md) | Hard | Partitioned log, replication and ISR, consumer groups, delivery semantics | Infrastructure and cloud companies |
| [CDN](cdn.md) | Hard | Anycast vs GeoDNS, PoP tiers and origin shield, consistent hashing inside a PoP, request coalescing, hit ratio math, second-hit admission, global purge, TLS at scale, staged config rollout | Any design serving static or video content worldwide; edge, DDoS and control-plane blast-radius questions |
| [Global DNS service](dns.md) | Hard | Anycast, zone distribution and static stability, TTLs and negative caching, ECS and geo routing, health-checked failover, DNSSEC, shuffle sharding, safe rollout | Cloud providers, CDN and edge companies; infra and networking roles |
| [Distributed cache](distributed-cache.md) | Medium | Sharding, replication, eviction, hot keys, cache stampede | Almost everywhere; common for backend and infra roles |
| [Distributed counter](distributed-counter.md) | Hard | Row-lock contention math, sharded and salted counters, write-behind buffering, 1M/s hot key, idempotent increments, Kafka + Flink two-stage aggregation, G/PN-Counter CRDTs, HyperLogLog | Social, video and ads platforms; any large consumer product |
| [Distributed lock service](lock-service.md) | Hard | Raft core, sessions and leases, fencing tokens, Redlock debate, herd-free lock queue, watches, client jeopardy/grace period, multi-region cells, why idempotency keys beat locks for payments | Infrastructure, cloud and platform teams; senior and staff rounds |
| [Object store (S3-like)](object-store.md) | Hard | Metadata service, erasure coding, durability math, multipart upload | Cloud providers and storage teams |
| [Distributed job scheduler](job-scheduler.md) | Medium | Leasing, exactly-once-ish execution, time wheels, retries, fairness | Infrastructure, data-platform and SaaS companies |
| [Feature flags and config service](feature-flags.md) | Medium | Local SDK evaluation, SSE streaming with polling fallback, deterministic percentage bucketing, staged config rollout, kill switches, last-known-good | Platform and developer-tool companies; infra roles almost everywhere |
| [CI/CD platform](ci-cd-platform.md) | Hard | Idempotent webhook ingestion, DAG scheduling, fair share and leases, untrusted-code isolation, cache poisoning, deploy approvals and locks | Developer-tool, cloud and platform-engineering teams |
| [Online code judge](code-judge.md) | Medium | Untrusted-code sandboxing (seccomp, cgroups, microVMs), CPU-time limits and fair timing, idempotent verdicts, contest spikes, penalty scoreboards | Developer-tool, education and hiring-platform companies |
| [Workflow orchestration engine](workflow-engine.md) | Hard | Event history and deterministic replay, history shards, task queues, idempotent activities, durable timers, sagas, versioning running code | Platform, fintech and SaaS companies; infra roles that own business-process tooling |
| [Container orchestrator](container-orchestrator.md) | Hard | Declarative desired state, level-triggered reconciliation, filter-score-bind scheduling, node failure and eviction, rolling updates, control-plane limits | Cloud providers, infrastructure and platform-engineering teams |
| [Metrics and monitoring](metrics-monitoring.md) | Medium | Time-series storage, downsampling, cardinality control, alerting pipeline | Infrastructure, observability and cloud companies |
| [Distributed logging platform](logging-platform.md) | Medium | Agents and buffering, drop vs block backpressure, full-text vs label-plus-scan indexing, query cost guards, tiered retention, multi-tenant quotas, PII redaction | Infrastructure, observability and cloud companies |
| [Distributed tracing](distributed-tracing.md) | Medium | Spans and W3C trace context, head vs tail sampling, trace-ID-aware load balancing, span metrics and exemplars, clock skew, overhead budget | Infrastructure, observability and cloud companies |
| [Authentication and SSO](auth-sso.md) | Hard | OIDC and OAuth flows with PKCE, sessions vs stateless tokens, refresh rotation with reuse detection, JWKS key rotation, passkeys, credential stuffing, tier-0 availability | Identity vendors, SaaS, consumer and enterprise platforms; security roles |
| [Authorization service](authorization-service.md) | Hard | RBAC vs ABAC vs ReBAC, Zanzibar-style tuples plus local policy, consistency tokens and revocation, group indexing, "list what I can see", migration from inline checks | SaaS, collaboration and cloud companies; security and platform roles |
| [Leaderboard and top-K](leaderboard-top-k.md) | Medium | Sorted sets, count-min sketch, approximate vs exact top-K, windowing | Gaming, social and analytics companies |
| [Ad click aggregation](ad-click-aggregation.md) | Hard | Stream processing, windowing, exactly-once, late data, reconciliation | Ads, analytics and large consumer tech companies |
| [LLM inference platform](llm-serving.md) | Hard | GPU memory math, continuous batching, KV cache and prefix-aware routing, prefill/decode disaggregation, MoE, cost per token | AI labs, cloud providers and companies shipping AI features |
| [Recommendation system](recommendation-system.md) | Hard | Candidate generation with two towers and ANN, ranking, feature store, training-serving skew, experimentation, cold start, feedback loops, generative recommenders | Social, video, e-commerce and marketplace companies; ML-platform roles |
| [RAG and vector search platform](rag-platform.md) | Hard | Chunking and embedding pipeline, HNSW vs IVF-PQ, hybrid retrieval with RRF, reranking, permission-aware retrieval, deletes, evaluation, agentic retrieval and MCP | Companies shipping AI features, enterprise SaaS and AI platform teams |
| [Vector database](vector-database.md) | Hard | Exact vs approximate search, HNSW, IVF-PQ and DiskANN memory math, filtered search, segment-based updates and deletes, scatter-gather top-k, re-embedding | AI platform teams, database vendors, search and recommendation teams |
| [Experimentation (A/B) platform](experimentation-platform.md) | Hard | Hash-based assignment and layers, exposure logging, metrics pipeline, CUPED, sequential testing, sample ratio mismatch, interference and switchbacks | Consumer tech, marketplaces and data-platform teams |
| [Data lakehouse](data-lakehouse.md) | Hard | Storage-compute separation, Parquet and data skipping, table formats with atomic commits, copy-on-write vs merge-on-read, compaction, governance and cost | Data-platform, analytics and cloud companies |

!!! note "Calibrating difficulty to level"
    The same prompt is asked at every level; the bar moves. A mid-level candidate passes the URL
    shortener with a clean high-level design. A senior candidate is expected to drive the deep dives
    without prompting. A staff or principal candidate is expected to frame the problem in business
    terms, size the cost, propose a phased rollout and say which decisions are one-way doors. See
    [signals by level](../interview/level-signals.md).

## Classics

<div class="grid cards" markdown>

-   :material-link-variant:{ .lg .middle } **URL Shortener**

    ---

    Key generation strategies, base62, redirects and analytics, hot-link caching, abuse defense.

    [:octicons-arrow-right-24: Read](url-shortener.md)

-   :material-clipboard-text-outline:{ .lg .middle } **Pastebin**

    ---

    Unguessable IDs for unlisted pastes, metadata vs object storage, expiry, immutable CDN caching, abuse scanning.

    [:octicons-arrow-right-24: Read](pastebin.md)

-   :material-speedometer:{ .lg .middle } **Distributed Rate Limiter**

    ---

    Algorithms, Redis with Lua, local plus global limits, fail-open vs fail-closed, sub-millisecond budget.

    [:octicons-arrow-right-24: Read](rate-limiter.md)

-   :material-database:{ .lg .middle } **Key-Value Store**

    ---

    A Dynamo-style store: consistent hashing, quorums, hinted handoff, vector clocks, LSM storage.

    [:octicons-arrow-right-24: Read](key-value-store.md)

-   :material-identifier:{ .lg .middle } **Unique ID Generator**

    ---

    64-bit time-ordered IDs without coordination; worker leasing and clock rollback handling.

    [:octicons-arrow-right-24: Read](unique-id-generator.md)

-   :material-spider-web:{ .lg .middle } **Web Crawler**

    ---

    A billion pages a month: URL frontier, politeness, dedup, recrawl scheduling, spider traps.

    [:octicons-arrow-right-24: Read](web-crawler.md)

-   :material-bell-ring:{ .lg .middle } **Notification System**

    ---

    Push, SMS, email and in-app with preferences, idempotency, provider failover and campaigns.

    [:octicons-arrow-right-24: Read](notification-system.md)

-   :material-newspaper-variant-multiple:{ .lg .middle } **News Feed**

    ---

    Fan-out on write vs read, the celebrity problem, ranking pipeline and cursor pagination.

    [:octicons-arrow-right-24: Read](news-feed.md)

-   :material-graph-outline:{ .lg .middle } **Social Graph Service (TAO-like)**

    ---

    Objects and typed edges on the source's shard, leader and follower cache tiers, inverse-edge consistency, celebrities, mutual friends and people-you-may-know.

    [:octicons-arrow-right-24: Read](social-graph.md)

-   :material-chat:{ .lg .middle } **Chat System**

    ---

    WebSocket gateways, per-conversation ordering, multi-device delivery, presence and E2EE.

    [:octicons-arrow-right-24: Read](chat-system.md)

-   :material-forum-outline:{ .lg .middle } **Community Chat (Discord-like)**

    ---

    Million-member servers: escaping quadratic fan-out, read state per user per channel, permission checks on every delivery, a 15M-connection gateway.

    [:octicons-arrow-right-24: Read](community-chat.md)

</div>

## Media & Content

<div class="grid cards" markdown>

-   :material-play-box:{ .lg .middle } **Video Streaming Platform**

    ---

    Upload and transcoding pipeline, adaptive bitrate streaming and CDN economics.

    [:octicons-arrow-right-24: Read](video-streaming.md)

-   :material-folder-sync:{ .lg .middle } **File Sync & Storage**

    ---

    Chunking, content-addressed dedup, metadata service and conflict handling across devices.

    [:octicons-arrow-right-24: Read](file-sync.md)

-   :material-form-textbox:{ .lg .middle } **Search Autocomplete**

    ---

    Prefix lookups in tens of milliseconds, top-K precomputation and freshness trade-offs.

    [:octicons-arrow-right-24: Read](typeahead.md)

-   :material-magnify:{ .lg .middle } **Web Search Engine**

    ---

    Inverted indexes, sharding strategies, ranking and the serving tree.

    [:octicons-arrow-right-24: Read](search-engine.md)

-   :material-file-document-edit:{ .lg .middle } **Collaborative Editor**

    ---

    Operational transformation vs CRDTs, document sessions, presence and offline edits.

    [:octicons-arrow-right-24: Read](collaborative-editor.md)

-   :material-broadcast:{ .lg .middle } **Live Streaming & Live Comments**

    ---

    Real-time transcoding, latency tiers, a million viewers on one segment, and comment fan-out with sampling.

    [:octicons-arrow-right-24: Read](live-streaming.md)

-   :material-image-multiple:{ .lg .middle } **Photo Sharing (Instagram-like)**

    ---

    Async image pipeline, content-addressed media, private CDN URLs, celebrity counters and 24-hour stories.

    [:octicons-arrow-right-24: Read](photo-sharing.md)

-   :material-email-outline:{ .lg .middle } **Email Service (Gmail-like)**

    ---

    SMTP in and out, SPF/DKIM/DMARC, the abuse pipeline, per-user mailboxes, search, sync and sender reputation.

    [:octicons-arrow-right-24: Read](email-service.md)

-   :material-calendar-clock:{ .lg .middle } **Calendar & Scheduling**

    ---

    Recurring events as rules in wall time plus a time zone, "this and following" edits, DST and tzdata changes, free/busy, invitations, reminder spikes and rooms that are never double-booked.

    [:octicons-arrow-right-24: Read](calendar.md)

-   :material-video-account:{ .lg .middle } **Video Conferencing**

    ---

    Signaling plus an SFU media plane: NAT traversal, simulcast and SVC, congestion control, cascaded SFUs and what E2EE costs.

    [:octicons-arrow-right-24: Read](video-conferencing.md)

-   :material-gamepad-variant:{ .lg .middle } **Multiplayer Game Backend**

    ---

    Matchmaking, per-match game server fleets, authoritative netcode with prediction and lag compensation, and a ledger-grade economy.

    [:octicons-arrow-right-24: Read](multiplayer-game.md)

-   :material-forum:{ .lg .middle } **Comments & Voting (Reddit-like)**

    ---

    Threaded comment trees, one vote per user at viral scale, hot and Wilson-score ranking, hot-thread caching and anti-manipulation.

    [:octicons-arrow-right-24: Read](comments-voting.md)

</div>

## Location & Marketplace

<div class="grid cards" markdown>

-   :material-car:{ .lg .middle } **Ride Hailing**

    ---

    Location ingestion, geo-indexing, matching, trip state machines and surge pricing.

    [:octicons-arrow-right-24: Read](ride-hailing.md)

-   :material-map-marker-radius:{ .lg .middle } **Proximity Service**

    ---

    Geohash, quadtrees and S2 cells for "what is near me" at read-heavy scale.

    [:octicons-arrow-right-24: Read](proximity-service.md)

-   :material-map-search:{ .lg .middle } **Maps & Navigation**

    ---

    Tile pyramids, contraction hierarchies, live traffic from GPS probes, ETAs and rerouting.

    [:octicons-arrow-right-24: Read](maps-navigation.md)

-   :material-moped:{ .lg .middle } **Food Delivery**

    ---

    A three-sided marketplace: one order state across three apps, dispatch and batching, prep-time ETAs, the dinner peak.

    [:octicons-arrow-right-24: Read](food-delivery.md)

-   :material-ticket:{ .lg .middle } **Ticket Booking**

    ---

    Seat holds, hot-event contention, idempotent checkout and virtual waiting rooms.

    [:octicons-arrow-right-24: Read](ticket-booking.md)

-   :material-bed:{ .lg .middle } **Hotel Reservation**

    ---

    Per-night room-type inventory with atomic multi-night holds, overbooking as a policy, channel-manager sync and its oversell window, and search that is re-checked at booking.

    [:octicons-arrow-right-24: Read](hotel-reservation.md)

-   :material-cart:{ .lg .middle } **E-commerce Checkout & Inventory**

    ---

    When to reserve stock, never overselling a hot SKU, the order saga and flash-sale isolation.

    [:octicons-arrow-right-24: Read](ecommerce-checkout.md)

</div>

## Finance & Trading

<div class="grid cards" markdown>

-   :material-credit-card-outline:{ .lg .middle } **Payment System**

    ---

    Idempotency, double-entry ledgers, PSP integration and reconciliation.

    [:octicons-arrow-right-24: Read](payment-system.md)

-   :material-wallet:{ .lg .middle } **Digital Wallet**

    ---

    A partitioned double-entry ledger, cross-partition transfer sagas, hot accounts and reconciliation at 1M transfers/s.

    [:octicons-arrow-right-24: Read](digital-wallet.md)

-   :material-finance:{ .lg .middle } **Stock Exchange**

    ---

    Order books, price-time priority, a deterministic single-threaded matching engine, sequencing and market data.

    [:octicons-arrow-right-24: Read](stock-exchange.md)

-   :material-shield-alert:{ .lg .middle } **Fraud Detection**

    ---

    Scoring payments inside the authorization call: velocity counters, feature store, rules plus ML, cost-based thresholds and delayed labels.

    [:octicons-arrow-right-24: Read](fraud-detection.md)

</div>

## Infrastructure

<div class="grid cards" markdown>

-   :material-tray-full:{ .lg .middle } **Distributed Message Queue**

    ---

    A Kafka-like partitioned log: replication, consumer groups and delivery semantics.

    [:octicons-arrow-right-24: Read](distributed-message-queue.md)

-   :material-earth:{ .lg .middle } **CDN (Content Delivery Network)**

    ---

    Design the CDN itself: anycast and PoP tiers, one cache per PoP, origin shielding, global purge, and config pushes that can't take the Internet down.

    [:octicons-arrow-right-24: Read](cdn.md)

-   :material-dns:{ .lg .middle } **Global DNS Service**

    ---

    A Route 53-like authoritative DNS: anycast, zone distribution with static stability, TTLs and negative caching, health-checked routing, DNSSEC, shuffle sharding against DDoS.

    [:octicons-arrow-right-24: Read](dns.md)

-   :material-memory:{ .lg .middle } **Distributed Cache**

    ---

    Sharding, replication, eviction, hot keys and stampede protection.

    [:octicons-arrow-right-24: Read](distributed-cache.md)

-   :material-counter:{ .lg .middle } **Distributed Counter**

    ---

    Views and likes at scale: sharded and salted counters, a 1M/s hot key, idempotent increments, CRDTs, HyperLogLog.

    [:octicons-arrow-right-24: Read](distributed-counter.md)

-   :material-lock-outline:{ .lg .middle } **Distributed Lock Service**

    ---

    A Chubby/ZooKeeper-style service: consensus core, sessions and leases, fencing tokens, herd-free lock queues.

    [:octicons-arrow-right-24: Read](lock-service.md)

-   :material-bucket:{ .lg .middle } **Object Store (S3-like)**

    ---

    Metadata service, erasure coding, durability math and multipart uploads.

    [:octicons-arrow-right-24: Read](object-store.md)

-   :material-calendar-clock:{ .lg .middle } **Distributed Job Scheduler**

    ---

    Leases, retries, time wheels, fairness and at-least-once execution.

    [:octicons-arrow-right-24: Read](job-scheduler.md)

-   :material-toggle-switch:{ .lg .middle } **Feature Flags & Config Service**

    ---

    Local evaluation, streamed updates, percentage rollouts, and treating config changes like deployments.

    [:octicons-arrow-right-24: Read](feature-flags.md)

-   :material-pipe:{ .lg .middle } **CI/CD Platform**

    ---

    Webhook-to-run idempotency, fair scheduling, untrusted-code isolation, cache integrity and gated deploys.

    [:octicons-arrow-right-24: Read](ci-cd-platform.md)

-   :material-code-braces:{ .lg .middle } **Online Code Judge**

    ---

    Run strangers' code safely and fairly: layered sandboxes in microVMs, CPU-time limits, idempotent verdicts over at-least-once queues, and a contest-deadline spike.

    [:octicons-arrow-right-24: Read](code-judge.md)

-   :material-sitemap:{ .lg .middle } **Workflow Orchestration Engine**

    ---

    Durable execution: event history and deterministic replay, idempotent activities, durable timers, sagas and versioning running code.

    [:octicons-arrow-right-24: Read](workflow-engine.md)

-   :material-ship-wheel:{ .lg .middle } **Container Orchestrator**

    ---

    Desired state and reconciliation loops, filter-score-bind scheduling, node failure, rolling updates and control-plane limits.

    [:octicons-arrow-right-24: Read](container-orchestrator.md)

</div>

## Observability

<div class="grid cards" markdown>

-   :material-chart-line:{ .lg .middle } **Metrics & Monitoring**

    ---

    Time-series ingestion and storage, downsampling, cardinality and alerting.

    [:octicons-arrow-right-24: Read](metrics-monitoring.md)

-   :material-text-box-search:{ .lg .middle } **Distributed Logging Platform**

    ---

    Hundreds of TB a day: agents, Kafka buffering, drop vs block, label index plus scan vs full-text, query cost guards and PII redaction.

    [:octicons-arrow-right-24: Read](logging-platform.md)

-   :material-transit-connection-variant:{ .lg .middle } **Distributed Tracing**

    ---

    Spans and trace context through every hop, head vs tail sampling, trace-ID-aware collectors, span metrics, exemplars and clock skew.

    [:octicons-arrow-right-24: Read](distributed-tracing.md)

</div>

## Identity & Security

<div class="grid cards" markdown>

-   :material-account-key:{ .lg .middle } **Authentication & SSO**

    ---

    An OIDC identity provider: sessions vs tokens, refresh rotation, JWKS key rotation, passkeys, credential stuffing and tier-0 availability.

    [:octicons-arrow-right-24: Read](auth-sso.md)

-   :material-shield-lock:{ .lg .middle } **Authorization Service**

    ---

    Drive-style permissions: Zanzibar-style relationships plus local policy, consistency tokens, group indexing and "list what I can see".

    [:octicons-arrow-right-24: Read](authorization-service.md)

</div>

## Data & AI

<div class="grid cards" markdown>

-   :material-trophy:{ .lg .middle } **Leaderboard & Top-K**

    ---

    Sorted sets, approximate heavy hitters, windowed rankings at scale.

    [:octicons-arrow-right-24: Read](leaderboard-top-k.md)

-   :material-cursor-default-click:{ .lg .middle } **Ad Click Aggregation**

    ---

    Streaming aggregation with exactly-once results, late events and reconciliation.

    [:octicons-arrow-right-24: Read](ad-click-aggregation.md)

-   :material-robot:{ .lg .middle } **LLM Inference Platform**

    ---

    GPU memory math, continuous batching, KV cache reuse, disaggregated prefill and decode, MoE and agent traffic.

    [:octicons-arrow-right-24: Read](llm-serving.md)

-   :material-thumb-up-outline:{ .lg .middle } **Recommendation System**

    ---

    The candidate-generation, ranking and re-ranking funnel, feature stores, experiments and cold start.

    [:octicons-arrow-right-24: Read](recommendation-system.md)

-   :material-text-search:{ .lg .middle } **RAG & Vector Search Platform**

    ---

    Chunking and embeddings, hybrid retrieval and reranking, permission-aware search, deletes and evaluation.

    [:octicons-arrow-right-24: Read](rag-platform.md)

-   :material-vector-point:{ .lg .middle } **Vector Database**

    ---

    The storage engine under RAG: HNSW vs IVF-PQ vs DiskANN with memory math, segments for writes and deletes, filtered search, sharding, re-embedding and measuring recall.

    [:octicons-arrow-right-24: Read](vector-database.md)

-   :material-ab-testing:{ .lg .middle } **Experimentation (A/B) Platform**

    ---

    Hash-based assignment, exposure logging, metric pipelines, CUPED and sequential tests, SRM checks and interference.

    [:octicons-arrow-right-24: Read](experimentation-platform.md)

-   :material-warehouse:{ .lg .middle } **Data Lakehouse**

    ---

    Object storage plus Parquet plus an open table format: atomic commits, file layout and compaction, merge-on-read, fast scans and governance.

    [:octicons-arrow-right-24: Read](data-lakehouse.md)

</div>

## Before you start

- Read [the design framework](../start/framework.md) and [the 45-minute playbook](../interview/playbook.md);
  every case study follows that structure.
- Keep the [estimation calculator](../labs/estimation-calculator.md) and
  [latency numbers](../foundations/latency-numbers.md) open while you practice.
- After each attempt, scan [common mistakes](../interview/common-mistakes.md) and check whether you
  made any of them.
