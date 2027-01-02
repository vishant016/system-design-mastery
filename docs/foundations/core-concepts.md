# System Design Fundamentals

!!! abstract "In one minute"
    System design is the practice of choosing components, their responsibilities, the data they own
    and how they talk to each other, so that a product does what users need (**functional
    requirements**) within measurable limits on latency, availability, durability, cost and
    security (**non-functional requirements**). This page defines the vocabulary every later page
    assumes: HLD vs LLD, availability vs reliability vs scalability vs durability, latency vs
    throughput, vertical vs horizontal scaling, stateless vs stateful services, monolith vs
    microservices, how to find the bottleneck, and the four capacity numbers you estimate first.
    Each concept comes with how it is measured, a worked example, and the judgment a senior
    architect applies to it.

## Why it matters

Most design mistakes are not exotic. They come from fuzzy words. "It must be highly available"
with no number attached leads one engineer to build active-active across three regions and another
to run a single virtual machine. "It must scale" hides whether the hard part is reads, writes,
storage or connections. "Make it fast" without a percentile lets a team optimize the average while
1% of users wait five seconds.

Precise vocabulary turns those words into **decisions you can check**. Once "available" means
"99.95% of valid requests succeed over 30 days, measured at the load balancer", you can compute the
error budget (about 21.6 minutes a month), decide whether a single database primary with a
60-second failover fits inside it, and know when you have broken the promise. Every other page on
this site uses these definitions; read this one first if you are starting out, and skim it as a
checklist if you are not.

## Core ideas

### What system design is

A design is a set of **decisions with reasons**: what the components are, what each one owns, how
data flows between them, where state lives, and what happens when each part is slow or down. The
output is not a diagram. The diagram is a summary; the real output is the reasoning that lets
someone else predict how the system behaves at 10x load, during a zone outage, or when a
requirement changes.

Three properties separate a design from a drawing:

1. **It is driven by requirements and numbers.** Every box exists because a requirement or an
   estimate demanded it.
2. **It names its trade-offs.** Choosing asynchronous replication buys write latency and costs
   possible data loss on failover. A design that lists only benefits is incomplete.
3. **It describes evolution.** It says what v1 is, what breaks first as load grows, and what
   the migration to v2 looks like. See [the design framework](../start/framework.md) for the
   step-by-step process.

### High-level design vs low-level design

Design happens at two altitudes. They answer different questions, are read by different people,
and cost different amounts to change later.

| | High-level design (HLD) | Low-level design (LLD) |
|---|---|---|
| Question it answers | *What* are the parts and how do they interact? | *How* is each part built inside? |
| Typical artifacts | Architecture diagram, data flows, store choices, capacity estimate, SLOs, failure analysis, alternatives considered | Module and class structure, API schemas, database DDL, state machines, algorithms, error codes, sequence diagrams for one component |
| Main consumers | Architects, product and engineering leads, SRE, security and privacy reviewers, neighboring teams | The engineers implementing it, code reviewers, QA |
| Cost to change later | High: moving a boundary or a datastore means a migration | Lower: usually a refactor inside one service |
| Failure if skipped | Right code for the wrong system (wrong store, wrong boundaries) | Right system, buggy or unmaintainable code |

