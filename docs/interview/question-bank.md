# Question Bank

!!! abstract "In one minute"
    131 system design prompts across ten categories, each with a difficulty rating and the key
    insight it tests. The "key insight" is the thing that separates a generic answer from a good
    one: the hard part an interviewer is waiting to see you find. Where this site has a full case
    study, the prompt links to it. Use the bank for timed mocks: pick a prompt, set a 45-minute
    timer, follow the [playbook](playbook.md), then compare your answer with the key insight and the
    linked case study.

## How to use the bank

- **Difficulty** reflects how many hard sub-problems the prompt contains and how much depth is
  expected, not how famous it is. **Easy** prompts have one central challenge; **Medium** have two or
  three; **Hard** require real distributed-systems depth (consistency, consensus, global scale) or
  several interacting hard problems.
- **Many prompts are the same problem in disguise.** "Design Twitter", "Design Instagram feed" and
  "Design LinkedIn feed" all test fan-out. Once you've mastered one archetype, practice variants
  to learn which details change the answer.
- **Rotate categories.** Product-oriented interviews lean toward social, messaging, media and
  commerce; infrastructure interviews lean toward the infrastructure and data categories.
- **Practice the "key insight" first.** Before attempting a full mock, try explaining each key
  insight in two minutes. If you can't, study the related building block.

!!! tip "A suggested 8-week rotation"
    Weeks 1–2: the Easy prompts in each category. Weeks 3–5: one Medium per category per week.
    Weeks 6–8: Hard prompts, timed, with a peer acting as interviewer. Track your progress in the
    [Progress Tracker](../practice/progress.md).

## The ten archetypes

Most prompts reduce to one or more of these core problems. Recognizing the archetype in the first
minute tells you where the deep dive will be.

| Archetype | The core problem | Representative case study |
|---|---|---|
| Fan-out | Delivering one write to many readers | [News Feed](../case-studies/news-feed.md) |
| Real-time connections | Routing messages to stateful connections | [Chat System](../case-studies/chat-system.md) |
| Contention | Many writers competing for scarce items | [Ticket Booking](../case-studies/ticket-booking.md) |
| Money movement | Correctness, idempotency, reconciliation | [Payment System](../case-studies/payment-system.md) |
| Geospatial | Indexing and querying moving points | [Proximity Service](../case-studies/proximity-service.md) |
| High-volume aggregation | Counting and aggregating streams | [Ad Click Aggregation](../case-studies/ad-click-aggregation.md) |
| Large blobs | Storing and serving big files | [Object Store](../case-studies/object-store.md) |
| Storage engine | Building the database itself | [Key-Value Store](../case-studies/key-value-store.md) |
| Coordination | Scheduling, leases, leader election | [Job Scheduler](../case-studies/job-scheduler.md) |
| Search and ranking | Indexing, retrieval, relevance | [Web Search Engine](../case-studies/search-engine.md) |

---

## 1. Social and content

| # | Question | Difficulty | Key insight / what it tests |
|---|---|---|---|
| 1 | Design a Twitter/X-style home timeline ([case study](../case-studies/news-feed.md)) | Medium | Fan-out on write vs read; hybrid for celebrities; timeline cache sizing |
| 2 | Design the Instagram feed with ranking | Hard | Candidate generation then ranking; precomputed candidates plus online scoring within a latency budget; see [Photo Sharing](../case-studies/photo-sharing.md) and [Recommendation System](../case-studies/recommendation-system.md) |
| 3 | Design a like/reaction counter for posts ([case study](../case-studies/distributed-counter.md)) | Easy | Hot keys on viral posts; sharded counters; approximate display counts vs exact storage |
| 4 | Design comments with threaded replies ([case study](../case-studies/comments-voting.md)) | Medium | Tree storage (adjacency list vs materialized path); budgeted rendering of nested data with "load more" stubs; hot threads |
| 5 | Design a follow graph service ([case study](../case-studies/social-graph.md)) | Medium | Bidirectional edges, high-degree nodes, "do I follow X" as a point lookup; see [TAO](../papers/tao-memcache.md) |
| 6 | Design "People You May Know" | Hard | Friends-of-friends explosion; offline batch candidate generation; ranking; freshness trade-off; see [Social Graph](../case-studies/social-graph.md) |
| 7 | Design Instagram/Snapchat Stories (24h expiry) ([case study](../case-studies/photo-sharing.md)) | Medium | TTL-driven storage; seen-state per viewer; media pipeline; tray ordering |
| 8 | Design a hashtag trending service | Medium | Sliding-window heavy hitters; Count-Min Sketch; spam resistance; see [Top-K](../case-studies/leaderboard-top-k.md) |
| 9 | Design Reddit's voting and ranking ([case study](../case-studies/comments-voting.md)) | Medium | One vote per user via the primary key; counts aggregated from a vote log; ranking keys (hot, Wilson lower bound) that change only when votes change |
| 10 | Design a content moderation pipeline | Hard | ML classifiers plus human review queues; latency tiers; appeals; precision/recall trade-off by harm type |
| 11 | Design a mention/@-notification service | Easy | Parsing, fan-out to mentioned users, dedup with notifications; see [Notification System](../case-studies/notification-system.md) |
| 12 | Design a social graph "mutual friends" API | Medium | Set intersection at scale; precomputation vs on-demand; caching for popular pairs; see [Social Graph](../case-studies/social-graph.md) |

