# Question Bank

!!! abstract "In one minute"
    113 system design prompts across ten categories, each with a difficulty rating and the key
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
| 3 | Design a like/reaction counter for posts | Easy | Hot keys on viral posts; sharded counters; approximate display counts vs exact storage |
| 4 | Design comments with threaded replies | Medium | Tree storage (adjacency list vs materialized path); pagination of nested data; hot threads |
| 5 | Design a follow graph service | Medium | Bidirectional edges, high-degree nodes, "do I follow X" as a point lookup; see [TAO](../papers/tao-memcache.md) |
| 6 | Design "People You May Know" | Hard | Friends-of-friends explosion; offline batch candidate generation; ranking; freshness trade-off |
| 7 | Design Instagram/Snapchat Stories (24h expiry) ([case study](../case-studies/photo-sharing.md)) | Medium | TTL-driven storage; seen-state per viewer; media pipeline; tray ordering |
| 8 | Design a hashtag trending service | Medium | Sliding-window heavy hitters; Count-Min Sketch; spam resistance; see [Top-K](../case-studies/leaderboard-top-k.md) |
| 9 | Design Reddit's voting and ranking | Medium | Time-decayed scores; vote deduplication; recomputation cadence for hot lists |
| 10 | Design a content moderation pipeline | Hard | ML classifiers plus human review queues; latency tiers; appeals; precision/recall trade-off by harm type |
| 11 | Design a mention/@-notification service | Easy | Parsing, fan-out to mentioned users, dedup with notifications; see [Notification System](../case-studies/notification-system.md) |
| 12 | Design a social graph "mutual friends" API | Medium | Set intersection at scale; precomputation vs on-demand; caching for popular pairs |

## 2. Messaging and real-time

| # | Question | Difficulty | Key insight / what it tests |
|---|---|---|---|
| 13 | Design WhatsApp/Messenger 1:1 chat ([case study](../case-studies/chat-system.md)) | Medium | Connection routing, per-conversation ordering, offline delivery, receipts; see [WhatsApp](../real-world/whatsapp.md) |
| 14 | Design group chat with up to 100K members | Hard | Fan-out to large groups; read pointers instead of per-member copies; see [Discord](../real-world/discord.md) |
| 15 | Design Slack (channels, threads, search) | Hard | Workspace partitioning, message search, presence at scale; see [Slack](../real-world/slack.md) |
| 16 | Design a presence (online/offline) service | Medium | Heartbeats vs connection events; fan-out of presence changes; deliberate staleness |
| 17 | Design a notification system ([case study](../case-studies/notification-system.md)) | Medium | Priority isolation, provider failover, idempotency, user preferences, rate caps |
| 18 | Design end-to-end encrypted messaging | Hard | Key distribution, multi-device, server can't read content so search/moderation move to client |
| 19 | Design a live comments feed for a live video ([case study](../case-studies/live-streaming.md)) | Medium | Massive fan-out with tolerance for sampling; pub/sub per stream; rate-limited display |
| 20 | Design typing indicators and read receipts | Easy | Ephemeral, lossy signals; don't persist; throttle updates |
| 21 | Design a push notification gateway (APNs/FCM-like) | Hard | Millions of persistent device connections; store-and-forward; collapse keys |
| 22 | Design a multiplayer game server for real-time matches | Hard | Authoritative server, tick rate, UDP, state sync, region-based matchmaking |
| 23 | Design an email service (Gmail-like) at a high level ([case study](../case-studies/email-service.md)) | Hard | Mailbox storage, spam filtering, search, IMAP sync semantics, huge long tail of storage |

## 3. Media and content delivery

| # | Question | Difficulty | Key insight / what it tests |
|---|---|---|---|
| 24 | Design YouTube/Netflix video streaming ([case study](../case-studies/video-streaming.md)) | Hard | Transcoding pipeline, adaptive bitrate, CDN offload as the dominant cost lever; see [Netflix](../real-world/netflix.md) |
| 25 | Design Dropbox/Google Drive file sync ([case study](../case-studies/file-sync.md)) | Hard | Chunking and content-addressed dedup, delta sync, conflict handling, metadata consistency |
| 26 | Design an image hosting service (Imgur-like) | Easy | Object storage plus CDN; thumbnail generation; metadata in a database; see [Photo Sharing](../case-studies/photo-sharing.md) |
| 27 | Design Spotify music streaming | Medium | Small files, high cache hit ratio, offline downloads with DRM, licensing by region |
| 28 | Design a live streaming platform (Twitch-like) ([case study](../case-studies/live-streaming.md)) | Hard | Ingest to transcode in seconds; low-latency HLS vs WebRTC trade-off; fan-out through CDN |
| 29 | Design Google Photos (upload, search by content) | Hard | Upload resilience, ML-derived indexes, storage tiers, dedup |
| 30 | Design a Pastebin | Easy | Key generation, size limits, expiry, abuse; nearly identical to [URL Shortener](../case-studies/url-shortener.md) |
| 31 | Design a podcast platform | Medium | RSS ingestion at scale, polling efficiency, download analytics |
| 32 | Design a collaborative document editor ([case study](../case-studies/collaborative-editor.md)) | Hard | OT vs CRDT, per-document sequencer, presence, offline edits; see [Figma](../real-world/figma.md) |
| 33 | Design an image/video thumbnail and processing service | Medium | Async job pipeline, idempotent workers, priority for user-visible jobs |
| 34 | Design a CDN ([building block](../building-blocks/cdn.md)) | Hard | Tiered caching, cache key design, purge propagation, request routing via DNS/anycast |

