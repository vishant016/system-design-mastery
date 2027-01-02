# Real-World Architectures

Textbook designs and interview answers show the **end state** of a system. Real architectures show the part
that matters more at principal level: the **constraints** a team actually had, the **order** in which they
made decisions, and the **mistakes** they later paid to undo. This section studies twelve companies through
their own engineering posts, talks and papers. Every factual claim on these pages links to a public source.

## Why study real architectures

- **Constraints explain choices.** Discord listed "low maintenance" as a hard requirement when it chose
  Cassandra, at a time when it had four backend engineers and no dedicated operations staff. Netflix moved
  to AWS after an outage, and says cost was not the main driver. A design is only "right" relative to its team, budget, deadline and traffic shape.
- **History shows migration paths.** Uber went from a few services to about 2,200 microservices and then
  imposed domains and gateways on top. Stripe changed its subscriptions data model under live traffic. The
  path from v1 to v3 is what you will actually design at work.
- **Mistakes are the cheapest lessons you will ever get.** Tombstones that froze a cluster, a circuit-breaker
  library that aged into maintenance mode, eventually consistent trip state that had to be replaced with
  transactions: each was expensive for its owner and free for you.
- **Interviewers use these systems as reference points.** "How does Netflix deliver video?" or "how would
  you store a trillion chat messages?" are common prompts, and naming a real mechanism (proactive CDN fill,
  `(channel, bucket)` partition keys) is a strong signal.

## How to read an engineering blog critically

Engineering blogs are written by engineers, but published by companies. Read them the way you would read a
paper: for the mechanism, with your skepticism switched on.

!!! warning "Five filters to apply to every post"
    1. **Survivorship bias.** You read about the migration that worked. The ones that were abandoned rarely
       get a post. A pattern that worked at one company is evidence, not proof.
    2. **Recruiting and marketing.** Many posts exist partly to attract engineers or sell a product. Expect
       the costs (on-call load, team size, years of effort) to be understated. Look for the paragraph that
       starts "this came at a cost". The best posts, like Netflix's Zuul 2 write-up, include one.
    3. **Missing context.** Posts rarely state team size, budget, or the alternatives that were rejected and
       why. Ask: what would I need to know to decide whether this applies to me?
    4. **Snapshot in time.** A 2016 post describes 2016. Check the date, then look for a later post that
       revises it. Several pages here have a "what changed later" section for exactly this reason.
    5. **Numbers without definitions.** "p99 dropped to 15 ms" for which operation, measured where, at what
       load? Treat a number as an order of magnitude unless the post defines it.

A practical routine: read the post once for the story, then write down (a) the constraint that forced the
change, (b) the mechanism, in one sentence, (c) the trade-off they accepted, and (d) what would make it the
wrong choice for you. If you cannot fill in (c), the post has not told you enough.

## The twelve companies