## 2. Messaging and real-time

| # | Question | Difficulty | Key insight / what it tests |
|---|---|---|---|
| 13 | Design WhatsApp/Messenger 1:1 chat ([case study](../case-studies/chat-system.md)) | Medium | Connection routing, per-conversation ordering, offline delivery, receipts; see [WhatsApp](../real-world/whatsapp.md) |
| 14 | Design group chat with up to 100K members ([case study](../case-studies/community-chat.md)) | Hard | Fan-out to large groups; read pointers instead of per-member copies; see [Discord](../real-world/discord.md) |
| 15 | Design Slack (channels, threads, search) | Hard | Workspace partitioning, message search, presence at scale; see [Community Chat](../case-studies/community-chat.md) and [Slack](../real-world/slack.md) |
| 16 | Design a presence (online/offline) service | Medium | Heartbeats vs connection events; fan-out of presence changes; deliberate staleness |
| 17 | Design a notification system ([case study](../case-studies/notification-system.md)) | Medium | Priority isolation, provider failover, idempotency, user preferences, rate caps |
| 18 | Design end-to-end encrypted messaging | Hard | Key distribution, multi-device, server can't read content so search/moderation move to client |
| 19 | Design a live comments feed for a live video ([case study](../case-studies/live-streaming.md)) | Medium | Massive fan-out with tolerance for sampling; pub/sub per stream; rate-limited display |
| 20 | Design typing indicators and read receipts | Easy | Ephemeral, lossy signals; don't persist; throttle updates |
| 21 | Design a push notification gateway (APNs/FCM-like) | Hard | Millions of persistent device connections; store-and-forward; collapse keys |
| 22 | Design a multiplayer game server for real-time matches ([case study](../case-studies/multiplayer-game.md)) | Hard | Authoritative server, tick rate, UDP, client-side prediction and lag compensation, per-match server fleets |
| 23 | Design an email service (Gmail-like) at a high level ([case study](../case-studies/email-service.md)) | Hard | Mailbox storage, spam filtering, search, IMAP sync semantics, huge long tail of storage |
| 24 | Design matchmaking for a competitive online game | Medium | Queue time vs match quality; constraints that widen over time; atomic ticket claims so no player lands in two matches; see [Multiplayer Game Backend](../case-studies/multiplayer-game.md) |
| 25 | Design Zoom/Google Meet video conferencing ([case study](../case-studies/video-conferencing.md)) | Hard | SFU rather than mesh or MCU; ICE/STUN/TURN for NAT traversal; simulcast or SVC with per-receiver congestion control; cascaded SFUs across regions |
| 26 | Design a company all-hands: 4 speakers, 5,000 viewers | Medium | Speakers on interactive SFUs, viewers on receive-only fan-out SFUs fed by cascade links; switch to LL-HLS through a CDN when sub-second latency is not needed; see [Video Conferencing](../case-studies/video-conferencing.md) and [Live Streaming](../case-studies/live-streaming.md) |

## 3. Media and content delivery

