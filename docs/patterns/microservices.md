# Monoliths, Microservices & Domain-Driven Design

!!! abstract "In one minute"
    Service architecture is about where you draw boundaries and what crosses them. A monolith puts
    every module in one deployable and one database: cheap calls, easy transactions, but every team
    shares one release train. Microservices give each bounded context its own deployable and its own
    data, buying independent deploys, independent scaling and fault isolation, and paying for it with
    network calls, eventual consistency and a large platform bill. Domain-Driven Design tells you
    *where* the boundaries go; Conway's Law tells you they will follow your org chart whether you plan
    it or not. The default for most systems is a well-modularized monolith; extract services along
    bounded contexts when a measured pain (deploy contention, scaling mismatch, blast radius) justifies
    the cost.

## Why it matters

Decomposition is the most consequential and least reversible decision in a system's life. Get the
boundaries right and teams ship independently for years. Get them wrong and you build a *distributed
monolith*: all the coupling of a monolith, plus network failures, plus no transactions.

The industry swung hard toward microservices in the 2010s and has partly swung back. Segment
consolidated 140+ destination services into one, and a Prime Video team collapsed a distributed
monitoring pipeline into a single process and reported a 90% infrastructure cost cut (both covered
below). The lesson is not "microservices bad"; Uber, Amazon and Netflix run thousands of services
successfully. The lesson is that services are a tool for *organizational scaling* first and
technical scaling second, and the tool has a steep fixed cost.

In interviews, this topic is how you separate engineers who draw boxes from engineers who can
explain why a box exists, who owns it, and what happens when the arrow between two boxes fails.

## Core ideas

### The spectrum of architectures

There is no binary. Think of a spectrum from one deployable to thousands.

| Style | Deployables | Data | Typical team count | What you buy | What you pay |
|---|---|---|---|---|---|
| Monolith (big ball of mud) | 1 | 1 shared DB, any module touches any table | 1–3 | Speed at the start, simple ops, ACID everywhere | Coupling grows quadratically; deploys and tests slow down; one bug can take everything down |
| Modular monolith | 1 | 1 DB, but each module owns its tables; enforced module boundaries | 2–30 | Most of the boundary discipline of services, none of the network cost; easy refactoring | Still one release train and one blast radius; scaling is all-or-nothing |
| Service-oriented / "macroservices" | 5–30 | Each service owns its DB | 5–50 | Independent deploys for big domains; manageable ops | Coarse services can still become mini-monoliths |
| Microservices | 50–several thousand | Database per service | 20+ | Independent deploy, scale and failure per capability; team autonomy | Network latency and failures, distributed data, heavy platform investment, hard debugging |
| Functions (FaaS) | Hundreds+ of functions | Usually shared managed stores | Any | No servers, scale to zero, pay per use | Cold starts, per-invocation cost at high volume, orchestration sprawl |

The column that matters most is **data**. Splitting code without splitting data is cosmetic; you
still have one coupling point. Splitting data without splitting code is impossible to maintain.

