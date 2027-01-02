# Course Track: 28 Modules

!!! abstract "In one minute"
    This is a sequenced course through the whole site, laid out the way a senior-level system design
    course usually runs: fundamentals, the read path, data, distributed systems and failure, async
    systems, advanced storage and multi-region, six product designs, and finally the interview
    itself. Each module says why it matters, maps every topic to the exact section that covers it,
    gives you one thing to **do** (a lab to run or a design to draw on paper), and ends with
    checkpoint questions you should answer out loud before moving on. It adds no new material: it is a
    route through the core pages, and a [closing table](#after-the-track-the-remaining-pages) lists the
    pages no module uses.

## How to use this track

**Pace.** At about two modules a week, the track takes roughly **14 weeks** at 6–8 hours a week.
That leaves time for the labs and one timed design each week. If you are preparing intensively,
do **one module a day** and the track takes four weeks. Modules 20–25 are the product designs; on
the intensive pace, run each one as a timed 45-minute design before you read the case study.

**Each module has four parts:**

1. **Why it matters**: what a senior architect must be able to do with the topic, in one or two
   sentences.
2. **Topic map**: each topic in the module, linked to the page and section that teaches it. Read
   the linked sections, not necessarily the whole page.
3. **Do this**: one hands-on task. Labs are interactive simulations: predict the result before you
   click. Designs are done on paper, timed, with [the design framework](framework.md), and
   **before** you read the case study.
4. **Checkpoint questions**: answer each one out loud, then open it to compare. If your answer is
   missing the reasoning (not just the keywords), reread the linked section.

Use the [flashcards](../practice/flashcards.md) for ten minutes a day and tick pages off in the
[progress tracker](../practice/progress.md).

**This track or the 12-week plan?** Follow one, not both. The [12-week plan](../practice/index.md#the-12-week-plan)
is the default route: it covers the whole site, at 8–10 hours a week, and has you write something every
week. This track asks for fewer hours, reads sections instead of whole pages, and checks you with
questions. Either way, use the exit tests in the [learning roadmap](roadmap.md) to decide whether you are
ready to move on.

```mermaid
flowchart LR
    P1["Modules 1-3<br/>Foundations"] --> P2["4-6<br/>Read path"]
    P2 --> P3["7-9<br/>Data"]
    P3 --> P4["10-12<br/>Distributed + failure"]
    P4 --> P5["13-16<br/>Async systems"]
    P5 --> P6["17-19<br/>Storage + multi-region"]
    P6 --> P7["20-25<br/>Product designs"]
    P7 --> P8["26-28<br/>Interview"]
```

## Progress table

| # | Module | Week (2/week) | Core reading | Do this |
|---|---|---|---|---|
| 1 | [Fundamentals](#module-1-fundamentals) | 1 | Core concepts, availability | Availability lab |
| 2 | [Scaling building blocks](#module-2-scaling-building-blocks) | 1 | Core concepts, estimation | Estimation lab |
| 3 | [First designs](#module-3-first-designs) | 2 | Framework, scaling journey | URL shortener on paper |
| 4 | [Load balancing](#module-4-load-balancing) | 2 | Load balancing | Load balancer lab |
| 5 | [Caching](#module-5-caching) | 3 | Caching, CDN | Cache eviction lab |
| 6 | [Rate limiters, CDNs and traffic spikes](#module-6-rate-limiters-cdns-and-traffic-spikes) | 3 | Rate limiting, cache failure modes | Rate limiter lab + design |
| 7 | [Database internals](#module-7-database-internals) | 4 | Relational, NoSQL, replication | Ticket booking on paper |
| 8 | [Partitioning and sharding](#module-8-partitioning-and-sharding) | 4 | Partitioning | Consistent hashing + sharding labs |
| 9 | [Designing database storage](#module-9-designing-database-storage) | 5 | News feed, chat, KV store | Key-value store on paper |
| 10 | [Distributed systems basics](#module-10-distributed-systems-basics) | 5 | CAP, consistency, consensus | Raft + quorum labs |
| 11 | [Resilience patterns](#module-11-resilience-patterns) | 6 | Resilience, locks | Retry storm lab |
| 12 | [Designing for failure](#module-12-designing-for-failure) | 6 | Payments, failure modes | Payment system on paper |
| 13 | [Message queues and Kafka](#module-13-message-queues-and-kafka) | 7 | Messaging, Kafka paper | Message queue on paper |
| 14 | [Delivery semantics and flow control](#module-14-delivery-semantics-and-flow-control) | 7 | Messaging | Notification system on paper |
| 15 | [CQRS and event-driven architecture](#module-15-cqrs-and-event-driven-architecture) | 8 | Event-driven, transactions | Checkout saga on paper |
| 16 | [Async system designs](#module-16-async-system-designs) | 8 | Food delivery, ad clicks | Ad click aggregation on paper |
| 17 | [Advanced storage](#module-17-advanced-storage) | 9 | KV store, Dynamo, LSM | LSM-tree + gossip labs |
| 18 | [Multi-region systems](#module-18-multi-region-systems) | 9 | Multi-region, transactions | CRDT lab |
| 19 | [Distributed storage designs](#module-19-distributed-storage-designs) | 10 | Distributed cache, ID generator | Distributed cache on paper |
| 20 | [Design YouTube](#module-20-design-youtube) | 10 | Video streaming | Timed design |
| 21 | [Design Instagram](#module-21-design-instagram) | 11 | Photo sharing, news feed | Timed design |
| 22 | [Design WhatsApp](#module-22-design-whatsapp) | 11 | Chat system | Timed design |
| 23 | [Design Uber](#module-23-design-uber) | 12 | Ride hailing, geospatial | Geohash lab + timed design |
| 24 | [Design Discord](#module-24-design-discord) | 12 | Community chat, Discord | Timed design |
| 25 | [Design Zoom](#module-25-design-zoom) | 13 | Video conferencing | Timed design |
| 26 | [Interview framework](#module-26-interview-framework) | 13 | Framework, playbook | Mock transcript |
| 27 | [Interview deep dive](#module-27-interview-deep-dive) | 14 | Playbook, trade-offs | Scored debrief |
| 28 | [Interview practice](#module-28-interview-practice) | 14 | Question bank, level signals | Three mocks |

## Part 1: Foundations

### Module 1: Fundamentals

**Why it matters.** Every later decision is stated in these terms. A senior architect turns "fast
and always up" into measurable targets, and can say which property (availability, durability,
consistency, latency) a design is trading for which.

| Topic | Where it is covered |
|---|---|
| What system design is | [Core concepts: what system design is](../foundations/core-concepts.md#what-system-design-is); [What principal-level system design means](index.md#what-principal-level-system-design-means) |
| HLD vs LLD | [High-level design vs low-level design](../foundations/core-concepts.md#high-level-design-vs-low-level-design) |
| Functional vs non-functional requirements | [Functional vs non-functional requirements](../foundations/core-concepts.md#functional-vs-non-functional-requirements); [Why NFRs pick the architecture](../foundations/core-concepts.md#why-nfrs-pick-the-architecture); [Framework, step 1: clarify the problem](framework.md#step-1-clarify-the-problem) |
| Availability, scalability, reliability, durability | [Availability, reliability, scalability and durability](../foundations/core-concepts.md#availability-reliability-scalability-and-durability); [The nines table](../foundations/availability-slos.md#the-nines-table); [Durability vs availability](../foundations/availability-slos.md#durability-vs-availability); [SLI, SLO, SLA](../foundations/availability-slos.md#sli-slo-sla) |
| Latency vs throughput | [Latency vs throughput](../foundations/core-concepts.md#latency-vs-throughput); [The latency table](../foundations/latency-numbers.md#the-table); [Throughput numbers](../foundations/latency-numbers.md#throughput-numbers); [Utilization vs latency](../foundations/concurrency-queueing.md#utilization-vs-latency-the-hockey-stick) |

**Do this.** In the [Availability Calculator](../labs/availability.md), chain ten 99.9% services
in series, then add a redundant pair. Then write five functional and five non-functional
requirements for a URL shortener, each with a number.

??? question "A service meets its 99.99% availability SLO but a disk failure loses a day of user uploads. Which property failed, and why didn't the SLO catch it?"
    Durability failed, not availability. Availability measures whether requests succeed; durability
    measures whether acknowledged data survives. They need different mechanisms: redundancy and
    failover for availability, replication across failure domains, backups and restore tests for
    durability. State both targets separately, for example 99.9% availability and 11 nines of
    durability for stored objects.

??? question "Why is throughput not simply 1 / latency?"
    Because work overlaps. By Little's law, concurrency = throughput × latency, so a server with
    100 ms latency and 200 requests in flight does 2,000 requests/s. Batching and pipelining raise
    throughput while raising per-request latency, and near saturation latency rises sharply while
    throughput flattens. Specify both, with latency as a percentile at a stated load.

??? question "A product manager says the system must be 'fast and always available'. What do you write down?"
    Measurable NFRs per operation: for example, redirects p99 under 50 ms at 100K requests/s peak,
    99.99% monthly availability for reads and 99.9% for writes, RPO under 1 minute, and the
    consistency each operation needs (read-your-writes for the author, eventual for everyone
    else). The point is to make each requirement testable and to show where you will trade one for
    another.

### Module 2: Scaling building blocks

**Why it matters.** Before choosing technologies, a senior architect sizes the problem and knows
which part of the system will saturate first. Estimates decide whether you need one database or
fifty, and statelessness decides whether you can add servers at all.

| Topic | Where it is covered |
|---|---|
| Vertical vs horizontal scaling | [Vertical vs horizontal scaling](../foundations/core-concepts.md#vertical-vs-horizontal-scaling); [Trade-off: vertical vs horizontal](../interview/tradeoffs-cheatsheet.md#6-vertical-vs-horizontal-scaling); [The database scaling path](../building-blocks/databases-relational.md#the-scaling-path) |
| Stateless vs stateful services | [Stateless vs stateful services](../foundations/core-concepts.md#stateless-vs-stateful-services); [Trade-off: stateless vs stateful](../interview/tradeoffs-cheatsheet.md#26-stateless-vs-stateful-services) |
| Monolith vs microservices | [Core concepts: monolith vs microservices](../foundations/core-concepts.md#monolith-vs-microservices); [The spectrum of architectures](../patterns/microservices.md#the-spectrum-of-architectures); [When not to use microservices](../patterns/microservices.md#when-not-to-use-microservices) |
| Bottlenecks | [Finding bottlenecks](../foundations/core-concepts.md#finding-bottlenecks); [Amdahl's law](../foundations/concurrency-queueing.md#amdahls-law); [Universal scalability law](../foundations/concurrency-queueing.md#universal-scalability-law) |
| Capacity estimation: QPS, storage, bandwidth | [Capacity estimation: the four numbers](../foundations/core-concepts.md#capacity-estimation-the-four-numbers); [The repeatable method](../foundations/estimation.md#the-repeatable-method); [Worked examples](../foundations/estimation.md#worked-examples); [Standard constants](../foundations/estimation.md#standard-constants-used-on-every-page-of-this-site) |
| Concurrent users | [Little's law](../foundations/concurrency-queueing.md#littles-law); [Example 3: chat messages](../foundations/estimation.md#example-3-chat-messages) (25M concurrent connections) |

**Do this.** In the [Estimation Calculator](../labs/estimation-calculator.md), size a photo app
with 50M daily users: peak QPS, yearly storage with replication, and egress bandwidth. Then do it
again by hand in under five minutes.

??? question "10M daily users make 20 requests each, with a 3× peak factor. What is the peak QPS?"
    10M × 20 = 2 × 10⁸ requests/day. A day is about 10⁵ s, so that is about 2,000 requests/s
    average and about 6,000 at peak. Round numbers are the point: the answer tells you this fits a
    handful of stateless servers, and the interesting question is the database's read/write mix.

??? question "Why is a stateless application tier the precondition for horizontal scaling?"
    If no request depends on memory in a particular server, any instance can serve any request.
    The load balancer can then add, remove or replace instances freely, and a crash loses nothing.
    State still exists, but it moves into a database, cache or token, which you scale separately.
    Stateful tiers need routing affinity, rebalancing and failover of their state.

??? question "When is a monolith the right senior-level recommendation?"
    When the team is small, domain boundaries are still moving, and the system's scale fits one
    deployable with a well-indexed database. Microservices buy independent deployment and team
    autonomy at the price of network failure modes, distributed data and a platform to run. A
    modular monolith keeps the option open: clean module boundaries now, extraction when a team or
    scaling need justifies it.

### Module 3: First designs

**Why it matters.** The first full designs teach the method: clarify, estimate, define the API and
data model, draw the high-level design, then go deep. A senior architect can walk a request from
the user's device to the disk and explain what changes at each order of magnitude of users.

| Topic | Where it is covered |
|---|---|
| Design a URL shortener | [URL Shortener](../case-studies/url-shortener.md); [Generating short keys](../case-studies/url-shortener.md#71-generating-short-keys); [301 vs 302](../case-studies/url-shortener.md#72-301-vs-302-and-what-it-does-to-analytics) |
| Design Pastebin | [Pastebin](../case-studies/pastebin.md); [Metadata in a database, bodies in object storage](../case-studies/pastebin.md#72-metadata-in-a-database-bodies-in-object-storage); [Framework worked example: design Pastebin](framework.md#worked-example-design-pastebin) |
| Request lifecycle: Client → DNS → CDN → LB → API → DB | [The request lifecycle, hop by hop](../foundations/scaling-journey.md#the-request-lifecycle-hop-by-hop); [The life of a request](../foundations/networking.md#the-life-of-a-request); [DNS](../foundations/networking.md#dns-the-first-dependency-of-every-request) and the [Global DNS Service](../case-studies/dns.md) case study; [How a CDN routes and caches](../building-blocks/cdn.md#how-a-cdn-routes-and-caches) |
| Scaling from 100 to 1M users | [Scaling journey: the staged evolution](../foundations/scaling-journey.md#the-staged-evolution); [URL shortener: scaling and evolution](../case-studies/url-shortener.md#8-scaling-and-evolution) |
| Requirement gathering | [Framework, step 1](framework.md#step-1-clarify-the-problem); [Catalog of clarifying questions](framework.md#catalog-of-clarifying-questions); [Write requirements down](framework.md#write-requirements-down) |
| High-level design diagrams | [Framework, step 5](framework.md#step-5-high-level-design); [Whiteboard and diagram layout](../interview/playbook.md#whiteboard-and-diagram-layout) |

**Do this.** Design the URL shortener on paper in 45 minutes with [the framework](framework.md)
before reading the case study. Then read the [mock interview transcript](../interview/mock-interview.md),
which is the same problem, and compare your design with the candidate's.

??? question "Should a URL shortener answer with 301 or 302?"
    A 301 is permanent and cached by browsers, so repeat clicks never reach you: lower load, but
    you lose click analytics and cannot change the destination. A 302 sends every click through
    you. Most commercial shorteners choose 302 (or 307) because analytics and editable links are
    the product; a 301 fits a pure, analytics-free service that wants minimum cost.

??? question "How do you generate unique short codes across many servers without a coordination point on every request?"
    Hand each server a block of numbers from a counter (segment or range allocation), then encode
    each number in base62, optionally after a reversible permutation so codes are not sequential.
    The counter is touched once per block, not once per code. Random codes with a uniqueness check
    also work but cost a read per create and collide more as the space fills. Truncated hashes
    collide and need the same check.

??? question "Pastebin looks like a URL shortener. What actually changes?"
    The payload. Pastes are kilobytes to megabytes, so the content belongs in object storage with
    only metadata in the database, reads can be served from a CDN, and expiry needs a cleanup job
    for both metadata and blobs. Storage and bandwidth estimates now dominate, where the shortener
    was dominated by read QPS.

## Part 2: The read path

### Module 4: Load balancing

**Why it matters.** The load balancer is the first component every request touches and the first
place a failure is either contained or spread. A senior architect chooses the layer and algorithm
deliberately and designs health checks that cannot take the whole fleet out.

| Topic | Where it is covered |
|---|---|
| L4 vs L7 load balancing | [L4 vs L7](../building-blocks/load-balancing.md#l4-vs-l7); [Trade-off: L4 vs L7](../interview/tradeoffs-cheatsheet.md#18-l4-vs-l7-load-balancing) |
| Round robin, weighted, least connections | [Algorithms](../building-blocks/load-balancing.md#algorithms); [Load Balancer Algorithms lab](../labs/load-balancer.md) |
| Health checks and failover | [Health checks](../building-blocks/load-balancing.md#health-checks); [Making the load balancer highly available](../building-blocks/load-balancing.md#making-the-load-balancer-itself-highly-available); [Health checks that do not cause cascades](../patterns/resilience.md#health-checks-that-do-not-cause-cascades) |
| Reverse proxy vs forward proxy | [Forward proxy vs reverse proxy](../foundations/scaling-journey.md#forward-proxy-vs-reverse-proxy); [API gateway responsibilities](../building-blocks/gateway-discovery.md#api-gateway-responsibilities) |
| Horizontal scaling and auto-scaling | [Scaling journey: autoscaling](../foundations/scaling-journey.md#autoscaling-briefly); [Autoscaling](../operations/capacity-cost.md#autoscaling); [Autoscaling lab](../labs/autoscaling.md) |
| Sticky sessions | [Sticky sessions vs externalized sessions](../foundations/scaling-journey.md#sticky-sessions-vs-externalized-sessions); [Sticky sessions and why to avoid them](../building-blocks/load-balancing.md#sticky-sessions-and-why-to-avoid-them) |

**Do this.** In the [Load Balancer Algorithms lab](../labs/load-balancer.md), make one backend
slow and compare round robin, least connections and power-of-two choices. Then use the
[Autoscaling lab](../labs/autoscaling.md) to find a scaling policy that survives a sudden 3× spike.

??? question "When do you need an L7 load balancer instead of L4?"
    When routing depends on the request: paths, headers, cookies or gRPC methods. Also when you
    need TLS termination, per-request balancing over long-lived HTTP/2 connections, retries or
    request-level observability. L4 is cheaper and faster per connection and fits non-HTTP
    protocols or raw throughput. Large systems often run L4 in front of an L7 tier.

??? question "During a brief database outage, the load balancer marked every app server unhealthy and the site went fully down. What was wrong?"
    The health check tested a shared dependency. When the database blipped, every instance failed
    the check at once and was removed, turning a partial outage into a total one. Load balancer
    health checks should test the instance itself, and the balancer should fail open (keep sending
    traffic) when most or all backends look unhealthy at once.

??? question "Why do senior engineers avoid sticky sessions?"
    They pin users to instances, so load becomes uneven, a crash loses those sessions, and
    scale-in or deploys must drain slowly. Keeping session state in a shared store or a signed
    token makes the tier stateless. Affinity is still useful as a cache-locality optimization, as
    long as correctness does not depend on it.

### Module 5: Caching

**Why it matters.** Caching is the cheapest large performance win, and once it is in place the
database is sized for the misses, not the traffic. A senior architect states what is cached, the
key, the TTL and why, the expected hit ratio, and what happens when the cache is empty.

| Topic | Where it is covered |
|---|---|
| Cache-aside, write-through, write-back | [Who fills the cache: the five patterns](../building-blocks/caching.md#who-fills-the-cache-the-five-patterns); [Trade-off: cache-aside vs write-through vs write-back](../interview/tradeoffs-cheatsheet.md#11-cache-aside-vs-write-through-vs-write-back) |
| LRU, LFU and TTL | [Eviction: what to throw away](../building-blocks/caching.md#eviction-what-to-throw-away); [TTL design](../building-blocks/caching.md#ttl-design); [Cache Eviction lab](../labs/cache-eviction.md) |
| Cache invalidation | [Invalidation: the hard part](../building-blocks/caching.md#invalidation-the-hard-part); [Trade-off: TTL vs event-driven invalidation](../interview/tradeoffs-cheatsheet.md#28-ttl-vs-event-driven-cache-invalidation) |
| CDN and edge caching | [Where caches live: the layers](../building-blocks/caching.md#where-caches-live-the-layers); [Freshness, TTLs and Cache-Control](../building-blocks/cdn.md#freshness-ttls-and-cache-control); [Invalidation and versioned URLs](../building-blocks/cdn.md#invalidation-and-versioned-urls) |

**Do this.** In the [Cache Eviction lab](../labs/cache-eviction.md), run a scan through a hot
working set and compare LRU with W-TinyLFU. Then size a cache for a 40M-daily-user profile
service using [the sizing section](../building-blocks/caching.md#sizing-the-working-set-and-hit-ratio-math).

??? question "On a write in cache-aside, why delete the cache entry instead of setting the new value?"
    Delete is idempotent and cannot be reordered into the wrong final value by two concurrent
    writers, and it avoids computing values nobody reads. It still has the stale-set race (a slow
    reader re-caching an old value after the delete), so pair it with a TTL, and use leases or
    versioned sets where staleness is visible to users.

??? question "The hit ratio improves from 90% to 99%. What happens to database load?"
    It falls tenfold, from 10% of reads to 1%. Database load follows the miss ratio, so small
    changes in hit ratio near the top are large changes in load. That also works in reverse: a
    drop from 99% to 98% doubles database reads.

??? question "When should you not add a cache?"
    When the query is slow because of a missing index or an N+1 pattern (fix the source first);
    when access is uniform, so a cache of reasonable size has a low hit ratio; and when every read
    must be current, such as an account balance used for a debit decision. In those cases the
    cache adds a consistency problem without enough benefit.

### Module 6: Rate limiters, CDNs and traffic spikes

**Why it matters.** Popular systems fail at the edges: sudden spikes, abusive clients, and caches
that empty at the wrong moment. A senior architect designs the controls that keep a spike from
becoming an outage and knows the named cache failure modes and their fixes.

| Topic | Where it is covered |
|---|---|
| Design a rate limiter | [Distributed Rate Limiter](../case-studies/rate-limiter.md); [The algorithms](../building-blocks/rate-limiting.md#the-algorithms); [Distributed rate limiting](../building-blocks/rate-limiting.md#distributed-rate-limiting) |
| Design a CDN | [Case study: Design a CDN](../case-studies/cdn.md); [How a CDN routes and caches](../building-blocks/cdn.md#how-a-cdn-routes-and-caches); [Pull vs push](../building-blocks/cdn.md#pull-vs-push); [Multi-CDN](../building-blocks/cdn.md#multi-cdn); [Cloudflare](../real-world/cloudflare.md) |
| Handling traffic spikes | [Load shedding and admission control](../patterns/resilience.md#load-shedding-and-admission-control); [Rate limiting vs load shedding](../building-blocks/rate-limiting.md#rate-limiting-versus-load-shedding-and-adaptive-concurrency); [Flash-sale isolation](../case-studies/ecommerce-checkout.md#76-flash-sale-isolation) |
| Redis as a distributed cache | [Redis as a distributed cache](../building-blocks/caching.md#redis-as-a-distributed-cache); [Redis vs Memcached](../building-blocks/caching.md#redis-vs-memcached); [Distributed Cache](../case-studies/distributed-cache.md) |
| Cache stampede and cache penetration | [Cache failure modes](../building-blocks/caching.md#cache-failure-modes); [Cache penetration](../building-blocks/caching.md#cache-penetration); [Cache breakdown (hot-key expiry)](../building-blocks/caching.md#cache-breakdown-hot-key-expiry); [Cache avalanche](../building-blocks/caching.md#cache-avalanche) |
| Thundering herd | [Thundering herd and cache stampede](../building-blocks/caching.md#thundering-herd-and-cache-stampede); [Thundering herd on cold start](../building-blocks/caching.md#thundering-herd-on-cold-start) |
| Cache warming and request coalescing | [Cache warming strategies](../building-blocks/caching.md#cache-warming-strategies); [Discord: request coalescing](../real-world/discord.md#rust-data-services-and-request-coalescing) |

**Do this.** In the [Rate Limiter Algorithms lab](../labs/rate-limiter.md), send a burst at the
window boundary and see which algorithms let double the limit through. Then design the
[distributed rate limiter](../case-studies/rate-limiter.md) on paper in 45 minutes.

??? question "Token bucket or sliding window: which do you choose for a public API?"
    Token bucket for most APIs: it allows controlled bursts up to the bucket size, keeps a steady
    long-run rate, and needs two numbers per key. A sliding-window counter is better when the
    contract is "at most N per window" with no burst allowance. Fixed windows are cheapest but
    allow up to 2× the limit across a window boundary.

??? question "A flash sale sends 50× normal traffic in one second. Walk through the layers that protect the system."
    At the edge: CDN for static assets and a waiting room or queue for the sale page. At the
    gateway: per-user and global rate limits. In services: admission control and load shedding by
    priority, bulkheads so the sale cannot starve checkout for other items, and autoscaling for
    the sustained part. In data: a pre-warmed cache with jittered TTLs, single-flight on misses,
    and stock decremented atomically in one place so the item cannot be oversold.

??? question "Name the three classic cache failure modes and the signature of each."
    Penetration: misses for keys that exist nowhere, so database load rises while the hit ratio on
    real keys looks fine (fix: validation, Bloom filter, negative caching). Breakdown: one hot key
    expires and identical queries spike every TTL period (fix: single-flight, logical expiry,
    early refresh). Avalanche: many keys or the whole cluster vanish together and the hit ratio
    collapses across all prefixes (fix: TTL jitter, replicas, L1 caches, a breaker on the miss
    path).

## Part 3: Data

### Module 7: Database internals

**Why it matters.** The database is usually the hardest component to change later. A senior
architect picks the storage model from the access patterns, knows what an index and an isolation
level actually guarantee, and can explain the anomalies replication introduces.

| Topic | Where it is covered |
|---|---|
| SQL vs NoSQL | [Choosing a database: a decision flow](../building-blocks/databases-nosql.md#choosing-a-database-a-decision-flow); [When relational is the right default](../building-blocks/databases-relational.md#when-relational-is-the-right-default); [Trade-off: SQL vs NoSQL](../interview/tradeoffs-cheatsheet.md#1-sql-vs-nosql) |
| Indexing and B-trees | [Indexes](../building-blocks/databases-relational.md#indexes); [Storage engines: B+tree vs LSM-tree](../building-blocks/databases-relational.md#storage-engines-btree-vs-lsm-tree) |
| Read replicas | [The scaling path](../building-blocks/databases-relational.md#the-scaling-path); [Trade-off: read replicas vs cache](../interview/tradeoffs-cheatsheet.md#35-read-replicas-vs-cache) |
| Synchronous vs asynchronous replication | [Synchronous, asynchronous and semi-synchronous](../building-blocks/replication.md#synchronous-asynchronous-and-semi-synchronous); [Trade-off: sync vs async replication](../interview/tradeoffs-cheatsheet.md#20-synchronous-vs-asynchronous-replication) |
| Replication lag | [Replication lag and its anomalies](../building-blocks/replication.md#replication-lag-and-its-anomalies); [Replication Lag lab](../labs/replication-lag.md) |
| Connection pooling | [Connections are expensive: pooling](../building-blocks/databases-relational.md#connections-are-expensive-pooling); [Connection pooling and reuse](../foundations/networking.md#connection-pooling-and-reuse); [Scaling journey: database connection pooling](../foundations/scaling-journey.md#database-connection-pooling) |
| ACID | [ACID, precisely](../building-blocks/databases-relational.md#acid-precisely); [Isolation levels and anomalies](../building-blocks/databases-relational.md#isolation-levels-and-anomalies) |
| CAP theorem and consistency models | [CAP stated precisely](../distributed/cap-pacelc.md#cap-stated-precisely); [The consistency hierarchy](../distributed/consistency-models.md#the-hierarchy) |

**Do this.** Design the data model for [Ticket Booking](../case-studies/ticket-booking.md) on
paper: which table, which isolation level or lock prevents double-booking a seat, and which reads
can go to replicas. Then read the case study. For a variation, do the same for
[Hotel Reservation](../case-studies/hotel-reservation.md), which sells counts per night, not named seats.

??? question "A user edits their profile, refreshes, and sees the old value. Why, and how do you fix it?"
    The write went to the primary and the read went to an asynchronous replica that has not
    applied it yet. Fix it with read-your-writes: route that user's reads to the primary for a
    few seconds after a write, or track the write's log position and read only from replicas that
    have reached it. Do not fix it by making all replication synchronous.

??? question "Why do random UUIDv4 primary keys hurt a B-tree index at scale?"
    Each insert lands on a random leaf page, so the working set of hot pages is the whole index:
    more cache misses, more page splits and more write amplification. Time-ordered keys (UUIDv7,
    ULID, Snowflake-style IDs) append near the right edge of the tree, keeping inserts in a few
    hot pages.

??? question "2,000 application pods each open 20 connections to one Postgres primary. What goes wrong?"
    40,000 connections. Each Postgres connection is a process with its own memory, so the server
    spends memory and CPU on connection overhead and contention long before the queries are the
    bottleneck. Put a pooler (for example PgBouncer in transaction mode) between the pods and the
    database, and size the real connection count to roughly the database's cores times a small
    factor.

### Module 8: Partitioning and sharding

**Why it matters.** Sharding is the point where a system's data model becomes permanent. A senior
architect delays it while vertical and functional options remain, chooses the shard key with the
business, and plans how to reshard before the first shard exists.

| Topic | Where it is covered |
|---|---|
| Horizontal vs vertical partitioning | [The scaling path](../building-blocks/databases-relational.md#the-scaling-path) (functional/vertical partitioning, then sharding); [Range vs hash partitioning](../building-blocks/partitioning.md#range-vs-hash-partitioning) |
| Range-based sharding | [Range vs hash partitioning](../building-blocks/partitioning.md#range-vs-hash-partitioning) |
| Hash-based sharding | [Why hash(key) mod N fails](../building-blocks/partitioning.md#why-hashkey-mod-n-fails); [Trade-off: hash vs range](../interview/tradeoffs-cheatsheet.md#22-hash-vs-range-partitioning) |
| Consistent hashing | [Consistent hashing](../building-blocks/partitioning.md#consistent-hashing); [Consistent Hashing lab](../labs/consistent-hashing.md) |
| Directory-based sharding | [Directory-based (lookup) partitioning](../building-blocks/partitioning.md#directory-based-lookup-partitioning) (granularity, stale caches, moving one tenant); [Request routing](../building-blocks/partitioning.md#request-routing) (partition map in a metadata service); [Tenant-aware routing and cells](../patterns/multi-tenancy.md#tenant-aware-routing-and-cells) |
| Hot partitions and hot keys | [Hot partitions and the celebrity problem](../building-blocks/partitioning.md#hot-partitions-and-the-celebrity-problem); [Sharding & Hot Keys lab](../labs/sharding.md) |
| Rebalancing and resharding | [Rebalancing strategies](../building-blocks/partitioning.md#rebalancing-strategies); [Resharding a live system, step by step](../building-blocks/partitioning.md#resharding-a-live-system-step-by-step) |

**Do this.** In the [Consistent Hashing lab](../labs/consistent-hashing.md), add and remove a node
with and without virtual nodes and record how many keys move. Then use the
[Sharding & Hot Keys lab](../labs/sharding.md) to make one key hot and try key splitting.

??? question "Why does hash(key) mod N fail when you add a server, and what fixes it?"
    Changing N changes almost every key's result, so adding one server to ten moves about 90% of
    keys. Consistent hashing (or a fixed number of logical partitions mapped to servers) moves only
    about 1/N of keys. Virtual nodes even out the load and spread a failed node's keys across many
    survivors.

??? question "Choose a shard key for a multi-tenant SaaS orders table."
    Usually tenant ID, often combined with a hash: most queries are per tenant, so they stay on
    one shard, and tenant isolation, residency and noisy-neighbor control follow the shard
    boundary. The risk is a whale tenant, so route through a directory (tenant → logical
    partition → host) that lets you move or split big tenants without resharding everyone.

??? question "Range or hash partitioning for time-series metrics keyed by timestamp?"
    Pure range by time puts all current writes on the newest partition, a hot spot. Hash spreads
    writes but makes time-range scans hit every shard. The usual answer is to partition by series
    or tenant (hashed) and range by time within each partition, so writes spread and a scan for
    one series over a window reads one partition.

### Module 9: Designing database storage

**Why it matters.** This module applies modules 7 and 8 to real data shapes. A senior architect can
lay out storage for a feed, a chat history or a key-value store, survive a shard failure, and move
a live system from one database to many without downtime.

| Topic | Where it is covered |
|---|---|
| Feed storage | [News feed: feed storage as lists of IDs in cache](../case-studies/news-feed.md#72-feed-storage-lists-of-ids-in-cache) |
| Message storage | [Chat: storage layout and the read path](../case-studies/chat-system.md#72-storage-layout-and-the-read-path); [Discord: the message data model](../real-world/discord.md#the-message-data-model) |
| Distributed key-value store | [Key-Value Store](../case-studies/key-value-store.md) |
| Storing 1B+ records across nodes | [Partitioning: interview angle](../building-blocks/partitioning.md#interview-angle) ("your table has 10B rows"); [Key-value store estimates](../case-studies/key-value-store.md#3-back-of-the-envelope-estimates) |
| When a shard goes down | [Failover](../building-blocks/replication.md#failover); [Key-value store: failure modes](../case-studies/key-value-store.md#9-failure-modes-and-mitigations) |
| Migrating a single database to shards | [Resharding a live system](../building-blocks/partitioning.md#resharding-a-live-system-step-by-step); [The phases of a typical data migration](../interview/staff-principal.md#the-phases-of-a-typical-data-migration); [Figma](../real-world/figma.md) |

**Do this.** Design the [key-value store](../case-studies/key-value-store.md) on paper for 10
billion keys: partitioning, replication factor, and what a read does when one replica is down.
Then read the [Figma](../real-world/figma.md) write-up on sharding Postgres.

??? question "Outline a zero-downtime migration from one Postgres database to 16 shards."
    Pick the shard key and add it everywhere. Stand up the shards and copy history with a backfill
    while change data capture (or dual writes) keeps them current. Shadow-read from the shards and
    compare results. Move reads over gradually, then switch writes behind a flag with a short
    freeze or a fenced cutover. Keep the old database in sync for rollback until the new path has
    run cleanly for a while. Each step is reversible until the last.

??? question "One shard's primary dies. What happens to writes for its keys?"
    Writes for that shard fail until a replica is promoted, typically seconds to a minute; other
    shards are unaffected, so the blast radius is about 1/N of keys. With asynchronous replication,
    the last acknowledged writes may be lost. The old primary must be fenced so it cannot accept
    writes if it returns. Clients should retry idempotently with backoff during the failover.

??? question "Why store a user's feed as a list of post IDs rather than the posts themselves?"
    The same post appears in millions of feeds. Storing IDs keeps each feed small (8 bytes per
    entry), lets you fan out cheaply, and means an edit or deletion changes one post record
    instead of millions of copies. Posts are fetched by ID from a cache at read time, which is a
    batched multi-get.

## Part 4: Distributed systems and failure

### Module 10: Distributed systems basics

**Why it matters.** Once data lives on more than one machine, the network can drop, delay or
partition anything. A senior architect reasons precisely about what each consistency choice
guarantees and how the system detects and replaces failed nodes.

| Topic | Where it is covered |
|---|---|
| Network partitions and partial failure | [Partial failure and gray failure](../distributed/failure-modes.md#partial-failure-and-gray-failure); [Network partition realities](../distributed/failure-modes.md#network-partition-realities); [The eight fallacies](../distributed/index.md#the-eight-fallacies-of-distributed-computing) |
| CAP theorem in practice | [Classifying real systems](../distributed/cap-pacelc.md#classifying-real-systems-with-caveats); [PACELC](../distributed/cap-pacelc.md#pacelc-the-trade-off-you-pay-every-day); [Choosing per operation](../distributed/cap-pacelc.md#choosing-per-operation) |
| Strong vs eventual consistency | [Linearizability](../distributed/consistency-models.md#linearizability); [Eventual consistency](../distributed/consistency-models.md#eventual-consistency); [Trade-off: strong vs eventual](../interview/tradeoffs-cheatsheet.md#4-strong-vs-eventual-consistency) |
| Quorums | [Leaderless quorums (N, R, W)](../building-blocks/replication.md#leaderless-quorums-n-r-w); [Why majority quorums](../distributed/consensus.md#why-majority-quorums-n-2f-1); [Quorum Explorer lab](../labs/quorum.md) |
| Leader-follower replication | [Three topologies](../building-blocks/replication.md#three-topologies) |
| Leader election | [Raft in depth](../distributed/consensus.md#raft-in-depth); [Leader election is a lock](../building-blocks/distributed-locks.md#leader-election-is-a-lock); [Raft lab](../labs/raft.md) |
| Heartbeats and failure detection | [Failure detection](../distributed/failure-modes.md#failure-detection); [Membership and gossip (SWIM)](../distributed/failure-modes.md#membership-and-gossip-swim); [Gossip lab](../labs/gossip.md) |

**Do this.** In the [Raft lab](../labs/raft.md), crash the leader while a client write is in
flight and watch whether it commits. Then, in the [Quorum Explorer](../labs/quorum.md), find an
N, R, W setting that keeps reading during a node failure and one that cannot.

??? question "With N = 3, R = 2, W = 2, are reads linearizable?"
    Not automatically. R + W > N guarantees that a read quorum overlaps the latest write quorum,
    but concurrent writes, sloppy quorums with hinted handoff, and a write that failed after
    reaching one node can still produce non-linearizable reads. Linearizability needs more, such
    as read repair before returning, or a consensus-based leader that serializes operations.

??? question "Why can't a timeout-based failure detector be both fast and accurate?"
    In an asynchronous network a slow node and a dead node look the same. A short timeout detects
    crashes quickly but falsely suspects nodes during GC pauses or congestion; a long timeout is
    accurate but slow. Adaptive detectors (phi accrual) and indirect probes (SWIM) improve the
    trade-off, and fencing makes a wrong suspicion safe.

??? question "Why is 'CAP: pick two of three' the wrong framing?"
    Partitions are not optional; they happen. The real choice is what to do **during** a
    partition: refuse some operations (consistency) or answer with possibly stale data
    (availability), and it can differ per operation. PACELC adds the everyday trade-off: without a
    partition, you still pay latency for stronger consistency.

### Module 11: Resilience patterns

**Why it matters.** In a large system, something is always failing. A senior architect makes
operations safe to retry, bounds every wait, and stops one slow dependency from consuming every
thread in the fleet.

| Topic | Where it is covered |
|---|---|
| Distributed locks | [Fencing tokens](../building-blocks/distributed-locks.md#fencing-tokens); [Redis SET NX PX and Redlock](../building-blocks/distributed-locks.md#redis-set-nx-px-and-redlock); [Efficiency vs correctness locks](../building-blocks/distributed-locks.md#efficiency-locks-vs-correctness-locks) |
| Raft and Paxos, conceptually | [Paxos (single decree)](../distributed/consensus.md#paxos-single-decree); [Raft in depth](../distributed/consensus.md#raft-in-depth); [Raft paper](../papers/raft.md) |
| Idempotency | [Idempotency](../patterns/resilience.md#idempotency); [Idempotency keys (API design)](../foundations/api-design.md#idempotency-keys) |
| Retries, backoff and jitter | [Retries with exponential backoff and jitter](../patterns/resilience.md#retries-with-exponential-backoff-and-jitter); [Retry amplification and retry budgets](../patterns/resilience.md#retry-amplification-and-retry-budgets) |
| Timeouts and circuit breakers | [Timeouts](../patterns/resilience.md#timeouts); [Circuit breakers](../patterns/resilience.md#circuit-breakers) |
| Bulkheads and graceful degradation | [Bulkheads](../patterns/resilience.md#bulkheads); [Graceful degradation and fallbacks](../patterns/resilience.md#graceful-degradation-and-fallbacks) |

**Do this.** In the [Retry Storms & Circuit Breakers lab](../labs/retry-storm.md), push the system
into a retry storm, then find the cheapest policy (budget, breaker or jitter) that lets it recover.

??? question "Why does a distributed lock need a fencing token?"
    A lock holder can pause (GC, VM migration) past its lease, while another client acquires the
    lock and writes. When the first wakes up it still believes it holds the lock. A monotonically
    increasing token issued with each lock lets the storage reject writes carrying an older token,
    which makes the lock safe even when timing assumptions fail.

??? question "Three service layers each retry three times. What happens when the bottom one slows down?"
    Retries multiply: 3 × 3 × 3 = 27 attempts at the bottom for each user request, exactly when it
    is least able to cope. Retry at one layer only, use exponential backoff with jitter, cap
    retries with a budget (for example 10% of requests), and let a circuit breaker stop calls
    entirely while the dependency is failing.

??? question "How do you choose a timeout value?"
    From the dependency's measured latency, not from a default: a little above its p99 or p99.9 so
    that normal slow requests succeed, and within the caller's own deadline. Propagate a deadline
    down the call chain so inner calls do not keep working after the user has given up.

### Module 12: Designing for failure

**Why it matters.** This module applies module 11 to systems where failure has a price, such as
money moving twice. A senior architect designs for the unknown outcome, not just success or
failure, and prevents one failure from becoming a cascade.

| Topic | Where it is covered |
|---|---|
| Design a lock service | [Lock Service](../case-studies/lock-service.md); [Chubby & ZooKeeper](../papers/chubby-zookeeper.md) |
| Fault-tolerant payment system | [Payment System](../case-studies/payment-system.md); [The payment state machine](../case-studies/payment-system.md#71-the-payment-state-machine); [Retries and unknown outcomes](../case-studies/payment-system.md#73-retries-and-unknown-outcomes) |
| When a replica goes down | [Failover](../building-blocks/replication.md#failover); [Split brain and fencing](../distributed/failure-modes.md#split-brain-and-fencing) |
| Preventing duplicate payments | [Idempotency end to end](../case-studies/payment-system.md#72-idempotency-end-to-end); [Exactly-once is at-least-once plus idempotence](../distributed/distributed-transactions.md#exactly-once-is-at-least-once-plus-idempotence) |
| Network failures between services | [Network partition realities](../distributed/failure-modes.md#network-partition-realities); [Retries and unknown outcomes](../case-studies/payment-system.md#73-retries-and-unknown-outcomes) |
| Cascading failures and retry storms | [Cascading failures](../distributed/failure-modes.md#cascading-failures); [Metastable failures and retry storms](../distributed/failure-modes.md#metastable-failures-and-retry-storms); [Retry Storms lab](../labs/retry-storm.md) |

**Do this.** Design the [payment system](../case-studies/payment-system.md) on paper, including
what happens when the payment provider times out. Then design the
[lock service](../case-studies/lock-service.md) and compare it with
[Chubby & ZooKeeper](../papers/chubby-zookeeper.md).

??? question "The call to the payment provider times out. Did the customer get charged?"
    You do not know, and the design must treat that as a third state. Record the payment as
    pending, retry with the **same** idempotency key so the provider deduplicates, or query the
    provider's status for that key. Never retry with a new key. Daily reconciliation against the
    provider's settlement files catches whatever is still ambiguous.

??? question "After a failover, the old primary comes back and accepts writes. What prevented this, or should have?"
    Fencing. Leadership must carry an epoch or term number; the new primary's higher epoch is
    recorded with a quorum, and storage or clients reject writes from a lower epoch. Without it you
    have split brain: two primaries accepting conflicting writes. Election through a consensus
    service plus fencing tokens is the standard answer.

??? question "The original trigger is gone, but the system stays overloaded. Why?"
    It is in a metastable state: retries, timeouts and queue backlogs created by the trigger keep
    load above capacity on their own. Recovery needs load removed, not just the trigger: shed
    load, drop or budget retries, drain queues, and bring traffic back gradually.

## Part 5: Async systems

### Module 13: Message queues and Kafka

**Why it matters.** Queues and logs decouple services in time and absorb load. A senior architect
knows when async is the right shape, chooses between a queue and a log, and knows what ordering
Kafka actually provides.

| Topic | Where it is covered |
|---|---|
| Synchronous vs asynchronous communication | [Synchronous vs asynchronous communication](../patterns/microservices.md#synchronous-vs-asynchronous-communication); [Trade-off: sync vs async](../interview/tradeoffs-cheatsheet.md#9-synchronous-vs-asynchronous-communication) |
| Queues vs streams | [Three shapes of messaging](../building-blocks/messaging.md#three-shapes-of-messaging); [Trade-off: message queue vs log](../interview/tradeoffs-cheatsheet.md#24-message-queue-vs-log) |
| Producer-consumer model | [Acknowledgments, visibility timeouts and redelivery](../building-blocks/messaging.md#acknowledgments-visibility-timeouts-and-redelivery); [Push vs pull](../building-blocks/messaging.md#push-versus-pull) |
| Kafka internals | [Kafka paper: why it is fast](../papers/kafka.md#why-it-is-fast-four-mechanical-choices); [Why a log is fast](../building-blocks/messaging.md#why-a-log-is-fast); [Replication: leader, followers, ISR](../case-studies/distributed-message-queue.md#73-replication-leader-followers-isr-and-the-high-watermark) |
| Topics, partitions and consumer groups | [Topics, partitions, offsets](../papers/kafka.md#the-data-model-topics-partitions-offsets); [Consumer groups, offsets and rebalancing](../building-blocks/messaging.md#consumer-groups-offsets-and-rebalancing) |
| Message ordering | [Ordering](../building-blocks/messaging.md#ordering) |

**Do this.** Design the [distributed message queue](../case-studies/distributed-message-queue.md)
on paper, then size a Kafka cluster with [the sizing walkthrough](../building-blocks/messaging.md#sizing-a-kafka-cluster).

??? question "You need per-user ordering across 100 partitions. How?"
    Use the user ID as the message key, so all of a user's messages hash to one partition, which
    Kafka orders. There is no ordering across partitions. Changing the partition count remaps keys,
    so ordering can break during the change; pick a generous count up front. With idempotent
    producers enabled, retries do not reorder within a partition.

??? question "A consumer group has 12 consumers on a topic with 8 partitions. What happens?"
    Four consumers sit idle, because each partition is assigned to at most one consumer in a
    group. Partition count caps a group's parallelism, which is another reason to choose it with
    headroom. The exception is a *share group* (production-ready since
    [Kafka 4.2](https://kafka.apache.org/blog/2026/02/17/apache-kafka-4.2.0-release-announcement/)): its
    consumers share partitions and acknowledge records one by one, so all 12 get work, but per-partition
    ordering is lost.

??? question "Queue (SQS, RabbitMQ) or log (Kafka) for sending password-reset emails?"
    A queue. The work is independent tasks with per-message acknowledgment, retries, delays and a
    dead-letter queue, and nobody needs to replay history. A log fits when several consumers need
    the same events, replay matters, or order per key matters.

### Module 14: Delivery semantics and flow control

**Why it matters.** "Exactly-once" is the most misunderstood promise in system design. A senior
architect states the real guarantee, makes consumers idempotent, and keeps a bad message or a slow
consumer from stalling the pipeline.

| Topic | Where it is covered |
|---|---|
| At-most-once, at-least-once, exactly-once | [Delivery semantics](../building-blocks/messaging.md#delivery-semantics); [Kafka's idempotent producer and transactions](../building-blocks/messaging.md#kafkas-idempotent-producer-and-transactions); [Trade-off: delivery guarantees](../interview/tradeoffs-cheatsheet.md#23-at-least-once-vs-at-most-once-vs-effectively-once) |
| Dead letter queues | [Poison messages and dead-letter queues](../building-blocks/messaging.md#poison-messages-and-dead-letter-queues); [Message Retries & Dead Letters lab](../labs/message-retries.md) |
| Retry queues and delayed queues | [Retry queues and delayed delivery](../building-blocks/messaging.md#retry-queues-and-delayed-delivery) (retry tiers, backoff, delay-queue mechanisms); [Event-driven: under the hood](../patterns/event-driven.md#how-it-works-under-the-hood) (retry topics and DLQ); [Notification system: scheduling](../case-studies/notification-system.md#76-scheduling-and-time-zones) (delay queue); [Retries and provider failover](../case-studies/notification-system.md#75-retries-and-provider-failover) |
| Backpressure | [Backpressure and consumer lag](../building-blocks/messaging.md#backpressure-and-consumer-lag); [Backpressure (resilience)](../patterns/resilience.md#backpressure) |

**Do this.** Design the [notification system](../case-studies/notification-system.md) on paper:
priority classes, retries with backoff, a DLQ, and deduplication so nobody gets the same push
twice.

??? question "A vendor promises exactly-once delivery. What is actually true?"
    Delivery over a network is at-least-once or at-most-once. What systems provide is
    **effectively once processing**: at-least-once delivery plus deduplication or idempotent
    effects, or transactions that commit the output and the consumer offset together (Kafka
    within Kafka). Any side effect outside that boundary, such as an email or a charge, still needs
    its own idempotency key.

??? question "One malformed message makes the consumer crash, and the partition stops moving. What do you do?"
    Classify errors. Permanent ones (cannot parse, fails validation) go straight to a dead-letter
    queue with the error attached; transient ones retry with backoff, through retry topics so the
    main partition keeps moving. Alert on DLQ growth, and provide a tool to inspect and replay
    messages after a fix.

??? question "Consumer lag has grown for an hour. What are your options?"
    First find out whether it is throughput (consumers too slow) or a stall (one bad partition or
    a rebalance loop). Then add consumers up to the partition count, batch writes downstream, shed
    or sample low-value work, or slow producers with backpressure. Watch lag against retention: if
    lag exceeds retention, data is lost.

### Module 15: CQRS and event-driven architecture

**Why it matters.** Events let teams and services evolve independently, at the price of eventual
consistency. A senior architect knows the patterns that make it safe (outbox, saga) and when CQRS
and event sourcing cost more than they return.

| Topic | Where it is covered |
|---|---|
| Event-driven architecture | [Events, commands and queries](../patterns/event-driven.md#events-commands-and-queries); [Fowler's four patterns](../patterns/event-driven.md#fowlers-four-patterns); [Choreography vs orchestration](../patterns/event-driven.md#choreography-vs-orchestration) |
| Eventual consistency | [Eventual consistency](../distributed/consistency-models.md#eventual-consistency); [Session guarantees](../distributed/consistency-models.md#session-guarantees) |
| CQRS | [CQRS: separate models for writes and reads](../patterns/event-driven.md#cqrs-separate-models-for-writes-and-reads) |
| Event sourcing | [Event sourcing in depth](../patterns/event-driven.md#event-sourcing-in-depth); [Trade-off: event sourcing vs current state](../interview/tradeoffs-cheatsheet.md#36-event-sourcing-vs-current-state-storage) |
| Saga pattern | [Sagas](../distributed/distributed-transactions.md#sagas); [Trade-off: 2PC vs saga](../interview/tradeoffs-cheatsheet.md#21-two-phase-commit-vs-saga) |
| Transactional outbox | [The outbox pattern](../patterns/event-driven.md#the-outbox-pattern); [The dual-write problem](../distributed/distributed-transactions.md#the-dual-write-problem-and-the-transactional-outbox) |

**Do this.** Draw the order saga for [e-commerce checkout](../case-studies/ecommerce-checkout.md)
on paper: each step, its compensation, and where the outbox sits. Then compare with
[the order saga section](../case-studies/ecommerce-checkout.md#73-the-order-saga-and-idempotent-order-creation).

??? question "A service writes to its database and then publishes an event to Kafka. What can go wrong, and what is the fix?"
    The dual-write problem: the process can crash between the two, or one can fail, so the
    database and the event stream disagree. Write the event into an outbox table in the same
    database transaction, and have a relay (polling or CDC) publish it. Consumers must be
    idempotent because the relay can publish twice.

??? question "How does a saga differ from a database transaction?"
    A saga is a sequence of local transactions, each with a compensating action. It has no
    isolation: other transactions can see intermediate states, and compensation is a new business
    action (a refund), not a rollback. Design for that with semantic locks or pending states, and
    order steps so the hardest-to-compensate step runs last.

??? question "What does event sourcing cost you?"
    Every read model must be rebuilt from events; schema evolution of events is permanent; deleting
    personal data needs crypto-shredding or rewriting; and simple queries need projections. It pays
    off when the history itself is the product (ledgers, audit) or temporal queries matter, and
    rarely for plain CRUD.

### Module 16: Async system designs

**Why it matters.** This module applies modules 13–15 to complete systems. A senior architect
designs pipelines that do not lose messages, tolerate duplicates, and handle millions of small
updates without writing each to a database.

| Topic | Where it is covered |
|---|---|
| Order processing system | [The order saga and idempotent order creation](../case-studies/ecommerce-checkout.md#73-the-order-saga-and-idempotent-order-creation) |
| Notification system | [Notification System](../case-studies/notification-system.md) |
| Food delivery order lifecycle | [One order, three parties: the state machine](../case-studies/food-delivery.md#71-one-order-three-parties-the-state-machine-and-consistency) |
| Analytics event pipeline | [Ad Click Aggregation](../case-studies/ad-click-aggregation.md); [Stream processing](../patterns/data-pipelines.md#stream-processing) |
| Millions of location updates | [Moving objects: the update path](../building-blocks/geospatial.md#moving-objects-the-update-path); [Ride hailing: geospatial indexing](../case-studies/ride-hailing.md#71-geospatial-indexing) |
| Guaranteeing no message loss | [Replication and durability](../building-blocks/messaging.md#replication-and-durability); [Exactly-once: what it really means here](../case-studies/ad-click-aggregation.md#72-exactly-once-what-it-really-means-here) |
| Handling duplicate consumption | [Ordering and idempotent consumers](../patterns/event-driven.md#ordering-and-idempotent-consumers); [Inbox and deduplication](../distributed/distributed-transactions.md#inbox-and-deduplication); [Notification idempotency](../case-studies/notification-system.md#73-idempotency-and-deduplication) |
| When to use and avoid CQRS | [CQRS: separate models for writes and reads](../patterns/event-driven.md#cqrs-separate-models-for-writes-and-reads) (when it fits, and when it does not) |

**Do this.** Design [ad click aggregation](../case-studies/ad-click-aggregation.md) on paper in
45 minutes: late events, deduplication, and reconciliation with the billing source of truth.

??? question "1M drivers send a location every 4 seconds. How do you store it?"
    That is 250K updates/s. Do not write each to a database row. Keep the current position in an
    in-memory geospatial index sharded by region or cell, send updates through a log, and persist
    sampled or batched history to cheap storage for trips and analytics. Losing one update is
    harmless because the next arrives in 4 seconds.

??? question "How do you make sure an order event is never lost between the database and Kafka, and across a broker failure?"
    Outbox in the same transaction as the order, so the event exists if the order does. Publish
    with `acks=all`, replication factor 3 and `min.insync.replicas=2`, so an acknowledged event
    survives a broker loss. Consumers commit offsets only after processing, which gives
    at-least-once, and deduplicate by event ID.

??? question "When should you avoid CQRS?"
    When there is one model serving similar reads and writes, such as simple CRUD with a single
    UI. CQRS then adds a second model, a sync pipeline and eventual consistency for no gain. Use it
    when read and write shapes or scales differ greatly, for example a write-optimized ledger with
    many read projections.

## Part 6: Advanced storage and multi-region

### Module 17: Advanced storage

**Why it matters.** These are the mechanisms inside Dynamo, Cassandra, RocksDB and every
large storage system. A senior architect can explain why a store is fast for writes, how replicas
find their differences, and how nodes agree on who is alive without a coordinator.

| Topic | Where it is covered |
|---|---|
| Consistent hashing, deep dive | [Consistent hashing](../building-blocks/partitioning.md#consistent-hashing); [Jump consistent hash](../building-blocks/partitioning.md#jump-consistent-hash); [Maglev hashing](../building-blocks/partitioning.md#maglev-hashing); [Why virtual nodes](../labs/consistent-hashing.md#why-virtual-nodes) |
| Distributed key-value stores | [Key-Value Store](../case-studies/key-value-store.md); [Dynamo](../papers/dynamo.md) |
| Bloom filters | [Bloom filters](../building-blocks/probabilistic.md#bloom-filters); [Bloom Filter lab](../labs/bloom-filter.md) |
| Write-ahead log | [Write-ahead logging and crash recovery](../building-blocks/databases-relational.md#write-ahead-logging-and-crash-recovery) |
| LSM trees | [Storage engines: B+tree vs LSM-tree](../building-blocks/databases-relational.md#storage-engines-btree-vs-lsm-tree); [An LSM-tree on each node](../case-studies/key-value-store.md#75-storage-engine-an-lsm-tree-on-each-node); [LSM-Tree Compaction lab](../labs/lsm-tree.md) |
| Merkle trees | [Anti-entropy with Merkle trees](../case-studies/key-value-store.md#76-anti-entropy-with-merkle-trees); [Read repair and anti-entropy](../building-blocks/replication.md#read-repair-and-anti-entropy) |
| Gossip protocols | [Membership and gossip (SWIM)](../distributed/failure-modes.md#membership-and-gossip-swim); [Gossip in the KV store](../case-studies/key-value-store.md#77-membership-and-failure-detection-with-gossip); [Gossip lab](../labs/gossip.md) |
| Vector clocks | [Vector clocks and version vectors](../distributed/time-clocks.md#vector-clocks-and-version-vectors); [Vector clocks vs last-write-wins](../case-studies/key-value-store.md#74-conflicting-versions-vector-clocks-vs-last-write-wins); [Logical Clocks lab](../labs/logical-clocks.md) |

**Do this.** In the [LSM-Tree Compaction lab](../labs/lsm-tree.md), compare leveled and tiered
compaction for read and write amplification. Then run the [Gossip lab](../labs/gossip.md) and
measure how many rounds it takes for news to reach every node.

??? question "Why are LSM-trees fast for writes, and what do they pay for it?"
    Writes go to a WAL and an in-memory table, then flush as sorted immutable files: sequential
    I/O with no in-place updates. They pay in read amplification (a read may check several files,
    which Bloom filters per file reduce), in space amplification until compaction runs, and in
    write amplification from compaction itself. Compaction strategy chooses among the three.

??? question "Why do replicas compare Merkle trees instead of their data?"
    Two replicas with millions of keys can find which ranges differ by exchanging hashes from the
    root down, only descending into subtrees whose hashes differ. The data transferred is
    proportional to the differences, not to the dataset, which makes background anti-entropy
    affordable.

??? question "Vector clocks or last-write-wins for a shopping cart?"
    Last-write-wins silently drops one of two concurrent updates, such as an item added from a
    phone while another was added from a laptop. Vector clocks detect that the updates are
    concurrent and keep both versions for the application to merge (a union of items). The cost is
    metadata per key and merge logic; a CRDT set is the modern alternative.

### Module 18: Multi-region systems

**Why it matters.** Going multi-region trades the speed of light against consistency and cost. A
senior architect decides which data is global, which is homed to a region, how conflicts are
resolved, and what users see right after they write.

| Topic | Where it is covered |
|---|---|
| Distributed counters | [Distributed Counter](../case-studies/distributed-counter.md); [Sharded counters](../case-studies/distributed-counter.md#73-sharded-counters); [Per-region counters merged as a CRDT](../case-studies/distributed-counter.md#78-multi-region-per-region-counters-merged-as-a-crdt); [View counting at scale](../case-studies/video-streaming.md#75-view-counting-at-scale); [A CRDT catalog](../distributed/crdts.md#a-crdt-catalog) |
| Hot keys | [Hot keys (caching)](../building-blocks/caching.md#hot-keys); [Hot partitions and the celebrity problem](../building-blocks/partitioning.md#hot-partitions-and-the-celebrity-problem) |
| Data locality | [Home region and user pinning](../patterns/multi-region-cells.md#home-region-and-user-pinning); [Compliance and data residency](../patterns/multi-tenancy.md#compliance-and-data-residency) |
| Geo-replication | [Cross-region data replication](../patterns/multi-region-cells.md#cross-region-data-replication); [Consistency across regions (caching)](../building-blocks/caching.md#consistency-across-regions) |
| Active-active vs active-passive | [Deployment topologies](../patterns/multi-region-cells.md#deployment-topologies); [Conflict handling](../patterns/multi-region-cells.md#conflict-handling); [Trade-off: active-passive vs active-active](../interview/tradeoffs-cheatsheet.md#29-active-passive-vs-active-active-multi-region) |
| Read-your-writes consistency | [Session guarantees](../distributed/consistency-models.md#session-guarantees); [Replication lag and its anomalies](../building-blocks/replication.md#replication-lag-and-its-anomalies); [Replication Lag lab](../labs/replication-lag.md) |
| Distributed transactions and two-phase commit | [Two-phase commit (2PC)](../distributed/distributed-transactions.md#two-phase-commit-2pc); [2PC vs sagas](../distributed/distributed-transactions.md#2pc-versus-sagas); [Spanner](../papers/spanner.md); [Two-Phase Commit vs Sagas lab](../labs/two-phase-commit.md) |

**Do this.** In the [CRDT Playground](../labs/crdt.md), partition two replicas, increment a
counter on both, and merge. Then sketch active-active for a like counter and active-passive for a
bank balance, and write down why they differ.

??? question "Why is two-phase commit called blocking?"
    After participants vote yes they must hold locks until they hear the decision. If the
    coordinator crashes at that point, they cannot commit or abort on their own and stay blocked
    until it recovers. Replicating the coordinator with consensus (as Spanner does) removes the
    single point; sagas avoid the blocking by giving up isolation.

??? question "A post gets 1M likes per second worldwide. How do you count them?"
    Never increment one row. Shard the counter (N sub-counters, summed on read) or aggregate
    in-region in memory and flush deltas periodically; across regions, use per-region counts
    merged like a G-counter CRDT. Accept that the displayed number is seconds behind; exactness
    matters only for billing-grade counts, which go through a log and batch reconciliation.

??? question "Active-active or active-passive for a payments ledger?"
    Usually active-passive per account (or per account partition homed to one region), because
    concurrent writes to one balance in two regions need either cross-region consensus on every
    write or conflict resolution that money cannot tolerate. Active-active fits data whose
    conflicts merge cleanly: counters, carts, presence, user preferences.

### Module 19: Distributed storage designs

**Why it matters.** These are the infrastructure designs interviewers use to test depth. A senior
architect can design each one end to end with numbers, and explain how it behaves when a node,
a clock or a key misbehaves.

| Topic | Where it is covered |
|---|---|
| Distributed cache like Redis | [Distributed Cache](../case-studies/distributed-cache.md); [Redis as a distributed cache](../building-blocks/caching.md#redis-as-a-distributed-cache) |
| Key-value store like Dynamo | [Key-Value Store](../case-studies/key-value-store.md); [Dynamo](../papers/dynamo.md) |
| Global counter | [Distributed Counter](../case-studies/distributed-counter.md); [One key, one million increments per second](../case-studies/distributed-counter.md#75-one-key-one-million-increments-per-second) |
| Unique ID generator | [Unique ID Generator](../case-studies/unique-id-generator.md); [Snowflake](../building-blocks/id-generation.md#twitter-snowflake-64-bit-time-ordered-coordination-free) |
| Multi-region application | [Multi-Region & Cell-Based Architecture](../patterns/multi-region-cells.md); [URL shortener: multi-region reads](../case-studies/url-shortener.md#76-multi-region-reads); [ID generator: multi-region](../case-studies/unique-id-generator.md#75-multi-region) |
| Storing 10B records | [Key-value store estimates](../case-studies/key-value-store.md#3-back-of-the-envelope-estimates); [Distributed cache estimates](../case-studies/distributed-cache.md#3-back-of-the-envelope-estimates) |
| 1M requests/s on a hot key | [Hot keys](../building-blocks/caching.md#hot-keys); [Thundering herds, hot keys and cold caches](../case-studies/distributed-cache.md#75-thundering-herds-hot-keys-and-cold-caches); [Sharding & Hot Keys lab](../labs/sharding.md) |
| Vector store | [Vector Database](../case-studies/vector-database.md); [Vector search](../building-blocks/search.md#vector-search); [Vector Search lab](../labs/vector-search.md) |

**Do this.** Design the [distributed cache](../case-studies/distributed-cache.md) on paper for
10 billion items, then the [unique ID generator](../case-studies/unique-id-generator.md). For each,
write down the one failure you would test first.

??? question "A Snowflake-style ID generator's clock jumps backwards by 50 ms. What do you do?"
    Never issue IDs with an earlier timestamp, or you risk duplicates and broken ordering. For a
    small jump, wait until the clock passes the last issued timestamp; for a large one, refuse to
    issue and alert. Use a monotonic clock for elapsed time, and keep worker IDs leased so a
    restarted node cannot reuse another's ID space.

??? question "One key gets 1M reads/s and a Redis shard handles about 100K ops/s. What do you do?"
    Adding shards does not help, because one key lives on one shard. Cache it in process on every
    app server with a 1–2 s TTL (500 servers then send at most about 500 reads/s), replicate the
    key under suffixes across shards, or read from replicas. Detect hot keys automatically rather
    than from a static list.

??? question "Client-side routing or a proxy for a distributed cache?"
    Client-side routing (smart clients with the slot map) saves a hop and a tier, but every
    language needs a correct client and topology changes reach thousands of processes. A proxy
    (mcrouter, Envoy, Twemproxy) centralizes routing, connection pooling and failover logic at the
    cost of a hop and a fleet to run. Very large deployments often use proxies for operability.

## Part 7: Product designs

### Module 20: Design YouTube

**Why it matters.** Video is the classic write-heavy-pipeline, read-heavy-delivery system where
cost is dominated by storage and egress. A senior architect separates the upload and processing
path from playback and puts numbers on CDN egress.

| Topic | Where it is covered |
|---|---|
| Video upload | [Uploading multi-gigabyte files reliably](../case-studies/video-streaming.md#71-uploading-multi-gigabyte-files-reliably); [Multipart upload](../building-blocks/object-storage.md#multipart-upload); [Presigned URLs](../building-blocks/object-storage.md#presigned-urls-and-direct-to-storage-upload) |
| Video transcoding | [The transcoding pipeline as a DAG](../case-studies/video-streaming.md#72-the-transcoding-pipeline-as-a-dag) |
| Object storage | [Storage tiers and the long tail](../case-studies/video-streaming.md#73-storage-tiers-and-the-long-tail); [Storage classes and lifecycle policies](../building-blocks/object-storage.md#storage-classes-and-lifecycle-policies) |
| CDN and HLS streaming | [Delivery: CDN, adaptive bitrate, pre-positioning](../case-studies/video-streaming.md#74-delivery-cdn-adaptive-bitrate-and-pre-positioning); [Video delivery (CDN)](../building-blocks/cdn.md#video-delivery) |
| Recommendations | [Recommendation System](../case-studies/recommendation-system.md); [Netflix](../real-world/netflix.md) |
| View counters | [View counting at scale](../case-studies/video-streaming.md#75-view-counting-at-scale) |

**Do this.** Design the [video streaming platform](../case-studies/video-streaming.md) in 45
minutes on paper. Estimate daily egress with the [Estimation Calculator](../labs/estimation-calculator.md)
before choosing a CDN strategy.

??? question "Why split videos into short segments in several bitrates?"
    Segments let the player switch bitrate every few seconds as bandwidth changes (adaptive
    bitrate), let ordinary HTTP CDNs cache them like static files, and let transcoding run in
    parallel per segment. Seeking becomes fetching a different segment.

??? question "Most videos are rarely watched. How does that shape storage?"
    Popularity is extremely skewed. Keep all renditions of popular videos on hot storage and
    pre-positioned at the edge; for the long tail, keep fewer renditions on colder, cheaper
    storage or transcode some on demand. Lifecycle policies move objects between classes as views
    decay.

??? question "How accurate do view counts need to be?"
    Displayed counts can be approximate and seconds to minutes behind: aggregate in a stream
    processor and update the counter in batches. Counts that drive payouts or ads must be exact
    and deduplicated (bots, replays), so they go through a durable log and a batch reconciliation.
    Two paths, two accuracy targets.

### Module 21: Design Instagram

**Why it matters.** Feeds are where fan-out, caching and ranking meet, and the celebrity problem
breaks naive designs. A senior architect chooses a hybrid fan-out with numbers and keeps media off
the critical path.

| Topic | Where it is covered |
|---|---|
| User relationships (follow graph) | [Photo sharing: data model](../case-studies/photo-sharing.md#5-data-model); [News feed: data model](../case-studies/news-feed.md#5-data-model); [Social Graph](../case-studies/social-graph.md); [TAO & Memcache](../papers/tao-memcache.md) |
| Feed generation | [News feed: high-level design](../case-studies/news-feed.md#6-high-level-design); [How the feed differs from the generic news feed](../case-studies/photo-sharing.md#how-the-feed-differs-from-the-generic-news-feed) |
| Fan-out on write vs fan-out on read | [Fan-out on write vs on read vs hybrid](../case-studies/news-feed.md#71-fan-out-on-write-vs-on-read-vs-hybrid); [Trade-off: fan-out on write vs read](../interview/tradeoffs-cheatsheet.md#8-fan-out-on-write-vs-fan-out-on-read) |
| Media storage | [Upload and image processing pipeline](../case-studies/photo-sharing.md#71-the-upload-and-image-processing-pipeline); [Storage tiers, the CDN and private media URLs](../case-studies/photo-sharing.md#72-storage-tiers-the-cdn-and-private-media-urls) |
| Feed ranking and caching | [Ranking pipeline](../case-studies/news-feed.md#73-ranking-pipeline); [Feed storage: lists of IDs in cache](../case-studies/news-feed.md#72-feed-storage-lists-of-ids-in-cache) |

**Do this.** Design [photo sharing](../case-studies/photo-sharing.md) in 45 minutes on paper,
including what happens when an account with 300M followers posts.

??? question "Fan-out on write or on read?"
    Hybrid. Fan-out on write for ordinary accounts makes reads a single cache lookup. For accounts
    with millions of followers, writing to every follower's feed is too slow and costly, so their
    posts are merged in at read time. The threshold is set by follower count and measured cost.

??? question "A celebrity post gets millions of likes. How do you store the like count?"
    Not as one hot row. Record each like (for "did I like this") in a table partitioned by post
    and user, and maintain the count as a sharded counter or a stream-aggregated value updated
    every few seconds. Readers tolerate a slightly stale number.

??? question "Why use cursor pagination for feeds?"
    New posts keep arriving at the top, so offset pagination shows duplicates or skips items as
    the list shifts, and deep offsets are slow. A cursor (the last item's score or ID) is stable
    under inserts and is a cheap range query.

### Module 22: Design WhatsApp

**Why it matters.** Chat tests long-lived connections, ordering and delivery guarantees together. A
senior architect knows which server holds each user's connection, how a message reaches an
offline user, and what "delivered" and "read" mean in the data.

| Topic | Where it is covered |
|---|---|
| WebSockets and persistent connections | [Real-time transports](../foundations/networking.md#real-time-transports); [Trade-off: polling vs long polling vs WebSockets vs SSE](../interview/tradeoffs-cheatsheet.md#10-polling-vs-long-polling-vs-websockets-vs-sse) |
| Message delivery | [Message flow: both users online](../case-studies/chat-system.md#message-flow-both-users-online); [Message IDs and ordering per conversation](../case-studies/chat-system.md#71-message-ids-and-ordering-per-conversation) |
| Online presence | [Presence at scale](../case-studies/chat-system.md#75-presence-at-scale) |
| Message persistence | [Storage layout and the read path](../case-studies/chat-system.md#72-storage-layout-and-the-read-path) |
| Offline message queues | [Message flow: recipient offline](../case-studies/chat-system.md#message-flow-recipient-offline); [Push notifications for offline users](../case-studies/chat-system.md#78-push-notifications-for-offline-users) |
| Delivery and read receipts | [Delivery and read receipts](../case-studies/chat-system.md#73-delivery-and-read-receipts) |
| A real system | [WhatsApp](../real-world/whatsapp.md) |

**Do this.** Design the [chat system](../case-studies/chat-system.md) in 45 minutes on paper.
Size the connection tier with [Example 3: chat messages](../foundations/estimation.md#example-3-chat-messages).

??? question "How does a message find the server holding the recipient's connection?"
    A session registry maps user (and device) to gateway server, updated on connect and expired by
    heartbeat. The sender's gateway looks up the recipient, or publishes to a per-user channel
    that the right gateway subscribes to. If there is no live session, the message is stored for
    later delivery and a push notification is sent.

??? question "How do you guarantee per-conversation ordering?"
    Assign a sequence number per conversation at a single owner (the conversation's partition or
    leader), store messages keyed by (conversation, sequence), and have clients order and detect
    gaps by sequence, not by timestamps. Client-generated IDs make retries idempotent.

??? question "Presence for 500M users: what do you avoid?"
    Broadcasting every status change to every contact. Send presence only to contacts who are
    online and looking (a subscribed chat or contact list), coalesce rapid changes, derive
    "online" from heartbeats with a grace period, and accept that presence is approximate.

### Module 23: Design Uber

**Why it matters.** Ride hailing combines a firehose of location updates, geospatial queries and
a matching decision that must never assign one driver twice. A senior architect shards by
geography and keeps the hot path in memory.

| Topic | Where it is covered |
|---|---|
| Real-time location tracking | [Moving objects: the update path](../building-blocks/geospatial.md#moving-objects-the-update-path); [Ride hailing: estimates](../case-studies/ride-hailing.md#3-back-of-the-envelope-estimates) |
| Geospatial indexing | [Ride hailing: geospatial indexing](../case-studies/ride-hailing.md#71-geospatial-indexing); [Geohash](../building-blocks/geospatial.md#geohash-interleave-bits-then-base32); [Uber H3 hexagons](../building-blocks/geospatial.md#uber-h3-hexagons); [Geohash Explorer lab](../labs/geohash.md) |
| Driver matching | [Matching, dispatch and ETA](../case-studies/ride-hailing.md#72-matching-dispatch-and-eta); [Never assigning a driver twice](../case-studies/ride-hailing.md#73-never-assigning-a-driver-twice) |
| Real-time updates | [The trip state machine](../case-studies/ride-hailing.md#74-the-trip-state-machine); [Real-time transports](../foundations/networking.md#real-time-transports) |
| Surge pricing | [Surge pricing (high level)](../case-studies/ride-hailing.md#75-surge-pricing-high-level) |
| A real system | [Uber](../real-world/uber.md); [H3 hexagons for a marketplace](../real-world/uber.md#h3-hexagons-for-a-marketplace) |

**Do this.** In the [Geohash Explorer](../labs/geohash.md), run a radius query near a cell edge
and see why you need the eight neighbors. Then design [ride hailing](../case-studies/ride-hailing.md)
in 45 minutes on paper.

??? question "How do you prevent two riders from being matched to the same driver?"
    Make the assignment a single atomic state transition owned by one place: a conditional update
    (driver status available → reserved, with a version check) in the shard that owns the driver,
    or a short lease. Offers that lose the race fail cleanly and the matcher tries the next
    candidate.

??? question "Why does a nearby-drivers query search neighboring cells?"
    A rider near a cell boundary can be closer to drivers in the next cell than to most drivers in
    their own. Query the rider's cell plus its neighbors (eight for geohash, a ring for H3), then
    filter by exact distance.

??? question "How do you shard the dispatch system?"
    By geography: each city or region's cells are owned by one shard or cell, since matching is
    local. That keeps the hot path in memory and the blast radius regional. Large cities split into
    multiple cells, and boundary areas are handled by querying both.

### Module 24: Design Discord

**Why it matters.** Discord-style chat adds huge group channels, so fan-out and message storage
at scale dominate. A senior architect separates the real-time fan-out tier from storage and knows
how a hot channel becomes a hot partition.

| Topic | Where it is covered |
|---|---|
| Persistent connections | [Community chat: the gateway](../case-studies/community-chat.md#71-the-gateway-sessions-heartbeats-resume-and-compression); [C10K to C10M](../foundations/networking.md#c10k-to-c10m); [NAT and long-lived connections](../foundations/networking.md#nat-and-long-lived-connections); [Discord: real-time guilds as Elixir processes](../real-world/discord.md#real-time-guilds-as-elixir-processes) |
| Chat infrastructure | [Case study: Community Chat (Discord-like)](../case-studies/community-chat.md); [Chat system: high-level design](../case-studies/chat-system.md#6-high-level-design) |
| Message storage | [Community chat: message storage and hot partitions](../case-studies/community-chat.md#73-message-storage-hot-partitions-and-data-services); [Discord: the message data model](../real-world/discord.md#the-message-data-model); [The migration to ScyllaDB](../real-world/discord.md#the-migration-to-scylladb); [Cassandra paper: Discord](../papers/cassandra.md#discord-from-cassandra-to-scylladb) |
| Fan-out | [Guild as actor: fan-out through relays](../case-studies/community-chat.md#72-guild-as-actor-one-owner-per-server-fan-out-through-relays); [Group fan-out and its limits](../case-studies/chat-system.md#74-group-fan-out-and-its-limits); [Live comments for a million-viewer room](../case-studies/live-streaming.md#73-live-comments-and-reactions-for-a-million-viewer-room) |
| Presence and notifications | [Presence at guild scale](../case-studies/community-chat.md#77-presence-at-guild-scale); [Presence at scale](../case-studies/chat-system.md#75-presence-at-scale); [Push notifications for offline users](../case-studies/chat-system.md#78-push-notifications-for-offline-users); [Notification System](../case-studies/notification-system.md) |

**Do this.** Before reading the [community chat case study](../case-studies/community-chat.md) and the [Discord](../real-world/discord.md) page, design message storage
for channels with up to 1M members on paper: partition key, read path for "latest 50 messages",
and what happens when one channel goes viral.

??? question "What partition key would you use for channel messages, and why add a time bucket?"
    (channel_id, time bucket), clustered by message ID descending. Reading "latest N" then hits
    one partition. The bucket caps partition size so an old busy channel does not become one
    unbounded partition that is slow to compact and read.

??? question "One message in a channel with 1M online members: how is it delivered?"
    Not by 1M individual sends from one process. The channel's owner publishes once to the gateway
    servers that hold its members' sessions, and each gateway fans out locally. For very large
    rooms, deliver to active viewers only and let others fetch on open; lazy member lists and
    batching keep work proportional to who is actually looking.

??? question "Many clients request the same hot message range at once. What protects the database?"
    Request coalescing: a data service in front of the database merges concurrent identical
    queries into one database read and shares the result, with consistent routing so identical
    requests reach the same instance. Discord did exactly this in its data services.

### Module 25: Design Zoom

**Why it matters.** Real-time media inverts the usual rules: UDP over TCP, dropping late packets
instead of retrying, and topology chosen by bandwidth. A senior architect separates signaling
from media and explains why the SFU is the default.

| Topic | Where it is covered |
|---|---|
| Signaling servers vs media servers | [Video conferencing: high-level design](../case-studies/video-conferencing.md#6-high-level-design) |
| WebRTC | [Getting packets through: ICE, STUN and TURN](../case-studies/video-conferencing.md#72-getting-packets-through-ice-stun-and-turn); [UDP](../foundations/networking.md#udp) |
| SFU vs MCU | [Topology: mesh vs MCU vs SFU](../case-studies/video-conferencing.md#71-topology-mesh-vs-mcu-vs-sfu) |
| Media routing | [Simulcast, SVC, congestion control, jitter buffers](../case-studies/video-conferencing.md#73-adapting-to-every-receiver-simulcast-svc-congestion-control-and-jitter-buffers); [Global placement and cascading SFUs](../case-studies/video-conferencing.md#74-global-placement-and-cascading-sfus) |
| Meeting recording | [Recording and end-to-end encryption](../case-studies/video-conferencing.md#75-recording-and-end-to-end-encryption) |

**Do this.** Design [video conferencing](../case-studies/video-conferencing.md) in 45 minutes on
paper. Compute upload bandwidth per participant for mesh, MCU and SFU in a 10-person call.

??? question "Why is the SFU the default topology?"
    In a mesh each participant uploads one stream per peer, which breaks beyond a few people. An
    MCU decodes and mixes everything, which costs heavy server CPU and adds latency. An SFU
    receives one upload per participant (often in several qualities) and forwards packets without
    decoding, so it scales cheaply and lets each receiver get the layer it can handle.

??? question "When is a TURN server needed?"
    When the two endpoints cannot connect directly or through STUN-discovered addresses, typically
    behind symmetric NATs or strict firewalls that block UDP. TURN relays all media, so it costs
    bandwidth; it is the fallback for a minority of sessions, but it must exist and be placed
    near users.

??? question "How does a call with one participant on a weak connection avoid degrading for everyone?"
    Simulcast or SVC: senders publish several qualities, and the SFU forwards each receiver the
    best layer its bandwidth estimate allows. Congestion control works per receiver, and a jitter
    buffer smooths arrival without retransmitting late packets.

## Part 8: The interview

### Module 26: Interview framework

**Why it matters.** In an interview, the method is assessed as much as the design. A senior
candidate runs the steps without being prompted and spends the time where the signal is.

| Topic | Where it is covered |
|---|---|
| Clarifying requirements | [Framework, step 1](framework.md#step-1-clarify-the-problem); [Playbook: requirements](../interview/playbook.md#002007-requirements) |
| Functional requirements | [Write requirements down](framework.md#write-requirements-down); [Catalog of clarifying questions](framework.md#catalog-of-clarifying-questions) |
| Non-functional requirements | [Framework, step 1](framework.md#step-1-clarify-the-problem); [Common mistake: no NFRs](../interview/common-mistakes.md#3-no-non-functional-requirements) |
| Capacity estimation | [Framework, step 2](framework.md#step-2-estimate); [Playbook: estimation](../interview/playbook.md#007011-estimation) |
| API design | [Framework, step 3](framework.md#step-3-api); [API Design](../foundations/api-design.md) |
| Database schema | [Framework, step 4](framework.md#step-4-data-model); [Playbook: API and data model](../interview/playbook.md#011015-api-and-data-model) |
| High-level architecture | [Framework, step 5](framework.md#step-5-high-level-design); [Playbook: high-level design](../interview/playbook.md#015023-high-level-design) |

**Do this.** Read the [mock interview](../interview/mock-interview.md) and time each phase
against the [playbook timeline](../interview/playbook.md#the-timeline). Then run the
[practice drills](../interview/playbook.md#practice-drills).

??? question "How long should requirements and estimation take in a 45-minute interview?"
    About 5 minutes for requirements and 3–5 for estimation. Enough to fix scope and the numbers
    that drive decisions, such as read/write ratio, data size and peak QPS. Spending 15 minutes
    here leaves no time for the deep dives where senior signal lives.

??? question "What makes an estimate useful rather than ritual?"
    It changes a decision. "40K reads/s with 1% writes" justifies a cache and read replicas;
    "2 PB/year" justifies object storage and tiering. Round aggressively, state assumptions, and
    refer back to the numbers when you choose components.

??? question "What belongs in the API and data model step?"
    The handful of core endpoints with their key parameters (including idempotency keys and
    pagination), and the main entities with their primary keys and the access pattern each
    serves. The data model is where the partition key is chosen, so it shapes everything after.

### Module 27: Interview deep dive

**Why it matters.** The deep dive is where seniority is decided. A senior candidate picks the
components that carry the risk, finds the bottlenecks before the interviewer does, and explains
failure behavior with numbers.

| Topic | Where it is covered |
|---|---|
| Deep diving into critical components | [Framework, step 6: choose and run the deep dives](framework.md#step-6-choose-and-run-the-deep-dives); [Playbook: deep dives](../interview/playbook.md#023037-deep-dives) |
| Identifying bottlenecks | [Framework, step 7: bottlenecks, failures and wrap-up](framework.md#step-7-bottlenecks-failures-and-wrap-up); [Common mistake: ignoring hot spots and skew](../interview/common-mistakes.md#21-ignoring-hot-spots-and-skew) |
| Scaling and failure handling | [Playbook: failures, scale and evolution](../interview/playbook.md#037042-failures-scale-and-evolution); [Failure, symptom, mitigation](../distributed/failure-modes.md#failure-symptom-mitigation); [Common mistake: happy path only](../interview/common-mistakes.md#22-happy-path-only) |
| Discussing trade-offs | [How to use a trade-off in an interview](../interview/tradeoffs-cheatsheet.md#how-to-use-a-trade-off-in-an-interview); [Common mistake: decisions without trade-offs](../interview/common-mistakes.md#18-decisions-without-trade-offs) |

**Do this.** Read the mock interview's [scored debrief](../interview/mock-interview.md#scored-debrief),
then pick any case study and run only its deep dives aloud for 15 minutes, with a timer.

??? question "How do you choose which components to deep dive?"
    The ones where the design is hardest or riskiest for this problem: the hot path at peak, the
    component with the strictest consistency need, or the one most likely to fail at scale. Name
    two or three, say why, and let the interviewer redirect. Generic components (a load balancer
    in front of stateless servers) rarely deserve the time.

??? question "What does a good trade-off statement sound like?"
    "I'll use X because of requirement R; it costs us C; if R changes to R', I would switch to Y."
    It ties the choice to a requirement, names the cost honestly, and shows when you would decide
    differently.

??? question "How do you discuss failure without listing every possible fault?"
    Walk the request path and, for each stateful component, say what happens when it is slow or
    down, how it is detected, and what the user sees. Prioritize by likelihood and blast radius,
    and quantify where you can ("losing one cache shard sends 1/8 of reads to the database").

### Module 28: Interview practice

**Why it matters.** Real interviews rarely match a prepared question exactly. A senior candidate
maps an unfamiliar prompt to a known archetype, drives the conversation, and communicates decisions
and their costs rather than lists of technologies.

| Topic | Where it is covered |
|---|---|
| Solving unfamiliar questions | [The ten archetypes](../interview/question-bank.md#the-ten-archetypes); [Variations interviewers use](../interview/question-bank.md#variations-interviewers-use-to-raise-the-difficulty) |
| Driving the interview | [Driving vs being driven](../interview/playbook.md#driving-vs-being-driven); [Transition phrases](../interview/playbook.md#transition-phrases) |
| Communicating design decisions | [Handling pushback](../interview/playbook.md#handling-pushback); [Common mistakes: communication](../interview/common-mistakes.md#communication) |
| Handling follow-up questions | [Handling "I don't know"](../interview/playbook.md#handling-i-dont-know); interview follow-ups in every case study, for example [URL shortener follow-ups](../case-studies/url-shortener.md#11-interview-follow-ups) |
| Discussing trade-offs, not technology lists | [Common mistake: buzzword soup](../interview/common-mistakes.md#9-buzzword-soup); [Trade-off cheat sheet](../interview/tradeoffs-cheatsheet.md) |
| Prioritizing under time pressure | [The timeline](../interview/playbook.md#the-timeline); [When deep dives run long](../interview/playbook.md#when-deep-dives-run-long); [Time budgets](framework.md#time-budgets) |
| Common mistakes at SDE-2 and SDE-3 levels | [The rubric](../interview/level-signals.md#the-rubric); [One question, three levels](../interview/level-signals.md#one-question-three-levels); [Self-audit checklist](../interview/common-mistakes.md#self-audit-checklist) |

**Do this.** Run three timed mocks from the [question bank](../interview/question-bank.md), at
least one with a partner playing the interviewer. Score each against the
[self-audit checklist](../interview/common-mistakes.md#self-audit-checklist).

??? question "You get a question you have never seen. What do you do in the first two minutes?"
    Restate it, then ask the questions that decide the archetype: what is read and written, how
    often, how fresh it must be, and what must never go wrong. Most new prompts are a known shape
    (feed, chat, marketplace, pipeline, storage) with a twist; name the shape and design for the
    twist.

??? question "The interviewer challenges a choice you made. How do you respond?"
    Treat it as information, not an attack. Restate their concern, check whether it changes a
    requirement, and either defend the choice with its trade-off or adapt and say what changes
    downstream. Neither caving instantly nor defending to the end shows judgment.

??? question "What separates an SDE-3 (senior) answer from an SDE-2 answer on the same question?"
    The SDE-2 answer is a correct, complete design. The senior answer drives the scope, uses
    numbers to justify components, goes deep on the two hardest parts, raises failure and
    operational concerns unprompted, and states trade-offs with the conditions under which it
    would choose differently.

## After the track: the remaining pages

The modules cover the core of the site. These pages are not used by a module. Read the supporting pages
when you reach the module named, and use the case studies as extra timed designs, in any order, once
you have finished that module.

| After module | Case studies | Labs, papers, real systems and other pages |
|---|---|---|
| 4–6 (read path) | [Typeahead](../case-studies/typeahead.md), [web crawler](../case-studies/web-crawler.md), [comments & voting](../case-studies/comments-voting.md) | [Queueing](../labs/queueing.md) and [tail latency](../labs/tail-latency.md) labs |
| 7–9 (data) | [Proximity service](../case-studies/proximity-service.md), [web search engine](../case-studies/search-engine.md), [file sync](../case-studies/file-sync.md) | [Search & inverted indexes](../building-blocks/search.md), [GFS & MapReduce](../papers/gfs-mapreduce.md), [Bigtable](../papers/bigtable.md), [Aurora](../papers/aurora.md), [Shopify](../real-world/shopify.md) |
| 10–12 (distribution and failure) | [Digital wallet](../case-studies/digital-wallet.md), [stock exchange](../case-studies/stock-exchange.md), [job scheduler](../case-studies/job-scheduler.md), [workflow engine](../case-studies/workflow-engine.md) | [Percolator](../papers/percolator.md), [Stripe](../real-world/stripe.md), [Airbnb](../real-world/airbnb.md), [Amazon](../real-world/amazon.md) |
| 13–16 (async) | [Email service](../case-studies/email-service.md), [calendar](../case-studies/calendar.md), [leaderboard & top-K](../case-studies/leaderboard-top-k.md), [fraud detection](../case-studies/fraud-detection.md), [data lakehouse](../case-studies/data-lakehouse.md) | [Dremel](../papers/dremel.md), [LinkedIn](../real-world/linkedin.md) |
| 17–19 (storage) | [Object store](../case-studies/object-store.md), [collaborative editor](../case-studies/collaborative-editor.md) | [Serverless & edge](../patterns/serverless-edge.md) |
| 20–25 (products) | [Maps & navigation](../case-studies/maps-navigation.md), [multiplayer game](../case-studies/multiplayer-game.md), [RAG platform](../case-studies/rag-platform.md), [LLM inference platform](../case-studies/llm-serving.md) | [Slack](../real-world/slack.md) |
| Any time after 12 (operating it) | [Metrics & monitoring](../case-studies/metrics-monitoring.md), [logging](../case-studies/logging-platform.md), [distributed tracing](../case-studies/distributed-tracing.md), [feature flags](../case-studies/feature-flags.md), [experimentation](../case-studies/experimentation-platform.md), [CI/CD platform](../case-studies/ci-cd-platform.md), [container orchestrator](../case-studies/container-orchestrator.md), [code judge](../case-studies/code-judge.md), [authentication & SSO](../case-studies/auth-sso.md), [authorization](../case-studies/authorization-service.md) | [Observability](../operations/observability.md), [SRE](../operations/sre.md), [deployment](../operations/deployment.md), [security](../operations/security.md), [Borg](../papers/borg.md), [Zanzibar](../papers/zanzibar.md) |
| Every module | | [Glossary](../reference/glossary.md), [cheat sheet](../reference/cheatsheet.md), [resources](../reference/resources.md) |