| # | Question | Difficulty | Key insight / what it tests |
|---|---|---|---|
| 27 | Design YouTube/Netflix video streaming ([case study](../case-studies/video-streaming.md)) | Hard | Transcoding pipeline, adaptive bitrate, CDN offload as the dominant cost lever; see [Netflix](../real-world/netflix.md) |
| 28 | Design Dropbox/Google Drive file sync ([case study](../case-studies/file-sync.md)) | Hard | Chunking and content-addressed dedup, delta sync, conflict handling, metadata consistency |
| 29 | Design an image hosting service (Imgur-like) | Easy | Object storage plus CDN; thumbnail generation; metadata in a database; see [Photo Sharing](../case-studies/photo-sharing.md) |
| 30 | Design Spotify music streaming | Medium | Small files, high cache hit ratio, offline downloads with DRM, licensing by region |
| 31 | Design a live streaming platform (Twitch-like) ([case study](../case-studies/live-streaming.md)) | Hard | Ingest to transcode in seconds; low-latency HLS vs WebRTC trade-off; fan-out through CDN |
| 32 | Design Google Photos (upload, search by content) | Hard | Upload resilience, ML-derived indexes, storage tiers, dedup |
| 33 | Design a Pastebin ([case study](../case-studies/pastebin.md)) | Easy | Key generation, size limits, expiry, abuse; close relative of the [URL Shortener](../case-studies/url-shortener.md) |
| 34 | Design a podcast platform | Medium | RSS ingestion at scale, polling efficiency, download analytics |
| 35 | Design a collaborative document editor ([case study](../case-studies/collaborative-editor.md)) | Hard | OT vs CRDT, per-document sequencer, presence, offline edits; see [Figma](../real-world/figma.md) |
| 36 | Design an image/video thumbnail and processing service | Medium | Async job pipeline, idempotent workers, priority for user-visible jobs |
| 37 | Design a CDN ([case study](../case-studies/cdn.md)) | Hard | Tiered caching, cache key design, purge propagation, request routing via DNS/anycast |

## 4. Commerce and payments

| # | Question | Difficulty | Key insight / what it tests |
|---|---|---|---|
| 38 | Design a payment system ([case study](../case-studies/payment-system.md)) | Hard | Idempotency keys, double-entry ledger, PSP integration, reconciliation; see [Stripe](../real-world/stripe.md) |
| 39 | Design Ticketmaster for a hot concert ([case study](../case-studies/ticket-booking.md)) | Hard | Contention on scarce seats, holds with expiry, virtual waiting room |
| 40 | Design a flash sale system ([case study](../case-studies/ecommerce-checkout.md)) | Hard | Pre-allocated inventory tokens, queue-based admission, avoiding database hot rows |
| 41 | Design an e-commerce product catalog | Medium | Read-heavy, denormalized views, search index sync, per-seller updates |
| 42 | Design a shopping cart | Easy | Availability over consistency (AP cart); merge on login; see [Dynamo](../papers/dynamo.md) |
| 43 | Design order management and checkout ([case study](../case-studies/ecommerce-checkout.md)) | Medium | Saga across inventory, payment and shipping; compensations; state machine |
| 44 | Design an inventory system across warehouses | Medium | Reservation vs commit; oversell tolerance; eventual sync with stores; see [E-commerce Checkout](../case-studies/ecommerce-checkout.md) |
| 45 | Design a digital wallet ([case study](../case-studies/digital-wallet.md)) | Hard | Ledger invariants (balances never negative), cross-partition transfers as sagas vs serializable transactions, hot accounts, audit |
| 46 | Design a hotel/Airbnb booking system ([case study](../case-studies/hotel-reservation.md)) | Medium | Date-range availability, double-booking prevention, search over availability |
| 47 | Design a stock exchange matching engine ([case study](../case-studies/stock-exchange.md)) | Hard | Single-threaded deterministic matcher per symbol, sequencing, replay for recovery, microsecond latency |
| 48 | Design a coupon/promotion engine | Medium | Rule evaluation at checkout latency; usage caps under concurrency; abuse |
| 49 | Design a subscription billing system | Medium | Proration, retries for failed payments (dunning), idempotent scheduled charges |
| 50 | Design card-testing detection for a payments API | Medium | Synchronous velocity counters per card, device, IP and merchant; issuer-decline counters; rules that block or challenge before most attempts get through; see [Fraud Detection](../case-studies/fraud-detection.md) |

## 5. Location and marketplace

