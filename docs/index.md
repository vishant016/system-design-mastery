---
hide:
  - navigation
  - toc
---

<div class="sd-hero" markdown>

# System Design Mastery

<p class="sd-tagline">A principal-architect-grade curriculum for designing large-scale systems: the theory,
the building blocks, the trade-offs, the failure modes, and the judgment. Built to make you
dangerous in a design review and calm in a system design interview.</p>

<div class="sd-badges">
<span>180+ pages</span><span>60 case studies</span><span>14 classic papers</span>
<span>12 real-world architectures</span><span>23 interactive labs</span><span>440+ spaced-repetition flashcards</span>
</div>

<div class="sd-cta" markdown>

[Start here :material-arrow-right:](start/index.md){ .md-button .md-button--primary }
[See the roadmap](start/roadmap.md){ .md-button }
[Open the labs](labs/index.md){ .md-button }

</div>

</div>

## How the material is organized

The site goes from first principles to principal-level judgment. Each layer depends on the one
before it, but every page is self-contained and cross-linked, so you can enter anywhere.

```mermaid
flowchart LR
    F["Foundations<br/>latency, estimation,<br/>networking, queueing"] --> B["Building Blocks<br/>caches, databases,<br/>queues, partitioning"]
    B --> D["Distributed Systems<br/>consistency, consensus,<br/>clocks, transactions"]
    D --> P["Patterns & Operations<br/>resilience, multi-region,<br/>SRE, security"]
    P --> C["Case Studies<br/>60 full designs"]
    C --> J["Staff+ Judgment<br/>papers, real systems,<br/>trade-offs, interviews"]
```

<div class="grid cards" markdown>

-   :material-flag-checkered:{ .lg .middle } **Start Here**

    ---

    How to use this site, four learning paths (start with the 12-week plan if unsure), and the design
    framework used in every case study.

    [:octicons-arrow-right-24: Get oriented](start/index.md)

-   :material-speedometer:{ .lg .middle } **Foundations**

    ---

    Fundamentals, the scaling journey, latency numbers, back-of-the-envelope math, availability and
    SLOs, networking, API design, and queueing theory.

    [:octicons-arrow-right-24: Foundations](foundations/index.md)

-   :material-cube-outline:{ .lg .middle } **Building Blocks**

    ---

    Load balancers, CDNs, caches, relational and NoSQL stores, replication, partitioning,
    messaging, search, object storage, rate limiting, IDs, sketches, gateways, geospatial
    indexes, distributed locks.

    [:octicons-arrow-right-24: Building blocks](building-blocks/index.md)

-   :material-graph-outline:{ .lg .middle } **Distributed Systems**

    ---

    CAP and PACELC, consistency models, clocks, Paxos and Raft, distributed transactions,
    failure modes, CRDTs.

    [:octicons-arrow-right-24: Theory](distributed/index.md)

-   :material-puzzle-outline:{ .lg .middle } **Patterns**

    ---

    Microservices and DDD, event-driven design, resilience patterns, multi-region and cells,
    data pipelines, multi-tenancy, serverless and edge.

    [:octicons-arrow-right-24: Patterns](patterns/index.md)

-   :material-hammer-wrench:{ .lg .middle } **Operations**

    ---

    Observability, SRE practice, deployment safety, capacity and cost, security architecture.

    [:octicons-arrow-right-24: Operations](operations/index.md)

-   :material-sitemap-outline:{ .lg .middle } **Case Studies**

    ---

    60 end-to-end designs, from URL shorteners to stock exchanges, video conferencing, Kubernetes-style
    orchestrators, identity providers and data lakehouses, each with estimates, APIs, data models,
    deep dives and failure tables.

    [:octicons-arrow-right-24: Case studies](case-studies/index.md)

-   :material-file-document-multiple-outline:{ .lg .middle } **Papers**

    ---

    GFS, MapReduce, Bigtable, Dynamo, Cassandra, Spanner, Kafka, Chubby, ZooKeeper, Borg,
    TAO, Aurora, Raft, Percolator, Dremel, Zanzibar: what they solved and the lessons you can reuse.

    [:octicons-arrow-right-24: Papers](papers/index.md)

-   :material-domain:{ .lg .middle } **Real World**

    ---

    How Netflix, Uber, Discord, Stripe, Amazon, Shopify, WhatsApp, Figma, Slack, LinkedIn,
    Airbnb and Cloudflare built their systems, from their own engineering write-ups.

    [:octicons-arrow-right-24: Real world](real-world/index.md)

-   :material-account-tie-voice:{ .lg .middle } **Interview**

    ---

    The 45-minute playbook, signals by level, a trade-off cheat sheet, 100+ questions, a full
    mock interview, and how Staff+ architects think.

    [:octicons-arrow-right-24: Interview prep](interview/index.md)

-   :material-flask-outline:{ .lg .middle } **Labs**

    ---

    Interactive simulations: consistent hashing, queueing, load balancing, rate limiters,
    cache eviction, quorums, Raft, Bloom filters, retry storms, geohashes, logical clocks, tail latency,
    sharding, autoscaling, LSM compaction, gossip, CRDTs, replication lag, two-phase commit, message
    retries and vector search.

    [:octicons-arrow-right-24: Play with the labs](labs/index.md)

-   :material-cards-outline:{ .lg .middle } **Practice & Reference**

    ---

    A 12-week plan, spaced-repetition flashcards, a progress tracker, glossary, resources,
    and a one-page cheat sheet.

    [:octicons-arrow-right-24: Practice](practice/index.md)

</div>

## The principles behind every page

!!! abstract "Seven habits of principal architects"
    1. **Start from requirements and numbers.** A design without estimates is an opinion.
    2. **Name the trade-off.** Every choice buys something and pays for it somewhere else.
    3. **Design for failure first.** Ask what happens when each component is slow, down, wrong or overloaded.
    4. **Keep the simple thing until it breaks.** Then know exactly what breaks first and why.
    5. **Make state the center of the design.** Stateless tiers are easy; data placement, ownership and consistency are the hard part.
    6. **Design the migration, not just the destination.** Real systems evolve under load.
    7. **Optimize for operability.** You will run it at 3 a.m.; observability, safe deploys and blast-radius control are design features.

## Suggested first hour

1. Read [Start Here](start/index.md) and skim the [roadmap](start/roadmap.md) (10 min).
2. Learn the [design framework](start/framework.md) you will apply everywhere (15 min).
3. Memorize the shape of the [latency numbers](foundations/latency-numbers.md) (10 min).
4. Do one [estimation exercise](foundations/estimation.md) with the [calculator lab](labs/estimation-calculator.md) (15 min).
5. Attempt the [URL shortener](case-studies/url-shortener.md) on paper for 10 minutes, then read the solution.