A **modular monolith** deserves special attention because it is the most underrated option. You keep
one process but enforce boundaries in the build: module A may only call module B's public interface,
and may never read B's tables. Shopify runs one of the largest Rails codebases in this style and
built [Packwerk](https://github.com/Shopify/packwerk) to check dependencies between packages statically. Its
[2024 retrospective](https://shopify.engineering/a-packwerk-retrospective) is a useful warning: checks for
"public" and "private" code were removed in version 3 because teams polished APIs instead of untangling
the dependency graph. Fix the graph first. If you later need to extract a module into a service, the seams already exist.

### Domain-Driven Design essentials

DDD (Eric Evans, 2003) is a modelling discipline. You do not need all of it; you need four ideas.

**Ubiquitous language.** Within a boundary, engineers and domain experts use exactly the same words,
and those words appear in code. If the business says "a shipment is *dispatched*" and the code says
`order.status = 7`, you have a translation layer in everyone's head and bugs live there.

**Bounded context.** A boundary within which one model and one language are consistent. The key
insight: the *same word means different things in different contexts*, and that is fine. "Product"
in the catalog is a title, description and images. In inventory it is a SKU with a count per
warehouse. In shipping it is a weight and dimensions. Forcing one shared `Product` class across all
three produces a god-object that every team must coordinate on. Each context should own its own
model of "product", linked by an ID. Fowler's
[BoundedContext](https://martinfowler.com/bliki/BoundedContext.html) note is the clearest short
explanation.

**Aggregate.** A cluster of objects that must be consistent with each other *transactionally*, with
one root entity through which all changes go. An `Order` with its `OrderLines` is an aggregate: you
never update a line without the order's invariants ("total equals sum of lines", "no lines after
shipping") being checked. Rules of thumb:

- One transaction modifies one aggregate. Cross-aggregate consistency is eventual (via events).
- Reference other aggregates by ID, not by object pointer.
- Keep aggregates small. A `Customer` aggregate that contains every order ever placed will become a
  write hotspot and a lock-contention nightmare.

The aggregate is also your natural **partition key** later: if every transaction touches one
aggregate, you can shard by aggregate ID without distributed transactions (see
[partitioning](../building-blocks/partitioning.md)).

**Context mapping.** How bounded contexts relate. The relationships are as much about teams as code:

| Relationship | Meaning | Use when |
|---|---|---|
| Customer–supplier | Downstream (customer) has a say in upstream's roadmap | Both teams in the same org with aligned priorities |
| Conformist | Downstream accepts upstream's model as is | Upstream will not change for you (big vendor, platform team) |
| Anti-corruption layer (ACL) | Downstream translates upstream's model into its own | Integrating legacy systems or third parties whose model would pollute yours |
| Open host service + published language | Upstream exposes a stable, documented protocol for many consumers | One upstream, many downstreams (identity, payments) |
| Shared kernel | Two contexts share a small piece of model and co-own it | Rare; tight-knit teams, tiny shared core. Usually a smell at scale |
| Separate ways | No integration at all; duplicate if needed | Integration cost exceeds value |

The anti-corruption layer is the one you will use most. It is also the core mechanism of every
strangler-fig migration (below).

### Example: decomposing an e-commerce platform

Start from the business capabilities, not the database tables. A mid-size retailer might land on
these contexts:

| Bounded context | Owns (source of truth) | Its notion of "product" | Consistency need |
|---|---|---|---|
| Catalog | Titles, descriptions, media, categories | Marketing content | Eventual is fine |
| Pricing & promotions | Price lists, coupons, rules | A price at a time for a segment | Strong at checkout |
| Search | Inverted index (a *derived* view) | Searchable document | Eventual (seconds) |
| Cart | Active carts | Line item with quantity | Per-user strong |
| Ordering | Orders and their lifecycle | Snapshot of price and title at purchase time | Strong within an order |
| Payments | Payment intents, captures, refunds | Not relevant, just an amount | Strong, idempotent |
| Inventory | Stock per SKU per location, reservations | SKU with counts | Strong for reservations |
| Fulfillment & shipping | Shipments, carriers, tracking | Weight, dimensions, hazmat class | Eventual |
| Identity & customer | Accounts, addresses, auth | Not relevant | Strong |
| Notifications | Templates, delivery log | Not relevant | Eventual |

```mermaid
flowchart LR
    subgraph Sync["Synchronous path (user is waiting)"]
        GW["API gateway"] --> CART["Cart"]
        GW --> ORD["Ordering"]
        ORD -->|"reserve stock"| INV["Inventory"]
        ORD -->|"authorize"| PAY["Payments"]
        ORD -->|"quote"| PRICE["Pricing"]
    end
    subgraph Async["Asynchronous path (events)"]
        BUS["Event log<br/>(Kafka)"]
        FUL["Fulfillment"]
        NOTIF["Notifications"]
        SRCH["Search indexer"]
        CAT["Catalog"]
    end
    ORD -->|"OrderPlaced"| BUS
    CAT -->|"ProductUpdated"| BUS
    BUS --> FUL
    BUS --> NOTIF
    BUS --> SRCH
```

Notice three decisions:

1. **Ordering snapshots** the price and title into the order. It does not call Catalog to render an
   old order, because the catalog may have changed and the order must show what the customer
   actually bought. Data duplication across contexts is a feature.
2. **Only the checkout path is synchronous**, and only for things the user must know right now
   (stock reserved, card authorized). Everything that can happen after the "Thank you" page happens
   through events.
3. **Search is a derived view**, rebuilt from catalog events. If the search index is lost, you replay;
   you never treat it as a source of truth.

The decomposition heuristic: put a boundary where **the language changes**, where **the rate of
change differs** (pricing rules change daily; identity rarely), where **the consistency requirement
differs**, or where **the scaling profile differs** (search takes 100x the reads of ordering).

### Conway's Law and team topologies

Melvin Conway observed in 1967 that organizations design systems that mirror their communication
structures. It is not a suggestion; it is closer to gravity. If three teams build a compiler you get a
three-pass compiler. If your "Orders" service is co-owned by two teams in different time zones, its
internal architecture will split along that seam whether you like it or not. See Fowler's
[ConwaysLaw](https://martinfowler.com/bliki/ConwaysLaw.html).

The practical consequence is the **inverse Conway maneuver**: design the team structure you want the
architecture to have, and the architecture follows. The book *Team Topologies* (Skelton and Pais,
[teamtopologies.com](https://teamtopologies.com/)) gives a useful vocabulary:

- **Stream-aligned team**: owns a slice of business value end to end (for example, checkout). Most
  teams should be this type. Each owns one or a few bounded contexts.
- **Platform team**: provides self-service internal products (deploy pipeline, service template,
  observability) so stream-aligned teams do not each rebuild them.
- **Enabling team**: temporarily helps other teams adopt a capability (for example, a migration to
  gRPC), then moves on.
- **Complicated-subsystem team**: owns something that needs deep specialist skills (a pricing
  optimizer, a video codec).

Rule of thumb: **one service, one owning team; one team, a small number of services**. A team of 6–8
engineers can comfortably own 2–5 services. If you have 200 services and 20 engineers, each person is
on call for 10 services and none of them is understood deeply. That ratio is the single fastest
diagnostic of microservice overreach.

### Database per service and data ownership

The rule: **a service's data is private; other services get it only through the service's API or its
published events.** Three physical options, from weakest to strongest isolation:

| Option | Isolation | Cost | Risk |
|---|---|---|---|
| Private tables in a shared database server | Logical only, enforced by convention or grants | Lowest | Noisy neighbors; someone eventually adds a cross-schema join |
| Private schema or database on a shared cluster | Schema-level, enforced by credentials | Low | Shared failure domain and shared upgrade schedule |
| Dedicated database server or cluster per service | Physical | Highest; many small clusters to operate | Least; each service can pick its own engine |

Most organizations use the middle option for small services and dedicated clusters for the hot ones.

Once data is split, you lose joins and multi-table transactions across services. The replacements:

- **API composition**: a caller (or a BFF/gateway) calls several services and joins in memory. Fine for
  small result sets; terrible for "find all orders over $100 by customers in Texas".
- **Replicated read models**: a service subscribes to another's events and keeps a local,
  query-shaped copy. This is [CQRS](event-driven.md) at the service boundary.
- **Sagas**: replace a cross-service transaction with a sequence of local transactions plus
  compensating actions. See [distributed transactions](../distributed/distributed-transactions.md).

The hard part is not the mechanism; it is deciding **who is the source of truth for each fact**.
Write it down in a table: entity, owning service, who may read it, through what channel. If two
services both believe they own "customer address", you will have data drift within a month.

### Synchronous vs asynchronous communication

| Dimension | Sync request/response (REST, gRPC) | Async events (Kafka, SNS/SQS, Pub/Sub) |
|---|---|---|
| Coupling in time | Both must be up now | Producer and consumer independent |
| Latency | Low and predictable when healthy | Seconds of lag is normal |
| Failure propagation | Callee down means caller fails or degrades | Callee down means backlog grows, recovers later |
| Consistency | Read-your-writes possible | Eventual; consumers see state late |
| Who knows whom | Caller knows callee | Producer does not know consumers |
| Debugging | Single trace, easy | Trace across a broker; harder causality |
| Best for | Queries, user-facing decisions that need an answer now | State propagation, workflows, fan-out to many consumers |

**gRPC vs REST** internally: gRPC gives you a schema (protobuf), code generation, HTTP/2 multiplexing,
deadlines and streaming; payloads are typically several times smaller and cheaper to parse than JSON.
REST/JSON wins at the edge (browsers, third parties, debuggability with curl). A common split: REST
or GraphQL at the edge, gRPC between services. See [API design](../foundations/api-design.md).

The availability math is why you minimize sync chains. If a request synchronously touches 5 services,
each with 99.9% availability, and any failure fails the request:

$$
A = 0.999^5 \approx 0.995
$$

That is about 0.5% failure, or roughly 3.6 hours of downtime per 730-hour month, versus 43 minutes for
a single 99.9% service. Tail latency compounds too: if a page fans out to 100 backends in parallel and
waits for all, the probability that none of them hits its own p99 is \( 0.99^{100} \approx 0.37 \), so
63% of page loads see at least one p99-slow backend. This is the core argument of
[The Tail at Scale](https://research.google/pubs/the-tail-at-scale/).

## How it works under the hood

### The platform you must build first

Microservices are only cheaper than a monolith when a platform absorbs the per-service fixed cost.
Before your tenth service, you need these, or each team reinvents them badly:

- **Service template / golden path**: `create-service` produces a repo with build, Dockerfile,
  health checks, metrics, tracing, logging, config and a deploy pipeline already wired.
- **Deployment**: independent CI/CD per service, progressive delivery (canary, automated rollback).
  See [deployment](../operations/deployment.md).
- **Service discovery and traffic management**: a registry plus client-side load balancing or a
  service mesh (sidecar or sidecarless) for mTLS, retries and timeouts. See
  [gateway, discovery & mesh](../building-blocks/gateway-discovery.md).
- **Observability**: distributed tracing is non-negotiable. Without a trace ID propagated through
  every hop, a slow request across 12 services is undebuggable. See
  [observability](../operations/observability.md).
- **Contracts**: schemas in a registry (protobuf, Avro, OpenAPI), with CI checks for breaking changes,
  and consumer-driven contract tests (the consumer publishes "these are the fields I rely on"; the
  provider's build fails if it breaks them).
- **Versioning discipline**: never break a published contract in place. Use **expand and contract**:
  add the new field, deploy producers, migrate consumers, then remove the old field after telemetry
  shows zero readers. In protobuf, never reuse a field number. Bump a major version (`/v2`) only when
  a breaking change is unavoidable, and run both versions side by side.
- **Security**: service identity (mTLS, SPIFFE-style identities), authorization between services, and
  secrets management. See [security architecture](../operations/security.md).

A useful mental number: each production service carries a fixed operational tax: on-call coverage,
dashboards, alerts, dependency upgrades, security patches, capacity reviews. Even when automated, it
is rarely below a few engineer-days per service per quarter. Multiply by your service count before
you split further.

### Migrating with the strangler fig

You almost never get to design microservices from scratch; you migrate from a monolith. The
[strangler fig](https://martinfowler.com/bliki/StranglerFigApplication.html) pattern (named after a
vine that grows around a host tree until the tree is gone) replaces the monolith incrementally, one
capability at a time, with the system working at every step. The big-bang rewrite is the alternative,
and it has a long history of multi-year projects that never ship.

```mermaid
flowchart LR
    U["Clients"] --> P["Routing facade<br/>(proxy or gateway)"]
    P -->|"/orders/* (canary %)"| NS["New Orders service"]
    P -->|"everything else"| M["Monolith"]
    M --> MDB[("Monolith DB")]
    NS --> NDB[("Orders DB")]
    MDB -->|"CDC during migration"| NDB
    NS -->|"OrderPlaced events"| M
    NS -.->|"ACL translates<br/>legacy model"| M
```

Step by step:

1. **Put a facade in front.** Route all traffic through a proxy or gateway you control. Change
   nothing else. This is the single most important step: it makes every later step a routing change.
2. **Pick the first seam.** Choose a bounded context with high change rate (so extraction pays off)
   and few inbound dependencies (so extraction is tractable). Notifications and search are classic
   first candidates; payments and the core order model are classic last ones.
3. **Modularize inside the monolith first.** Move all code for the context behind an internal
   interface; remove direct table access from other modules. This is often 60% of the work, and it is
   valuable even if you stop here.
4. **Build the new service with an anti-corruption layer**, so the legacy model does not leak into the
   new one.
5. **Move data.** Backfill the new store, then keep it in sync using change data capture from the
   monolith's database (see [data pipelines](data-pipelines.md)). Avoid dual writes from application
   code (see the [outbox pattern](event-driven.md)).
6. **Shadow, then shift.** Send mirrored traffic to the new service and compare responses offline.
   Then route 1%, 10%, 50%, 100% of real traffic via the facade, with an instant rollback switch.
7. **Flip ownership.** The new service becomes the source of truth; reverse the sync direction if the
   monolith still needs the data, or have the monolith call the new API.
8. **Delete the old code.** Migrations that skip this step leave two half-alive implementations,
   which is worse than either.

Each extraction typically takes a team one to two quarters for a medium context. Plan the migration as
a sequence of independently valuable steps, and expect to stop partway: many organizations end with a
modular monolith core plus a handful of extracted services, and that is a fine outcome.

## The distributed monolith anti-pattern

A distributed monolith has service boundaries in the deployment diagram but not in reality. You
get network calls *and* lockstep coupling. Smells, roughly in order of how often you will see them:

- **Lockstep deploys.** Releasing feature X requires deploying services A, B and C in a specific order.
- **Shared database.** Two services read or write the same tables. A schema migration needs a
  cross-team meeting.
- **Chatty synchronous chains.** A single user request makes 30+ sequential RPCs; p99 latency is the
  sum of many p99s.
- **Shared domain library.** A `common-models` package with entity classes that every service imports;
  changing a field means redeploying everything (this was a key pain in Segment's story).
- **Entity services.** Services named after nouns (`CustomerService`, `ProductService`) that are thin
  CRUD wrappers over tables, so every business operation needs several of them.
- **No independent test.** You cannot test a service without starting ten others.
- **Correlated outages.** Any one service failing takes the product down, so the theoretical fault
  isolation never materializes.

The fix is rarely "more services". It is usually merging services that always change together,
moving to asynchronous propagation of state, and giving each service the data it needs to make
decisions locally.

## Trade-offs

| Concern | Monolith | Modular monolith | Microservices |
|---|---|---|---|
| Time to first feature | Fastest | Fast | Slow (platform first) |
| Deploy independence | None | None (one artifact) | Full |
| Cross-module call cost | ~nanoseconds (function call) | ~nanoseconds | ~0.5–5 ms per hop, plus serialization |
| Transactions | Local ACID | Local ACID | Sagas, eventual consistency |
| Scaling | Whole app scales together | Whole app scales together | Per service |
| Fault isolation | None; a memory leak kills everything | None at runtime | Per service, if designed for it |
| Tech heterogeneity | One stack | One stack | Per service (a mixed blessing) |
| Refactoring boundaries | Easy (IDE) | Easy | Hard (contracts, data migration) |
| Debugging | Stack trace | Stack trace | Distributed tracing required |
| Ops cost | Low | Low | High, mostly fixed per service |
| Org size it fits | Under ~30 engineers | Up to ~100+ engineers | 50+ engineers, many teams |

The team-size numbers are rough heuristics from practice, not laws. The real variable is how many
teams need to change the same artifact in the same week.

## Numbers to remember

- **Per-hop cost**: same-datacenter round trip ~0.5 ms; a real RPC with serialization, auth and a
  sidecar proxy is commonly 1–5 ms at p50 and much more at p99.
- **Availability of a sync chain**: \( A^n \). Five 99.9% services in series give ~99.5%; ten give
  ~99.0%.
- **Fan-out tail**: with N parallel calls each with a 1% chance of being slow, the chance that at
  least one is slow is \( 1 - 0.99^N \); N = 100 gives 63%.
- **Team size**: 6–8 engineers per stream-aligned team; a sustainable 24/7 on-call rotation needs
  roughly that many people, which is why a service per engineer is unsustainable.
- **Segment (2018)**: 140+ destination services, maintained by three full-time engineers mostly
  firefighting, consolidated into one service.
- **Uber (2020)**: around 2,200 critical microservices, organized into domains and layers to tame the
  complexity.

## When NOT to use microservices

- **You have one or two teams.** You will pay the platform cost without the organizational benefit.
  Fowler's [MonolithFirst](https://martinfowler.com/bliki/MonolithFirst.html) and
  [MicroservicePremium](https://martinfowler.com/bliki/MicroservicePremium.html) make the argument
  well.
- **The domain is not understood yet.** Boundaries drawn before you understand the domain will be
  wrong, and moving a boundary between services is ten times harder than moving it between modules.
- **Components exchange large volumes of data per request.** If two components pass megabytes per
  operation, the network and serialization cost dominates. This was exactly the Prime Video case.
- **You need strong consistency across most operations.** If nearly everything is one transaction,
  splitting means sagas everywhere.
- **You lack the platform.** No tracing, no automated deploys, no on-call culture: you will get a
  distributed monolith that is harder to run than what you had.

## Failure modes and gotchas

- **Cascading failure through sync dependencies.** One slow service exhausts callers' threads, which
  exhausts their callers. Mitigate with timeouts, bulkheads and circuit breakers
  ([resilience](resilience.md)).
- **Version skew.** At any moment, multiple versions of each service run during rollouts. Every
  contract change must be backward and forward compatible for at least one release window.
- **Data drift.** Replicated read models silently diverge after a missed event or a bug. Build
  reconciliation jobs that compare source and copy and alert on differences.
- **Retry storms across hops.** Each layer retrying independently multiplies load on the failing
  service (see the amplification math in [resilience](resilience.md)).
- **The "god gateway".** Business logic accumulates in the API gateway or BFF because it is the one
  place that sees everything. Keep gateways thin: routing, auth, rate limiting, aggregation.
- **Ownership decay.** Teams reorganize, services do not. Orphaned services with no owner are where
  incidents come from. Track ownership in a service catalog and review it every reorg.

## In the real world

- **Segment** moved from a monolith to 140+ per-destination microservices and back to a single
  service with a monorepo and recorded test traffic. Shared-library drift, per-destination queues and
  test flakiness drove the reversal; they accepted weaker fault isolation in exchange
  ([Goodbye Microservices, 2018](https://www.twilio.com/en-us/blog/developers/best-practices/goodbye-microservices)).
- **Amazon Prime Video** reported in March 2023 that its audio/video quality monitoring tool,
  originally built from AWS Step Functions and Lambda components exchanging frames through S3, cost
  too much at scale; moving the components into a single ECS-hosted process cut infrastructure cost by
  over 90%. Note the nuance: this was one tool, not Prime Video's whole architecture, and the
  original post has since been hard to reach; see
  [InfoQ's coverage](https://www.infoq.com/news/2023/05/prime-ec2-ecs-saves-costs/).
- **Shopify** deliberately kept a modular monolith for its core and invested in componentization
  tooling rather than a service split
  ([Deconstructing the Monolith](https://shopify.engineering/deconstructing-monolith-designing-software-maximizes-developer-productivity)).
  See also [Shopify](../real-world/shopify.md).
- **Uber** grew to thousands of microservices and introduced Domain-Oriented Microservice Architecture
  (DOMA): services grouped into domains behind gateways, domains grouped into layers with dependency
  rules ([Introducing DOMA](https://www.uber.com/blog/microservice-architecture/)). See
  [Uber](../real-world/uber.md).
- **Netflix** is the canonical microservices success, backed by heavy platform investment (service
  discovery, client-side resilience libraries, chaos testing). See [Netflix](../real-world/netflix.md).

!!! tip "Principal's lens"
    The question is never "monolith or microservices"; it is "which seams are worth paying network
    cost for, and in what order". A principal engineer asks: what is the deploy-contention cost today
    in engineer-hours per week, what is the per-service operational tax, and where does the curve
    cross? They also design for reversibility: modularize inside the monolith first so a boundary can
    move cheaply, extract only when the module has proven stable, and keep a written data-ownership
    table so that the org chart, the service catalog and the architecture diagram tell the same story.
    Finally, they remember that every reorg is an architecture change: if two teams merge, consider
    merging their services; if a team splits, expect its service to split along the same line.

## Interview angle

Decomposition comes up in almost every large design question ("design Uber", "design an e-commerce
site") and explicitly in "how would you break up this monolith?" questions.

Strong answers:

- Start from business capabilities and data ownership, not technical layers.
- Justify every service boundary with a reason (different scaling, change rate, consistency, team).
- Say which calls are synchronous and which are events, and why.
- Address cross-service consistency explicitly (saga, outbox, idempotency).
- Mention the platform prerequisites and a migration path, not just the end state.
- Volunteer when you would *not* split.

Sample questions:

1. Your company has a 2-million-line monolith and 120 engineers. Deploys happen weekly and often roll
   back. How do you approach this?
2. Design the service boundaries for a food-delivery marketplace. Which calls are synchronous?
3. Two services both need the customer's shipping address. Who owns it and how does the other get it?
4. How do you change a field's type in an event consumed by 15 services?
5. Your microservices have 300 services and 40 engineers. What do you do?

## Check yourself

??? question "Why is 'one table, one service' (entity services) a poor decomposition strategy?"
    Business operations span several entities, so every operation becomes a chain of synchronous calls
    to thin CRUD services: high latency, low availability (\( A^n \)), and no service owns a
    business invariant. Boundaries should follow bounded contexts and aggregates, where a service
    owns a capability and enforces its rules locally.

??? question "What is the difference between a bounded context and an aggregate?"
    A bounded context is a large-grained linguistic and model boundary, often one service or a small
    set of services owned by a team. An aggregate is a small-grained consistency boundary inside a
    context: the set of objects that must change together in one transaction. A context contains many
    aggregates; transactions should not span aggregates, and certainly not contexts.

??? question "A 5-service synchronous chain, each at 99.95% availability. What is the chain's availability, and what are two ways to improve it?"
    \( 0.9995^5 \approx 0.9975 \), about 99.75%, or roughly 1.8 hours of failure per month. Improve
    it by removing services from the synchronous path (move non-essential steps to async events), by
    caching or replicating data locally so you do not need the call, or by graceful degradation so a
    failed non-critical dependency does not fail the request.

??? question "During a strangler-fig migration, why put the routing facade in first, before writing any new service?"
    Because it turns every later step into a reversible routing change. With the facade in place you
    can shadow traffic, canary 1% to the new service and roll back instantly. Without it, cutover
    requires client changes and becomes a risky big-bang event.

??? question "Name four smells of a distributed monolith."
    Lockstep deploys across services; shared database tables; a shared domain-model library everyone
    must upgrade together; long synchronous call chains where any failure fails the request; inability
    to test a service in isolation; services that always change together in the same PRs.

??? question "When is a shared kernel acceptable?"
    When the shared piece is tiny, genuinely stable (for example, money and currency value types), and
    co-owned by teams that communicate closely. Even then it should contain value types and protocols,
    not entities with business rules, because those change and force coordinated releases.

## Further reading

- Martin Fowler and James Lewis, [Microservices](https://martinfowler.com/articles/microservices.html)
  — the 2014 article that defined the term's common meaning.
- Martin Fowler, [MonolithFirst](https://martinfowler.com/bliki/MonolithFirst.html) and
  [StranglerFigApplication](https://martinfowler.com/bliki/StranglerFigApplication.html).
- Eric Evans, [DDD Reference](https://www.domainlanguage.com/ddd/reference/) — free summary of the
  patterns from the original book.
- [microservices.io pattern catalog](https://microservices.io/patterns/microservices.html) — Chris
  Richardson's catalog, including
  [database per service](https://microservices.io/patterns/data/database-per-service.html) and
  [saga](https://microservices.io/patterns/data/saga.html).
- [Team Topologies](https://teamtopologies.com/) — team types and interaction modes.
- Segment, [Goodbye Microservices](https://www.twilio.com/en-us/blog/developers/best-practices/goodbye-microservices).
- Uber, [Introducing Domain-Oriented Microservice Architecture](https://www.uber.com/blog/microservice-architecture/).