| # | Question | Difficulty | Key insight / what it tests |
|---|---|---|---|
| 51 | Design Uber/Lyft ([case study](../case-studies/ride-hailing.md)) | Hard | Location ingestion at high write rates, geospatial index, matching, trip state machine; see [Uber](../real-world/uber.md) |
| 52 | Design Yelp/nearby places ([case study](../case-studies/proximity-service.md)) | Medium | Geohash vs quadtree; read-heavy static data; caching by cell |
| 53 | Design a food delivery platform (DoorDash-like) ([case study](../case-studies/food-delivery.md)) | Hard | Three-sided marketplace; dispatch optimization; ETA prediction; order state |
| 54 | Design a "find nearby friends" feature | Medium | Moving points, pub/sub per geo cell, privacy and update throttling; see [Geospatial Indexing](../building-blocks/geospatial.md) |
| 55 | Design Google Maps routing at a high level ([case study](../case-studies/maps-navigation.md)) | Hard | Graph partitioning, precomputed hierarchies (contraction), live traffic overlays |
| 56 | Design a fleet tracking system for delivery trucks | Medium | Time-series location storage, geofencing events, downsampling |
| 57 | Design a surge pricing service | Medium | Supply/demand per cell in sliding windows; stability vs responsiveness |
| 58 | Design an ETA service | Medium | Model serving with fallbacks; caching by route segment; accuracy vs latency; see [Maps & Navigation](../case-studies/maps-navigation.md) |
| 59 | Design a geofencing service | Medium | Point-in-polygon at scale; spatial index of fences; event deduplication; see [Geospatial Indexing](../building-blocks/geospatial.md) |
| 60 | Design a parking or EV-charger availability system | Easy | Real-time availability with staleness, reservations, IoT ingestion |

## 6. Infrastructure

| # | Question | Difficulty | Key insight / what it tests |
|---|---|---|---|
| 61 | Design a URL shortener ([case study](../case-studies/url-shortener.md)) | Easy | ID generation, read-heavy caching, 301 vs 302; see the [mock interview](mock-interview.md) |
| 62 | Design a distributed rate limiter ([case study](../case-studies/rate-limiter.md)) | Medium | Algorithm choice; local vs centralized counters; fail-open vs fail-closed |
| 63 | Design a distributed key-value store ([case study](../case-studies/key-value-store.md)) | Hard | Partitioning, replication, quorums, conflict resolution, storage engine |
| 64 | Design a unique ID generator ([case study](../case-studies/unique-id-generator.md)) | Easy | Coordination-free uniqueness, time ordering, clock skew |
| 65 | Design a distributed cache ([case study](../case-studies/distributed-cache.md)) | Medium | Consistent hashing, hot keys, replication vs none, eviction |
| 66 | Design a distributed message queue ([case study](../case-studies/distributed-message-queue.md)) | Hard | Partitioned log, replication with ISR, consumer groups, retention; see [Kafka](../papers/kafka.md) |
| 67 | Design an S3-like object store ([case study](../case-studies/object-store.md)) | Hard | Metadata vs data planes, erasure coding, durability math, listing at scale |
| 68 | Design a distributed job scheduler ([case study](../case-studies/job-scheduler.md)) | Hard | One owner per run via leases and fencing, idempotent jobs (effectively-once), time-bucketed scanning, retries; see [Borg](../papers/borg.md) |
| 69 | Design a web crawler ([case study](../case-studies/web-crawler.md)) | Medium | URL frontier with politeness, dedup with Bloom filters, DNS caching |
| 70 | Design a distributed lock service ([case study](../case-studies/lock-service.md)) | Hard | Consensus-backed leases, fencing tokens, session expiry; see [Chubby & ZooKeeper](../papers/chubby-zookeeper.md) and [Distributed Locks](../building-blocks/distributed-locks.md) |
| 71 | Design a service discovery system | Medium | Registration and health, CP vs AP registry trade-off, client caching |
| 72 | Design a config management / feature flag system ([case study](../case-studies/feature-flags.md)) | Medium | Fast global propagation, safe rollout of config, local fallback when the service is down |
| 73 | Design a load balancer ([building block](../building-blocks/load-balancing.md)) | Medium | L4 vs L7, health checks, connection draining, consistent hashing for affinity |
| 74 | Design a DNS service ([case study](../case-studies/dns.md)) | Hard | Hierarchical caching, TTL trade-offs, anycast, DDoS resilience |
| 75 | Design an API gateway | Medium | Auth, rate limiting, routing, and keeping the gateway from becoming a SPOF or monolith |
| 76 | Design a secrets management service | Hard | Encryption hierarchy (envelope encryption), access audit, rotation, availability vs security |
| 77 | Design a container orchestrator (Kubernetes-like) ([case study](../case-studies/container-orchestrator.md)) | Hard | Declarative reconciliation loops, scheduling, control plane consistency |
| 78 | Design a cluster scheduler that places containers on 5,000 machines | Hard | Filter, score, bind; spreading across zones; priorities and preemption; why one consistent control plane caps cluster size; see [Container Orchestrator](../case-studies/container-orchestrator.md) |
| 79 | Design a durable workflow engine (Temporal-like) ([case study](../case-studies/workflow-engine.md)) | Hard | Event history with deterministic replay; idempotent activities; durable timers; history shards fixed up front; sagas |

