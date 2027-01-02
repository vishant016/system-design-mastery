# From 1 to 1 Million Users: The Request Lifecycle

!!! abstract "In one minute"
    Every request walks the same path: the client resolves a name in **DNS**, connects to a nearby
    **CDN edge**, which forwards to a **load balancer**, which picks an **API server**, which reads
    from a **cache** and falls back to a **database**. Each hop has a latency cost you can budget.
    A product does not start with all of these. It starts as one server and adds each component
    only when a specific metric says the current design has run out: memory contention, a single
    point of failure, database CPU, egress bandwidth, slow write paths, primary write capacity,
    regional outages. Each addition fixes one bottleneck and introduces a new failure mode. This
    page walks that journey stage by stage, with the numbers that force each step, and covers the
    supporting mechanics: forward vs reverse proxies, sticky vs externalized sessions, connection
    pooling and autoscaling.

## Why it matters

Two opposite mistakes are common. Teams copy the architecture of a company 1,000 times their size
(microservices, sharding, multi-region active-active) for a product with 5,000 users, and spend
their first year operating infrastructure instead of building the product. Other teams keep the
single-server setup until the night a launch takes it down, then make every scaling change in a
panic.

The way out is to treat architecture as a sequence of responses to **measured** bottlenecks. If
you know which metric predicts each step (database CPU, cache hit ratio, egress Gbps, replication
lag, restore time), you can see the next step coming months ahead and take it calmly. Knowing the
full request path also tells you where your latency goes, which is the first question in every
performance investigation.

## Core ideas

### The request lifecycle, hop by hop

Here is a read request for a personalized feed from a mobile app, in the final architecture of
this page. Static assets and images take a shorter path: they are answered at the edge.

```mermaid
sequenceDiagram
    participant C as Client
    participant D as DNS resolver
    participant E as CDN edge
    participant L as Load balancer
    participant A as API server
    participant K as Cache
    participant DB as Database
    C->>D: resolve api.example.com
    D-->>C: address of a nearby edge
    C->>E: TCP and TLS handshake, 2 RTT to the PoP
    C->>E: GET /v1/feed
    alt cacheable and fresh at the edge
        E-->>C: 200 served from edge cache
    else dynamic or edge miss
        E->>L: forward on a warm pooled connection
        L->>A: route to a healthy instance
        A->>K: GET feed:user42
        alt cache hit
            K-->>A: cached feed
        else cache miss
            A->>DB: indexed SELECT
            DB-->>A: rows
            A->>K: SET feed:user42 with 60 s TTL
        end
        A-->>L: 200 JSON
        L-->>E: response
        E-->>C: response
    end
```

What each hop does:

1. **DNS** maps a name to an address. Usually answered from the device or resolver cache; a miss
   costs one or more round trips to authoritative servers. GeoDNS or anycast picks a nearby edge.
   See [Networking for Architects](networking.md).
2. **CDN edge** terminates TCP and TLS close to the user, serves cacheable content, applies WAF
   and rate-limit rules, and forwards everything else to the origin over long-lived, pre-warmed
   connections. See [CDN & Edge](../building-blocks/cdn.md).
3. **Load balancer** spreads requests across healthy API instances, drains instances during
   deploys, and isolates failures. See [Load Balancing](../building-blocks/load-balancing.md).
4. **API server** authenticates, validates, runs business logic and composes the response. It
   holds no per-user state between requests.
5. **Cache** answers hot reads in under a millisecond and absorbs most of the read load. See
   [Caching](../building-blocks/caching.md).
6. **Database** is the source of truth. Reads it serves should be indexed and few.

**Latency budget.** A user-facing target is a budget you allocate across hops. Here is one for a
user on the same continent as the serving region, with a p99 target of about 300 ms for an API
call on a new connection. The per-operation figures come from
[Latency Numbers Every Engineer Should Know](latency-numbers.md).

