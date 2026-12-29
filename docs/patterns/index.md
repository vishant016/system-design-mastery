# Architecture Patterns

!!! abstract "In one minute"
    A pattern is a reusable bundle of trade-offs: a known shape that buys you one property (independent
    deploys, fault isolation, read scalability, regional survival) by paying in another (operational
    load, consistency, latency, money). This section covers the five pattern families that show up in
    nearly every large system: how you split a system into services, how services talk through events,
    how they survive each other's failures, how they survive the loss of a whole region, and how data
    flows from transactional systems into analytics. Two further pages cover how SaaS platforms isolate
    many customers on shared infrastructure, and when serverless and edge compute beat long-running
    services. Learn each one as "what problem it solves, what it costs, and the signal that tells you
    it is time."

## Why this section matters

[Building blocks](../building-blocks/index.md) are nouns: a cache, a queue, a database. Patterns are
the sentences you build from them. A senior engineer knows what a circuit breaker is; a principal
engineer knows that adding one to a service with a 60 ms p99 and a 2-second client timeout changes
nothing, and that the real fix is a retry budget two layers up.

Patterns are also where the most expensive mistakes are made. A wrong cache eviction policy costs you
a few points of hit rate. A premature split into forty microservices, an event-sourced core domain
nobody can debug, or an active-active multi-region setup bolted onto a database that cannot merge
conflicts costs you years. Every page in this section therefore spends as much time on *when not to*
as on *how to*.

## How to pick a pattern

Treat every pattern as an answer to a specific pain. If you cannot name the pain, you do not need the
pattern yet. Three questions settle most debates:

1. **What is actually hurting?** Name the symptom with a number: "deploys of the checkout code wait
   3 days on 6 other teams", "one tenant's batch import takes the API to 40% errors", "the analytics
   query scans 9 TB and runs for 2 hours". Patterns without a measured symptom are fashion.
2. **What does the pattern cost, and who pays?** Microservices shift cost from coordination between
   people to coordination between processes. Multi-region shifts cost from downtime to dollars and
   consistency. Event sourcing shifts cost from writes to every future schema change. Make the bill
   explicit.
3. **Is it reversible?** Adding a bulkhead is a one-week change you can undo. Moving to event sourcing
   or splitting a database is close to a one-way door. Spend your analysis budget on the one-way doors.

## Symptom to pattern

Use this table as a starting point, not a prescription. Each row links to the page that explains
the mechanism and the cost.

| Symptom you can measure | Likely root cause | Pattern to evaluate | Read |
|---|---|---|---|
| Teams queue behind each other to deploy; one change needs 5 approvals | Coupled codebase, unclear ownership | Modular monolith first, then service extraction along bounded contexts | [Microservices & DDD](microservices.md) |
| Every service change requires coordinated deploys of 3 others | Distributed monolith: shared DB or chatty sync calls | Database-per-service, async events, contract tests | [Microservices & DDD](microservices.md) |
| Adding a new consumer of "order placed" means editing the order service | Producer knows about every consumer | Event notification over a log, pub/sub | [Event-Driven](event-driven.md) |
| Read queries need joins the write model cannot serve fast | One model serving two very different access patterns | CQRS with projected read models | [Event-Driven](event-driven.md) |
| "Payment charged but order not saved" bugs | Dual write to DB and broker | Transactional outbox or CDC | [Event-Driven](event-driven.md) |
| A slow dependency takes your whole service down | Unbounded waits, shared thread pools | Timeouts, bulkheads, circuit breakers | [Resilience](resilience.md) |
| Outages get worse after the dependency recovers | Retry storms, cold caches, synchronized clients | Retry budgets, jittered backoff, load shedding | [Resilience](resilience.md) |
| Latency explodes under load long before CPU hits 100% | Queueing, no admission control | Adaptive concurrency limits, LIFO under overload | [Resilience](resilience.md) |
| A single region outage takes you down for hours | No regional redundancy | Active-passive with tested failover, then active-active | [Multi-Region & Cells](multi-region-cells.md) |
| One bad deploy or noisy tenant hurts every customer | One big shared fleet | Cell-based architecture, shuffle sharding | [Multi-Region & Cells](multi-region-cells.md) |
| Analytics queries slow down the production database | OLTP and OLAP on the same store | CDC into a lake/warehouse | [Data Pipelines](data-pipelines.md) |
| Dashboards are hours stale; the business wants minutes | Batch-only pipeline | Stream processing with event-time windows | [Data Pipelines](data-pipelines.md) |
| One customer's data showed up in another customer's account | Tenant isolation enforced only in application code | Tenant context from auth, row-level security, tenant-scoped keys | [Multi-Tenancy](multi-tenancy.md) |
| One large customer degrades every other customer | Pooled resources without per-tenant limits | Per-tenant quotas, fair scheduling, dedicated cells for whales | [Multi-Tenancy](multi-tenancy.md) |
| Paying for servers that sit idle most of the day | Always-on capacity for spiky or low traffic | Serverless functions with queues, scale to zero | [Serverless & Edge](serverless-edge.md) |
| Global users wait on cross-ocean round trips for simple logic | All request handling in one region | Edge functions for stateless request shaping | [Serverless & Edge](serverless-edge.md) |