## 7. Data and analytics

| # | Question | Difficulty | Key insight / what it tests |
|---|---|---|---|
| 80 | Design metrics and monitoring ([case study](../case-studies/metrics-monitoring.md)) | Hard | Time-series compression, cardinality control, push vs pull, downsampling |
| 81 | Design ad click aggregation ([case study](../case-studies/ad-click-aggregation.md)) | Hard | Stream processing with windows, exactly-once counting, reconciliation with batch |
| 82 | Design a real-time leaderboard ([case study](../case-studies/leaderboard-top-k.md)) | Medium | Sorted sets, sharding a global ranking, approximate rank for the long tail |
| 83 | Design top-K heavy hitters over a stream | Medium | Count-Min Sketch plus heap; accuracy bounds; merging across partitions |
| 84 | Design a log aggregation and search system ([case study](../case-studies/logging-platform.md)) | Hard | Ingestion buffering, indexing cost vs query flexibility, retention tiers |
| 85 | Design a distributed tracing system ([case study](../case-studies/distributed-tracing.md)) | Hard | Sampling (head vs tail), context propagation, trace assembly from spans |
| 86 | Design a data warehouse ingestion pipeline (CDC to lake) | Medium | Change data capture, schema evolution, exactly-once into the lake; merge-on-read for frequent updates; see [Data Lakehouse](../case-studies/data-lakehouse.md) |
| 87 | Design an A/B testing platform ([case study](../case-studies/experimentation-platform.md)) | Hard | Deterministic assignment, exposure logging, metric computation, guarding against peeking, sample ratio mismatch checks; see [Feature Flags](../case-studies/feature-flags.md) for deterministic bucketing |
| 88 | Design a web analytics product (page views, unique visitors) | Medium | HyperLogLog for uniques, pre-aggregation by dimension, late data |
| 89 | Design a fraud detection system for transactions ([case study](../case-studies/fraud-detection.md)) | Hard | Real-time features with strict latency budget, rules plus models, feedback loops |
| 90 | Design a search autocomplete ([case study](../case-studies/typeahead.md)) | Medium | Trie or prefix index, precomputed top-K per prefix, update cadence |
| 91 | Design a web search engine ([case study](../case-studies/search-engine.md)) | Hard | Crawl, inverted index sharding (document vs term), ranking, serving tree |
| 92 | Design a time-series database | Hard | Columnar compression, time partitioning, write-optimized storage engine |
| 93 | Design a log search service with per-team cost controls | Medium | Estimate-and-reject query guards, per-tenant quotas and fair queuing, label cardinality limits, drop vs block under backpressure; see [Logging Platform](../case-studies/logging-platform.md) |
| 94 | Design tail-based sampling for a tracing pipeline | Medium | Trace-ID-aware routing to a stateful collector tier, decision wait and late spans, RED metrics from 100% of spans before sampling; see [Distributed Tracing](../case-studies/distributed-tracing.md) |
| 95 | Design a lakehouse analytics platform (Snowflake/Databricks-like) ([case study](../case-studies/data-lakehouse.md)) | Hard | Separate storage and compute; table-format commits by atomic pointer swap; file layout, clustering and compaction; copy-on-write vs merge-on-read; governance |
| 96 | Design experiment analysis for a two-sided marketplace | Hard | Interference between users who share supply; switchback or cluster randomization; lower power; see [Experimentation Platform](../case-studies/experimentation-platform.md) |

## 8. ML and AI systems