| Hop | What costs time | Typical | p99 budget |
|---|---|---|---|
| DNS lookup | Cached on the device: ~0. Resolver miss: 20–100 ms | 0 ms | 50 ms |
| Connect to edge | TCP + TLS 1.3 = 2 RTT to a PoP 10–20 ms away. Zero on a reused connection | 0–40 ms | 60 ms |
| Request and response, client ↔ edge | 1 RTT plus transfer time for the body | 15–25 ms | 50 ms |
| Edge processing | Cache lookup, WAF rules, routing | 1–3 ms | 5 ms |
| Edge ↔ origin region | 1 RTT over a warm connection, 10–70 ms within a continent | 20–40 ms | 70 ms |
| Load balancer ↔ API server | Same-datacenter round trip ~0.5 ms plus proxy work | ~1 ms | 3 ms |
| API logic | Auth, validation, serialization. JSON encoding is often the largest part | 3–10 ms | 30 ms |
| Cache read | Same-zone round trip plus ~0.1 ms of server time | ~1 ms | 5 ms |
| Database read on a cache miss | Round trip plus an indexed lookup from memory or SSD | 1–5 ms | 25 ms |
| **Total** | | **~40–130 ms** | **~300 ms** |

Three lessons hide in this table:

- **Distance and handshakes dominate.** The work your code does is a minority of the total. A
  reused connection removes the 60 ms connect row entirely, and an edge close to the user shrinks
  every round trip before the origin. This is why CDNs speed up even uncacheable API traffic.
- **Budgets are allocations, not sums of percentiles.** p99 values do not add: the chance that
  every hop is at its p99 at once is tiny. Allocate generously per hop, then measure end-to-end
  p99 at the client, because that is what users feel.
- **The database row is the one that explodes.** An unindexed query or a lock wait turns 3 ms
  into 3 seconds. Cache misses on hot keys after a deploy or a cache restart are where p99
  budgets are actually blown.

### Forward proxy vs reverse proxy

Both are intermediaries that receive a request and forward it. The difference is **who they act
for**, and therefore who configures them and who knows they exist.

- A **forward proxy** acts on behalf of **clients**. The client is configured to use it, and the
  destination server sees the proxy's address instead of the client's. Uses: corporate egress
  control and content filtering, auditing outbound calls, giving outbound traffic from a private
  network a fixed IP that partners can allowlist, shared caching for many clients.
- A **reverse proxy** acts on behalf of **servers**. Clients think they are talking to the origin;
  they do not know servers exist behind it. Uses: TLS termination, load balancing, caching,
  compression, request routing, authentication, rate limiting, hiding internal topology.
  HTTP's specification, [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110), calls this kind of
  intermediary a *gateway* ("a.k.a. reverse proxy"): it acts as the origin server toward the
  client and forwards requests inward.

```mermaid
flowchart LR
    subgraph FWD["Forward proxy side: acts for clients"]
        C1["Employee laptop"]
        C2["Internal service<br/>calling a partner API"]
        FP["Forward proxy<br/>egress control, audit"]
    end
    INET["Internet"]
    subgraph REV["Reverse proxy side: acts for servers"]
        RP["Reverse proxy<br/>CDN, LB, API gateway"]
        O1["Origin server 1"]
        O2["Origin server 2"]
    end
    C1 --> FP
    C2 --> FP
    FP --> INET
    INET --> RP
    RP --> O1
    RP --> O2
```

Most of the infrastructure on the request path is a specialized reverse proxy:

| Component | Proxy type | Primary job | Typical layer |
|---|---|---|---|
| CDN edge | Reverse | Serve cached content near users; terminate TLS close to them; shield the origin | L7 |
| Load balancer | Reverse | Spread load across healthy instances; drain on deploy | L4 or L7 |
| API gateway | Reverse | Authentication, rate limits, routing to services, request shaping, API keys | L7 |
| Service mesh sidecar | Both | Reverse proxy for inbound calls, forward proxy for outbound calls; mTLS, retries, metrics | L7 |
| Egress gateway | Forward | Fixed outbound IPs, outbound policy and audit (a NAT gateway gives fixed IPs by address translation, without proxying) | L4 or L7 |

In practice one product often plays several roles: NGINX, Envoy and HAProxy can be a load balancer,
an API gateway and a cache at once. Name the *role* in your design, then pick the product. See
[API Gateway, Service Discovery & Mesh](../building-blocks/gateway-discovery.md).

### The staged evolution

**Traffic assumptions** for every stage: each daily active user (DAU) generates about 500 requests
a day (app opens, API calls, polling, image loads), 10% of them writes, and about 20 KB of new
database rows per day. Peak is 3x average. Using 1 day ≈ 10⁵ s (see [estimation](estimation.md)):

