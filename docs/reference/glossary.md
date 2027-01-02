# Glossary

!!! abstract "In one minute"
    Over 380 system design terms, A to Z, each defined in a few sentences in the same sense
    used everywhere else on this site, with a link to the page that explains it in depth. Use
    ++ctrl+f++ or the site search to jump to a term. When two terms are easily confused (partition
    vs network partition, consistency in ACID vs CAP), the definition says so.

[A](#a) · [B](#b) · [C](#c) · [D](#d) · [E](#e) · [F](#f) · [G](#g) · [H](#h) · [I](#i) ·
[J](#j) · [K](#k) · [L](#l) · [M](#m) · [N](#n) · [O](#o) · [P](#p) · [Q](#q) · [R](#r) ·
[S](#s) · [T](#t) · [U](#u) · [V](#v) · [W](#w) · [Z](#z)

## A

ABAC (attribute-based access control)
:   Authorization by policies over attributes of the user, the resource, the action and the context (department, classification, time, MFA status). Fine-grained and expressive, but "list everything I can see" is hard, and the engine needs the relevant facts at evaluation time. Compare RBAC and ReBAC. See [Authorization Service](../case-studies/authorization-service.md) and [Security Architecture](../operations/security.md).

ACID
:   The four guarantees of a database transaction: Atomicity (all or nothing), Consistency (invariants hold), Isolation (concurrent transactions do not see each other's partial work), Durability (committed data survives crashes). "Consistency" here means application invariants, not the C in CAP. See [Relational Databases](../building-blocks/databases-relational.md).

Active-active
:   A deployment where two or more sites (usually regions) serve live traffic simultaneously, each able to take writes. It gives the best availability and latency but forces you to handle write conflicts or partition ownership. See [Multi-Region & Cells](../patterns/multi-region-cells.md).

Active-passive
:   A deployment where one site serves traffic while a standby waits to take over on failure. Simpler than active-active, but failover takes time and the standby may lag (non-zero RPO). See [Multi-Region & Cells](../patterns/multi-region-cells.md).

Admission control
:   Deciding at the front door whether to accept a request at all, based on current load or priority, so that accepted work completes within its deadline. It is the proactive cousin of load shedding. See [Resilience Patterns](../patterns/resilience.md).

AI agent
:   A program in which a language model chooses the next action in a loop: call a tool, read the result, decide again, until the goal or a limit is reached. Contrast with an LLM *workflow*, where code fixes the steps. Agents need step, token and spend limits, idempotent tools, and approval for irreversible actions. See [RAG & Vector Search Platform](../case-studies/rag-platform.md).

Amdahl's law
:   The speedup from parallelizing a task is limited by its serial fraction: if 10% of the work is serial, no number of machines gives more than 10× speedup. It explains why coordination points cap scalability. See [Concurrency & Queueing](../foundations/concurrency-queueing.md).

Anti-entropy
:   A background process in which replicas compare their data (often using Merkle trees) and repair differences, so replicas converge even for keys that are never read. See [Replication](../building-blocks/replication.md) and [Dynamo](../papers/dynamo.md). See also [CRDT Playground](../labs/crdt.md).

Anycast
:   A routing technique in which many servers in different locations announce the same IP address, so the network delivers each packet to the topologically nearest one. CDNs and public DNS resolvers use it for low latency and DDoS absorption. See [Networking](../foundations/networking.md) and [CDN](../building-blocks/cdn.md).

API gateway
:   A reverse proxy at the edge of a service fleet that handles cross-cutting concerns: authentication, rate limiting, routing, request transformation and observability. See [API Gateway, Discovery & Mesh](../building-blocks/gateway-discovery.md).

Append-only log
:   A data structure where records are only ever added at the end and never modified in place. It makes writes sequential (fast), replication simple, and history replayable; Kafka, write-ahead logs and event stores are all append-only logs. See [Messaging](../building-blocks/messaging.md).

Approximate nearest neighbor (ANN) search
:   Finding vectors close to a query vector without comparing it against every stored vector, trading a little recall for orders-of-magnitude lower latency. Graph indexes (HNSW) and clustering-plus-compression indexes (IVF-PQ) are the common families. See [RAG & Vector Search Platform](../case-studies/rag-platform.md) and [Recommendation System](../case-studies/recommendation-system.md).

At-least-once delivery
:   A messaging guarantee that every message is delivered one or more times; duplicates are possible after retries, so consumers must be idempotent. It is the most common practical guarantee. See [Messaging](../building-blocks/messaging.md).

At-most-once delivery
:   A messaging guarantee that a message is delivered zero or one time; nothing is retried, so messages can be lost but never duplicated. Acceptable for metrics or telemetry where a small loss is fine. See [Messaging](../building-blocks/messaging.md).

Autoscaling
:   Automatically adding or removing capacity based on a signal such as CPU, queue depth or request rate. It saves cost but reacts with a delay (often minutes), so it cannot absorb sudden spikes alone. See [Capacity, Performance & Cost](../operations/capacity-cost.md). See also [Autoscaling lab](../labs/autoscaling.md).

Availability
:   The fraction of time (or of requests) a system serves correct responses, usually expressed in "nines": 99.9% allows about 43 minutes of downtime a month. See [Availability, SLIs, SLOs & SLAs](../foundations/availability-slos.md).

Availability zone (AZ)
:   An isolated data center (or group of them) within a cloud region with independent power, cooling and networking, connected to sibling zones by low-latency links. Spreading replicas across zones protects against a single facility failing. See [Multi-Region & Cells](../patterns/multi-region-cells.md).

## B

Back-of-the-envelope estimate
:   A quick order-of-magnitude calculation of QPS, storage, bandwidth or memory, used to decide whether a design is even plausible and where the bottleneck is. See [Estimation](../foundations/estimation.md).

Backfill
:   Reprocessing historical data through a new or fixed pipeline to populate or correct derived data. Backfills must be throttled so they do not starve live traffic. See [Data Pipelines](../patterns/data-pipelines.md).

Backoff (exponential)
:   Waiting progressively longer between retries (for example 100 ms, 200 ms, 400 ms) so that a struggling dependency gets breathing room. Always combine with jitter and a retry cap. See [Resilience Patterns](../patterns/resilience.md).

Backpressure
:   A signal from a slow consumer to its producers to slow down, for example a bounded queue that blocks or rejects when full. Without it, queues grow without bound and latency and memory explode. See [Concurrency & Queueing](../foundations/concurrency-queueing.md).

BASE
:   "Basically Available, Soft state, Eventually consistent": a loose description of systems that favor availability over immediate consistency. It is a philosophy, not a precise guarantee. See [CAP & PACELC](../distributed/cap-pacelc.md).

Batch processing
:   Processing a bounded dataset all at once (for example a nightly job) for high throughput at the cost of freshness. See [Data Pipelines](../patterns/data-pipelines.md).

Blast radius
:   The set of users, requests or systems affected when a component fails or a bad change ships. Cells, shuffle sharding and progressive rollouts exist to shrink it. See [Multi-Region & Cells](../patterns/multi-region-cells.md).

Bloom filter
:   A compact probabilistic set that answers "definitely not present" or "probably present", with a tunable false-positive rate and no false negatives. Used to skip disk reads in LSM trees and to avoid re-crawling URLs. See [Probabilistic Data Structures](../building-blocks/probabilistic.md) and the [Bloom Filter lab](../labs/bloom-filter.md).

Blue-green deployment
:   Running two identical production environments and switching traffic from the old (blue) to the new (green) at once, which allows instant rollback by switching back. It doubles capacity during the switch. See [Deployment & Release Engineering](../operations/deployment.md).

BM25
:   A lexical ranking function that scores a document by how often the query terms appear in it, with diminishing returns for repeats, normalization for document length, and higher weight for rare terms. The default for keyword search and the lexical half of hybrid retrieval. See [Search & Inverted Indexes](../building-blocks/search.md) and [RAG & Vector Search Platform](../case-studies/rag-platform.md).

Bounded staleness
:   A consistency guarantee that reads lag the latest write by no more than a fixed time or number of versions. It gives predictable freshness without the cost of linearizability. See [Consistency Models](../distributed/consistency-models.md).

B-tree
:   A balanced tree of fixed-size pages that keeps keys sorted and supports reads and in-place updates in O(log n) page accesses; the default index structure of relational databases. It favors reads; random writes cost page rewrites. See [Relational Databases & Storage Engines](../building-blocks/databases-relational.md).

Bulkhead
:   Isolating resources (thread pools, connection pools, instances) per dependency or tenant so that one failing part cannot exhaust resources shared by everything else. Named after watertight ship compartments. See [Resilience Patterns](../patterns/resilience.md).

Byzantine fault
:   A failure in which a node behaves arbitrarily or maliciously, including sending conflicting messages. Most datacenter systems assume crash faults only; Byzantine tolerance needs more replicas (3f+1) and is used mainly in blockchains and some safety-critical systems. See [Failure Modes](../distributed/failure-modes.md).

## C

Cache-aside
:   The application reads from the cache, and on a miss reads the database and populates the cache itself; writes go to the database and invalidate the cache entry. The most common caching pattern. See [Caching](../building-blocks/caching.md).

Cache hit ratio
:   The fraction of reads served from cache. Small changes matter: going from 99% to 98% doubles the load on the backing store. See [Caching](../building-blocks/caching.md).

Cache invalidation
:   Removing or updating cached data when the source changes. Hard because of races between concurrent reads and writes, which can leave stale data cached indefinitely without TTLs or versioning. See [Caching](../building-blocks/caching.md).

Cache stampede
:   Many requests miss the cache for the same key at once (often when a hot key expires) and all hit the database together. Mitigate with request coalescing, locking, early probabilistic refresh, or stale-while-revalidate. See [Caching](../building-blocks/caching.md).

Canary release
:   Rolling a change out to a small slice of traffic or hosts first and comparing its metrics with the baseline before going wider. See [Deployment & Release Engineering](../operations/deployment.md).

Candidate generation
:   The first, cheap stage of a recommender or search funnel, which narrows millions of items to a few thousand plausible ones (embeddings with ANN, co-visitation, follows, trending) for a heavier ranking model to score. See [Recommendation System](../case-studies/recommendation-system.md).

CAP theorem
:   During a network partition, a replicated system must choose between consistency (linearizability) and availability (every non-failed node answers). It says nothing about behavior without partitions; see PACELC for that. See [CAP & PACELC](../distributed/cap-pacelc.md).

Cardinality
:   The number of distinct values of something, such as unique users or unique metric label combinations. High-cardinality metric labels (like user ID) can explode the storage of a time-series database. See [Observability](../operations/observability.md) and [Metrics & Monitoring](../case-studies/metrics-monitoring.md).

Causal consistency
:   A guarantee that operations that are causally related (one could have influenced the other) are seen by everyone in the same order, while concurrent operations may be seen in different orders. Roughly the strongest model that can stay available during network partitions. See [Consistency Models](../distributed/consistency-models.md).

CDC (change data capture)
:   Streaming every committed change from a database's log to downstream consumers (caches, search indexes, warehouses). It avoids dual writes and keeps derived stores in sync. See [Event-Driven, CQRS & Event Sourcing](../patterns/event-driven.md).

CDN (content delivery network)
:   A globally distributed set of edge caches that serve content close to users, cutting latency and origin load. See [CDN & Edge](../building-blocks/cdn.md).

Cell-based architecture
:   Splitting a system into many independent, identical copies (cells), each serving a subset of customers, so a failure or bad deploy affects only one cell. See [Multi-Region & Cell-Based Architecture](../patterns/multi-region-cells.md).

Chaos engineering
:   Deliberately injecting failures (killing instances, adding latency, cutting a region) in a controlled way to verify a system tolerates them. See [SRE Practices](../operations/sre.md) and [Netflix](../real-world/netflix.md).

Chargeback
:   A dispute in which the cardholder's bank reverses a card payment and takes the money back from the merchant, usually with a fee. Cardholders typically have about 120 days to dispute, which is why fraud labels arrive months after the payment. See [Fraud Detection](../case-studies/fraud-detection.md).

Checkpoint
:   A saved snapshot of state (in a stream processor, database or consensus log) from which recovery can start instead of replaying everything. See [Data Pipelines](../patterns/data-pipelines.md).

Chunking
:   Splitting documents into passages, typically a few hundred tokens that respect headings and paragraphs, before embedding them. Chunk size trades retrieval precision against lost context. See [RAG & Vector Search Platform](../case-studies/rag-platform.md).

Circuit breaker
:   A wrapper around calls to a dependency that stops calling it (fails fast) after errors exceed a threshold, then periodically probes to see if it has recovered. Prevents wasted work and cascading failure. See [Resilience Patterns](../patterns/resilience.md).

Clearing account
:   A ledger account that holds money in flight between the two legs of a transfer, so each leg is a balanced local transaction and reconciliation can prove the account drains back to zero. See [Digital Wallet](../case-studies/digital-wallet.md).

Client-side prediction
:   A netcode technique in which the game client applies the player's own inputs immediately, running the same simulation code as the server, instead of waiting a round trip. When an authoritative snapshot arrives, the client resets to it and re-applies the inputs the server has not processed yet (server reconciliation). See [Multiplayer Game Backend](../case-studies/multiplayer-game.md).

Clock skew
:   The difference between two machines' clocks at the same instant. Because skew is never zero, wall-clock timestamps cannot safely order events across machines. See [Time, Clocks & Ordering](../distributed/time-clocks.md).

Cold start
:   The extra latency when a new instance, function or cache starts with nothing loaded. Cold caches after a deploy or failover can overload the database. See [Caching](../building-blocks/caching.md). In serverless platforms it is the time to boot a fresh execution environment ([Serverless & Edge](../patterns/serverless-edge.md)); in recommenders it means a new user or item with no history ([Recommendation System](../case-studies/recommendation-system.md)).

Columnar storage
:   Storing each column of a table contiguously, which compresses well and lets analytical queries read only the columns they need. The basis of data warehouses; poor for single-row lookups. See [Data Pipelines](../patterns/data-pipelines.md). See also [Dremel](../papers/dremel.md).

Commit log
:   See *Write-ahead log* and *Append-only log*. In Kafka, the partitioned, replicated log that is the system's primary data structure. See [Kafka](../papers/kafka.md).

Compaction
:   Merging and rewriting storage files to discard overwritten or deleted data, as in LSM trees or Kafka compacted topics. It reclaims space and speeds reads but consumes I/O. See [NoSQL Databases](../building-blocks/databases-nosql.md). See also [LSM-Tree & Compaction lab](../labs/lsm-tree.md).

Compensating transaction
:   An action that semantically undoes an earlier committed step (refund a charge, release a reservation) when a later step in a saga fails. See [Distributed Transactions](../distributed/distributed-transactions.md).

Connection pooling
:   Reusing a bounded set of open connections to a database or service rather than opening one per request. Pools limit load on the server and amortize handshake cost. See [Relational Databases](../building-blocks/databases-relational.md).

Consensus
:   Getting a group of nodes to agree on a single value (or a sequence of values) despite failures, so that agreed decisions are never contradicted. Paxos and Raft are the standard algorithms. See [Consensus](../distributed/consensus.md).

Consistent hashing
:   Mapping both keys and nodes onto a hash ring so that adding or removing a node moves only about 1/N of the keys. See [Partitioning & Consistent Hashing](../building-blocks/partitioning.md) and the [lab](../labs/consistent-hashing.md).

Consistent prefix reads
:   A guarantee that if a sequence of writes happens in a certain order, any reader sees them in that order (some prefix of the history), so never a reply before the message it answers. See [Consistency Models](../distributed/consistency-models.md).

Constant work
:   Designing a system to do the same amount of work regardless of load or failure (for example, always pushing full configuration), so it has no mode switch that can surprise you under stress. See [Amazon](../real-world/amazon.md).

Consumer group
:   A set of consumers that share the partitions of a topic so each message is processed by one member of the group. Parallelism is capped by the number of partitions (Kafka share groups, production-ready since 4.2, lift that cap by giving up per-partition ordering). See [Messaging](../building-blocks/messaging.md).

Continuous batching
:   In LLM serving, adding new requests to and removing finished requests from the running GPU batch at every decoding step, instead of waiting for the whole batch to finish. It greatly improves GPU utilization. See [LLM Inference Platform](../case-studies/llm-serving.md).

Contraction hierarchies (CH)
:   A route-planning speed-up that ranks nodes by importance, contracts them in that order and adds shortcut edges that preserve shortest paths, so a query searches upward from both ends and touches only a few thousand nodes. Queries are very fast, but shortcuts depend on edge weights, so live traffic needs a different technique. See [Maps & Navigation](../case-studies/maps-navigation.md).

Control plane
:   The part of a system that configures and manages (creates resources, distributes config, schedules); contrast with the data plane, which serves requests. The data plane should keep working when the control plane is down. See [Multi-Region & Cells](../patterns/multi-region-cells.md).

Copy-on-write (table formats)
:   Applying row-level updates and deletes to immutable files by rewriting every data file that contains a changed row. Reads stay plain scans, but write amplification is high (one changed row can rewrite a large file), so it suits rare bulk updates on read-heavy tables. Compare merge-on-read. See [Data Lakehouse](../case-studies/data-lakehouse.md).

Count-min sketch
:   A probabilistic structure that estimates the frequency of items in a stream using a small 2D array of counters; it may overcount but never undercounts. Used for heavy hitters and top-K. See [Probabilistic Data Structures](../building-blocks/probabilistic.md).

CQRS
:   Command Query Responsibility Segregation: using separate models (often separate stores) for writes and reads, with the read model updated asynchronously from the write side. See [Event-Driven, CQRS & Event Sourcing](../patterns/event-driven.md).

CRDT
:   Conflict-free replicated data type: a data structure whose concurrent updates can always be merged deterministically, so replicas converge without coordination. Used in collaborative editing and multi-leader stores. See [CRDTs & Conflict Resolution](../distributed/crdts.md). See also [CRDT Playground](../labs/crdt.md).

CUPED
:   Controlled-experiment Using Pre-Experiment Data: a variance-reduction technique for A/B tests that subtracts the part of each unit's metric predicted by its pre-experiment value of the same metric. Variance falls by a factor of (1 − ρ²) without bias, so experiments need fewer users or less time. See [Experimentation Platform](../case-studies/experimentation-platform.md).

Cursor pagination
:   Paging through results using an opaque pointer to the last item seen rather than an offset, which stays fast and stable as data changes. See [API Design](../foundations/api-design.md).

Customizable route planning (CRP)
:   A route-planning technique that partitions the road graph into multi-level cells once, independent of weights, then recomputes the overlay weights between cell boundaries in seconds when traffic changes. It is the usual choice when edge weights change continuously. See [Maps & Navigation](../case-studies/maps-navigation.md).

## D

Data lake
:   Cheap object storage holding raw data in open file formats, queried later by various engines. Flexible, but without governance it becomes a "data swamp". See [Data Pipelines](../patterns/data-pipelines.md).

Data plane
:   The part of a system that handles live requests (proxies, storage nodes, workers). It should be simple and statically stable. See *Control plane* and [Multi-Region & Cells](../patterns/multi-region-cells.md).

Data residency
:   Legal or contractual requirements that certain data be stored and processed only in specific jurisdictions. It constrains partitioning and replication across regions. See [Security Architecture](../operations/security.md).

Dead letter queue (DLQ)
:   A queue where messages that repeatedly fail processing are parked for inspection, so one poison message does not block the rest. See [Messaging](../building-blocks/messaging.md).

Deadline propagation
:   Passing the remaining time budget of a request to every downstream call so that work stops when the caller has already given up. See [Resilience Patterns](../patterns/resilience.md).

Deduplication
:   Detecting and discarding repeated messages or records, usually by a unique ID within a time window. It turns at-least-once delivery into effectively-once processing. See [Messaging](../building-blocks/messaging.md).

Defense in depth
:   Layering independent security controls (network policy, authentication, authorization, encryption, auditing) so one failure does not expose everything. See [Security Architecture](../operations/security.md).

Definition level
:   In the Dremel (and Parquet) encoding of nested data, the number of optional or repeated fields in a value's path that are actually present. It records where a NULL or missing field occurs, so nested records can be stored as flat columns. See [Dremel](../papers/dremel.md).

Delay queue
:   A queue that holds each message until a due time before delivering it, used for retries with backoff, timeouts and reminders. Built from broker timers, per-delay wait queues, sorted sets, or a table indexed by due time. See [Messaging](../building-blocks/messaging.md#retry-queues-and-delayed-delivery).

Delta sync
:   Transferring only the changed parts of a file (often fixed-size or content-defined chunks) instead of the whole file. See [File Sync & Storage](../case-studies/file-sync.md).

Denormalization
:   Storing redundant copies of data to avoid joins on the read path. Faster reads at the cost of more complex, possibly inconsistent writes. See [NoSQL Databases](../building-blocks/databases-nosql.md).

Deterministic replay
:   Rebuilding a process's state by re-running its code against a recorded log of inputs and results. It works only if the code makes the same calls in the same order every time, so wall clocks, randomness and direct I/O must go through recorded APIs. Durable-execution engines recover workflows this way. See [Workflow Orchestration Engine](../case-studies/workflow-engine.md) and [Stock Exchange](../case-studies/stock-exchange.md).

Directory-based partitioning
:   Placing data by an explicit stored map (key, tenant or bucket → shard) instead of a formula, so individual tenants can be moved, pinned or kept in a region. Routers cache the map, and shards reject requests for data they no longer own. See [Partitioning](../building-blocks/partitioning.md#directory-based-lookup-partitioning).

Dirty read
:   Reading data written by a transaction that has not yet committed (and may roll back). Prevented by read committed and stronger isolation levels. See [Relational Databases](../building-blocks/databases-relational.md).

Distributed lock
:   A lock held across machines, usually via a lease from a coordination service. Because a holder can pause past its lease, safe use requires fencing tokens. See [Consensus](../distributed/consensus.md) and [Chubby & ZooKeeper](../papers/chubby-zookeeper.md). See also [Distributed Locks & Leases](../building-blocks/distributed-locks.md).

Distributed tracing
:   Recording the path and timing of a request across services as a tree of spans sharing a trace ID. Essential for finding which hop added latency. See [Observability](../operations/observability.md). See also [Distributed Tracing](../case-studies/distributed-tracing.md).

DKIM
:   DomainKeys Identified Mail: the sending domain signs selected headers and the body with a private key and publishes the public key in DNS, so receivers can verify the message was authorized by that domain and not altered in transit. See [Email Service](../case-studies/email-service.md).

DMARC
:   A DNS-published email policy that requires a message to pass SPF or DKIM in alignment with the visible From domain, tells receivers what to do on failure (none, quarantine or reject), and requests reports. See [Email Service](../case-studies/email-service.md).

DNS
:   The Domain Name System, which maps names to IP addresses through a hierarchy of cached lookups. Its TTL-based caching makes DNS-based failover slow and imprecise. See [Networking](../foundations/networking.md) and [Global DNS](../case-studies/dns.md).

Domain-driven design (DDD)
:   An approach that models software around business domains, with bounded contexts whose language and data are owned by one team. Bounded contexts are good candidates for service boundaries. See [Monoliths, Microservices & DDD](../patterns/microservices.md).

Double-entry ledger
:   An accounting model where every money movement is recorded as balanced debit and credit entries, so the books always sum to zero and errors are detectable. See [Payment System](../case-studies/payment-system.md).

Downsampling
:   Reducing the resolution of old time-series data (for example from 10 s to 1 h points) to cut storage while keeping trends. See [Metrics & Monitoring](../case-studies/metrics-monitoring.md).

Dual write
:   Writing the same change to two systems (for example a database and a queue) from application code. Without a transaction spanning both, a crash between the writes leaves them inconsistent; use the outbox pattern or CDC. See [Event-Driven Architecture](../patterns/event-driven.md).

Durability
:   The guarantee that acknowledged data is not lost, typically by fsync to disk and replication to other machines or zones. See [Replication](../building-blocks/replication.md).

Durable execution
:   A programming model in which ordinary code (a workflow) survives crashes, deploys and waits of days or months, because the engine records every step in an event history and resumes the code by deterministic replay. Side effects run as activities, which are retried and therefore must be idempotent. Temporal and Cadence are examples. See [Workflow Orchestration Engine](../case-studies/workflow-engine.md).

## E

Edge computing
:   Running code at CDN points of presence close to users, for personalization, authentication or routing without a round trip to the origin. See [CDN & Edge](../building-blocks/cdn.md). See also [Serverless & Edge](../patterns/serverless-edge.md).

Embedding
:   A dense vector produced by a model so that similar items (texts, images, users, products) are close together in vector space. Embeddings power semantic search, RAG retrieval and recommender candidate generation. See [RAG & Vector Search Platform](../case-studies/rag-platform.md) and [Recommendation System](../case-studies/recommendation-system.md).

Envelope encryption
:   Encrypting data with a data key, then encrypting the data key with a master key held in a KMS. Only small keys go to the KMS, which keeps it fast and makes key rotation cheap. See [Security Architecture](../operations/security.md).

Erasure coding
:   Splitting data into k data fragments plus m parity fragments such that any k of them reconstruct the original. It gives durability similar to replication at a fraction of the storage overhead, at the cost of CPU and slower repair. See [Object & Blob Storage](../building-blocks/object-storage.md).

Error budget
:   The amount of unreliability an SLO permits (for 99.9% over 30 days, about 43 minutes). Teams spend it on releases and experiments; when it is gone, they prioritize reliability. See [SRE Practices](../operations/sre.md).

ETL / ELT
:   Extract, transform, load: moving data from sources into an analytical store. ELT loads raw data first and transforms inside the warehouse. See [Data Pipelines](../patterns/data-pipelines.md).

Event-driven architecture
:   Services communicate by publishing facts ("order placed") that others react to, instead of calling each other directly. Reduces temporal coupling at the cost of harder tracing and eventual consistency. See [Event-Driven, CQRS & Event Sourcing](../patterns/event-driven.md).

Event sourcing
:   Storing the sequence of state-changing events as the source of truth and deriving current state by replaying them. Gives a full audit trail and time travel; schema evolution and replay cost are the price. See [Event-Driven, CQRS & Event Sourcing](../patterns/event-driven.md).

Eventual consistency
:   If writes stop, all replicas eventually return the same value. It promises nothing about what you read in the meantime, so always say which stronger session guarantees you also need. See [Consistency Models](../distributed/consistency-models.md).

Exactly-once semantics
:   The *effect* of each message is applied exactly once, achieved through at-least-once delivery plus idempotent or transactional processing. True exactly-once delivery over a network is not possible. See [Messaging](../building-blocks/messaging.md).

Exemplar
:   A sample trace ID attached to a metric data point, such as one bucket of a latency histogram, so you can jump from a spike on a dashboard to a concrete trace that shows it. See [Distributed Tracing](../case-studies/distributed-tracing.md).

## F

Failover
:   Switching service from a failed component to a standby. The hard parts are detecting failure correctly, avoiding split brain, and handling writes the old primary accepted but never replicated. See [Replication](../building-blocks/replication.md).

Fan-out on read (pull)
:   Building a feed at read time by querying the accounts a user follows. Cheap writes, expensive reads; good for users who follow celebrities. See [News Feed](../case-studies/news-feed.md).

Fan-out on write (push)
:   Copying each new post into every follower's precomputed feed at write time. Fast reads, but a post by an account with millions of followers becomes millions of writes. See [News Feed](../case-studies/news-feed.md).

Fault tolerance
:   The ability to keep operating correctly despite some component failures, achieved through redundancy, isolation and recovery. See [Failure Modes & Detection](../distributed/failure-modes.md).

Feature flag
:   A runtime switch that turns code paths on or off without deploying, decoupling deploy from release and enabling instant rollback. See [Deployment & Release Engineering](../operations/deployment.md). See also [Feature Flags & Config Service](../case-studies/feature-flags.md).

Feature store
:   A system that defines ML features once and serves them both online (low-latency reads at inference time) and offline (point-in-time-correct training sets), which prevents training-serving skew. See [Recommendation System](../case-studies/recommendation-system.md).

Fencing token
:   A monotonically increasing number issued with each lock or lease; the protected resource rejects requests with an older token, so a paused former lock holder cannot corrupt data. See [Consensus](../distributed/consensus.md). See also [Distributed Locks & Leases](../building-blocks/distributed-locks.md).

FLP impossibility
:   Fischer, Lynch and Paterson's result that in a fully asynchronous system with even one crash fault, no deterministic algorithm can guarantee consensus terminates. Practical systems escape it with timeouts (partial synchrony). See [Consensus](../distributed/consensus.md).

Follower read
:   Serving a read from a replica rather than the leader, for lower latency and load at the cost of possible staleness. See [Replication](../building-blocks/replication.md).

Full-text search
:   Finding documents by words they contain, ranked by relevance, typically via an inverted index. See [Search & Inverted Indexes](../building-blocks/search.md).

## G

Geohash
:   Encoding latitude and longitude as a string whose shared prefixes mean nearby locations, enabling proximity search with ordinary prefix or range queries. Cells near boundaries need neighbor checks. See [Proximity Service](../case-studies/proximity-service.md). See also [Geospatial Indexing](../building-blocks/geospatial.md).

Geo-partitioning
:   Placing each row or tenant's data in the region where its users are, for latency and data residency. See [Multi-Region & Cells](../patterns/multi-region-cells.md).

Global secondary index
:   A secondary index partitioned by the indexed value rather than the primary key, so queries hit one partition but writes must update a different partition, usually asynchronously. See [Partitioning](../building-blocks/partitioning.md).

Global server load balancing (GSLB)
:   Directing users to a region or data center using DNS, anycast or a global proxy, based on proximity, health and capacity. See [Load Balancing](../building-blocks/load-balancing.md).

Golden signals
:   Latency, traffic, errors and saturation: the four metrics the Google SRE book recommends monitoring for every user-facing service. See [Observability](../operations/observability.md).

Gossip protocol
:   Nodes periodically exchange state with a few random peers, so information spreads to all nodes in O(log N) rounds without a central coordinator. Used for membership and failure detection. See [Failure Modes & Detection](../distributed/failure-modes.md) and [Cassandra](../papers/cassandra.md). See also [Gossip & Failure Detection lab](../labs/gossip.md).

Graceful degradation
:   Continuing to serve a reduced experience (cached results, fewer features) when a dependency fails, instead of failing completely. See [Resilience Patterns](../patterns/resilience.md).

GraphQL
:   A query language for APIs in which clients ask for exactly the fields they need in one request. Flexible for clients; harder to cache and to protect against expensive queries. See [API Design](../foundations/api-design.md).

gRPC
:   An RPC framework using HTTP/2 and Protocol Buffers, with streaming and generated clients. Efficient for service-to-service calls; less convenient for browsers. See [API Design](../foundations/api-design.md).

Guardrail metric
:   A metric an experiment must not harm, whatever its goal: crash rate, errors, latency, revenue, unsubscribes. Platforms monitor guardrails for every experiment in near real time and stop an experiment automatically on a severe breach. See [Experimentation Platform](../case-studies/experimentation-platform.md).

## H

H3
:   Uber's hierarchical hexagonal grid with 16 resolutions. Every hexagon's neighbors are equidistant from its center, which suits aggregation and smoothing such as pricing zones; the cost is that child cells only approximately tile their parent. See [Geospatial Indexing](../building-blocks/geospatial.md).

Happens-before
:   Lamport's partial order on events: A happens before B if they are on the same process in that order, or A is a send and B the matching receive, or by transitivity. Events not ordered this way are concurrent. See [Time, Clocks & Ordering](../distributed/time-clocks.md).

Hash partitioning
:   Assigning keys to partitions by hashing them, which spreads load evenly but destroys key order, so range scans must hit every partition. See [Partitioning](../building-blocks/partitioning.md).

Head-of-line blocking
:   A slow item at the front of a queue or connection delays everything behind it. HTTP/2 fixed it at the HTTP layer but not at TCP; QUIC removes it per stream. See [Networking](../foundations/networking.md).

Health check
:   A periodic probe the load balancer or orchestrator uses to decide whether an instance should receive traffic. Shallow checks miss broken dependencies; deep checks can cause fleet-wide eviction when a shared dependency blips. See [Load Balancing](../building-blocks/load-balancing.md).

Heartbeat
:   A periodic "I am alive" message. Missing several heartbeats makes a node suspect; the timeout trades detection speed against false positives. See [Failure Modes & Detection](../distributed/failure-modes.md).

Heavy hitters
:   The most frequent items in a stream (top-K), typically found approximately with count-min sketch or similar algorithms. See [Leaderboard & Top-K](../case-studies/leaderboard-top-k.md).

Hedged request
:   Sending a duplicate request to another replica if the first has not answered within, say, the p95 latency, and using whichever returns first. It cuts tail latency for a small amount of extra load. See [Resilience Patterns](../patterns/resilience.md). See also [Tail Latency & Hedging lab](../labs/tail-latency.md).

Hidden partitioning
:   A table-format feature (Apache Iceberg) that derives partition values from a column through a transform such as day, hour or bucket, and records the relationship, so a filter on the source column prunes partitions without users knowing the layout. It avoids the silent errors of hand-filled partition columns and lets the partition scheme evolve. See [Data Lakehouse](../case-studies/data-lakehouse.md).

Hilbert curve
:   A space-filling curve that maps 2D cells to a 1D order while keeping nearby cells mostly close in that order. S2 uses it so that a region becomes a few contiguous ranges of cell IDs. See [Geospatial Indexing](../building-blocks/geospatial.md).

Hinted handoff
:   When a replica is unreachable, another node temporarily stores its writes with a "hint" and delivers them when it returns. Improves write availability in leaderless stores. See [Dynamo](../papers/dynamo.md).

HNSW
:   Hierarchical Navigable Small World: a graph-based ANN index of layered proximity graphs, searched greedily from a sparse top layer down. It gives high recall at low latency but is memory-hungry and awkward to delete from. See [Vector Database](../case-studies/vector-database.md) and the [Vector Search lab](../labs/vector-search.md).

Horizontal scaling
:   Adding more machines (scale out) rather than bigger ones. Needs stateless services or partitioned data, but has no hard ceiling. See [Partitioning](../building-blocks/partitioning.md).

Hot partition (hot key)
:   A partition or key receiving disproportionate traffic, so one node saturates while others idle. Fix with key salting, splitting, caching or dedicated capacity. See [Partitioning](../building-blocks/partitioning.md). See also [Sharding & Hot Keys lab](../labs/sharding.md).

Hot standby
:   A replica that is kept continuously up to date and can take over within seconds. Warm and cold standbys trade longer recovery for lower cost. See [Replication](../building-blocks/replication.md).

HTTP/2
:   A binary HTTP version that multiplexes many concurrent streams over one TCP connection with header compression. See [Networking](../foundations/networking.md).

HTTP/3 and QUIC
:   HTTP over QUIC, a UDP-based transport with built-in TLS 1.3, per-stream loss recovery and faster connection setup; it helps most on lossy mobile networks. See [Networking](../foundations/networking.md).

Hybrid logical clock (HLC)
:   A timestamp combining physical time with a logical counter, so it stays close to wall-clock time while still respecting causality. Used by several distributed SQL databases. See [Time, Clocks & Ordering](../distributed/time-clocks.md).

Hybrid retrieval
:   Running lexical (BM25) and vector search together and fusing the results, usually with reciprocal rank fusion, so both exact-token matches (codes, names, IDs) and paraphrases are found. See [RAG & Vector Search Platform](../case-studies/rag-platform.md).

HyperLogLog
:   A probabilistic algorithm that estimates the number of distinct items in small, fixed memory (Redis: 12 KB for about 0.81% standard error), and whose sketches can be merged. See [Probabilistic Data Structures](../building-blocks/probabilistic.md).

## I

ICE (Interactive Connectivity Establishment)
:   The protocol WebRTC uses to get media through NATs and firewalls: each side gathers candidate addresses (local, server-reflexive from STUN, relayed through TURN), exchanges them over signaling, and runs connectivity checks to pick a working pair. See [Video Conferencing](../case-studies/video-conferencing.md).

Idempotency
:   An operation is idempotent if doing it twice has the same effect as doing it once. It is what makes retries safe. See [API Design](../foundations/api-design.md).

Idempotency key
:   A client-generated unique ID sent with a mutating request; the server stores the result under the key and returns it for any retry instead of re-executing. Standard for payment APIs. See [Payment System](../case-studies/payment-system.md) and [Stripe](../real-world/stripe.md).

Inter-token latency (ITL)
:   In LLM serving, the time between consecutive output tokens once streaming has started; it sets how fast the answer appears. Mostly limited by GPU memory bandwidth and batch size. Compare time to first token. See [LLM Inference Platform](../case-studies/llm-serving.md).

Inverted index
:   A map from each term to the list of documents (postings) containing it, the core structure of search engines. See [Search & Inverted Indexes](../building-blocks/search.md).

Isolation level
:   How much concurrent transactions can see of each other: read uncommitted, read committed, repeatable read, snapshot isolation, serializable. Weaker levels are faster but allow anomalies like lost updates and write skew. See [Relational Databases](../building-blocks/databases-relational.md).

IVF-PQ
:   Inverted file with product quantization: an ANN index that clusters vectors into lists and compresses each vector into short codes, cutting memory by an order of magnitude or more at some cost in recall. See [RAG & Vector Search Platform](../case-studies/rag-platform.md).

## J

Jitter
:   Randomness added to retry delays, timers or cache TTLs so that many clients do not act in synchronized waves. See [Resilience Patterns](../patterns/resilience.md).

Jitter buffer
:   A receive-side buffer that holds real-time media packets briefly so playout stays smooth despite variable network delay. A deeper buffer absorbs more jitter but adds latency to every word; adaptive buffers resize themselves continuously. See [Video Conferencing](../case-studies/video-conferencing.md).

JWKS (JSON Web Key Set)
:   A JSON document, published by an identity provider at a well-known URL, listing the public keys that verify its signed tokens, each identified by a key ID (kid). Verifiers cache it; keys are rotated by publishing the new key well before signing with it. See [Authentication & SSO](../case-studies/auth-sso.md).

JWT
:   JSON Web Token: a signed, self-contained token carrying claims, verifiable without a database lookup. The trade-off is that revocation before expiry needs extra machinery. See [Security Architecture](../operations/security.md).

## K

Kappa architecture
:   Processing all data, including reprocessing history, through a single streaming pipeline by replaying the log, avoiding separate batch and stream code paths. See [Data Pipelines](../patterns/data-pipelines.md).

Key-value store
:   A database that maps keys to opaque values with get, put and delete, often partitioned and replicated. Simple, fast and scalable, but with no joins or rich queries. See [Key-Value Store](../case-studies/key-value-store.md).

KV cache
:   In transformer inference, the stored attention keys and values of previous tokens, reused at each decoding step. Its memory footprint often limits batch size more than compute does. See [LLM Inference Platform](../case-studies/llm-serving.md).

## L

L4 load balancing
:   Balancing at the transport layer (TCP/UDP connections) without looking at request content. Very fast, but it cannot route by path or header. See [Load Balancing](../building-blocks/load-balancing.md).

L7 load balancing
:   Balancing at the application layer (HTTP), able to route by path, header or cookie, terminate TLS and retry. More flexible, more CPU per request. See [Load Balancing](../building-blocks/load-balancing.md).

Label delay
:   The gap between an event and the arrival of its ground-truth label, such as a chargeback months after a payment. Training on recent data before labels mature teaches a model that new fraud is legitimate, so recent examples must be weighted or corrected. See [Fraud Detection](../case-studies/fraud-detection.md).

Lag compensation
:   A server-side technique in shooters: the server keeps a short history of player positions and, when a shot arrives, rewinds targets to what the shooter saw before testing the hit. Shots that looked right register; the cost is occasionally being hit "behind cover", limited by a rewind cap. See [Multiplayer Game Backend](../case-studies/multiplayer-game.md).

Lambda architecture
:   Running a batch layer (accurate, slow) and a speed layer (approximate, fast) in parallel and merging their results at query time. Doubles the code to maintain. See [Data Pipelines](../patterns/data-pipelines.md).

Lamport timestamp
:   A logical counter incremented on each event and advanced on message receipt, so that if A happens before B, A's timestamp is smaller. The converse does not hold. See [Time, Clocks & Ordering](../distributed/time-clocks.md).

Last-write-wins (LWW)
:   Resolving conflicting writes by keeping the one with the highest timestamp. Simple, but it silently drops concurrent writes and depends on clocks. See [CRDTs & Conflict Resolution](../distributed/crdts.md).

Latency
:   The time from sending a request to receiving the response. Report percentiles (p50, p99, p999), not averages. See [Latency Numbers](../foundations/latency-numbers.md).

Leader election
:   Choosing one node to coordinate (accept writes, assign work) and choosing a new one when it fails, typically via consensus or a lease in a coordination service. See [Consensus](../distributed/consensus.md) and the [Raft lab](../labs/raft.md).

Leader-follower replication
:   All writes go to one leader, which streams them to followers that serve reads. Simple and consistent on the leader; the leader is a write bottleneck and failover is delicate. See [Replication](../building-blocks/replication.md).

Leaky bucket
:   A rate-limiting algorithm that queues requests and drains them at a fixed rate, smoothing bursts into a steady output. See [Rate Limiting](../building-blocks/rate-limiting.md).

Lease
:   A lock with an expiry time: the holder must renew it, and if it does not, others can take over after the lease expires. Leases bound how long a failed holder blocks progress. See [Consensus](../distributed/consensus.md).

Least connections
:   A load-balancing algorithm that sends each request to the backend with the fewest active connections, adapting to uneven request costs. See [Load Balancing](../building-blocks/load-balancing.md).

Least privilege
:   Granting each identity only the permissions it needs, for only as long as it needs them. See [Security Architecture](../operations/security.md).

Leveled compaction
:   An LSM-tree compaction strategy (LevelDB, RocksDB's default) that keeps every level below L0 a single sorted run of non-overlapping files, each level about fanout times larger than the one above. Reads touch few files and space amplification is low, at the cost of higher write amplification. Compare size-tiered compaction. See [LSM-Tree & Compaction lab](../labs/lsm-tree.md).

Linearizability
:   The strongest single-object consistency model: every operation appears to take effect atomically at some instant between its start and end, so all clients see one up-to-date copy. It costs coordination and latency, and availability during network partitions. See [Consistency Models](../distributed/consistency-models.md).

Little's law
:   In a stable system, the average number of items in the system equals arrival rate times average time in the system (\( L = \lambda W \)). Used to size thread pools, connection pools and queues. See [Concurrency & Queueing](../foundations/concurrency-queueing.md).

LL-HLS (Low-Latency HLS)
:   An extension of HTTP Live Streaming that publishes sub-second partial segments and lets players block on playlist reloads, bringing glass-to-glass latency down to roughly 2–5 seconds while still delivering through HTTP CDNs. See [Live Streaming](../case-studies/live-streaming.md).

LLM-as-judge
:   Using a language model to score another model's output against a rubric, so quality can be checked at scale. Judges are biased (for example toward longer answers), so calibrate them against human labels and re-check when the judge model changes. See [RAG & Vector Search Platform](../case-studies/rag-platform.md).

Load shedding
:   Deliberately rejecting some requests when overloaded, preferably low-priority ones, so that the requests you accept still succeed. See [Resilience Patterns](../patterns/resilience.md).

Log compaction
:   Retaining only the latest record for each key in a log, so the log becomes a durable snapshot of current state. See [Messaging](../building-blocks/messaging.md).

Long polling
:   The client sends a request that the server holds open until data is available or a timeout passes, then the client immediately re-polls. A fallback when WebSockets are unavailable. See [Chat System](../case-studies/chat-system.md).

Lost update
:   Two transactions read a value, both modify it, and the second write overwrites the first. Prevented by atomic updates, explicit locks or compare-and-set. See [Relational Databases](../building-blocks/databases-relational.md).

LRU / LFU
:   Least Recently Used and Least Frequently Used eviction policies. LRU adapts to shifting access patterns; LFU protects consistently popular items from scans. See [Caching](../building-blocks/caching.md) and the [Cache Eviction lab](../labs/cache-eviction.md).

LSM tree
:   Log-structured merge tree: writes go to an in-memory table and are flushed as sorted immutable files (SSTables) that are periodically compacted. Excellent write throughput; reads may check several files, helped by Bloom filters. See [Relational Databases & Storage Engines](../building-blocks/databases-relational.md) and [Bigtable](../papers/bigtable.md).

## M

Manifest file
:   In an open table format such as Iceberg, a metadata file that lists data or delete files with their partition values, record counts and per-column statistics (min, max, null counts). Query planners read manifests, and the manifest list above them, to skip files without opening them. See [Data Lakehouse](../case-studies/data-lakehouse.md).

Map matching
:   Snapping noisy GPS points to the most likely sequence of road segments. It is the first step in turning phone probes into traffic speeds and in keeping a navigation session on the route. See [Maps & Navigation](../case-studies/maps-navigation.md).

MapReduce
:   A batch model where a map function emits key-value pairs, the framework shuffles them by key, and a reduce function aggregates each key's values, with automatic parallelism and fault tolerance. See [GFS & MapReduce](../papers/gfs-mapreduce.md).

Matching engine
:   The core of an exchange: it holds the order books and pairs buy and sell orders by price-time priority. It is usually a single-threaded, deterministic, in-memory state machine per partition, so replicas replaying the same input reach identical state. See [Stock Exchange](../case-studies/stock-exchange.md).

Materialized view
:   A precomputed, stored query result that is kept up to date as the source data changes. Trades write work and storage for fast reads. See [Event-Driven, CQRS & Event Sourcing](../patterns/event-driven.md).

MCP (Model Context Protocol)
:   An open protocol through which AI applications discover and call external tools and data sources. Since its [2026-07-28 specification](https://blog.modelcontextprotocol.io/posts/2026-07-28/) the core is stateless request/response. It standardizes the connection, not the trust: permissions, injection defenses and auditing remain the host's and server's job. See [RAG & Vector Search Platform](../case-studies/rag-platform.md).

Merge-on-read
:   Applying row-level changes to immutable files by writing delete markers (deletion vectors, delete files or log files) plus new rows, which readers merge at query time. Writes stay cheap for frequent updates and CDC; readers pay a small cost until compaction rewrites the affected files. Compare copy-on-write. See [Data Lakehouse](../case-studies/data-lakehouse.md).

Merkle tree
:   A tree of hashes where each parent hashes its children, so two replicas can find differing ranges by comparing a few hashes instead of all data. See [Dynamo](../papers/dynamo.md).

Message queue
:   A buffer that holds messages until a consumer processes and acknowledges them; each message goes to one consumer. Decouples producers from consumers in time and rate. See [Queues, Pub/Sub & Logs](../building-blocks/messaging.md).

Metastable failure
:   A failure state that persists even after its trigger is removed, because the recovery load (retries, cache misses) keeps the system overloaded. See [Failure Modes & Detection](../distributed/failure-modes.md).

Microservices
:   An architecture of small, independently deployable services, each owning its data. It scales organizations and deploys, at the cost of network calls, distributed data and operational complexity. See [Monoliths, Microservices & DDD](../patterns/microservices.md).

MicroVM
:   A minimal virtual machine (Firecracker is the best-known) that boots in a fraction of a second with a tiny device model, giving VM-level isolation at near-container density. Used for serverless functions and CI runners that execute untrusted code. See [CI/CD Platform](../case-studies/ci-cd-platform.md) and [Serverless & Edge](../patterns/serverless-edge.md).

Modular monolith
:   A single deployable application with strongly enforced internal module boundaries. It gets many benefits of microservices without the network, and is often the right starting point. See [Monoliths, Microservices & DDD](../patterns/microservices.md).

Monotonic reads
:   A guarantee that once a client has seen a value, it never later sees an older one, for example by pinning the client to one replica. See [Consistency Models](../distributed/consistency-models.md).

MTBF / MTTR
:   Mean time between failures and mean time to recovery. Availability is roughly MTBF / (MTBF + MTTR), and cutting MTTR is usually cheaper than raising MTBF. See [Availability, SLIs, SLOs & SLAs](../foundations/availability-slos.md).

mTLS
:   Mutual TLS: both client and server present certificates, giving encrypted traffic and verified service identity. Commonly automated by a service mesh. See [Security Architecture](../operations/security.md).

Multi-leader replication
:   More than one node accepts writes (often one per region) and they replicate to each other, so concurrent writes can conflict and need resolution. See [Replication](../building-blocks/replication.md).

Multi-tenancy
:   Serving many customers from shared infrastructure. Cheap and efficient, but it needs isolation against noisy neighbors and data leaks. See [Multi-Region & Cells](../patterns/multi-region-cells.md). See also [Multi-Tenancy](../patterns/multi-tenancy.md).

MVCC
:   Multi-version concurrency control: keeping several versions of each row so readers see a consistent snapshot without blocking writers. The basis of snapshot isolation in most databases. See [Relational Databases](../building-blocks/databases-relational.md).

## N

N+1 redundancy
:   Provisioning enough capacity that losing any one unit (server, zone, region) still leaves enough to serve peak load; N+2 also covers a failure during maintenance. See [Capacity, Performance & Cost](../operations/capacity-cost.md).

Negative caching
:   Caching "not found" results so repeated lookups for missing keys do not hit the database; important against enumeration attacks. See [Caching](../building-blocks/caching.md).

Network partition
:   A network failure that splits nodes into groups that cannot communicate with each other. Not to be confused with a data partition (shard). See [CAP & PACELC](../distributed/cap-pacelc.md).

New-enemy problem
:   An authorization ordering bug: evaluating an access check against an ACL older than the content it protects, so a user just removed from a document can see content added after the removal. Zanzibar prevents it with zookies. See [Zanzibar](../papers/zanzibar.md).

Noisy neighbor
:   A tenant or workload that consumes shared resources and degrades others on the same infrastructure. Mitigated by quotas, bulkheads and isolation. See [Multi-Region & Cells](../patterns/multi-region-cells.md). See also [Multi-Tenancy](../patterns/multi-tenancy.md).

Normalization
:   Organizing relational data so each fact is stored once, avoiding update anomalies, at the cost of joins on read. See [Relational Databases](../building-blocks/databases-relational.md).

NoSQL
:   A broad family of non-relational databases (key-value, document, wide-column, graph) that trade some relational features for easier horizontal scaling or flexible schemas. See [NoSQL Databases](../building-blocks/databases-nosql.md).

## O

OAuth 2.0
:   An authorization framework in which a user grants an application scoped access tokens to an API without sharing their password. OpenID Connect adds authentication on top. See [Security Architecture](../operations/security.md).

Object storage
:   Storage of immutable blobs addressed by key in a flat namespace, accessed over HTTP, with very high durability and low cost per GB. See [Object & Blob Storage](../building-blocks/object-storage.md) and [Object Store (S3-like)](../case-studies/object-store.md).

Observability
:   The ability to understand a system's internal state from its outputs (metrics, logs, traces), including for questions you did not anticipate. See [Observability](../operations/observability.md).

OLTP / OLAP
:   Online transaction processing (many small reads and writes, row-oriented) versus online analytical processing (few large scans and aggregations, column-oriented). See [Data Pipelines](../patterns/data-pipelines.md).

Open table format
:   A specification (Apache Iceberg, Delta Lake, Apache Hudi) that turns immutable data files in object storage into a table with ACID commits, snapshots and time travel, schema evolution and row-level changes, by tracking files in metadata and committing with an atomic pointer swap in a catalog. See [Data Lakehouse](../case-studies/data-lakehouse.md).

Operational transformation (OT)
:   A technique for collaborative editing that transforms concurrent operations against each other so all replicas converge, usually via a central server. See [Collaborative Editor](../case-studies/collaborative-editor.md).

Optimistic concurrency control
:   Proceeding without locks and checking at commit (for example with a version number) whether someone else changed the data; if so, retry. Efficient when conflicts are rare. See [Relational Databases](../building-blocks/databases-relational.md).

OR-Set (observed-remove set)
:   A set CRDT in which every add creates a unique tag and a remove deletes only the tags it has observed, so an add concurrent with a remove survives (add-wins). The cost is tag and tombstone metadata that must eventually be garbage-collected. See [CRDT Playground](../labs/crdt.md) and [CRDTs & Conflict Resolution](../distributed/crdts.md).

Order book
:   The per-instrument list of resting buy (bid) and sell (ask) limit orders, organized by price level and, within a level, by arrival order. The matching engine reads and updates it on every order. See [Stock Exchange](../case-studies/stock-exchange.md).

Outbox pattern
:   Writing an event to an outbox table in the same database transaction as the business change, then relaying it to the message broker. Fixes the dual-write problem. See [Event-Driven Architecture](../patterns/event-driven.md).

## P

p99 latency (percentiles)
:   The latency below which 99% of requests complete. Tail percentiles matter because a request that fans out to many backends waits for the slowest one. See [Latency Numbers](../foundations/latency-numbers.md).

PACELC
:   Extends CAP: if there is a Partition, choose Availability or Consistency; Else, choose Latency or Consistency. Captures the everyday trade-off that CAP ignores. See [CAP & PACELC](../distributed/cap-pacelc.md).

Partition (data)
:   A subset of a dataset stored and served independently, also called a shard. Not to be confused with a network partition. See [Partitioning](../building-blocks/partitioning.md).

Partition key
:   The attribute that determines which partition a record lives on. Choosing it well (high cardinality, even access) is the most consequential data-model decision in a partitioned store. See [Partitioning](../building-blocks/partitioning.md).

Passkey (WebAuthn)
:   A phishing-resistant login credential: a key pair created on the user's device and scoped to one site (the relying party), used through the WebAuthn standard. The device signs a server challenge together with the origin the browser actually visited, so a look-alike domain gets a useless signature, and the server stores only the public key. See [Authentication & SSO](../case-studies/auth-sso.md).

Paxos
:   Lamport's family of consensus algorithms using proposers, acceptors and majority quorums; Multi-Paxos agrees on a log of values. Proven correct but notoriously hard to implement. See [Consensus](../distributed/consensus.md).

Percolator
:   Google's incremental-processing system that adds snapshot-isolation transactions on top of Bigtable using client-coordinated two-phase commit, a timestamp oracle and a primary lock per transaction. TiKV's transaction model descends from it. See [Percolator](../papers/percolator.md).

Pessimistic locking
:   Taking locks before reading or writing so conflicting transactions wait. Safe under heavy contention, but risks deadlocks and reduces concurrency. See [Relational Databases](../building-blocks/databases-relational.md).

Phantom read
:   A transaction re-runs a query and sees new rows that another transaction inserted. Prevented by serializable isolation or predicate and range locks. See [Relational Databases](../building-blocks/databases-relational.md).

Phi accrual failure detector
:   A failure detector that outputs a suspicion level instead of alive or dead: φ = −log10 of the probability that a heartbeat would arrive this late if the node were alive, based on the learned distribution of heartbeat gaps. Applications choose a threshold on φ, so the effective timeout adapts to the network. Cassandra and Akka use accrual detectors. See [Gossip & Failure Detection lab](../labs/gossip.md).

PKCE (Proof Key for Code Exchange)
:   An OAuth 2.0 extension: the client sends a hash of a random secret (the code challenge) with the authorization request and the secret itself (the code verifier) when it exchanges the code for tokens, so an intercepted authorization code is useless to anyone else. Required for public clients (browser, mobile) and recommended for all clients by RFC 9700. See [Authentication & SSO](../case-studies/auth-sso.md) and [Security Architecture](../operations/security.md).

Point-in-time correctness
:   Building each training example only from feature values that were known at that example's timestamp, so no future information leaks into training. Feature stores implement it with as-of joins. See [Recommendation System](../case-studies/recommendation-system.md).

Policy as code
:   Writing authorization or compliance rules in a dedicated language, such as Rego for OPA or Cedar, that is versioned, reviewed, tested and shipped like code and evaluated by a local engine. It suits conditions over request attributes; large, fast-changing relationship data belongs in a relationship store. See [Authorization Service](../case-studies/authorization-service.md).

Postmortem
:   A written analysis after an incident covering impact, timeline, root causes and action items, written blamelessly so people share the truth. See [SRE Practices](../operations/sre.md).

Power of two choices
:   Picking two random backends and sending the request to the less loaded one. Nearly as good as checking all backends, at constant cost. See [Load Balancing](../building-blocks/load-balancing.md) and the [lab](../labs/load-balancer.md).

Prefill and decode
:   The two phases of LLM inference. Prefill processes the whole prompt in parallel, is compute-bound and sets time to first token; decode generates one token per step, is memory-bandwidth-bound and sets inter-token latency. See [LLM Inference Platform](../case-studies/llm-serving.md).

Prefix caching (prompt caching)
:   Reusing the KV cache of an identical prompt prefix across requests, which cuts time to first token and input cost. Only an exact match from the first token counts, so put stable content first and volatile content last. See [LLM Inference Platform](../case-studies/llm-serving.md).

Presence
:   Tracking whether users are online, usually through heartbeats over persistent connections with a timeout. Expensive at scale because status changes fan out to many contacts. See [Chat System](../case-studies/chat-system.md).

Presigned URL
:   A time-limited URL signed with credentials that lets a client upload or download one object directly from object storage, bypassing your servers. See [Object & Blob Storage](../building-blocks/object-storage.md).

Price-time priority
:   The matching rule used by most exchanges: the best price fills first, and among orders at the same price, the earliest (lowest sequence number) fills first. See [Stock Exchange](../case-studies/stock-exchange.md).

Prompt injection
:   An attack in which text the model reads (a web page, email or retrieved document) carries instructions that the model follows. It cannot be reliably prompted away, so limit what the model is able to do. It ranks first in the [OWASP LLM Top 10 for 2026](https://genai.owasp.org/top-10-for-llm-applications-2026/). See [RAG & Vector Search Platform](../case-studies/rag-platform.md).

Protocol Buffers
:   A compact binary serialization format with a schema and well-defined rules for adding and removing fields compatibly. See [API Design](../foundations/api-design.md).

Pub/sub
:   Publish/subscribe messaging: publishers send to a topic and every subscriber receives a copy. Contrast with a queue, where each message goes to one consumer. See [Queues, Pub/Sub & Logs](../building-blocks/messaging.md).

## Q

QPS
:   Queries per second, the standard unit of request load (RPS for HTTP requests). 1 million requests per day is roughly 12 per second on average. See [Estimation](../foundations/estimation.md).

Quadtree
:   A tree that recursively splits 2D space into four quadrants, subdividing dense areas more finely. Adapts to uneven density better than a fixed grid. See [Proximity Service](../case-studies/proximity-service.md). See also [Geospatial Indexing](../building-blocks/geospatial.md).

Quantization
:   Storing numbers at lower precision (for example int8 instead of float32) to save memory and bandwidth, at some cost in accuracy. Applied to model weights in LLM serving and to vectors in search indexes, where re-scoring the top candidates at full precision recovers most of the loss. See [Vector Database](../case-studies/vector-database.md) and [LLM Inference Platform](../case-studies/llm-serving.md).

Queueing theory
:   The mathematics of waiting lines. Its key practical lesson is that latency rises sharply, not linearly, as utilization approaches 100%. See [Concurrency & Queueing](../foundations/concurrency-queueing.md) and the [Queueing lab](../labs/queueing.md).

Quorum
:   A minimum number of replicas that must take part in an operation. With N replicas, W write acknowledgements and R read responses, W + R > N guarantees read and write sets overlap. See [Replication](../building-blocks/replication.md) and the [Quorum lab](../labs/quorum.md).

## R

Raft
:   A consensus algorithm designed for understandability: a leader elected per term replicates a log to followers, and entries commit once a majority stores them. See [Consensus](../distributed/consensus.md) and the [Raft lab](../labs/raft.md). See also the [Raft paper](../papers/raft.md).

RAG (retrieval-augmented generation)
:   Retrieving relevant passages at query time and giving them to a language model as context, so answers use current, private and citable data without retraining. Quality is usually limited by retrieval, and access control must be applied before the text reaches the model. See [RAG & Vector Search Platform](../case-studies/rag-platform.md).

Range partitioning
:   Assigning contiguous key ranges to partitions. Supports efficient range scans but risks hot spots on sequential keys such as timestamps. See [Partitioning](../building-blocks/partitioning.md).

Rate limiting
:   Capping how many requests a client can make in a time window, to protect capacity and enforce fairness. See [Rate Limiting](../building-blocks/rate-limiting.md) and [Distributed Rate Limiter](../case-studies/rate-limiter.md).

RBAC (role-based access control)
:   Granting permissions to roles and roles to users, optionally scoped to an organization or resource. Simple and easy to audit, but coarse: per-object sharing makes roles explode into "editor of folder X". Compare ABAC and ReBAC. See [Authorization Service](../case-studies/authorization-service.md) and [Security Architecture](../operations/security.md).

Read amplification
:   The number of disk reads needed per logical read; high in LSM trees, which may check several files. See [NoSQL Databases](../building-blocks/databases-nosql.md).

Read repair
:   When a read finds replicas disagreeing, the coordinator writes the newest value back to stale replicas. Fixes frequently read keys; anti-entropy covers the rest. See [Dynamo](../papers/dynamo.md).

Read replica
:   A follower copy of a database used to scale reads. Reads may be stale by the replication lag. See [Replication](../building-blocks/replication.md).

Read-through cache
:   The cache itself loads missing entries from the backing store, so the application talks only to the cache. See [Caching](../building-blocks/caching.md).

Read-your-writes
:   A guarantee that a user always sees their own updates, even if other users may see them later. Often all that a product actually needs. See [Consistency Models](../distributed/consistency-models.md).

ReBAC (relationship-based access control)
:   Deriving permissions from relationships such as owner of, member of and parent folder of, stored as tuples and evaluated as a graph walk, as in Google's Zanzibar. It handles per-object sharing and nested groups naturally; pure attribute conditions (time, IP, MFA) fit better in a policy engine. See [Authorization Service](../case-studies/authorization-service.md) and [Zanzibar](../papers/zanzibar.md).

Rebalancing
:   Moving partitions between nodes when nodes are added, removed or overloaded. Must be throttled and incremental to avoid overloading the cluster it is trying to help. See [Partitioning](../building-blocks/partitioning.md).

Reciprocal rank fusion (RRF)
:   Merging several ranked lists by summing 1/(k + rank) for each document across the lists, with k commonly set to 60. It needs no score calibration, which makes it the default fusion method for hybrid search. See [RAG & Vector Search Platform](../case-studies/rag-platform.md).

Reconciliation
:   Periodically comparing records between two systems (your ledger and a payment provider's report, for example) and fixing discrepancies. The last line of defense for correctness. See [Payment System](../case-studies/payment-system.md).

Reconciliation loop
:   A controller that repeatedly compares desired state with observed state and acts to close the difference, rather than reacting to individual events (level-triggered, not edge-triggered). Lost or duplicated events are harmless, at the cost of seconds-scale eventual convergence; Kubernetes controllers work this way. Not to be confused with financial reconciliation. See [Container Orchestrator](../case-studies/container-orchestrator.md).

Redlock
:   An algorithm for taking a lock on a majority of independent Redis nodes within a time bound. It is criticized for depending on timing assumptions and for issuing no fencing token, so it is suited to efficiency locks rather than correctness locks. See [Distributed Locks & Leases](../building-blocks/distributed-locks.md).

Redundancy
:   Extra components that can take over when one fails. Redundant parts must fail independently, or they add cost without availability. See [Availability, SLIs, SLOs & SLAs](../foundations/availability-slos.md).

Refresh token rotation
:   Issuing a new refresh token on every refresh and invalidating the old one. If an already-used token is presented, the server cannot tell the thief from the real client, so it revokes the whole token family and forces re-authentication, turning token theft into a detectable event. It needs a strongly consistent compare-and-set per refresh. See [Authentication & SSO](../case-studies/auth-sso.md).

Region
:   A geographic area containing multiple availability zones, typically hundreds to thousands of kilometers from other regions. Cross-region round trips cost tens to hundreds of milliseconds. See [Multi-Region & Cells](../patterns/multi-region-cells.md).

Relation tuple
:   Zanzibar's unit of authorization data, written object#relation@user, where the user may itself be a set such as group:eng#member. Permission checks evaluate the graph these tuples form; this is relationship-based access control (ReBAC). See [Zanzibar](../papers/zanzibar.md).

Repetition level
:   In the Dremel (and Parquet) encoding of nested data, a per-value number saying at which repeated field in the path a new list element started, so repeated, nested records can be reassembled from flat columns. See [Dremel](../papers/dremel.md).

Replication
:   Keeping copies of data on several machines for durability, availability and read scaling. See [Replication](../building-blocks/replication.md).

Replication factor
:   The number of copies of each piece of data, commonly 3. Multiplies storage cost and write traffic. See [Replication](../building-blocks/replication.md).

Replication lag
:   How far a replica is behind the leader, in time or log position. It can jump from milliseconds to minutes under load, and it is what makes follower reads stale. See [Replication](../building-blocks/replication.md).

Request coalescing
:   Collapsing concurrent identical requests (for example many misses for one cache key) into a single backend call whose result is shared. Also called single-flight. See [Caching](../building-blocks/caching.md).

Reranker
:   A model, often a cross-encoder, that scores each query-candidate pair jointly. It is more accurate than embedding similarity but too slow for a whole corpus, so it runs only on the top tens of candidates from a cheaper retrieval stage. See [RAG & Vector Search Platform](../case-studies/rag-platform.md).

REST
:   An API style built on resources identified by URLs and manipulated with standard HTTP methods; cacheable and widely understood. See [API Design](../foundations/api-design.md).

Retry topic
:   In Kafka, a topic with one fixed delay (for example `orders.retry.10m`) where failed messages wait before another attempt, so they do not block the main partition. A chain of them ends in a dead letter queue. See [Messaging](../building-blocks/messaging.md#retry-queues-and-delayed-delivery).

Retry budget
:   A cap on retries as a fraction of total requests (for example 10%) so retries cannot multiply load during an outage. See [Resilience Patterns](../patterns/resilience.md).

Retry storm
:   An overload amplified by clients retrying failed requests, possibly at every layer of a call chain, multiplying load on an already struggling service. See [Resilience Patterns](../patterns/resilience.md).

Reverse proxy
:   A server that accepts client requests on behalf of backend servers, adding load balancing, TLS termination, caching or compression. See [Load Balancing](../building-blocks/load-balancing.md).

Rolling deployment
:   Replacing instances with the new version a few at a time, keeping capacity throughout. Both versions run concurrently, so changes must be backward compatible. See [Deployment & Release Engineering](../operations/deployment.md).

Round robin
:   A load-balancing algorithm that sends requests to backends in turn. Simple, but blind to uneven request cost or backend health. See [Load Balancing](../building-blocks/load-balancing.md).

Row-level security (RLS)
:   A database feature, such as PostgreSQL policies, that filters the rows every query can see based on session context such as the current tenant, so a forgotten WHERE clause cannot leak another tenant's data. See [Multi-Tenancy](../patterns/multi-tenancy.md).

RPC
:   Remote procedure call: invoking a function on another machine as if it were local. The abstraction hides latency and partial failure, which is exactly what you must not forget. See [API Design](../foundations/api-design.md).

RPO
:   Recovery point objective: the maximum acceptable data loss, measured in time, after a disaster. Synchronous replication gives near-zero RPO. See [Availability, SLIs, SLOs & SLAs](../foundations/availability-slos.md).

RTO
:   Recovery time objective: the maximum acceptable time to restore service after a disaster. See [Availability, SLIs, SLOs & SLAs](../foundations/availability-slos.md).

Runbook
:   Step-by-step instructions for handling a specific alert or operation, so on-call responders do not have to improvise. See [SRE Practices](../operations/sre.md).

## S

S2
:   Google's library for geometry on the sphere: it projects the Earth onto the six faces of a cube and orders cells along a Hilbert curve into 64-bit IDs across 31 levels, so any region can be covered by a few ranges of cell IDs. See [Geospatial Indexing](../building-blocks/geospatial.md).

Saga
:   A long-running business transaction split into local transactions, each with a compensating action if a later step fails. Orchestrated sagas use a central coordinator; choreographed sagas react to events. See [Distributed Transactions](../distributed/distributed-transactions.md).

Sample ratio mismatch (SRM)
:   An observed split between experiment variants that differs from the designed split by more than chance, detected with a chi-square test on unit counts. It almost always signals a bug (crashes, redirects or lost logging in one arm) and invalidates the results until explained. See [Experimentation Platform](../case-studies/experimentation-platform.md).

Sampling (tracing)
:   Recording only a fraction of traces to control cost. Head-based sampling decides at the start; tail-based sampling decides after seeing the whole trace, which keeps errors and slow requests. See [Observability](../operations/observability.md). See also [Distributed Tracing](../case-studies/distributed-tracing.md).

Saturation
:   How full a resource is (CPU, memory, queue, connections). Latency degrades well before 100%, so alert on saturation early. See [Observability](../operations/observability.md).

Scatter-gather
:   Sending a query to many partitions in parallel and merging the results. Latency is set by the slowest partition, so tail latency dominates. See [Search & Inverted Indexes](../building-blocks/search.md).

Schema evolution
:   Changing data formats over time while old and new code coexist, requiring backward and forward compatibility. See [API Design](../foundations/api-design.md).

Secondary index
:   An index on a non-primary-key attribute. In partitioned stores it is either local (per partition, scatter-gather reads) or global (partitioned by the indexed value, async writes). See [Partitioning](../building-blocks/partitioning.md).

Sequencer
:   A component that stamps every inbound message with a monotonically increasing sequence number before processing, creating a single total order. In an exchange that order defines time priority and makes replay deterministic. See [Stock Exchange](../case-studies/stock-exchange.md).

Sequential consistency
:   All operations appear in one total order consistent with each client's program order, but not necessarily with real time. Weaker than linearizability. See [Consistency Models](../distributed/consistency-models.md).

Sequential testing
:   Testing for significance repeatedly as data arrives, with stopping boundaries (such as O'Brien-Fleming) or always-valid p-values that keep the false positive rate at its nominal level despite peeking. A naive p-value checked every day will eventually cross 0.05 by chance. See [Experimentation Platform](../case-studies/experimentation-platform.md).

Serializability
:   The strongest of the standard isolation levels: the outcome of concurrent transactions equals some serial (one-at-a-time) order. Implemented with two-phase locking, serializable snapshot isolation, or actual serial execution. See [Relational Databases](../building-blocks/databases-relational.md).

Server-sent events (SSE)
:   A simple HTTP mechanism for a server to stream events to a client over one long-lived response. One-directional, but easy to proxy. See [Networking](../foundations/networking.md).

Service discovery
:   How a service finds healthy instances of another, via a registry, DNS or a sidecar proxy. See [API Gateway, Discovery & Mesh](../building-blocks/gateway-discovery.md).

Service mesh
:   A layer of proxies (plus a control plane) that handles service-to-service traffic: mTLS, retries, timeouts, load balancing and telemetry. The proxies run as per-pod sidecars, or per node in sidecarless designs such as Istio ambient mode. See [API Gateway, Discovery & Mesh](../building-blocks/gateway-discovery.md).

SFU (selective forwarding unit)
:   A media server for real-time calls that receives each participant's streams and forwards a chosen subset to each receiver without decoding them. Server CPU and added latency stay low and each receiver can get a different quality; the default topology for calls of three to a few hundred people. Compare mesh and MCU. See [Video Conferencing](../case-studies/video-conferencing.md).

Sharding
:   Splitting a dataset across machines by a partition key; synonymous with data partitioning. See [Partitioning](../building-blocks/partitioning.md).

Shuffle sharding
:   Assigning each customer to a small random subset of workers so that any two customers rarely share the same full set, limiting the blast radius of a poison workload. See [Multi-Region & Cells](../patterns/multi-region-cells.md) and [Amazon](../real-world/amazon.md).

Sidecar
:   A helper process deployed alongside each service instance (for example a mesh proxy) that adds functionality without changing the service's code. See [API Gateway, Discovery & Mesh](../building-blocks/gateway-discovery.md).

Silo, pool and bridge models
:   The three multi-tenant deployment models: silo gives each tenant dedicated resources, pool shares resources and isolates by tenant ID, and bridge mixes the two per layer or per customer tier. See [Multi-Tenancy](../patterns/multi-tenancy.md).

Simulcast
:   Sending the same video source as two or three independent encodings at different resolutions and bitrates, so an SFU can forward to each receiver the one it can afford. Works with every codec, at the cost of extra uplink and encoding CPU; switching layers needs a keyframe. Compare SVC. See [Video Conferencing](../case-studies/video-conferencing.md).

Single point of failure (SPOF)
:   A component whose failure takes the whole system down. Hunting SPOFs (including shared config, DNS and deploy tooling) is a core part of design review. See [Availability, SLIs, SLOs & SLAs](../foundations/availability-slos.md).

Size-tiered compaction
:   An LSM-tree compaction strategy (Cassandra's STCS) that merges SSTables of similar size into one larger SSTable. Write amplification is lower than leveled compaction, but files overlap, so reads may check many of them, stale versions linger, and big merges need free disk headroom. See [LSM-Tree & Compaction lab](../labs/lsm-tree.md).

SLA
:   Service level agreement: a contract with customers specifying availability or performance commitments and the penalties for missing them. Set looser than the internal SLO. See [Availability, SLIs, SLOs & SLAs](../foundations/availability-slos.md).

SLI
:   Service level indicator: a measured ratio of good events to total events, such as the fraction of requests served under 300 ms. See [Availability, SLIs, SLOs & SLAs](../foundations/availability-slos.md).

SLO
:   Service level objective: an internal target for an SLI over a window, such as 99.9% of requests successful over 30 days. See [Availability, SLIs, SLOs & SLAs](../foundations/availability-slos.md).

Sliding window
:   Rate-limiting algorithms that count requests over a moving window: the sliding log stores timestamps (exact, memory-heavy); the sliding counter interpolates two fixed windows (approximate, cheap). See [Rate Limiting](../building-blocks/rate-limiting.md) and the [lab](../labs/rate-limiter.md).

Sloppy quorum
:   Counting writes on any reachable healthy nodes toward the quorum, not just the key's designated replicas, to stay writable during failures. It weakens the read-write overlap guarantee. See [Dynamo](../papers/dynamo.md).

Snapshot isolation
:   Each transaction reads from a consistent snapshot taken at its start, and conflicting concurrent writes to the same row abort. It prevents most anomalies but allows write skew. See [Relational Databases](../building-blocks/databases-relational.md).

Snowflake ID
:   A 64-bit ID composed of a timestamp, a machine ID and a per-millisecond sequence, generated without coordination and roughly time-sortable. See [Unique ID Generation](../building-blocks/id-generation.md).

Span
:   One timed operation in a distributed trace (an RPC, a database query, a queue publish), with a trace ID, its own span ID, its parent's span ID, start and end times, a status and attributes. A trace is the tree of spans that share a trace ID. See [Distributed Tracing](../case-studies/distributed-tracing.md).

Speculative decoding
:   Having a small draft model (or extra heads) propose several tokens that the large model verifies in one pass. It lowers inter-token latency without changing the output distribution, and helps less when batches are large or few proposals are accepted. See [LLM Inference Platform](../case-studies/llm-serving.md).

SPF
:   Sender Policy Framework: a DNS record listing which IP addresses may send mail for a domain used as the envelope sender; receivers check the connecting server's IP against it. See [Email Service](../case-studies/email-service.md).

Split brain
:   Two nodes both believe they are the leader (typically after a network partition) and accept conflicting writes. Prevented with majority quorums and fencing. See [Failure Modes & Detection](../distributed/failure-modes.md).

SSTable
:   Sorted string table: an immutable on-disk file of key-sorted entries with an index, produced by LSM trees. See [Bigtable](../papers/bigtable.md).

Stateless service
:   A service that keeps no client state between requests, so any instance can handle any request and instances can be added or replaced freely. State goes to databases or caches. See [Load Balancing](../building-blocks/load-balancing.md).

Static stability
:   A system's ability to keep working in its current state when a dependency (often the control plane) fails, by not needing that dependency to serve requests. See [Amazon](../real-world/amazon.md).

Sticky session
:   Routing all requests from one client to the same backend. Simplifies stateful servers but unbalances load and complicates failover. See [Load Balancing](../building-blocks/load-balancing.md).

Strangler fig
:   Incrementally replacing a legacy system by routing one piece of functionality at a time to new code until the old system can be removed. See [Monoliths, Microservices & DDD](../patterns/microservices.md).

Stream processing
:   Continuously processing unbounded data as it arrives, with state, windows and watermarks, for low-latency results. See [Data Pipelines](../patterns/data-pipelines.md).

Strong consistency
:   An informal term usually meaning linearizability: reads always reflect the latest completed write. Ask which precise guarantee is meant. See [Consistency Models](../distributed/consistency-models.md).

STUN and TURN
:   Helper protocols for NAT traversal. STUN lets a client behind a NAT discover its public (server-reflexive) address; TURN relays media through a server when no direct path works, for example over TLS on port 443 through a firewall that blocks UDP, at a cost in latency and relay bandwidth. Both feed candidates to ICE. See [Video Conferencing](../case-studies/video-conferencing.md).

SVC (scalable video coding)
:   Encoding video as one stream with layered dependencies, temporal (frame rate) and spatial (resolution), so an SFU can drop layers per receiver instantly without asking the sender. Finer and faster than simulcast, but needs codec support such as VP9 or AV1 and codec-aware forwarding. See [Video Conferencing](../case-studies/video-conferencing.md).

SWIM
:   A membership and failure-detection protocol: each period a member pings one random peer and, if that fails, asks k other members to probe it indirectly before suspecting it; a suspected member can refute the suspicion. It keeps per-node load constant and cuts false positives from a single lossy link. HashiCorp's memberlist builds on it. See [Gossip & Failure Detection lab](../labs/gossip.md).

Switchback experiment
:   An experiment design for marketplaces in which whole region-time windows (for example 30 minutes in one city) alternate between treatment and control, so units that share supply, such as couriers, are not split across arms. It reduces interference bias at the cost of statistical power. See [Experimentation Platform](../case-studies/experimentation-platform.md).

## T

Tail latency
:   The latency of the slowest requests (p99, p999). With fan-out it becomes the common case: a request touching 100 backends hits each one's p99 about 63% of the time. See [Latency Numbers](../foundations/latency-numbers.md).

Taint and toleration
:   A container-orchestrator mechanism in which a node is marked with a taint (dedicated GPU hardware, unreachable) that repels pods, and only pods that declare a matching toleration may be scheduled there or keep running there. Kubernetes uses NoExecute taints to evict pods from failed nodes after a toleration period. See [Container Orchestrator](../case-studies/container-orchestrator.md).

TCP
:   The reliable, ordered transport protocol under most traffic. Its handshake and slow start make new connections expensive over long distances, which is why connection reuse matters. See [Networking](../foundations/networking.md).

Thundering herd
:   Many clients waking or retrying at the same moment (after an outage, a cache expiry or a scheduled job) and overwhelming a resource. Mitigate with jitter, coalescing and admission control. See [Resilience Patterns](../patterns/resilience.md).

Throughput
:   Work completed per unit time (requests per second, MB/s). Throughput and latency often trade off: batching raises throughput but adds latency per item. See [Concurrency & Queueing](../foundations/concurrency-queueing.md).

Tick rate
:   How many times per second a game server advances its simulation, from 10–20 Hz for MMOs to 128 Hz for competitive shooters. Higher rates cut input-to-effect delay and sharpen hit registration, at a roughly linear cost in CPU and bandwidth. See [Multiplayer Game Backend](../case-studies/multiplayer-game.md).

Tied request
:   Sending the same request to two replicas at almost the same time, where whichever starts executing first tells the other to cancel. It removes queueing delay with almost no duplicate work, but unlike a hedged request it does not help pauses that strike during execution. See [Tail Latency & Hedging lab](../labs/tail-latency.md).

Tiered storage
:   Moving older or colder data to cheaper, slower storage (from SSD to object storage to archive) automatically. See [Object & Blob Storage](../building-blocks/object-storage.md).

Time-series database
:   A store optimized for timestamped measurements: append-heavy writes, compression of similar consecutive values, time-range queries and downsampling. See [Metrics & Monitoring](../case-studies/metrics-monitoring.md).

Time to first token (TTFT)
:   In LLM serving, the time from request to the first streamed token: queueing plus prefill. It grows with prompt length and falls with prefix caching, and needs its own SLO, separate from inter-token latency. See [LLM Inference Platform](../case-studies/llm-serving.md).

Timeout
:   A bound on how long to wait for a response. Every remote call needs one, set from the dependency's latency distribution and the caller's deadline. See [Resilience Patterns](../patterns/resilience.md).

Timestamp oracle
:   A service that hands out strictly increasing timestamps used to order transactions, as in Percolator and TiDB. Simple and correct, but a central dependency on every transaction's path. See [Percolator](../papers/percolator.md).

TLS
:   Transport Layer Security: encrypts and authenticates connections. TLS 1.3 needs one round trip for a new handshake and supports resumption. See [Networking](../foundations/networking.md).

Token bucket
:   A rate-limiting algorithm in which tokens refill at a steady rate up to a capacity and each request spends one, allowing bursts up to the capacity. See [Rate Limiting](../building-blocks/rate-limiting.md) and the [lab](../labs/rate-limiter.md).

Toil
:   Manual, repetitive, automatable operational work that scales linearly with service size. SRE practice caps it and engineers it away. See [SRE Practices](../operations/sre.md).

Tombstone
:   A marker recording that a key was deleted, needed in replicated and LSM stores so the deletion propagates and old values are not resurrected. Tombstones are purged later by compaction. See [Cassandra](../papers/cassandra.md).

Total order broadcast
:   Delivering the same messages to all nodes in the same order; equivalent to consensus. It is how replicated state machines stay identical. See [Consensus](../distributed/consensus.md).

Trace context
:   The identifiers a request carries between services so their spans join one trace. W3C Trace Context defines a traceparent header (trace ID, parent span ID, sampled flag) and a tracestate header for vendor data; one hop that fails to propagate it splits the trace. See [Distributed Tracing](../case-studies/distributed-tracing.md).

Training-serving skew
:   A difference between the feature values or preprocessing a model saw in training and what it receives in production, which silently degrades quality. Prevented with shared feature definitions, a feature store and logging served features for training. See [Recommendation System](../case-studies/recommendation-system.md).

Trie
:   A prefix tree where each path from the root spells a prefix. Used for autocomplete, often with the top suggestions cached at each node. See [Search Autocomplete](../case-studies/typeahead.md).

TrueTime
:   Google Spanner's clock API, which returns a time interval guaranteed to contain the true time; Spanner waits out the uncertainty to give externally consistent transactions. See [Spanner](../papers/spanner.md).

TTL
:   Time to live: how long a cached entry, DNS record or data item remains valid before expiring. Short TTLs mean fresher data and more load. See [Caching](../building-blocks/caching.md).

Two-phase commit (2PC)
:   An atomic commit protocol: a coordinator asks all participants to prepare, then tells them all to commit or abort. It blocks if the coordinator fails after prepare. See [Distributed Transactions](../distributed/distributed-transactions.md) and the [lab](../labs/two-phase-commit.md).

Two-phase locking (2PL)
:   A concurrency control method where a transaction acquires locks and releases none until it is done acquiring, guaranteeing serializability at the cost of blocking and deadlocks. Not to be confused with two-phase commit. See [Relational Databases](../building-blocks/databases-relational.md).

Two-tower model
:   A retrieval model with separate user and item networks whose output embeddings' dot product predicts relevance. Item embeddings are precomputed and indexed for ANN search, so retrieval costs one user-tower inference plus a nearest-neighbor lookup. See [Recommendation System](../case-studies/recommendation-system.md).

## U

UUID
:   A 128-bit universally unique identifier. Random UUIDs (v4) need no coordination but scatter writes across B-tree indexes; time-ordered variants (v7, standardized in RFC 9562) fix that. See [Unique ID Generation](../building-blocks/id-generation.md).

Utilization
:   The fraction of time a resource is busy. Queueing delay grows roughly as \( \frac{1}{1-\rho} \), so keeping latency-sensitive services below about 70–80% is common. See [Concurrency & Queueing](../foundations/concurrency-queueing.md).

## V

V8 isolate
:   A lightweight sandbox inside a shared JavaScript engine process. Edge runtimes start one per request or tenant in milliseconds, far faster than a container, at the cost of a restricted runtime and a weaker boundary than a VM. See [Serverless & Edge](../patterns/serverless-edge.md).

Vector clock
:   A per-node counter vector attached to each version, which can tell whether two versions are ordered or concurrent (and therefore conflicting). See [Time, Clocks & Ordering](../distributed/time-clocks.md) and [Dynamo](../papers/dynamo.md).

Vector tiles
:   Map tiles that carry geometry and attributes instead of pixels and are styled and rendered on the client. They are smaller than raster tiles, restylable without re-rendering, and can be over-zoomed. See [Maps & Navigation](../case-studies/maps-navigation.md).

Velocity feature
:   A count or sum over a recent time window for one entity, such as declined attempts on this card in the last 10 minutes or distinct cards used from this device today. The workhorse signal in payment fraud, usually kept in bucketed sliding windows. See [Fraud Detection](../case-studies/fraud-detection.md).

Vertical scaling
:   Using a bigger machine (scale up). Simple and often underrated, but it has a ceiling and a single failure domain. See [Capacity, Performance & Cost](../operations/capacity-cost.md).

Virtual nodes
:   Giving each physical node many positions on a consistent hash ring, which evens out load and spreads a failed node's keys across many others. See [Partitioning & Consistent Hashing](../building-blocks/partitioning.md).

## W

WAL (write-ahead log)
:   A durable, append-only log that records each change before the change is applied to data files, so the database can recover after a crash by replaying it. Also used as a replication stream. See [Relational Databases & Storage Engines](../building-blocks/databases-relational.md).

Watermark
:   In stream processing, a moving estimate that "no more events older than time T are expected", used to decide when a window can be closed despite late data. See [Data Pipelines](../patterns/data-pipelines.md) and [Ad Click Aggregation](../case-studies/ad-click-aggregation.md).

WebSocket
:   A persistent, full-duplex connection upgraded from HTTP, used for chat, live updates and games. Stateful connections complicate load balancing and deploys. See [Networking](../foundations/networking.md) and [Chat System](../case-studies/chat-system.md).

Weighted round robin
:   Round robin where backends receive traffic in proportion to assigned weights, for mixed instance sizes or gradual traffic shifts. See [Load Balancing](../building-blocks/load-balancing.md).

Wilson score interval
:   A confidence interval for a proportion that behaves well with few observations. Ranking by its lower bound on the upvote fraction ("at least this good, given the votes so far") makes items need both a high ratio and enough votes, so one upvote out of one does not beat 100 out of 110. See [Comments & Voting](../case-studies/comments-voting.md).

Windowing
:   Grouping a stream into finite chunks for aggregation: tumbling (fixed, non-overlapping), sliding (overlapping) or session (gap-based) windows. See [Data Pipelines](../patterns/data-pipelines.md).

Write amplification
:   The number of bytes physically written per byte of logical write, caused by compaction, page rewrites or replication. It drives SSD wear and I/O cost. See [NoSQL Databases](../building-blocks/databases-nosql.md). See also [LSM-Tree & Compaction lab](../labs/lsm-tree.md).

Write-around cache
:   Writes go straight to the store, bypassing the cache, which is filled only on read. Avoids caching data that is never read. See [Caching](../building-blocks/caching.md).

Write-back cache
:   Writes are acknowledged once they are in the cache and flushed to the store later. Very fast writes, but data is lost if the cache fails before flushing. See [Caching](../building-blocks/caching.md).

Write skew
:   Two transactions each read overlapping data, make decisions based on it, and write to different rows, together violating an invariant (for example, both doctors go off call). Allowed by snapshot isolation; prevented by serializability. See [Relational Databases](../building-blocks/databases-relational.md) and [Distributed Transactions](../distributed/distributed-transactions.md).

Write-through cache
:   Writes update the cache and the store synchronously, so the cache is always fresh, at the cost of write latency. See [Caching](../building-blocks/caching.md).

## Z

Zero-copy
:   Moving data from disk to network without copying it through user-space buffers (for example with `sendfile`). One reason Kafka brokers serve consumers so efficiently. See [Kafka](../papers/kafka.md).

Zero trust
:   A security model that grants no implicit trust based on network location; every request is authenticated and authorized. See [Security Architecture](../operations/security.md).

Zero-downtime migration
:   Changing a schema or moving data while serving traffic, typically via expand, dual-write or backfill, verify, cut over, then contract. See [Deployment & Release Engineering](../operations/deployment.md).

Zipf distribution
:   A heavy-tailed distribution where the k-th most popular item is accessed in proportion to 1/k, so a small set of keys gets most traffic. Explains why caching works so well and why hot keys exist. See [Caching](../building-blocks/caching.md).

ZooKeeper
:   A replicated coordination service offering a small file-system-like tree with watches and ordered updates, used for configuration, leader election and locks. See [Chubby & ZooKeeper](../papers/chubby-zookeeper.md).

Zookie
:   Zanzibar's opaque consistency token encoding a commit timestamp. A client stores it with content when the content changes and passes it on later checks, so Zanzibar evaluates against a snapshot at least that fresh. See [Zanzibar](../papers/zanzibar.md).