## Suggested reading order

Read the pages in nav order. [Microservices & DDD](microservices.md) sets up the vocabulary (bounded
context, data ownership) that every other page assumes. [Event-Driven](event-driven.md) explains how
those services cooperate without tight coupling. [Resilience](resilience.md) is the single most
interview-relevant page here: almost every case study ends with "what happens when X is slow?".
[Multi-Region & Cells](multi-region-cells.md) scales the resilience ideas from a process to a
datacenter. [Data Pipelines](data-pipelines.md) closes the loop on what happens to all those events
afterwards. [Multi-Tenancy](multi-tenancy.md) applies isolation and cells to SaaS customers, and
[Serverless & Edge](serverless-edge.md) covers the compute model at both ends of the spectrum, from
scale-to-zero functions to code running in CDN locations.

Before this section, make sure you are comfortable with
[replication](../building-blocks/replication.md), [messaging](../building-blocks/messaging.md) and
[distributed transactions](../distributed/distributed-transactions.md); the patterns lean on them
constantly.

<div class="grid cards" markdown>

-   :material-puzzle-outline:{ .lg .middle } **Monoliths, Microservices & DDD**

    ---

    Monolith vs modular monolith vs microservices, bounded contexts, Conway's Law, data ownership,
    the distributed monolith, strangler fig migrations.

    [:octicons-arrow-right-24: Read](microservices.md)

-   :material-transit-connection-variant:{ .lg .middle } **Event-Driven, CQRS & Event Sourcing**

    ---

    Events vs commands, choreography vs orchestration, CQRS read models, event stores, schema
    evolution, the outbox pattern, idempotent consumers.

    [:octicons-arrow-right-24: Read](event-driven.md)

-   :material-shield-check-outline:{ .lg .middle } **Resilience Patterns**

    ---

    Timeouts from percentiles, jittered backoff, retry budgets, circuit breakers, bulkheads, load
    shedding, adaptive concurrency, hedging, static stability.

    [:octicons-arrow-right-24: Read](resilience.md)

-   :material-earth:{ .lg .middle } **Multi-Region & Cell-Based Architecture**

    ---

    Active-passive vs active-active, RPO/RTO, cross-region replication, traffic steering, cells,
    shuffle sharding, control vs data plane, DR game days.

    [:octicons-arrow-right-24: Read](multi-region-cells.md)

-   :material-pipe:{ .lg .middle } **Data Pipelines (Batch & Streaming)**

    ---

    OLTP vs OLAP, Spark and Airflow, Flink and Kafka Streams, watermarks, exactly-once, CDC,
    lakehouse table formats, Parquet, backfills.

    [:octicons-arrow-right-24: Read](data-pipelines.md)

-   :material-domain:{ .lg .middle } **Multi-Tenancy (SaaS Architecture)**

    ---

    Silo, pool and bridge models, tenant isolation per layer, row-level security, noisy neighbors,
    whale tenants, tenant moves, deletion and per-tenant keys.

    [:octicons-arrow-right-24: Read](multi-tenancy.md)

-   :material-cloud-outline:{ .lg .middle } **Serverless & Edge Computing**

    ---

    Functions as a service, cold starts, concurrency limits, cost break-even versus containers,
    durable workflows, edge isolates and data consistency at the edge.

    [:octicons-arrow-right-24: Read](serverless-edge.md)

</div>

!!! tip "Principal's lens"
    Patterns compose, and their costs compound. Microservices plus event sourcing plus active-active
    multi-region is three sets of consistency problems multiplied together. The strongest architects
    pick the *minimum* set of patterns that solves the measured problem, write down which signal would
    justify the next one, and leave the rest on the shelf.