## 4. Commerce and payments

| # | Question | Difficulty | Key insight / what it tests |
|---|---|---|---|
| 35 | Design a payment system ([case study](../case-studies/payment-system.md)) | Hard | Idempotency keys, double-entry ledger, PSP integration, reconciliation; see [Stripe](../real-world/stripe.md) |
| 36 | Design Ticketmaster for a hot concert ([case study](../case-studies/ticket-booking.md)) | Hard | Contention on scarce seats, holds with expiry, virtual waiting room |
| 37 | Design a flash sale system ([case study](../case-studies/ecommerce-checkout.md)) | Hard | Pre-allocated inventory tokens, queue-based admission, avoiding database hot rows |
| 38 | Design an e-commerce product catalog | Medium | Read-heavy, denormalized views, search index sync, per-seller updates |
| 39 | Design a shopping cart | Easy | Availability over consistency (AP cart); merge on login; see [Dynamo](../papers/dynamo.md) |
| 40 | Design order management and checkout ([case study](../case-studies/ecommerce-checkout.md)) | Medium | Saga across inventory, payment and shipping; compensations; state machine |
| 41 | Design an inventory system across warehouses | Medium | Reservation vs commit; oversell tolerance; eventual sync with stores; see [E-commerce Checkout](../case-studies/ecommerce-checkout.md) |
| 42 | Design a digital wallet ([case study](../case-studies/digital-wallet.md)) | Hard | Ledger invariants (balances never negative), cross-partition transfers as sagas vs serializable transactions, hot accounts, audit |
| 43 | Design a hotel/Airbnb booking system | Medium | Date-range availability, double-booking prevention, search over availability |
| 44 | Design a stock exchange matching engine ([case study](../case-studies/stock-exchange.md)) | Hard | Single-threaded deterministic matcher per symbol, sequencing, replay for recovery, microsecond latency |
| 45 | Design a coupon/promotion engine | Medium | Rule evaluation at checkout latency; usage caps under concurrency; abuse |
| 46 | Design a subscription billing system | Medium | Proration, retries for failed payments (dunning), idempotent scheduled charges |

## 5. Location and marketplace

| # | Question | Difficulty | Key insight / what it tests |
|---|---|---|---|
| 47 | Design Uber/Lyft ([case study](../case-studies/ride-hailing.md)) | Hard | Location ingestion at high write rates, geospatial index, matching, trip state machine; see [Uber](../real-world/uber.md) |
| 48 | Design Yelp/nearby places ([case study](../case-studies/proximity-service.md)) | Medium | Geohash vs quadtree; read-heavy static data; caching by cell |
| 49 | Design a food delivery platform (DoorDash-like) ([case study](../case-studies/food-delivery.md)) | Hard | Three-sided marketplace; dispatch optimization; ETA prediction; order state |
| 50 | Design a "find nearby friends" feature | Medium | Moving points, pub/sub per geo cell, privacy and update throttling; see [Geospatial Indexing](../building-blocks/geospatial.md) |
| 51 | Design Google Maps routing at a high level ([case study](../case-studies/maps-navigation.md)) | Hard | Graph partitioning, precomputed hierarchies (contraction), live traffic overlays |
| 52 | Design a fleet tracking system for delivery trucks | Medium | Time-series location storage, geofencing events, downsampling |
| 53 | Design a surge pricing service | Medium | Supply/demand per cell in sliding windows; stability vs responsiveness |
| 54 | Design an ETA service | Medium | Model serving with fallbacks; caching by route segment; accuracy vs latency; see [Maps & Navigation](../case-studies/maps-navigation.md) |
| 55 | Design a geofencing service | Medium | Point-in-polygon at scale; spatial index of fences; event deduplication; see [Geospatial Indexing](../building-blocks/geospatial.md) |
| 56 | Design a parking or EV-charger availability system | Easy | Real-time availability with staleness, reservations, IoT ingestion |

## 6. Infrastructure

