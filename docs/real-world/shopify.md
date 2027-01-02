# Shopify

!!! abstract "Why read this"
    Shopify runs millions of online stores on what is, at its core, one very large Ruby on Rails
    application. Two architectural decisions are worth studying. First, Shopify **did not** break the
    monolith into microservices. It built a **modular monolith** and enforced component boundaries with
    tools. Second, it scaled the data tier into **pods**: isolated slices of shops, each with its own
    datastores, so one database failure cannot take down the whole platform. Add a yearly forcing function,
    Black Friday / Cyber Monday (BFCM), and you get one of the clearest public examples of capacity
    planning, load testing and resiliency engineering at scale. Read it for the counter-argument to
    "microservices by default" and for a concrete model of multi-tenant isolation.

## Context: the problem they faced

Shopify is a multi-tenant commerce platform: each merchant's shop is a tenant, and almost all requests
concern exactly one shop. That fact drives everything below.

- **One huge Rails codebase.** By 2019 Shopify described its core application as one of the largest Ruby
  on Rails codebases in existence, worked on for over a decade by more than a thousand developers
  ([Westeinde, 2019](https://shopify.engineering/deconstructing-monolith-designing-software-maximizes-developer-productivity)).
  In 2020 it had over 2.8 million lines of Ruby and 500,000 commits ([Müller, 2020](https://shopify.engineering/shopify-monolith)).
- **A database that stopped scaling vertically.** By 2015 Shopify could no longer buy a bigger database
  server and had to shard ([Denis, 2018](https://shopify.engineering/a-pods-architecture-to-allow-shopify-to-scale)).
- **Extreme, predictable peaks.** BFCM is the busiest weekend of the year. In 2024 Shopify peaked at
  284 million requests per minute at the edge and 80 million per minute on app servers
  ([Petroski and Frail, 2025](https://shopify.engineering/bfcm-readiness-2025)). The edge peak was 489 million
  per minute in 2025 ([Shopify, 2025](https://www.shopify.com/news/bfcm-data-2025)) and 13.1 million per
  *second*, about 786 million per minute, in 2026, when MySQL peaked at 71.2 million queries per second
  ([Shopify Engineering, 2026](https://shopify.engineering/bfcm-war-room)). Flash sales from large
  merchants add sudden spikes on top of that.

## Key ideas and architecture

### Pods: shard by tenant, isolate everything stateful

Sharding the databases fixed throughput but hurt resilience. Code that iterated over every shard meant
that if any one shard was down, the feature was down for everyone, and the risk grew with each new shard.
In 2016 Shopify reorganized its runtime around **pods** ([Denis, 2018](https://shopify.engineering/a-pods-architecture-to-allow-shopify-to-scale)):

- A **pod** is a set of shops on a **fully isolated set of datastores**. (The name has nothing to do with
  Kubernetes pods.)
- **Stateless tiers are shared.** App servers, job workers and load balancers serve all pods, but any one
  unit of work (a web request or a background job) talks to **exactly one pod**. No action may reach
  across pods.
- **Sorting Hat** is routing logic in the load balancers. It matches each request to its pod using a rule
  list, adds a header, and forwards it. App servers read the header and connect to that pod's datastores.
- **Each pod has a pair of data centers**: one active, one recovery. **Pod Mover** shifts a pod to its
  recovery site in about a minute without dropping requests or jobs. Shopify moves pods daily, and
  evacuating a data center means moving its active pods one at a time.

```mermaid
flowchart TB
    U["Buyers and merchants"] --> LB["Load balancers<br/>Sorting Hat: shop to pod"]
    LB -->|"request + pod header"| APP["Shared app servers<br/>and job workers"]
    subgraph DC1["Data center A (active)"]
        P1["Pod 1 datastores<br/>shops in pod 1"]
        P2["Pod 2 datastores<br/>shops in pod 2"]
    end
    subgraph DC2["Data center B (recovery)"]
        P1R["Pod 1 recovery copy"]
        P2R["Pod 2 recovery copy"]
    end
    APP -->|"one pod per request"| P1
    APP -->|"one pod per request"| P2
    P1 -.->|"replication"| P1R
    P2 -.->|"replication"| P2R
    PM["Pod Mover<br/>~1 min per pod"] -.-> P1R
```

*Simplified, based on public posts. The post does not list which datastore technologies a pod contains.*

Why this works: the **tenant is the natural grain** of the workload. Because a shop's data never needs to
be joined with another shop's data on the request path, you can cut the system along shop boundaries and
get both horizontal scale (add pods) and fault isolation (a pod failure affects only its shops). This is
the same idea AWS calls a cell (see [Amazon Builders' Library](amazon.md) and
[Multi-Region and Cell-Based Architecture](../patterns/multi-region-cells.md)).

### The modular monolith

Shopify explicitly considered and rejected a microservices rewrite
([Westeinde, 2019](https://shopify.engineering/deconstructing-monolith-designing-software-maximizes-developer-productivity)).
The costs it listed are the standard ones: many test and deployment pipelines, data not available where
it is needed, network latency and failure on every cross-service call, and painful coordinated refactors
across services. Instead, it kept **one deployable application** and focused on **boundaries inside it**:

1. **Survey developers** to find the real pain points before choosing a solution.
2. **Reorganize by business domain** (orders, shipping, inventory, billing, taxes) instead of by Rails
   layer (models, views, controllers). The team catalogued about 6,000 Ruby classes in a spreadsheet,
   assigned each to a component, and moved the files with one large automated change.
3. **Give each component a public API and exclusive ownership of its data.**
4. **Measure violations.** The first tool, **Wedge**, used Ruby tracepoints during CI to build a call graph
   and score each component on cross-boundary calls.

The payoff they cite: the isolation work made it possible to replace the legacy tax engine with a new tax
calculation system, which they say would otherwise have been nearly impossible.

```mermaid
flowchart LR
    subgraph MONO["One Rails app, one deploy"]
        ORD["Orders component<br/>public API + own tables"]
        SHIP["Shipping component"]
        TAX["Taxes component"]
        BILL["Billing component"]
        PE["Platform essentials<br/>base layer"]
    end
    ORD -->|"public API only"| TAX
    ORD -->|"public API only"| SHIP
    BILL --> PE
    ORD --> PE
    SHIP --> PE
    PW["Packwerk in CI<br/>blocks new dependency violations"] -.-> MONO
```

*Simplified, based on public posts. Component names are illustrative domains named in the posts.*

**Packwerk.** By 2020, Wedge had been replaced by **Packwerk**, a static analysis tool that checks constant
references against a declared, acyclic dependency graph between packages
([Müller, 2020](https://shopify.engineering/shopify-monolith)). Wedge took over an hour and produced noisy
data. Packwerk runs on the whole codebase in a few minutes and blocks pull requests that add new violations.
Existing violations are recorded in "todo" files so that only new ones fail the build. At the time, the
monolith had 37 components, and Packwerk was in use on about a third of them. Shopify open-sourced Packwerk
in September 2020 ([McGibbon and Salzberg, 2024](https://shopify.engineering/a-packwerk-retrospective)).

Shopify did split some things out, for specific reasons: storefront rendering and credit card vaulting are
separate services ([Müller, 2020](https://shopify.engineering/shopify-monolith)). The rule is "split only
with a good reason," because separate services add a lot of complexity.

### BFCM readiness: capacity, chaos and scale tests

Shopify's 2025 write-up describes a nine-month program that starts in March
([Petroski and Frail, 2025](https://shopify.engineering/bfcm-readiness-2025)):

- **Capacity planning** from historical data and merchant growth, with estimates sent to cloud providers.
- **Game Days**: chaos engineering exercises that simulate production failures at BFCM scale on critical
  journeys (checkout, payments, order creation, fulfillment), including network faults, latency and
  cache-busting.
- **Five scale tests** on production infrastructure, using Shopify's load generator **Genghis**, which runs
  scripted shopper journeys (browse, add to cart, check out) from three GCP regions and layers flash-sale
  bursts on top of baseline load. **Toxiproxy** injects network failures during the tests. By the fourth
  test they reached 146 million requests per minute and over 80,000 checkouts per minute. The final test
  targeted the p99 forecast of 200 million requests per minute.

What the tests found is the most useful part: core operations threw errors and checkout queues backed up in
early tests. The fourth test hit limits that triggered an **unplanned failover**. Modeling authenticated
buyers exposed **rate-limit paths that anonymous browsing never touches**. In analytics, ETL pipelines
needed more Kafka partitions, and connection timeouts had to be tuned to prevent pool exhaustion. None of
these would show up in a component-level test.

```mermaid
flowchart LR
    CAP["Capacity plan<br/>March"] --> GD["Game Days<br/>fault injection"]
    GD --> ST["Scale tests 1-5<br/>Genghis + Toxiproxy"]
    ST --> FIX["Fix bottlenecks<br/>limits, pools, partitions"]
    FIX --> ST
    ST --> BF["BFCM weekend"]
```

*Simplified, based on public posts.*

### Resiliency engineering

Shopify's resiliency toolkit dates back to preparation for the 2014 holiday season
([Eskildsen, 2015](https://shopify.engineering/building-and-testing-resilient-ruby-on-rails-applications)):

- **Resiliency matrix.** Rows are dependencies (session store, a MySQL shard, a payment gateway), columns
  are product areas, and each cell records what that area does when that dependency is degraded or
  unavailable. Example: if the session store is down, only sign-in should break, and customers can still
  check out as guests.
- **Toxiproxy** is a TCP proxy, controlled by an API, that injects latency and outages so these assumptions
  can be written as automated tests and run locally.
- **Semian** adds **circuit breakers** (fail fast after repeated errors) and **bulkheads** (cap how many
  workers can use one resource at once, using SysV semaphores across processes). The post's example: only
  five workers may query a given MySQL shard at a time, and the sixth fails instantly instead of joining a
  pile-up on a slow shard. The [Semian repository](https://github.com/Shopify/semian) says it has run in
  production since October 2014.

Later, Shopify showed that a **misconfigured circuit breaker can be as bad as none**
([Polan, 2020](https://shopify.engineering/circuit-breaker-misconfigured)). With 42 Redis instances, a
0.25 s service timeout, an error threshold of 3, an error timeout of 2 s and a 0.25 s half-open timeout,
their model showed the configuration would need 263% extra worker utilization during an outage. Changing
the half-open timeout to 50 ms (99% of Redis requests finish within 50 ms) and the error timeout to 30 s
cut that to about 4%, at the cost of slower recovery. The lesson: breaker parameters must be modeled, not
guessed.

## What was clever

- **Choosing the tenant as the unit of isolation.** Pods make "which shop" the routing key, so isolation,
  scaling, data-center failover and data residency all use the same operation: moving a pod.
- **Keeping stateless tiers shared.** Only the datastores are partitioned. App servers and workers stay one
  big pool, so capacity is not fragmented across hundreds of pods.
- **Boundaries without a network.** The modular monolith delivers most of the organizational benefits of
  microservices (ownership, encapsulation, independent change) while keeping in-process calls,
  transactions and a single deploy.
- **Ratchet-style enforcement.** Packwerk's todo files freeze existing debt and block new debt. A large
  codebase can improve gradually without a big-bang cleanup.
- **Testing the whole system, not just the parts.** Scale tests on production infrastructure find
  cross-cutting limits (rate limits, failover triggers, pool sizes) that component tests cannot.

## What they got wrong or what changed later

- **Wedge was replaced.** Runtime call-graph tracing during CI was slow and noisy. Static constant analysis
  (Packwerk) replaced it ([Müller, 2020](https://shopify.engineering/shopify-monolith)).
- **Strict interface rules added friction.** Müller writes that strict rules on interface patterns added
  friction without solving underlying problems, so the team moved to fewer hard rules and more targeted help.
- **Packwerk's privacy checks were removed.** The 2024 retrospective says privacy checks pushed teams to
  reorganize code into `app/public` folders that broke Rails conventions and turned the tool into an API
  design tool, so version 3.0 dropped them
  ([McGibbon and Salzberg, 2024](https://shopify.engineering/a-packwerk-retrospective)).
- **Domain boundaries are not runtime boundaries.** The same retrospective describes a package that reached
  zero violations and still failed to boot in isolation, because initializers, routes and autoloaded
  constants are invisible to static analysis. Example: a shop's billing settings model lived in a "billing"
  package although every shop request needs it. The team now groups packages by how code actually runs and
  treats "running code in isolation" as the real progress metric.
- **One CDN became two.** In 2026 Shopify served BFCM edge traffic across Cloudflare and Google for the
  first time ([Shopify Engineering, 2026](https://shopify.engineering/bfcm-war-room)). Cloudflare's own
  [outages in late 2025](cloudflare.md) show why a single edge provider is a shared point of failure.

## Lessons you can reuse

1. **Find the tenant grain and shard on it.** If nearly every request touches one tenant, partition the
   stateful tier by tenant and forbid cross-tenant work on the request path.
2. **Shard the state, pool the compute.** Isolate datastores per pod or cell, but keep stateless tiers
   shared to avoid stranded capacity.
3. **Make "move a tenant group" a routine, automated, sub-minute operation.** Rebalancing, failover and
   evacuation then use the same tested path.
4. **Default to a modular monolith** until you have a concrete reason (independent scaling, a different
   security boundary, a different runtime) to split a service out.
5. **Enforce boundaries with tools in CI**, freeze existing violations, and block new ones. Architecture
   that is not checked by a machine decays.
6. **Measure modularity by running components in isolation**, not by counting violations.
7. **Write a resiliency matrix** for every user journey against every dependency, then turn each cell into
   an automated fault-injection test.
8. **Model circuit breaker and bulkhead settings** against worst-case failures before deploying them.
9. **Rehearse peak at full scale on production infrastructure**, with realistic authenticated journeys and
   injected failures, months before the event.

## Where it shows up in interviews

- **"Monolith or microservices?"** Shopify is the canonical evidence that a well-modularized monolith can
  serve a very large business and a very large engineering organization. A strong answer names the costs
  of distribution and the conditions that justify a split. See
  [Monoliths, Microservices and DDD](../patterns/microservices.md).
- **Multi-tenant SaaS design**: propose tenant-based sharding with a routing layer (Sorting Hat), shared
  stateless compute, and a tool to move tenants between shards. See
  [Partitioning](../building-blocks/partitioning.md).
- **Flash sales and ticket drops** ([Ticket Booking](../case-studies/ticket-booking.md),
  [Payment System](../case-studies/payment-system.md)): discuss load testing with realistic journeys,
  rate limiting, queueing at checkout, and graceful degradation of non-critical dependencies.
- **Resilience deep dives**: bulkheads, circuit breakers and the danger of a misconfigured breaker. See
  [Resilience Patterns](../patterns/resilience.md).

!!! tip "Principal's lens"
    The pod decision and the modular-monolith decision are the same decision at two layers: **cut along the
    seam where coupling is lowest, and enforce the cut mechanically**. For data, the seam is the shop. For
    code, it is the business domain. In both cases Shopify kept what was cheap to share (stateless compute,
    one deploy pipeline) and isolated what was dangerous to share (datastores, unchecked dependencies). Note
    also the honesty of the retrospectives: the first boundary tool was replaced, and the second was cut
    back. Plan for your enforcement tooling to evolve too.

## Check yourself

??? question "Why did sharding alone make Shopify less resilient, and how did pods fix it?"
    Code paths that touched every shard became unavailable if any shard was down, so each new shard added
    a new way to fail globally. Pods give each set of shops fully isolated datastores and require every
    request or job to touch exactly one pod, so a pod failure affects only its shops.

??? question "Which tiers are shared across pods, and why not isolate them too?"
    Load balancers, app servers and job workers are shared. They are stateless, so sharing them avoids
    fragmenting capacity and keeps operations simple. Isolation comes from routing each unit of work to one
    pod's datastores. Isolating compute too would be closer to a full cell architecture, which buys
    isolation from bad deploys at a higher cost.

??? question "What problems with microservices did Shopify cite when choosing a modular monolith?"
    Multiple test and deploy pipelines with their own overhead, data not being available where needed,
    network latency and unreliability on every cross-service call, and tedious refactors requiring
    coordinated deploys across services.

??? question "What does Packwerk check, and what can it not see?"
    It checks constant references between packages against a declared acyclic dependency graph and blocks
    new violations in CI, with existing violations frozen in todo files. It cannot see dependencies created
    through `require`, autoloading, routes, fixtures or initializers, so a package with zero violations can
    still fail when run in isolation.

??? question "What did Shopify's scale tests find that component tests would miss?"
    Limits that only appear when the whole platform runs together at peak: an unplanned failover
    triggered under load, rate-limit paths that only authenticated buyers exercise, checkout queue backups,
    Kafka partition counts too low for ETL, and connection pool exhaustion from timeout settings.

??? question "How can a circuit breaker make an outage worse?"
    If its thresholds and timeouts are poorly chosen, workers still spend most of their time blocked on the
    failing dependency, for example while waiting on long half-open probes, so utilization spikes anyway.
    Shopify's model showed one production configuration needed 263% extra utilization during an outage;
    tuning the half-open timeout and error timeout brought it to about 4%.

## Sources

- Xavier Denis, [A Pods Architecture To Allow Shopify To Scale](https://shopify.engineering/a-pods-architecture-to-allow-shopify-to-scale), Shopify Engineering, March 2018.
- Kirsten Westeinde, [Deconstructing the Monolith: Designing Software that Maximizes Developer Productivity](https://shopify.engineering/deconstructing-monolith-designing-software-maximizes-developer-productivity), Shopify Engineering, February 2019.
- Philip Müller, [Under Deconstruction: The State of Shopify's Monolith](https://shopify.engineering/shopify-monolith), Shopify Engineering, September 2020.
- Gannon McGibbon and Chris Salzberg, [A Packwerk Retrospective](https://shopify.engineering/a-packwerk-retrospective), Shopify Engineering, 2024.
- Kyle Petroski and Matthew Frail, [How we prepare Shopify for BFCM (2025)](https://shopify.engineering/bfcm-readiness-2025), Shopify Engineering, November 2025.
- Shopify Engineering, [BFCM war room](https://shopify.engineering/bfcm-war-room), December 2026; Shopify, [BFCM 2025 results](https://www.shopify.com/news/bfcm-data-2025), December 2025.
- Simon Eskildsen, [Building and Testing Resilient Ruby on Rails Applications](https://shopify.engineering/building-and-testing-resilient-ruby-on-rails-applications), Shopify Engineering, January 2015.
- Damian Polan, [Your Circuit Breaker is Misconfigured](https://shopify.engineering/circuit-breaker-misconfigured), Shopify Engineering, February 2020.
- [Shopify/semian](https://github.com/Shopify/semian) and [Shopify/toxiproxy](https://github.com/Shopify/toxiproxy) on GitHub.