| # | Question | Difficulty | Key insight / what it tests |
|---|---|---|---|
| 97 | Design an LLM inference platform ([case study](../case-studies/llm-serving.md)) | Hard | GPU batching, KV-cache memory, token streaming, routing by model and SLO tier |
| 98 | Design a recommendation system (videos or products) ([case study](../case-studies/recommendation-system.md)) | Hard | Two-stage retrieval and ranking, feature freshness, cold start, feedback loops |
| 99 | Design a feature store | Hard | Online/offline consistency, point-in-time correctness for training, low-latency serving; see [Recommendation System](../case-studies/recommendation-system.md) |
| 100 | Design a retrieval-augmented generation (RAG) system over company docs ([case study](../case-studies/rag-platform.md)) | Medium | Chunking, embedding index, hybrid search, permission filtering at retrieval time |
| 101 | Design a vector similarity search service ([case study](../case-studies/vector-database.md)) | Hard | ANN indexes (graph or IVF) with recall/latency trade-off, sharding, filtering; see [RAG Platform](../case-studies/rag-platform.md) |
| 102 | Design an ML model training platform | Hard | Job scheduling on scarce accelerators, checkpointing, data pipeline throughput |
| 103 | Design model deployment with canaries and shadow traffic | Medium | Comparing model outputs safely, rollback, online metrics vs offline metrics |
| 104 | Design an AI chat assistant product (conversation history, tools) | Medium | Conversation storage, context window management, tool-call orchestration, cost per request |
| 105 | Design an ML-based spam filter for a messaging platform | Medium | Latency budget inline vs async, adversarial adaptation, false-positive cost |
| 106 | Design a content embedding pipeline for billions of items | Medium | Batch backfill vs incremental updates, model version migration, index rebuild |
| 107 | Design a GPU cluster scheduler for inference and training | Hard | Bin packing with heterogeneous hardware, preemption, priority, utilization vs latency |
| 108 | Design an AI agent that can act on customer accounts (refunds, rebooking) | Hard | The user's own permissions on every tool call; idempotent actions; approval for irreversible steps; step and spend limits; resumable runs; see [Workflow Engine](../case-studies/workflow-engine.md) |
| 109 | Design a cloud coding agent that turns a ticket into a pull request | Hard | Sandboxed execution of untrusted code, egress control, short-lived credentials, checkpoints for long runs, tests as the success signal; see [CI/CD Platform](../case-studies/ci-cd-platform.md) |
| 110 | Design an LLM gateway for a company with 50 product teams | Medium | Token budgets and cost attribution per team; provider failover that is evaluated, not assumed; caching; redacted logs; not becoming a single point of failure |
| 111 | Design evaluation and monitoring for an LLM feature | Medium | Golden sets, judges calibrated against humans, release gates, online signals, tracing prompt, model and index versions; see [RAG Platform](../case-studies/rag-platform.md) |
| 112 | Design a real-time voice assistant | Hard | A sub-second budget split across speech recognition, model and speech synthesis; streaming every stage; barge-in and turn detection; see [Video Conferencing](../case-studies/video-conferencing.md) for media transport |

## 9. Developer tools and platforms

| # | Question | Difficulty | Key insight / what it tests |
|---|---|---|---|
| 113 | Design a CI/CD system ([case study](../case-studies/ci-cd-platform.md)) | Medium | Build queue, hermetic caching, artifact storage, deploy pipelines with gates |
| 114 | Design GitHub-style code hosting | Hard | Git object storage, replication of repositories, PR metadata, large monorepos |
| 115 | Design a code search engine | Hard | Trigram indexes, incremental indexing, ranking, permissions |
| 116 | Design an online code judge (LeetCode-like) ([case study](../case-studies/code-judge.md)) | Medium | Sandboxed execution, queueing submissions, resource limits, fairness during contests |
| 117 | Design a package registry (npm-like) | Medium | Immutable artifacts, CDN, integrity hashes, supply-chain trust |
| 118 | Design a distributed build cache | Medium | Content-addressed storage, cache key correctness, eviction; see [CI/CD Platform](../case-studies/ci-cd-platform.md) |
| 119 | Design a serverless function platform | Hard | Cold starts, isolation (microVMs), scale-to-zero, request routing; see [Serverless & Edge](../patterns/serverless-edge.md) |
| 120 | Design a web-based IDE with live collaboration | Hard | Remote dev environments, file sync, collaborative editing, resource scheduling |

## 10. Enterprise and SaaS