| # | Question | Difficulty | Key insight / what it tests |
|---|---|---|---|
| 57 | Design a URL shortener ([case study](../case-studies/url-shortener.md)) | Easy | ID generation, read-heavy caching, 301 vs 302; see the [mock interview](mock-interview.md) |
| 58 | Design a distributed rate limiter ([case study](../case-studies/rate-limiter.md)) | Medium | Algorithm choice; local vs centralized counters; fail-open vs fail-closed |
| 59 | Design a distributed key-value store ([case study](../case-studies/key-value-store.md)) | Hard | Partitioning, replication, quorums, conflict resolution, storage engine |
| 60 | Design a unique ID generator ([case study](../case-studies/unique-id-generator.md)) | Easy | Coordination-free uniqueness, time ordering, clock skew |
| 61 | Design a distributed cache ([case study](../case-studies/distributed-cache.md)) | Medium | Consistent hashing, hot keys, replication vs none, eviction |
| 62 | Design a distributed message queue ([case study](../case-studies/distributed-message-queue.md)) | Hard | Partitioned log, replication with ISR, consumer groups, retention; see [Kafka](../papers/kafka.md) |
| 63 | Design an S3-like object store ([case study](../case-studies/object-store.md)) | Hard | Metadata vs data planes, erasure coding, durability math, listing at scale |
| 64 | Design a distributed job scheduler ([case study](../case-studies/job-scheduler.md)) | Hard | One owner per run via leases and fencing, idempotent jobs (effectively-once), time-bucketed scanning, retries; see [Borg](../papers/borg.md) |
| 65 | Design a web crawler ([case study](../case-studies/web-crawler.md)) | Medium | URL frontier with politeness, dedup with Bloom filters, DNS caching |
| 66 | Design a distributed lock service | Hard | Consensus-backed leases, fencing tokens, session expiry; see [Chubby & ZooKeeper](../papers/chubby-zookeeper.md) and [Distributed Locks](../building-blocks/distributed-locks.md) |
| 67 | Design a service discovery system | Medium | Registration and health, CP vs AP registry trade-off, client caching |
| 68 | Design a config management / feature flag system ([case study](../case-studies/feature-flags.md)) | Medium | Fast global propagation, safe rollout of config, local fallback when the service is down |
| 69 | Design a load balancer ([building block](../building-blocks/load-balancing.md)) | Medium | L4 vs L7, health checks, connection draining, consistent hashing for affinity |
| 70 | Design a DNS service | Hard | Hierarchical caching, TTL trade-offs, anycast, DDoS resilience |
| 71 | Design an API gateway | Medium | Auth, rate limiting, routing, and keeping the gateway from becoming a SPOF or monolith |
| 72 | Design a secrets management service | Hard | Encryption hierarchy (envelope encryption), access audit, rotation, availability vs security |
| 73 | Design a container orchestrator (Kubernetes-like) | Hard | Declarative reconciliation loops, scheduling, control plane consistency |

## 7. Data and analytics

| # | Question | Difficulty | Key insight / what it tests |
|---|---|---|---|
| 74 | Design metrics and monitoring ([case study](../case-studies/metrics-monitoring.md)) | Hard | Time-series compression, cardinality control, push vs pull, downsampling |
| 75 | Design ad click aggregation ([case study](../case-studies/ad-click-aggregation.md)) | Hard | Stream processing with windows, exactly-once counting, reconciliation with batch |
| 76 | Design a real-time leaderboard ([case study](../case-studies/leaderboard-top-k.md)) | Medium | Sorted sets, sharding a global ranking, approximate rank for the long tail |
| 77 | Design top-K heavy hitters over a stream | Medium | Count-Min Sketch plus heap; accuracy bounds; merging across partitions |
| 78 | Design a log aggregation and search system | Hard | Ingestion buffering, indexing cost vs query flexibility, retention tiers |
| 79 | Design a distributed tracing system | Hard | Sampling (head vs tail), context propagation, trace assembly from spans |
| 80 | Design a data warehouse ingestion pipeline (CDC to lake) | Medium | Change data capture, schema evolution, exactly-once into the lake |
| 81 | Design an A/B testing platform | Hard | Deterministic assignment, exposure logging, metric computation, guarding against peeking; see [Feature Flags](../case-studies/feature-flags.md) for deterministic bucketing |
| 82 | Design a web analytics product (page views, unique visitors) | Medium | HyperLogLog for uniques, pre-aggregation by dimension, late data |
| 83 | Design a fraud detection system for transactions | Hard | Real-time features with strict latency budget, rules plus models, feedback loops |
| 84 | Design a search autocomplete ([case study](../case-studies/typeahead.md)) | Medium | Trie or prefix index, precomputed top-K per prefix, update cadence |
| 85 | Design a web search engine ([case study](../case-studies/search-engine.md)) | Hard | Crawl, inverted index sharding (document vs term), ranking, serving tree |
| 86 | Design a time-series database | Hard | Columnar compression, time partitioning, write-optimized storage engine |