The [C4 model](https://c4model.com/) gives useful names for the zoom levels: *context* and
*container* diagrams are high-level; *component* and *code* views are low-level.

**One feature, both levels.** Suppose a document editor needs "share a document with a link".

**HLD** for this feature decides:

- A `sharing` capability owns link tokens and their permissions. Permission checks happen on every
  document open, so the resolve path is read-heavy and latency-critical.
- Links live in the existing relational database (low write rate, needs transactions with
  document ownership), with a cache in front of the resolve path.
- Non-functional targets: resolving a link adds under 20 ms at p99; **a revoked link stops
  working within 60 seconds** everywhere; links are unguessable.
- Revocation drives the cache design: cache entries get a TTL of at most 60 seconds, plus an
  explicit invalidation event on revoke.
- Every create, resolve and revoke emits an audit event to a queue for the security team.

```mermaid
flowchart LR
    U["Browser"] --> GW["API gateway<br/>auth, rate limits"]
    GW --> SH["Sharing service"]
    SH -->|"resolve, TTL 60 s"| C["Cache"]
    SH --> DB["Relational DB<br/>share_links table"]
    SH -->|"audit events"| Q["Queue"]
    Q --> AU["Audit consumer"]
    SH -->|"revoke: invalidate"| C
```

**LLD** for the same feature specifies:

```sql
CREATE TABLE share_links (
  token       CHAR(22)    PRIMARY KEY,   -- 128 random bits, base64url encoded
  doc_id      BIGINT      NOT NULL REFERENCES documents(id),
  role        TEXT        NOT NULL CHECK (role IN ('viewer', 'commenter', 'editor')),
  created_by  BIGINT      NOT NULL,
  expires_at  TIMESTAMPTZ,
  revoked_at  TIMESTAMPTZ
);
CREATE INDEX share_links_active_by_doc ON share_links (doc_id) WHERE revoked_at IS NULL;
```

```text
POST /v1/documents/{doc_id}/share-links      Idempotency-Key: <uuid>
  body:     { "role": "viewer", "expires_at": "2027-01-31T00:00:00Z" }
  201:      { "token": "...", "url": "https://.../s/<token>", "role": "viewer" }
  403:      caller cannot share this document

GET /s/{token}   -> 302 to the document | 404 unknown | 410 expired or revoked

interface ShareLinkService
  create(docId, role, expiresAt?, actor, idempotencyKey) -> ShareLink
  resolve(token, viewer?) -> GRANTED(role) | EXPIRED | REVOKED | NOT_FOUND
  revoke(token, actor)    -> void   // writes revoked_at, then publishes invalidation
```

The HLD decided *that* revocation must take effect within 60 seconds. The LLD decides *how*: a
`revoked_at` column, the order "commit the revoke, then publish the invalidation", and a 410
response. A reviewer can check the LLD against the HLD's numbers. That traceability is the point of
writing both.

### Functional vs non-functional requirements

- **Functional requirements** describe behavior: what the system does. "A user can create a share
  link with a role." "A recipient opening the link sees the document." They are usually stated
  as user stories or API operations.
- **Non-functional requirements (NFRs)** describe qualities: how well, how fast, how reliably,
  at what cost, under what constraints. Latency, availability, durability, consistency,
  throughput, security, compliance, cost, operability.

**Functional requirements decide what you build. NFRs decide the architecture.** A URL shortener
and a payment ledger both "store a record and read it back"; their designs differ because one
tolerates losing a record and the other must never lose one.

**How to elicit them.** For functional requirements, walk the main user journeys and ask who the
actors are, what each does, and what is explicitly out of scope (write **non-goals** down; they
prevent scope creep). For NFRs, users rarely volunteer numbers, so ask questions that force them:

| Ask | Reveals |
|---|---|
| How many users, how active, what is the peak moment? | Throughput and peak factor |
| What does a user notice if this takes 1 s instead of 100 ms? | Latency target and which operations are latency-critical |
| What happens to the business if this is down for an hour? A minute? | Availability target and error budget |
| Can we ever lose an acknowledged write? What does it cost if we do? | Durability, RPO, replication mode |
| Must every reader see the latest write immediately? | Consistency model |
| Where may data be stored? Who may see it? | Residency, compliance, access control |
| What can we spend per user or per month? | Cost ceiling, which often rules out gold-plated options |

**Turning NFRs into numbers.** An NFR is only useful when it is measurable. The pattern is a
**service level indicator** (what you measure, where), an **objective** (the target), and a
**window**. See [Availability, SLIs, SLOs & SLAs](availability-slos.md) and Google's chapter on
[service level objectives](https://sre.google/sre-book/service-level-objectives/).

| Vague statement | Measurable version |
|---|---|
| "It should be fast" | p99 latency of `GET /feed` under 300 ms, measured at the load balancer, over 28 days |
| "Highly available" | 99.95% of valid requests succeed over a rolling 30 days (budget ≈ 21.6 min/month) |
| "Never lose a payment" | RPO = 0 for ledger writes: acknowledged only after synchronous replication to a second zone |
| "It must scale" | Serves 3x today's peak (15K RPS) within the latency SLO by adding instances only, with no redesign |
| "Recover quickly" | RTO 15 minutes for a full zone loss, rehearsed quarterly |
| "Secure" | All data encrypted in transit and at rest; access to PII logged and reviewed; no shared credentials |

The 21.6 minutes is just arithmetic: 30 days × 1,440 min/day = 43,200 minutes, and 0.05% of
that is 21.6. Doing this arithmetic out loud is what turns "three and a half nines" from a slogan into an
engineering constraint.

### Availability, reliability, scalability and durability

These four words are often used interchangeably. They are not the same, and conflating them leads
to building the wrong safeguards.

- **Availability** is the fraction of time, or of requests, for which the system responds
  successfully when asked. Measured as successful requests ÷ valid requests (request-based) or up
  minutes ÷ total minutes (time-based). Expressed in "nines".
- **Reliability** is the probability that the system performs its intended function *correctly*
  over a period. It includes correctness: a service that returns wrong balances with 100% uptime
  is available but not reliable. Measured as mean time between failures (MTBF), failure rate,
  rate of incorrect results, or change failure rate. The AWS
  [Reliability Pillar](https://docs.aws.amazon.com/wellarchitected/latest/framework/reliability.html)
  frames it as performing the intended function correctly and consistently when expected.
- **Scalability** is the ability to handle more load by adding resources, at a cost that grows
  roughly in proportion. It is a *slope*, not a point: you measure it as throughput (at an
  acceptable latency) against resources added. A system that doubles throughput when you double
  machines scales linearly; one that gains 20% does not scale, however fast it is today.
- **Durability** is the probability that data, once acknowledged, still exists and is intact
  after a period of time. Measured as expected annual loss, often in nines per object per year.

| | Availability | Reliability | Scalability | Durability |
|---|---|---|---|---|
| Question | Can I use it **now**? | Does it do the **right thing**, consistently? | Can it handle **more** by adding resources? | Will my data **still exist** later? |
| Unit | % of requests or time | MTBF, failure or error rate | Throughput per resource added; cost per unit of load | Probability of loss per object per year |
| Typical target | 99.9%–99.99% | Depends on domain; zero incorrect results for money | Near-linear over the planned growth range | 99.999999999% ("eleven nines") for object storage |
| Mechanism | Redundancy, health checks, failover, load shedding | Testing, validation, idempotency, safe deploys, invariants | Statelessness, partitioning, caching, async work | Replication or erasure coding across failure domains, checksums, backups |
| Failure looks like | Errors or timeouts; retry later succeeds | Wrong answer, duplicate charge, silent corruption | Latency climbs and throughput flattens as load rises | Data is gone; retrying never helps |

**Eleven nines of durability vs four nines of availability.** These numbers are not on the same
scale. Amazon S3 states it is designed for
[99.999999999% durability](https://aws.amazon.com/s3/storage-classes/), while its storage classes
are designed for 99.5%–99.99% availability. Eleven nines means an expected annual loss of \( 10^{-11} \) per
object: store 10 million objects and you expect to lose one roughly every 10,000 years. Four nines
of availability means about 52.6 minutes of unavailability per year. During a regional outage your
objects are unavailable but not lost; durability is untouched. The reverse also happens: a cache
that acknowledges writes before persisting them can be 100% available and still lose data in a
restart.

Two pieces of availability arithmetic show up in every design:

- **Serial dependencies multiply.** A request that needs an API tier (99.99%), a database (99.95%),
  a cache it cannot work without (99.9%) and an auth service (99.95%) has an upper bound of
  \( 0.9999 \times 0.9995 \times 0.999 \times 0.9995 \approx 0.9979 \), or about 99.79%, worse
  than any single component.
- **Independent redundancy adds nines.** Two independent replicas at 99% each give
  \( 1 - 0.01^2 = 99.99\% \). The word *independent* is doing the work: two replicas in one rack
  sharing a power supply are one failure domain.

**Senior judgment.** Decide which property is the binding one for each piece of data. A product
catalog needs availability and scalability; a ledger needs durability and reliability first and
will trade some availability for them. Durability targets are model outputs, not measurements: the
real threats are correlated failures (a bad deploy, an operator `DELETE`) that replication copies
faithfully, which is why backups that a single bad command cannot reach still matter.

### Latency vs throughput

- **Latency** is the time one request takes, from the caller's point of view: service time plus
  time spent waiting in queues plus network time.
- **Throughput** is how many requests complete per unit of time (RPS, QPS, MB/s).
- **Bandwidth** is the *capacity* of a link; throughput is what you actually achieve on it.

They are linked by **Little's law** (see [Concurrency & Queueing Theory](concurrency-queueing.md)):

$$
L = \lambda W
$$

the average number of requests in the system \( L \) equals the arrival rate \( \lambda \) times
the average time each spends inside \( W \). A service at 2,000 RPS with 50 ms average latency has
\( 2000 \times 0.05 = 100 \) requests in flight. If each needs a thread, you need about 100 threads;
if latency doubles because a dependency slowed down, you need 200 at the same traffic.

Latency and throughput trade against each other. **Batching** raises throughput (one disk flush for
100 writes) and raises per-request latency (each write waits for the batch). **Running hotter**
raises throughput per machine but queueing delay grows non-linearly as utilization approaches 100%,
which is why fleets are sized for 50–70% utilization at peak. Try the
[queueing lab](../labs/queueing.md) to see the curve bend.

**Percentiles, not means.** Latency distributions are skewed, and the mean describes no real user.
Take 100 requests: 98 take 20 ms and 2 take 2,000 ms.

- Mean: \( (98 \times 20 + 2 \times 2000) / 100 = 59.6 \) ms. Nobody experienced 59.6 ms.
- p50 (median): 20 ms. p99: 2,000 ms. Those two numbers tell the true story.

Tails matter more as systems fan out. If a page calls 100 backends in parallel and each has a 1%
chance of being slow, the page is slow with probability \( 1 - 0.99^{100} \approx 63\% \). That is
the core argument of Dean and Barroso's
[The Tail at Scale](https://research.google/pubs/the-tail-at-scale/); the
[tail latency lab](../labs/tail-latency.md) lets you reproduce it. Two practical rules follow:
set SLOs on percentiles (p99, sometimes p99.9), and never average percentiles across hosts.
Aggregate histograms instead.

### Vertical vs horizontal scaling

- **Vertical scaling (scale up):** move to a bigger machine. More cores, more RAM, faster disks.
- **Horizontal scaling (scale out):** add more machines and spread the work across them.

| | Vertical | Horizontal |
|---|---|---|
| Code changes | None | Work must be divisible: stateless instances, partitioned data |
| Ceiling | The largest instance you can buy (commonly ~200 vCPUs and a few TB of RAM; AWS's [largest in 2024](https://aws.amazon.com/about-aws/whats-new/2024/12/amazon-ec2-high-memory-u7inh-instance) had 1,920 vCPUs and 32 TiB) | Very high, limited by coordination and shared dependencies |
| Cost curve | Rises steeply near the top end | Roughly linear, plus coordination overhead |
| Failure domain | One big machine: a single failure takes everything | Losing one of N nodes loses 1/N of capacity |
| Time to apply | Minutes to hours (resize, restart, failover) | Seconds to minutes once automated |
| Best fit | Stateful components that are hard to split: the primary database | Stateless tiers: web and API servers, workers |

**Worked example.** A Postgres primary on 8 vCPUs runs at 80% CPU at peak, and peak traffic grows
10% a month. Moving to 32 vCPUs is a one-hour maintenance with failover, zero code change, and buys
roughly 3–4x headroom, about a year at that growth rate. Sharding the same database would take a
team months and permanently add cross-shard query and resharding costs. Scale up first.

The API tier in front of it is the opposite: making it stateless and running 6 small instances
across 3 zones costs little, removes a single point of failure, and lets you add capacity in
minutes. Scale out early.

**Senior judgment.** Scale stateless tiers out early, because it is cheap and buys redundancy.
Scale stateful tiers up for as long as the economics and the failure domain allow, because
splitting state is the most expensive change in this field. Stack Overflow's published
[2016 architecture](https://nickcraver.com/blog/2016/02/17/stack-overflow-the-architecture-2016-edition/)
is a well-known example of a very large site served by a deliberately small, vertically scaled
fleet. (It ran on its own hardware until 2025, then
[moved to the cloud](https://stackoverflow.blog/2025/12/24/the-great-unracking-saying-goodbye-to-the-servers-at-our-physical-datacenter/).) Figma ran on a single Postgres instance on the largest hardware available before
partitioning ([Figma engineering](https://www.figma.com/blog/how-figmas-databases-team-lived-to-tell-the-scale/)).

### Stateless vs stateful services

A service is **stateless** when any instance can handle any request, because nothing an instance
remembers between requests is needed to serve the next one. A service is **stateful** when
requests must reach a specific instance because it holds data the others do not: a database
primary, a WebSocket gateway holding a user's connection, a game server holding a match.

"Stateless" describes the *instance*, not the system. The state still exists; you have moved it
somewhere. The
[Twelve-Factor App](https://12factor.net/processes) states the rule: processes share nothing, and
anything that must persist lives in a backing service. Where you move it is a real design choice:

| Where session or user state lives | Pros | Cons | Good for |
|---|---|---|---|
| Database | Durable, consistent, already exists | Adds a DB round trip per request; DB load | Carts, drafts, anything users would be upset to lose |
| Distributed cache (Redis, Memcached) | Sub-millisecond reads, shared by all instances | Volatile unless persisted; another dependency to keep up | Login sessions, rate-limit counters, short-lived state |
| Sticky sessions (state in instance memory) | Fastest, no extra dependency | Lost on crash or deploy, uneven load, slow draining | Legacy apps during migration; performance hints only |
| Client-held signed token (cookie, JWT) | No server lookup at all; scales trivially | Size limits, cannot revoke before expiry without a denylist, must never hold secrets | Identity claims with short expiry |

**Senior judgment.** Choose by durability need, latency and revocation. A login session can live in
Redis with a 30-day TTL; if Redis loses it, users log in again, which is annoying but survivable. A
shopping cart that disappears costs revenue, so it belongs in the database. Tokens are attractive
until security asks how to log out a stolen device right now; short token lifetimes plus a
server-side refresh check answer that. Truly stateful services are designed around routing each
request to the owner (consistent hashing, a directory of which node owns which key), not around
load balancer stickiness. See [Load Balancing](../building-blocks/load-balancing.md).

### Monolith vs microservices

```mermaid
flowchart LR
    M["Monolith<br/>one deployable,<br/>no internal boundaries"] --> MM["Modular monolith<br/>one deployable,<br/>enforced module boundaries"]
    MM --> MS["Microservices<br/>many deployables,<br/>network boundaries,<br/>data per service"]
```

- **Monolith:** one codebase, one deployable, usually one database. Function calls between parts.
- **Modular monolith:** still one deployable, but code is split into modules with explicit public
  interfaces, and tooling flags or rejects calls that cross boundaries the wrong way. Shopify has
  written about running one of the largest Rails codebases this way
  ([Shopify engineering](https://shopify.engineering/deconstructing-monolith-designing-software-maximizes-developer-productivity)).
- **Microservices:** independently deployable services that own their data and talk over the
  network.

| | Monolith / modular monolith | Microservices |
|---|---|---|
| Call cost | Nanoseconds, in-process, cannot partially fail | Milliseconds over the network; can time out, retry, duplicate |
| Transactions | Local ACID transactions across modules | Sagas, outbox, eventual consistency |
| Deploys | One pipeline; teams coordinate releases | Teams ship independently |
| Scaling | Whole app scales together (often fine) | Each service scales and is sized independently |
| Fault isolation | A memory leak in one module can take down all | Failures can be contained, if timeouts and bulkheads are done right |
| Operational overhead | Low | High: service discovery, tracing, per-service on-call, platform team |

**When to split.** Extract a service when one of these is true and measurable: teams are blocked on
each other's release schedule; a component has a very different resource profile (a GPU-hungry
image pipeline next to a CRUD API); a component needs stronger isolation (payment card data scope,
a noisy batch job); or the domain boundary is stable and the interface rarely changes. "For
scalability" alone is a weak reason, because a stateless monolith scales horizontally just fine.

**Worked example.** A 30-engineer e-commerce company runs a modular monolith with `catalog`,
`cart`, `orders`, `payments` and `search` modules. Two extractions are justified: `payments`,
because isolating it shrinks the scope of card-data compliance and its change cadence is slow and
heavily reviewed; and `search`, because it needs memory-heavy index nodes that would otherwise
inflate every app instance. The rest stays in the monolith. Going the other way also happens:
Amazon Prime Video published how consolidating a distributed monitoring pipeline into a single
process [cut that service's infrastructure cost by about 90%](https://web.archive.org/web/20230323220106/https://www.primevideotech.com/video-streaming/scaling-up-the-prime-video-audio-video-monitoring-service-and-reducing-costs-by-90).
Martin Fowler's [MonolithFirst](https://martinfowler.com/bliki/MonolithFirst.html) argues the
general case. The full treatment is in
[Monoliths, Microservices & Domain-Driven Design](../patterns/microservices.md).

### Finding bottlenecks

A bottleneck is the resource that saturates first as load grows. Everything behind it is idle
capacity you paid for. Two complementary methods find it:

- **USE** ([Brendan Gregg](https://www.brendangregg.com/usemethod.html)), for every *resource*
  (CPU, memory, disk, NIC, connection pool, thread pool, queue): **Utilization**, **Saturation**
  (work waiting), **Errors**.
- **RED** ([Tom Wilkie](https://grafana.com/blog/2018/08/02/the-red-method-how-to-instrument-your-services/)),
  for every *service*: **Rate**, **Errors**, **Duration**.

RED tells you users are hurting; USE tells you which resource is responsible. Saturation is the
most useful of the six: a pool with requests waiting for a connection is a bottleneck even when the
database CPU looks fine. See [Observability](../operations/observability.md).

**The "which resource saturates first" exercise.** Before load testing, compute the ceiling of each
resource from per-request costs. The smallest ceiling is your bottleneck.

Assumptions for one API instance: 8 cores; each request uses 4 ms of CPU, runs 2 queries holding a
DB connection 1.5 ms each, and returns 30 KB; connection pool of 20; 10 Gbps NIC. The shared
Postgres primary has 16 cores and each query costs about 1 ms of database CPU. Plan at 70% target
utilization.

| Resource | Ceiling at 100% | At 70% target |
|---|---|---|
| Instance CPU | \( 8 / 0.004 = 2{,}000 \) RPS | **1,400 RPS per instance** |
| Instance connection pool | \( 20 / (2 \times 0.0015) \approx 6{,}700 \) RPS | ~4,700 RPS |
| Instance NIC | \( 1.25 \text{ GB/s} / 30 \text{ KB} \approx 41{,}000 \) RPS | ~29,000 RPS |
| Shared database CPU | \( 16 / (2 \times 0.001) = 8{,}000 \) RPS total | **5,600 RPS total** |
| Database connections | 10 instances × 20 = 200 connections | Exceeds Postgres's default `max_connections` of 100 |

Per instance, CPU saturates first, so you add instances. But the database caps the *fleet* at
about 5,600 RPS: beyond \( 5600 / 1400 = 4 \) instances, adding app servers buys nothing. Meanwhile
every instance you add brings 20 more database connections, so the connection limit is the next
wall. The general lesson: **as you scale the stateless
tier, the shared stateful component becomes the bottleneck.** That is why caching, read replicas
and connection poolers appear in the [scaling journey](scaling-journey.md) in that order.

**Senior judgment.** The bottleneck moves every time you fix one, so re-run the exercise after each
change. Distrust utilization alone: a single-threaded component (one Redis shard, one hot
partition, one lock) can be saturated while an 8-core host shows 12% CPU. Look for the
queue.

### Capacity estimation: the four numbers

Every design starts by estimating four quantities. The method and constants are in
[Back-of-the-Envelope Estimation](estimation.md); here is one example that computes all four.

**Assumptions.** A Q&A community: 10M daily active users (DAU). Each views 30 pages a day. 5% of
users post one answer a day, about 2 KB of text and metadata. A page response is about 50 KB
(images come from a CDN separately). Each user has 3 sessions a day averaging 10 minutes. Peak is
3x average. Keep data 5 years, 3 replicas, and 50% extra for indexes.

**1. QPS.**

- Reads: \( 10^7 \times 30 = 3 \times 10^8 \) per day, \( / 10^5 \) s ≈ **3,000 RPS average,
  ~9,000 RPS peak**.
- Writes: \( 10^7 \times 0.05 = 5 \times 10^5 \) per day ≈ **5 writes/s average, ~15 peak**.
- Read:write ≈ 600:1. This is a read-path problem.

**2. Storage.**

- \( 5 \times 10^5 \times 2 \text{ KB} = 1 \) GB/day ≈ 365 GB/year.
- × 3 replicas × 1.5 for indexes ≈ **1.6 TB/year**, about **8 TB over 5 years**.

**3. Bandwidth.**

- Egress: \( 3{,}000 \times 50 \text{ KB} = 150 \) MB/s ≈ **1.2 Gbps average, ~3.6 Gbps peak**.
- Ingress: \( 5 \times 2 \text{ KB} = 10 \) KB/s. Negligible.

**4. Concurrent users.** Little's law again: concurrency = arrival rate × time in system.

- Sessions: \( 10^7 \times 3 = 3 \times 10^7 \) per day ≈ 300 sessions starting per second.
- Concurrent: \( 300 \times 600 \text{ s} = \) **180,000 average, ~540,000 at peak**.

**So what?**

- One relational primary handles 15 writes/s and 8 TB comfortably. **No sharding.**
- 9,000 peak RPS of reads should mostly come from a cache and the CDN; the database should see a
  small fraction.
- App tier: at a conservative 1,000 RPS per instance and 60% target utilization,
  \( 9000 / 600 = 15 \) instances, plus spares across 3 zones: about 18.
- 540,000 concurrent users matter only if they hold connections (WebSockets for live
  notifications). If they do, that is the number that sizes the gateway fleet, not QPS.

## How it works under the hood

### Why "scalable" and "fast" are different properties

A single-threaded in-memory server can answer in 50 µs and still not scale: it uses one core and
cannot be split. A sharded database can take 5 ms per query and scale nearly linearly to hundreds
of nodes. Throughput under load is governed by contention (work that must be serialized) and
coherency (work spent keeping nodes in agreement). Amdahl's law bounds the speedup by the serial
fraction; the Universal Scalability Law adds a coherency term that makes throughput eventually
*fall* as you add nodes. Both are covered in
[Concurrency & Queueing Theory](concurrency-queueing.md). The practical reading: every lock,
global counter, single leader and cross-shard transaction is a term in that equation, and designs
that scale are designs that keep those terms small.

### Why NFRs pick the architecture

Requirements interact, and the strictest one dominates. "Strongly consistent reads" plus "p99
under 50 ms for users on three continents" cannot both be met for writes made on another
continent: a cross-continent round trip alone is 70–150 ms (see
[latency numbers](latency-numbers.md)). Something must give: relax consistency for some reads,
pin each user's data to a home region, or accept higher latency. The PACELC framing in
[CAP & PACELC](../distributed/cap-pacelc.md) is the formal version. Surfacing these conflicts early
is the most valuable thing a design review does.

## Trade-offs

| Decision | Option A | Option B | Prefer A when | Prefer B when |
|---|---|---|---|---|
| Scaling | Vertical | Horizontal | Stateful tier with headroom left on bigger hardware | Stateless tier; or the biggest box is no longer enough |
| Service state | Stateless instances | Stateful instances | Request/response APIs (default) | Connection-holding or in-memory-state systems, with owner routing |
| Session storage | Shared store or DB | Signed client token | You need instant revocation and server control | Very high scale, short-lived claims, revocation by expiry is acceptable |
| Architecture | Modular monolith | Microservices | One or a few teams; boundaries still moving | Many teams blocked on each other; stable domains; differing resource or isolation needs |
| Latency target | Mean | Percentile (p99, p99.9) | Never for user-facing SLOs | Always for user-facing SLOs |
| Throughput lever | Batching | Per-request processing | Offline or background work, write-heavy pipelines | Interactive paths where each request is waited on |

## Numbers to remember

| Quantity | Value |
|---|---|
| 99.9% availability | ≈ 43 min/month, 8.8 h/year of allowed failure |
| 99.95% | ≈ 21.6 min/month |
| 99.99% | ≈ 4.3 min/month, 52.6 min/year |
| Eleven nines durability | 10 million objects → about 1 lost per 10,000 years (expected) |
| Little's law | in-flight = rate × time; 2,000 RPS × 50 ms = 100 in flight |
| Fan-out tail | 100 parallel calls at 1% slow each → 63% of pages slow |
| Target utilization | 50–70% at peak for latency-sensitive tiers |
| Stateless app instance | ~1K–10K RPS (see [latency numbers](latency-numbers.md)) |
| Postgres default `max_connections` | 100 ([docs](https://www.postgresql.org/docs/current/runtime-config-connection.html)) |
| 1M requests/day | ≈ 12 RPS average (≈ 10 with the estimation shortcut 1 day ≈ 10⁵ s) |

## Failure modes and gotchas

- **NFRs without numbers.** "Scalable" and "highly available" in a design doc with no figures
  means nobody can tell whether the design meets them. Every NFR needs an SLI, target and window.
- **Confusing availability with durability.** Multi-zone failover keeps you serving; it does not
  protect against a bad migration that deletes rows in every replica. Backups and point-in-time
  recovery do.
- **Optimizing the mean.** A cache that improves average latency by 30% while p99 doubles (cold
  misses, stampedes) made the product worse.
- **Serial dependency chains.** Ten services in a call chain at 99.9% each cap the request at about
  99%. Count the hops in the critical path.
- **"Stateless" services with hidden state.** Local file uploads, in-memory rate-limit counters
  and per-instance caches with long TTLs all break when the load balancer moves a user.
- **Splitting the monolith into a distributed monolith.** Services that must deploy together and
  share a database have all the costs of microservices and none of the benefits.
- **Fixing a bottleneck you did not measure.** Adding app servers when the database is saturated
  adds connections and makes it worse.

## In the real world

- Google's SRE book chapter on
  [service level objectives](https://sre.google/sre-book/service-level-objectives/) and the
  workbook's [Implementing SLOs](https://sre.google/workbook/implementing-slos/) show how NFRs
  become SLIs and error budgets in practice.
- Amazon S3 publishes separate durability and availability targets per
  [storage class](https://aws.amazon.com/s3/storage-classes/), a clean example of the two
  properties being designed independently.
- Stack Overflow's
  [architecture write-up](https://nickcraver.com/blog/2016/02/17/stack-overflow-the-architecture-2016-edition/)
  shows how far vertical scaling and careful caching can go.
- Shopify's [modular monolith](https://shopify.engineering/deconstructing-monolith-designing-software-maximizes-developer-productivity)
  and Prime Video's
  [move back to a single process](https://web.archive.org/web/20230323220106/https://www.primevideotech.com/video-streaming/scaling-up-the-prime-video-audio-video-monitoring-service-and-reducing-costs-by-90)
  are two well-documented counterweights to "microservices by default".
- Brendan Gregg's [USE method](https://www.brendangregg.com/usemethod.html) includes per-resource
  checklists for Linux, the most practical bottleneck-hunting reference available.

!!! tip "Principal's lens"
    - **The requirement you did not write down is the one that breaks the design.** Spend the time
      on NFRs: they decide the architecture, and they are cheapest to change on paper.
    - **Name the binding constraint for each data type.** Money, identities and user content need
      durability first; feeds and recommendations need availability and freshness is negotiable.
      One system usually contains both, and treating them the same over-builds one and
      under-protects the other.
    - **Reversibility is a design property.** Scaling up, adding a cache, adding a replica are
      reversible. Sharding, splitting services, and choosing a datastore are not. Spend your review
      time in proportion to how hard a decision is to undo.
    - **Every component you add is a dependency you must run.** The design with fewer moving parts
      that meets the numbers wins. Complexity is a cost paid every on-call shift.
    - **Make numbers social.** A capacity estimate with stated assumptions invites product, finance
      and SRE to correct you. That conversation is worth more than the arithmetic.

## Interview angle

Interviewers use these concepts in the first ten minutes to see whether you think in numbers and
trade-offs. Strong candidates separate functional from non-functional requirements without being
asked, put numbers on the NFRs, say which property matters most for the problem, and use the
estimate to justify the first architecture decision. They say "p99", not "fast", and "the database
saturates first because…", not "we add more servers".

Sample prompts:

1. What is the difference between availability and durability? Give a system that has one without the other.
2. Your service's average latency is 40 ms but users complain it is slow. What do you look at?
3. When would you choose a modular monolith over microservices for a new product?
4. Your API tier autoscaled from 10 to 40 instances during a spike and the error rate went *up*. Why?
5. Turn "the checkout must be reliable and fast" into requirements you could test.

## Check yourself

??? question "What does HLD produce that LLD does not, and who reads each?"
    HLD produces the component boundaries, data flows, datastore choices, capacity estimate, SLOs
    and failure analysis, read by architects, leads, SRE, security and neighboring teams. LLD
    produces the module structure, API schemas, DDL, state machines and error handling for one
    component, read by the implementers and code reviewers. HLD decisions are expensive to change
    later; LLD decisions are usually refactors.

??? question "Turn 'the API should be highly available' into a measurable requirement and compute its monthly budget."
    For example: 99.95% of valid requests to the public API succeed (non-5xx, within 1 s) over a
    rolling 30-day window, measured at the load balancer. Budget: 0.0005 × 43,200 minutes ≈ 21.6
    minutes of full outage, or the equivalent fraction of failed requests, per month.

??? question "Give an example of a system that is available but not durable, and one that is durable but unavailable."
    Available but not durable: an in-memory cache or queue that acknowledges writes before
    persisting them; it serves every request but loses data on restart. Durable but unavailable:
    object storage during a regional network outage; every object is safely stored, but no one
    can read it until connectivity returns.

??? question "100 requests: 98 at 20 ms and 2 at 2,000 ms. Give the mean, p50 and p99, and say which you would put in an SLO."
    Mean 59.6 ms, p50 20 ms, p99 2,000 ms. Put a percentile (p99, possibly p50 as well) in the SLO.
    The mean describes no real request and hides the 2% who waited two seconds.

??? question "A service handles 4,000 RPS and its latency rises from 25 ms to 100 ms because a dependency slowed down. How many requests are in flight before and after?"
    Little's law: \( 4000 \times 0.025 = 100 \) before and \( 4000 \times 0.1 = 400 \) after. The
    same traffic now needs four times the threads, connections and memory, which is how a slow
    dependency exhausts a service even when traffic is flat.

??? question "Why scale a stateless tier horizontally early but a database vertically for as long as possible?"
    Stateless instances are interchangeable, so adding them is cheap, fast and also buys
    redundancy. Splitting a database's state (sharding) is the most expensive and least reversible
    change in system design: it adds cross-shard queries, transactions and resharding work
    forever. A bigger machine buys the same headroom with no code change until it runs out.

??? question "Adding app servers did not increase throughput. What is the likely reason and how do you confirm it?"
    A shared downstream resource saturated first, usually the database (CPU, I/O, locks or
    connection limit). Confirm with USE on that resource: high utilization, and especially
    saturation such as connection-pool wait time, lock waits or a growing run queue. More app
    servers add more connections and can make it worse.

??? question "Estimate QPS, storage and egress: 2M DAU, 50 reads each a day at 20 KB, 1% post 1 KB daily, keep 3 years with 3 replicas."
    Reads: \( 2 \times 10^6 \times 50 = 10^8 \)/day ≈ 1,000 RPS average, ~3,000 peak. Writes:
    \( 2 \times 10^4 \)/day ≈ 0.2/s. Storage: 20 MB/day ≈ 7.3 GB/year × 3 years × 3 replicas ≈
    66 GB. Egress: 1,000 × 20 KB = 20 MB/s ≈ 160 Mbps average. Tiny: one database, a cache, a
    handful of app servers.

## Further reading

- [The design framework](../start/framework.md) and [Back-of-the-Envelope Estimation](estimation.md) on this site.
- [Google SRE book: Service Level Objectives](https://sre.google/sre-book/service-level-objectives/)
- [The Tail at Scale](https://research.google/pubs/the-tail-at-scale/), Dean and Barroso.
- [The USE Method](https://www.brendangregg.com/usemethod.html), Brendan Gregg.
- [The RED Method](https://grafana.com/blog/2018/08/02/the-red-method-how-to-instrument-your-services/), Tom Wilkie.
- [The Twelve-Factor App: Processes](https://12factor.net/processes)
- [MonolithFirst](https://martinfowler.com/bliki/MonolithFirst.html), Martin Fowler.
- [The C4 model](https://c4model.com/) for naming levels of architecture diagrams.