| DAU | Requests/day | Average RPS | Peak RPS | Peak writes/s | New DB data/year |
|---|---|---|---|---|---|
| 100 | 5 × 10⁴ | 0.5 | ~1.5 | ~0.15 | ~0.7 GB |
| 1K | 5 × 10⁵ | 5 | ~15 | ~1.5 | ~7 GB |
| 10K | 5 × 10⁶ | 50 | ~150 | ~15 | ~70 GB |
| 100K | 5 × 10⁷ | 500 | ~1,500 | ~150 | ~0.7 TB |
| 1M | 5 × 10⁸ | 5,000 | ~15,000 | ~1,500 | ~7 TB |

!!! warning "User counts are illustrative; metrics are the trigger"
    A chat app with 10K users can out-write a news site with 1M. Every stage below names the
    **metric** that forces it. Take the step when that metric approaches its limit, not when a
    user count is reached.

#### Stage 1: one server (around 100 users, ~1 RPS peak)

The application, database and static files all run on one machine. This is correct for a new
product: one thing to deploy, monitor and back up, and nothing on the network to fail between
components.

- **What eventually forces a change:** the app and the database compete for the same memory and
  CPU. The database's buffer cache shrinks whenever the app spikes, so queries that were served
  from memory start hitting disk.
- **Metric to watch:** host memory pressure and swap, database cache hit ratio, p99 latency
  that correlates with app CPU bursts. Also: deploys that restart the box mean downtime.
- **Failure mode it carries:** everything is one failure domain. Disk failure means restore from
  backup, so make sure backups exist and have been restored at least once.

#### Stage 2: separate the database (around 1K users, ~15 RPS peak)

Move the database to its own machine, ideally a managed database with automated backups and a
standby replica in another zone.

- **Bottleneck it fixes:** resource contention. Each tier can now be sized and tuned for its own
  workload: the database gets RAM for its cache, the app gets CPU.
- **Change:** a network hop between app and database, credentials and TLS for that connection,
  and a connection pool in the app.
- **New failure modes:** the network between them can be slow or partitioned; connection storms
  after an app restart; a database failover drops every open connection, so the app must
  reconnect and retry idempotently.

#### Stage 3: load balancer and a stateless app tier (around 10K users, ~150 RPS peak)

Put a load balancer in front of two or more app instances in different zones. This stage is
usually forced by **availability**, not throughput: 150 RPS fits easily on one server, but one
server means every deploy and every crash is a full outage.

- **Metric to watch:** error rate and downtime during deploys, app CPU above ~60–70% at peak,
  request queueing in the app server.