## 8. ML and AI systems

| # | Question | Difficulty | Key insight / what it tests |
|---|---|---|---|
| 87 | Design an LLM inference platform ([case study](../case-studies/llm-serving.md)) | Hard | GPU batching, KV-cache memory, token streaming, routing by model and SLO tier |
| 88 | Design a recommendation system (videos or products) ([case study](../case-studies/recommendation-system.md)) | Hard | Two-stage retrieval and ranking, feature freshness, cold start, feedback loops |
| 89 | Design a feature store | Hard | Online/offline consistency, point-in-time correctness for training, low-latency serving; see [Recommendation System](../case-studies/recommendation-system.md) |
| 90 | Design a retrieval-augmented generation (RAG) system over company docs ([case study](../case-studies/rag-platform.md)) | Medium | Chunking, embedding index, hybrid search, permission filtering at retrieval time |
| 91 | Design a vector similarity search service | Hard | ANN indexes (graph or IVF) with recall/latency trade-off, sharding, filtering; see [RAG Platform](../case-studies/rag-platform.md) |
| 92 | Design an ML model training platform | Hard | Job scheduling on scarce accelerators, checkpointing, data pipeline throughput |
| 93 | Design model deployment with canaries and shadow traffic | Medium | Comparing model outputs safely, rollback, online metrics vs offline metrics |
| 94 | Design an AI chat assistant product (conversation history, tools) | Medium | Conversation storage, context window management, tool-call orchestration, cost per request |
| 95 | Design an ML-based spam filter for a messaging platform | Medium | Latency budget inline vs async, adversarial adaptation, false-positive cost |
| 96 | Design a content embedding pipeline for billions of items | Medium | Batch backfill vs incremental updates, model version migration, index rebuild |
| 97 | Design a GPU cluster scheduler for inference and training | Hard | Bin packing with heterogeneous hardware, preemption, priority, utilization vs latency |

## 9. Developer tools and platforms

| # | Question | Difficulty | Key insight / what it tests |
|---|---|---|---|
| 98 | Design a CI/CD system ([case study](../case-studies/ci-cd-platform.md)) | Medium | Build queue, hermetic caching, artifact storage, deploy pipelines with gates |
| 99 | Design GitHub-style code hosting | Hard | Git object storage, replication of repositories, PR metadata, large monorepos |
| 100 | Design a code search engine | Hard | Trigram indexes, incremental indexing, ranking, permissions |
| 101 | Design an online code judge (LeetCode-like) | Medium | Sandboxed execution, queueing submissions, resource limits, fairness during contests |
| 102 | Design a package registry (npm-like) | Medium | Immutable artifacts, CDN, integrity hashes, supply-chain trust |
| 103 | Design a distributed build cache | Medium | Content-addressed storage, cache key correctness, eviction; see [CI/CD Platform](../case-studies/ci-cd-platform.md) |
| 104 | Design a serverless function platform | Hard | Cold starts, isolation (microVMs), scale-to-zero, request routing; see [Serverless & Edge](../patterns/serverless-edge.md) |
| 105 | Design a web-based IDE with live collaboration | Hard | Remote dev environments, file sync, collaborative editing, resource scheduling |

## 10. Enterprise and SaaS

| # | Question | Difficulty | Key insight / what it tests |
|---|---|---|---|
| 106 | Design a multi-tenant SaaS platform | Hard | Tenant isolation models (shared, pooled, siloed), noisy neighbors, per-tenant cost; see [cells](../patterns/multi-region-cells.md) and [Multi-Tenancy](../patterns/multi-tenancy.md) |
| 107 | Design an identity and access management (SSO/OAuth) service | Hard | Token issuance and validation, revocation, availability vs security; see [Security](../operations/security.md), and [Zanzibar](../papers/zanzibar.md) for authorization |
| 108 | Design a calendar with scheduling and invites | Medium | Recurring events, time zones, free/busy queries, invitation fan-out |
| 109 | Design an audit logging system | Medium | Append-only, tamper evidence (hash chains), retention and legal hold, query |
| 110 | Design a document approval workflow engine | Medium | Durable state machines, timers, human tasks, versioned workflow definitions |
| 111 | Design a customer support ticketing system | Easy | Assignment queues, SLAs with timers, search, multi-channel ingest |
| 112 | Design a usage-based billing/metering system | Hard | Accurate event counting, deduplication, late events, invoices that reconcile |
| 113 | Design a data residency-compliant global SaaS | Hard | Per-region data planes, global control plane, routing by tenant home region |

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