| Company | What to study | The one lesson to keep |
|---|---|---|
| [Netflix](netflix.md) | AWS migration, Zuul gateway, Hystrix to adaptive limits, chaos engineering, EVCache, Open Connect | Split a cloud control plane from a purpose-built data plane, and exercise failure continuously so recovery paths are always tested |
| [Uber](uber.md) | Microservices to DOMA, Schemaless and Docstore on MySQL, H3, Ringpop, Cadence, the move to Spanner | Put stable gateways in front of domains, and choose strong consistency for core state machines that move money |
| [Discord](discord.md) | MongoDB to Cassandra to ScyllaDB, Rust data services, Elixir guild processes | Design the partition key from the dominant query, and coalesce hot reads before they reach the database |
| [Stripe](stripe.md) | Idempotency keys, date-based API versioning, four rate limiters, online migrations | Make retries safe and changes reversible: idempotent writes, pinned versions, dual-write migrations |
| [Amazon Builders' Library](amazon.md) | Timeouts, retries with backoff and jitter, static stability, shuffle sharding, load shedding, the 2025 us-east-1 outage | Assume your dependencies will fail and design so failure does not multiply load or spread |
| [Shopify](shopify.md) | Modular monolith, pods, preparing for Black Friday / Cyber Monday | You can scale a monolith a long way if you enforce internal boundaries and isolate tenants in the data tier |
| [WhatsApp](whatsapp.md) | Erlang, connection-heavy servers, a very small team | Choosing a runtime that fits the workload (millions of lightweight connections) can substitute for headcount |
| [Figma](figma.md) | Real-time multiplayer editing, scaling Postgres | Pick the simplest consistency model your product semantics allow, and scale the database you know before replacing it |
| [Slack](slack.md) | Sharded MySQL with Vitess, cellular architecture, real-time messaging | Contain failures by cell or zone so an incident affects a slice of customers, not all of them |
| [LinkedIn](linkedin.md) | "The Log", Kafka at scale, Espresso, Samza, Venice, Northguard | Make an ordered change log the integration point, and serve derived data from stores built for it |
| [Airbnb](airbnb.md) | Monolith to SOA, SmartStack to Istio, Orpheus idempotency, payments redesign, Airflow, Minerva | Migrate by shadowing and comparing, and make every money-moving step idempotent |
| [Cloudflare](cloudflare.md) | Anycast edge, Unimog, Quicksilver, Workers isolates, the 2019, 2025 and 2026 outages | Treat configuration as code: stage every change that alters runtime behavior and decide failure modes in advance |

<div class="grid cards" markdown>

-   :material-play-network:{ .lg .middle } **Netflix**

    ---

    Cloud migration, Zuul, Hystrix and adaptive concurrency limits, chaos engineering, EVCache and the
    Open Connect CDN.

    [:octicons-arrow-right-24: Read](netflix.md)

-   :material-car-connected:{ .lg .middle } **Uber**

    ---

    DOMA, Schemaless and Docstore, H3 hexagons, Ringpop, Cadence workflows and the fulfillment rewrite on
    Spanner.

    [:octicons-arrow-right-24: Read](uber.md)

-   :material-chat-processing:{ .lg .middle } **Discord**

    ---

    Trillions of messages: data modeling, tombstones, hot partitions, request coalescing and fan-out in
    Elixir.

    [:octicons-arrow-right-24: Read](discord.md)

-   :material-credit-card-outline:{ .lg .middle } **Stripe**

    ---

    Idempotency keys, API versioning, rate limiters and load shedders, online migrations, PaymentIntents.

    [:octicons-arrow-right-24: Read](stripe.md)

-   :material-cloud-check-outline:{ .lg .middle } **Amazon Builders' Library**

    ---

    How Amazon engineers think about timeouts, retries, fallbacks, static stability and shuffle sharding.

    [:octicons-arrow-right-24: Read](amazon.md)

-   :material-storefront-outline:{ .lg .middle } **Shopify**

    ---

    The modular monolith, pods for tenant isolation, and capacity planning for the biggest sales weekend.

    [:octicons-arrow-right-24: Read](shopify.md)

-   :material-message-text-lock:{ .lg .middle } **WhatsApp**

    ---

    Erlang and a tiny team serving a global messaging service.

    [:octicons-arrow-right-24: Read](whatsapp.md)

-   :material-vector-square:{ .lg .middle } **Figma**

    ---

    Multiplayer editing in the browser and scaling a Postgres-backed product.

    [:octicons-arrow-right-24: Read](figma.md)

-   :material-pound:{ .lg .middle } **Slack**

    ---

    Messaging at enterprise scale: Vitess, cells and real-time delivery.

    [:octicons-arrow-right-24: Read](slack.md)

-   :material-linkedin:{ .lg .middle } **LinkedIn**

    ---

    The log as a unifying abstraction: Kafka, Espresso, Samza, Venice, and the move to Northguard.

    [:octicons-arrow-right-24: Read](linkedin.md)

-   :material-home-city-outline:{ .lg .middle } **Airbnb**

    ---

    Monolith to SOA, idempotent payments with Orpheus, Airflow and the Minerva metrics platform.

    [:octicons-arrow-right-24: Read](airbnb.md)

-   :material-cloud-outline:{ .lg .middle } **Cloudflare**

    ---

    Anycast edge, Unimog load balancing, Quicksilver config distribution, Workers, and global outages.

    [:octicons-arrow-right-24: Read](cloudflare.md)

</div>

## Suggested reading order

1. **[Stripe](stripe.md)** first: its patterns (idempotency, versioning, rate limits, migrations) apply to
   almost every system you will design.
2. **[Amazon Builders' Library](amazon.md)** next, for failure-handling reflexes.
3. **[Discord](discord.md)** and **[Slack](slack.md)** together, alongside the
   [Chat System](../case-studies/chat-system.md) case study.
4. **[Netflix](netflix.md)** with [Video Streaming Platform](../case-studies/video-streaming.md) and
   [CDN & Edge](../building-blocks/cdn.md).
5. **[Uber](uber.md)** with [Ride Hailing](../case-studies/ride-hailing.md) and
   [Proximity Service](../case-studies/proximity-service.md).
6. **[Shopify](shopify.md)**, **[WhatsApp](whatsapp.md)** and **[Figma](figma.md)** for counterexamples to
   "always use microservices and the newest database".
7. **[LinkedIn](linkedin.md)** with the [Kafka](../papers/kafka.md) paper, **[Airbnb](airbnb.md)** after
   Stripe for idempotent payments, and **[Cloudflare](cloudflare.md)** with
   [Deployment & Release Engineering](../operations/deployment.md) for blast-radius lessons.

Pair this section with [Papers](../papers/index.md): the papers give you the designs (Dynamo, Bigtable,
Spanner); these pages show what happened when companies built on them.

## Engineering blogs worth following

The best sources share real numbers, admit trade-offs and come back to revise earlier posts.

| Source | Why it is worth your time |
|---|---|
| [Netflix Technology Blog](https://netflixtechblog.com/) | Resilience, chaos engineering, data platform and edge gateway, with candid results |
| [Uber Engineering](https://www.uber.com/blog/engineering/) | Storage built on MySQL, geospatial systems, large-scale architecture reorganizations |
| [Discord Engineering](https://discord.com/category/engineering) | Wide-column storage at scale, Elixir and Rust in production |
| [Stripe Engineering](https://stripe.com/blog/engineering) | API design, reliability and migrations for payments |
| [Amazon Builders' Library](https://aws.amazon.com/builders-library/) | Long-form failure-handling guidance from Amazon's senior engineers |
| [All Things Distributed](https://www.allthingsdistributed.com/) | Werner Vogels (Amazon CTO) on distributed systems and AWS design |
| [Marc Brooker's blog](https://brooker.co.za/blog/) | Short, rigorous posts on retries, backoff, queues and distributed databases |
| [Google SRE books](https://sre.google/books/) | Free books on SLOs, on-call, overload handling and production practice |
| [Google Research blog](https://research.google/blog/) | Systems and infrastructure research announcements |
| [Engineering at Meta](https://engineering.fb.com/) | Caching, storage, data centers and large-scale infrastructure |
| [Shopify Engineering](https://shopify.engineering/) | Modular monoliths, pods, scaling Rails and MySQL for flash sales |
| [Slack Engineering](https://slack.engineering/) | Vitess migration, cellular architecture, real-time messaging |
| [Figma Engineering](https://www.figma.com/blog/engineering/) | Multiplayer collaboration and database scaling |
| [Cloudflare Blog](https://blog.cloudflare.com/) | Networking, edge computing and detailed incident postmortems |
| [Dropbox Tech](https://dropbox.tech/) | Storage systems, sync and large migrations |
| [LinkedIn Engineering](https://www.linkedin.com/blog/engineering) | Data infrastructure at the company that created Kafka |
| [Airbnb Engineering](https://medium.com/airbnb-engineering) | Service-oriented architecture migrations and data platforms |
| [Pinterest Engineering](https://medium.com/pinterest-engineering) | Sharding, caching and feed infrastructure |
| [GitHub Engineering](https://github.blog/engineering/) | MySQL at scale, availability work and incident reports |
| [Spotify Engineering](https://engineering.atspotify.com/) | Platform engineering, data pipelines and developer tooling |
| [Martin Kleppmann](https://martin.kleppmann.com/) | Author of *Designing Data-Intensive Applications*; CRDTs and consistency |
| [Jepsen analyses](https://jepsen.io/analyses) | Independent tests of what databases actually guarantee under failure |
| [The Morning Paper (archive)](https://blog.acolyer.org/) | Accessible summaries of hundreds of systems papers |

For a broader list of books, courses and papers, see [Resources](../reference/resources.md).