| # | Question | Difficulty | Key insight / what it tests |
|---|---|---|---|
| 121 | Design a multi-tenant SaaS platform | Hard | Tenant isolation models (silo, pool, bridge), noisy neighbors, per-tenant cost; see [cells](../patterns/multi-region-cells.md) and [Multi-Tenancy](../patterns/multi-tenancy.md) |
| 122 | Design an identity and access management (SSO/OAuth) service ([case study](../case-studies/auth-sso.md)) | Hard | Token issuance and validation, refresh rotation and revocation, signing-key rotation, availability vs security; see [Authorization Service](../case-studies/authorization-service.md) and [Zanzibar](../papers/zanzibar.md) for authorization |
| 123 | Design a calendar with scheduling and invites ([case study](../case-studies/calendar.md)) | Medium | Recurring events, time zones, free/busy queries, invitation fan-out |
| 124 | Design an audit logging system | Medium | Append-only, tamper evidence (hash chains), retention and legal hold, query |
| 125 | Design a document approval workflow engine | Medium | Durable state machines, timers, human tasks, versioned workflow definitions; see [Workflow Orchestration Engine](../case-studies/workflow-engine.md) |
| 126 | Design a customer support ticketing system | Easy | Assignment queues, SLAs with timers, search, multi-channel ingest |
| 127 | Design a usage-based billing/metering system | Hard | Accurate event counting, deduplication, late events, invoices that reconcile |
| 128 | Design a data residency-compliant global SaaS | Hard | Per-region data planes, global control plane, routing by tenant home region |
| 129 | Design Google Drive-style sharing permissions ([case study](../case-studies/authorization-service.md)) | Hard | Relationship tuples with nested groups; consistency tokens so revocations are respected; "list what I can see" filtering; fail closed |
| 130 | Design customer-defined roles for a B2B SaaS | Medium | Roles as data and role bindings as tuples scoped to org, folder or repo; one schema for every tenant; see [Authorization Service](../case-studies/authorization-service.md) |
| 131 | Design passwordless login with passkeys and account recovery | Medium | Why WebAuthn resists phishing; recovery as the weakest link; step-up MFA; credential-stuffing defenses for remaining passwords; see [Authentication & SSO](../case-studies/auth-sso.md) |

---

## Variations interviewers use to raise the difficulty

Once you've designed the base problem, interviewers often add a twist. Practice these:

| Twist | What it forces you to rethink |
|---|---|
| "Now make it multi-region active-active." | Conflict resolution, per-key home regions, replication lag; see [Multi-Region](../patterns/multi-region-cells.md) |
| "Now it must work offline." | Local-first storage, sync protocols, CRDTs; see [CRDTs](../distributed/crdts.md) |
| "A celebrity with 100M followers just posted." | Hot keys and fan-out; hybrid push/pull |
| "We need exactly-once for billing." | Idempotency, transactional outbox, reconciliation |
| "Reduce cost by 50%." | Storage tiers, compression, CDN offload, right-sizing; see [Capacity & Cost](../operations/capacity-cost.md) |
| "A regulator requires data stays in the EU." | Data partitioning by residency, global vs regional services |
| "The database team says you can't add another Postgres cluster." | Working within platform constraints, reusing existing systems |
| "The model provider is down, or just changed the model." | Evaluated fallback model, pinned versions, degraded mode without the model, queued work |
| "Traffic just spiked 20× for an hour." | Load shedding, autoscaling lag, queues as buffers; see [Resilience](../patterns/resilience.md) |

## Check yourself

??? question "Which archetype is 'Design a flash sale system', and where's the deep dive?"
    Contention. The deep dive is avoiding a database hot row for the single item's inventory:
    pre-allocating inventory tokens in a fast store, admitting buyers through a queue, and
    reconciling with the source of truth asynchronously.

??? question "Why does Pastebin look like a URL shortener, and what's different?"
    Both generate short unique keys and serve read-heavy lookups. Pastebin stores the content
    itself (kilobytes to megabytes), so object storage and size limits matter, and abuse and
    expiry are bigger concerns.

??? question "What's the key insight for an A/B testing platform?"
    Deterministic assignment (hash of user and experiment ID) so users stay in one variant
    without storing assignments, plus reliable exposure logging; statistical validity depends on
    the logging being complete and unbiased.

??? question "What's the hard part in 'Design a shopping cart'?"
    Choosing availability over strict consistency: a cart should always accept writes, merging
    concurrent updates rather than rejecting them. This is the original motivation behind
    Dynamo-style systems.