- **Change:** load balancer with health checks and connection draining; app instances made
  **stateless** by moving sessions, uploads and in-memory caches out of the process (see
  [sticky vs externalized sessions](#sticky-sessions-vs-externalized-sessions) below).
- **New failure modes:** session loss if any state was left in memory; health checks that are too
  deep and eject the whole fleet when the database blips; database connection count now multiplies
  by the number of instances.

#### Stage 4: cache and read replicas (around 100K users, ~1,500 RPS peak)

Reads are typically 80–95% of traffic. At this point the database primary is the shared resource
under pressure.

- **Metric to watch:** database CPU above ~60%, rising read IOPS, buffer cache hit ratio falling,
  slow-query p99 climbing. The [bottleneck exercise](core-concepts.md#finding-bottlenecks) predicts
  this: the stateless tier scales, the shared database does not.
- **Change:** a cache-aside layer (Redis or Memcached) for hot objects and computed results, and
  one or two **read replicas** for queries that tolerate a little lag. With a 90% cache hit rate,
  1,350 peak read RPS becomes ~135 at the database.
- **New failure modes:**
    - **Stale reads.** A user updates a profile, the next read hits a lagging replica, and the old
      value appears. Route read-your-own-writes paths to the primary, or pin a user to the primary
      for a few seconds after a write. See [Replication](../building-blocks/replication.md).
    - **Invalidation bugs**, where the cache and database disagree indefinitely.
    - **The cache becomes load-bearing.** If the database can only survive at a 90% hit rate, a
      cache restart is a database outage. Protect against stampedes with request coalescing and
      warm-up. See the Amazon Builders' Library on
      [caching challenges](https://aws.amazon.com/builders-library/caching-challenges-and-strategies/).

#### Stage 5: CDN for static assets and media (around 100K users, often earlier)

- **Metric to watch:** egress bandwidth and its bill; p95 page-load time for users far from the
  region; origin CPU spent serving files. Images alone can be most of the bytes: 100K users
  loading 5 MB of images a day is 500 GB/day of egress.
- **Change:** serve static assets and user media through a CDN, with content-hashed file names
  (`app.3f9a1c.js`) so they can be cached for a year and never need purging. Store uploads in
  object storage, not on app servers.
- **New failure modes:** stale content after a deploy (if names are not versioned); a CDN
  misconfiguration that caches a personalized response and shows one user's data to another
  (never cache responses that carry `Set-Cookie` or depend on the caller unless the cache key
  includes the identity); the CDN provider becomes a dependency for every page.

#### Stage 6: asynchronous work with a queue (between 100K and 1M users)

- **Metric to watch:** p99 latency of write endpoints dominated by side work (sending email,
  resizing images, fanning out notifications, calling slow partners); request timeouts during
  bursts; spikes that the database cannot absorb in real time.
- **Change:** the request does the minimum synchronous work (validate, write the source-of-truth
  row, enqueue a job), returns, and workers process jobs from a queue at their own pace. The queue
  also smooths bursts: a spike becomes a backlog rather than an outage. See
  [Queues, Pub/Sub & Logs](../building-blocks/messaging.md).
- **New failure modes:** at-least-once delivery means jobs run twice, so every handler must be
  **idempotent**; backlogs that grow faster than workers drain them; poison messages that fail
  forever (send them to a dead-letter queue); users who see a result "eventually" and file bugs;
  the "write to DB, then enqueue" dual write that loses jobs on a crash (use a transactional
  outbox).

#### Stage 7: shard the database (1M users and beyond, if writes or data size demand it)

With the assumptions above, 1M DAU produces ~1,500 peak writes/s, which a well-tuned primary
handles (5K–20K writes/s is the site-wide planning range). Most products at 1M users do **not**
need sharding for throughput. What forces it is usually one of these:

- **Write throughput:** primary CPU or WAL/redo volume near its limit, replicas lagging because
  they cannot apply changes as fast as the primary produces them.
- **Data size and operability:** ~7 TB a year of new rows means ~15 TB in two years. Restoring 15
  TB at ~500 MB/s takes \( 15 \times 10^{12} / (5 \times 10^8) = 3 \times 10^4 \) s, more than 8 hours.
  If your recovery time objective is one hour, the database is too big to restore, whatever its
  QPS. Index builds, vacuum and schema migrations slow down in the same way.
- **The biggest instance is close.** You are already on the largest sensible machine.

Before sharding, take the cheaper steps: archive cold data, move heavy domains (analytics, audit
logs, notifications) to their own databases (functional partitioning), and scale up. Then shard by
a key that keeps most queries on one shard: tenant, user, workspace. See
[Partitioning & Consistent Hashing](../building-blocks/partitioning.md) and the
[sharding lab](../labs/sharding.md).

- **New failure modes:** queries without the shard key fan out to every shard; cross-shard
  transactions need sagas or two-phase commit; hot shards (one huge tenant); resharding is a
  long, risky migration you will run more than once. Notion's write-up on
  [sharding Postgres](https://www.notion.com/blog/sharding-postgres-at-notion) and Figma's on
  [horizontal sharding](https://www.figma.com/blog/how-figmas-databases-team-lived-to-tell-the-scale/)
  show how much engineering this takes.

#### Stage 8: multiple regions (driven by requirements, not user count)

- **What forces it:** an availability target that a single region cannot meet (a full regional
  outage would blow the yearly error budget), latency for users on other continents (a 150 ms
  round trip per request is felt), or data residency laws that require keeping some users' data
  in their jurisdiction.
- **Change:** start with active-passive (a warm standby region with asynchronous replication and
  a rehearsed failover), then consider active-active with each user's data homed in one region.
- **New failure modes:** replication lag means a failover loses the last seconds of writes (your
  RPO is now non-zero unless you pay cross-region latency on every write); conflicting writes in
  active-active; split-brain if both regions believe they are primary; failover that has never
  been tested and does not work when needed. See
  [Multi-Region, Cells & Disaster Recovery](../patterns/multi-region-cells.md).

#### Summary of the journey

| Stage | Typical point | Metric that forces it | Change | New failure mode |
|---|---|---|---|---|
| 1. One server | ~100 users | (none yet) | App + DB on one host | Single failure domain |
| 2. Separate DB | ~1K users | Memory/CPU contention, DB cache hit ratio | Dedicated (managed) database | Network hop, failover reconnects |
| 3. LB + stateless app | ~10K users | Deploy downtime, single point of failure, app CPU | LB, 2+ instances across zones | Lost in-memory state, health-check cascades |
| 4. Cache + replicas | ~100K users | DB CPU, read IOPS, slow-query p99 | Cache-aside, read replicas | Stale reads, invalidation bugs, load-bearing cache |
| 5. CDN | ~100K users or earlier | Egress Gbps and cost, distant-user latency | CDN + object storage | Stale or wrongly shared cached content |
| 6. Queue + workers | 100K–1M users | Write-path p99, timeouts, bursts | Async jobs, outbox | Duplicates, backlogs, poison messages |
| 7. Sharding | 1M+ users, write- or data-heavy | Primary write capacity, replica lag, restore time vs RTO | Partition by tenant or user | Cross-shard queries, hot shards, resharding |
| 8. Multi-region | Requirement-driven | Regional-outage risk vs SLO, global latency, residency | Standby, then active-active | Non-zero RPO, conflicts, untested failover |

#### The final architecture

```mermaid
flowchart TB
    U["Clients<br/>web and mobile"] --> DNS["DNS<br/>geo or latency routing"]
    U --> CDN["CDN edge<br/>TLS, static, media, WAF"]
    CDN --> LB["Load balancer (L7)"]
    CDN --> OBJ["Object storage<br/>uploads and media"]
    LB --> API["API tier<br/>stateless, autoscaled"]
    API --> CACHE["Cache cluster<br/>hot reads, sessions"]
    API --> POOL["Connection pooler<br/>and shard router"]
    POOL --> SH1["Shard 1<br/>primary + replicas"]
    POOL --> SH2["Shard N<br/>primary + replicas"]
    API --> Q["Message queue"]
    Q --> W["Workers<br/>email, thumbnails, fan-out"]
    W --> POOL
    W --> OBJ
    subgraph RB["Region B"]
        STBY["Same stack<br/>warm standby"]
    end
    SH1 -.->|"async replication"| STBY
    SH2 -.->|"async replication"| STBY
```

### Sticky sessions vs externalized sessions

At stage 3 the load balancer can send a user's requests to any instance. If an instance kept the
user's session in memory, you have two options.

| | Sticky sessions | Externalized sessions |
|---|---|---|
| How | LB pins a user to one instance by cookie or client IP | Session lives in a shared store (Redis, DB) or in a signed client token |
| Instance crash | Those users lose their session (logged out, cart gone) | No effect; any instance can serve them |
| Deploys and scale-in | Must wait for sessions to end, or break them | Instances can be drained in seconds |
| Load balance | Uneven: heavy users and NAT'd offices pile onto one instance | Even; the LB can use least-request or P2C |
| Extra latency | None | ~0.5–1 ms per request for a store lookup, or none with a token |
| When it is acceptable | As a temporary bridge for a legacy app, or as a cache-warmth hint that tolerates remapping | The default |

Externalize first, then decide where: a shared cache for login sessions, the database for things
users cannot lose, a short-lived signed token for identity claims. The trade-offs are in
[System Design Fundamentals](core-concepts.md#stateless-vs-stateful-services).

## How it works under the hood

### Database connection pooling

**Why pool at all.** Opening a database connection costs a TCP handshake, often a TLS handshake,
authentication, and in PostgreSQL the creation of a new server process. That is milliseconds of
latency and real memory on the database for every connection. PostgreSQL's default
[`max_connections`](https://www.postgresql.org/docs/current/runtime-config-connection.html) is
typically 100, and raising it costs shared memory and adds contention. A **pool** keeps a set of
open connections in the app and lends one to each transaction.

**Sizing with Little's law.** The number of connections busy at once is throughput times how
long each is held:

$$
\text{busy connections} = \text{transactions per second} \times \text{hold time}
$$

At stage 7's scale, suppose the primary sees 3,000 transactions/s at peak, each holding a
connection for 5 ms including network round trips: \( 3000 \times 0.005 = 15 \) connections busy on
average. Allow 2x for bursts: about **30**.

The database side gives a similar answer. The HikariCP project's
[pool sizing guide](https://github.com/brettwooldridge/HikariCP/wiki/About-Pool-Sizing) cites the
PostgreSQL community's starting formula:

$$
\text{connections} = (\text{core count} \times 2) + \text{effective spindle count}
$$

Count physical cores, not hyper-threads. For a 16-core primary with its working set in memory
(spindle count near zero), that is about 32.
Beyond a small multiple of the core count, extra active connections add context switching and lock
contention, not throughput.

**The fleet problem.** Now count the client side: 60 autoscaled app instances, each with a pool of
20, is 1,200 connections, against a database that does its best work with ~32. Add workers and
cron jobs and it is worse. This is the point where you put a **pooling proxy** in between.

**PgBouncer-style proxies.** [PgBouncer](https://www.pgbouncer.org/features.html) (and RDS Proxy,
PgCat, Odyssey; ProxySQL for MySQL) accepts thousands of cheap client connections and multiplexes
them over a small pool of real server connections. Its
[pool modes](https://www.pgbouncer.org/config.html) decide when a server connection goes back to
the pool:

- **Session:** when the client disconnects. This is the default, and it gives little
  multiplexing.
- **Transaction:** when the transaction ends. This is the usual production choice: 1,200 clients
  can share 30–40 server connections. Session-level features (`SET` variables, session-level
  advisory locks, `LISTEN`, `WITH HOLD` cursors) do not survive between transactions, so check
  your driver and ORM. Protocol-level prepared statements work in current PgBouncer versions
  (`max_prepared_statements` defaults to 200; older releases need it enabled), but SQL-level
  `PREPARE` still does not.
- **Statement:** after each statement. Multi-statement transactions are not allowed.

PgBouncer's defaults are conservative (`max_client_conn` 100, `default_pool_size` 20), so size them
deliberately. `default_pool_size` applies per user/database pair, and if you run several
PgBouncer instances for availability, each has its own server pools: total server connections
are instances × user/database pairs × pool size.

**The anti-pattern that breaks every pool.** Holding a connection while doing something slow. If
each transaction also waits for a 200 ms call to a payment provider, hold time becomes 205 ms and
busy connections become \( 3000 \times 0.205 \approx 615 \). Never hold a database connection, or an
open transaction, across a network call to another service. Monitor **pool wait time**: it is the
saturation signal for this resource, and it climbs before anything else does.

### Autoscaling, briefly

Autoscaling adds and removes stateless instances to keep a metric near a target: CPU at 50–60%,
or requests per instance at a level your load tests showed is safe. Kubernetes'
[Horizontal Pod Autoscaler](https://kubernetes.io/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/)
and AWS's
[target tracking policies](https://docs.aws.amazon.com/autoscaling/ec2/userguide/as-scaling-target-tracking.html)
both work this way. What to remember:

- **It is slow compared with spikes.** Detecting the change (one to a few metric periods), booting
  an instance and warming it (caches, JIT, connection pools) takes minutes. Keep headroom for the
  first minutes of a spike, and use scheduled scaling for known peaks.
- **Scale on the right signal.** CPU is wrong for I/O-bound services; requests per instance or
  concurrency is often better. Scale workers on queue depth or age of the oldest message.
- **It moves the bottleneck downstream.** More app instances mean more database connections and
  more load on the shared tier, which does not autoscale the same way. A pooling proxy and a
  maximum instance count protect it.
- **Scale in slowly, scale out quickly**, to avoid oscillation.

Try these dynamics in the [autoscaling lab](../labs/autoscaling.md).

## Trade-offs

| Decision | Option A | Option B | Prefer A when | Prefer B when |
|---|---|---|---|---|
| Read scaling | Cache | Read replicas | Hot, repeated reads of the same objects | Diverse queries that cannot be cached by key; reporting |
| Session state | Sticky sessions | Externalized store or token | Temporary bridge for a legacy app | Always, for new systems |
| Write path | Synchronous | Queue + workers | User needs the result in the response | Side effects, slow partners, burst absorption |
| Database growth | Scale up + functional partitioning | Horizontal sharding | Write rate and size still fit the largest node | Writes, size or restore time exceed one node |
| Connection management | In-app pools only | Pooling proxy | Few instances, total connections well under the limit | Autoscaled fleets, serverless functions, many services |
| Regions | Single region, multi-zone | Multi-region | SLO and users fit one region | Regional-outage risk, global latency or residency demand it |

## Numbers to remember

| Quantity | Value |
|---|---|
| 1M DAU × 500 requests/day | ~5,000 RPS average, ~15,000 peak |
| Same-zone round trip | ~0.5 ms (cache and DB hops) |
| TCP + TLS 1.3 on a new connection | 2 round trips before the first request byte |
| Cache hit rate needed to cut DB reads 10x | 90% |
| Relational primary, planning range | 5K–20K writes/s |
| PostgreSQL default `max_connections` | typically 100 |
| Pool sizing start point | cores × 2 + effective spindles (≈ 32 for a 16-core, in-memory DB) |
| PgBouncer defaults | `max_client_conn` 100, `default_pool_size` 20, `pool_mode` session |
| Restore 15 TB at 500 MB/s | ~8 hours |
| Autoscaling reaction | minutes, not seconds |

## Failure modes and gotchas

Common mistakes on the journey:

- **Premature sharding.** Sharding a 50 GB database "to be ready" adds cross-shard queries,
  resharding and operational load for years, while a bigger instance would have lasted until the
  team understood its real access patterns and the right shard key.
- **Caching before measuring.** Adding a cache to hide an unindexed query or an N+1 loop. The
  query is still slow on every miss, and now you also have invalidation bugs. Fix the query, then
  cache what is still hot.
- **Microservices before product-market fit.** Network calls, distributed transactions and
  per-service on-call for a team of six. A modular monolith scales further than most products need.
- **Leaving state in the app tier.** Uploads on local disk, in-memory sessions, per-instance
  counters. Everything works until the second instance appears.
- **Autoscaling the app tier into the database.** Each new instance opens its pool; the database
  hits its connection limit or thrashes. Use a pooling proxy and cap the fleet.
- **Read replicas on read-your-writes paths.** Users save a change and immediately see the old
  value. Route those reads to the primary.
- **Caching personalized responses at the CDN.** One misconfigured cache key and users see each
  other's data. Treat CDN cache rules as security-sensitive configuration.
- **Queues without idempotency.** At-least-once delivery plus a non-idempotent handler means
  duplicate emails, double charges or double counts.
- **Single-zone "high availability".** Two instances and a replica in the same zone share one
  failure domain. Spread every tier across at least two zones before thinking about regions.
- **Multi-region before single-region is solid.** If deploys, backups and failover within one
  region are not rehearsed, a second region doubles the ways to fail.

## In the real world

- **Stack Overflow** published a detailed
  [2016 architecture](https://nickcraver.com/blog/2016/02/17/stack-overflow-the-architecture-2016-edition/):
  a top global site on a small, vertically scaled fleet with heavy caching, showing how far
  stages 3–5 can go. It left its own data center
  [for the cloud in 2025](https://stackoverflow.blog/2025/12/24/the-great-unracking-saying-goodbye-to-the-servers-at-our-physical-datacenter/).
- **Figma** scaled a single Postgres database vertically, then partitioned it by domain, then
  sharded horizontally
  ([how Figma's databases team lived to tell the scale](https://www.figma.com/blog/how-figmas-databases-team-lived-to-tell-the-scale/)).
- **Notion** sharded Postgres by workspace when its single database showed CPU spikes, stalling
  VACUUM and a looming transaction ID wraparound
  ([sharding Postgres at Notion](https://www.notion.com/blog/sharding-postgres-at-notion)).
- **Shopify** describes isolating merchants into independent
  [pods](https://shopify.engineering/a-pods-architecture-to-allow-shopify-to-scale), a step
  beyond sharding toward cell-based architecture.
- **PgBouncer** [documentation](https://www.pgbouncer.org/config.html) and the
  [HikariCP pool sizing guide](https://github.com/brettwooldridge/HikariCP/wiki/About-Pool-Sizing)
  are the standard references for connection pooling.

!!! tip "Principal's lens"
    - **Plan the next step, build the current one.** Know which metric will force the next stage
      and put an alert on it at ~60% of the limit. A step taken six months early with a calm
      migration beats one taken during an outage.
    - **Each stage changes the failure model, not just capacity.** Caches add staleness, queues
      add duplication, replicas add lag, shards add partial failure, regions add data loss on
      failover. Update the runbooks and the on-call training at each step.
    - **Protect the shared stateful tier.** Almost every scaling crisis ends at the database.
      Connection limits, statement timeouts, a pooling proxy and load shedding at the edge are
      cheaper than a database outage.
    - **Prefer reversible steps.** Scaling up, adding a cache, adding a replica and adding a CDN
      can all be undone. Sharding and multi-region are close to one-way doors; demand the data
      before walking through them.
    - **Cost is a scaling dimension.** Egress, cross-zone traffic, idle autoscaling headroom and
      replicas are often the line items that grow fastest. Track cost per request at each stage.

## Interview angle

"Scale this from zero to a million users" is a classic prompt, and it also appears as the last
ten minutes of most design interviews ("what breaks at 10x?"). Strong answers start simple, name
the **metric** that forces each change, give rough numbers, and state the new failure mode each
component introduces. Weak answers draw the final architecture first, or list components without
saying why or when.

Sample prompts:

1. Walk me through everything that happens when a user types a URL and presses Enter.
2. Our single Postgres primary is at 85% CPU. What do you do this week, this quarter, and this year?
3. Why might adding more app servers make an outage worse?
4. What is the difference between a forward proxy and a reverse proxy? Where does an API gateway fit?
5. When would you shard a database at 1M users, and when would you not?

## Check yourself

??? question "List the hops of a dynamic API request in order, and say which ones a reused connection removes."
    DNS resolution, TCP and TLS handshake to the CDN edge, request to the edge, edge to origin load
    balancer, load balancer to API server, API server to cache, and on a miss to the database, then
    back. A reused client connection removes the DNS lookup and the 2-RTT handshake; the edge's
    pre-warmed connection to the origin removes handshakes on the long-distance leg.

??? question "What is the difference between a forward and a reverse proxy, and which one is a CDN?"
    A forward proxy acts for clients: they are configured to use it, and servers see the proxy's
    address. A reverse proxy acts for servers: clients believe they are talking to the origin.
    A CDN edge, a load balancer and an API gateway are all reverse proxies. A corporate egress
    proxy is a forward proxy; a service mesh sidecar plays both roles.

??? question "At 10K users the app runs on one server at 20% CPU. Why add a load balancer and a second instance now?"
    For availability, not capacity. One instance means every deploy, crash or host failure is a
    full outage. Two stateless instances in different zones behind a load balancer allow rolling
    deploys and survive the loss of a host or zone.

??? question "You add a cache with a 90% hit rate and the database load drops 10x. What new risk have you created?"
    The cache is now load-bearing: if it restarts or is flushed, the database receives 10x its
    current load and may fall over. Mitigate with request coalescing, gradual warm-up, a replicated
    cache, and load shedding. Also new: staleness and invalidation bugs.

??? question "60 app instances each have a pool of 20 connections. The database has 16 cores. What is wrong and how do you fix it?"
    1,200 potential connections against a database that works best with roughly 32 active ones
    (cores × 2) and probably has a `max_connections` limit in the low hundreds. Fix: shrink per-instance
    pools to what Little's law says each needs, and put a transaction-mode pooling proxy (PgBouncer)
    between the fleet and the database so thousands of client connections share ~30–40 server
    connections.

??? question "At 1M users your primary handles 1,500 writes/s comfortably. Name two reasons you might still need to shard."
    Data size and operability: if a restore takes longer than your RTO (15 TB at 500 MB/s is about
    8 hours), the database is too big regardless of QPS; index builds, vacuum and migrations also
    become unmanageable. Or growth: you are already on the largest sensible instance and write
    volume is rising toward its limit. Try archiving and functional partitioning first.

??? question "Why do sticky sessions make autoscaling and deploys harder?"
    State lives in the instance, so removing an instance breaks its users' sessions unless you
    wait for them to end. Scale-in and deploys become slow or disruptive, load is uneven, and a
    crash logs users out. Externalized sessions let any instance serve any request, so instances
    can be drained in seconds.

## Further reading

- [System Design Fundamentals](core-concepts.md), [Latency Numbers](latency-numbers.md) and
  [Networking for Architects](networking.md) on this site.
- [RFC 9110: HTTP Semantics](https://www.rfc-editor.org/rfc/rfc9110), section 3.7 on intermediaries.
- [About Pool Sizing](https://github.com/brettwooldridge/HikariCP/wiki/About-Pool-Sizing), HikariCP wiki.
- [PgBouncer configuration](https://www.pgbouncer.org/config.html)
- [Amazon Builders' Library: Caching challenges and strategies](https://aws.amazon.com/builders-library/caching-challenges-and-strategies/)
- [Kubernetes Horizontal Pod Autoscaling](https://kubernetes.io/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/)
- [Stack Overflow: The Architecture, 2016 Edition](https://nickcraver.com/blog/2016/02/17/stack-overflow-the-architecture-2016-edition/)
