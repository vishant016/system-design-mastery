# Start Here

!!! abstract "In one minute"
    This site is a self-study curriculum that takes a solid mid-level engineer to the way a
    principal architect at a large tech company thinks about systems: quantitatively, in trade-offs,
    failure-first, and with an eye on how designs evolve and what they cost. It also prepares you to
    perform well in system design interviews at every level. Read this page once, [pick one learning path](#choose-a-learning-path)
    (if unsure, the [12-week plan](../practice/index.md#the-12-week-plan)), and use
    [the design framework](framework.md) on every problem you practice.

## Who this is for

- **Mid-level engineers** (roughly 2–6 years) who can build features and services but want to design
  systems end to end — and to explain why a design is right.
- **Senior engineers** preparing for system design interviews, or moving toward staff-level scope where
  you set technical direction across teams.
- **Staff and aspiring principal engineers** who want a structured refresher on distributed systems
  theory, the classic papers, and how large companies actually operate their systems.

You should already be comfortable with one backend language, HTTP, SQL, and basic Linux. You do not need
prior distributed systems coursework; the [Foundations](../foundations/index.md) and
[Distributed Systems](../distributed/index.md) sections build that from the ground up.

## What "principal-level" system design means

Mid-level design answers "what boxes do I draw?" Principal-level design answers a harder set of
questions, and this site trains each of them explicitly:

| Mid-level instinct | Principal-level habit | Where you practice it |
|---|---|---|
| Pick a familiar technology | Derive the choice from requirements and numbers | [Framework](framework.md), [estimation](../foundations/estimation.md) |
| Design the happy path | Design for failure, overload and partial outages first | [Failure modes](../distributed/failure-modes.md), [resilience](../patterns/resilience.md) |
| "It scales" | "It scales to 10x like this; at 100x this part breaks; here is the migration" | Every [case study](../case-studies/index.md) |
| Consistency is a database setting | Consistency is a per-data-type product decision | [Consistency models](../distributed/consistency-models.md), [CAP & PACELC](../distributed/cap-pacelc.md) |
| Cost is someone else's problem | Cost, ownership and operability are design inputs | [Capacity & cost](../operations/capacity-cost.md), [SRE](../operations/sre.md) |
| Make the decision | Make the decision reversible where possible, and record why | [Thinking like a Staff+ architect](../interview/staff-principal.md) |

## How the site is organized

| Section | What it gives you |
|---|---|
| [Foundations](../foundations/index.md) | Fundamentals, the 1-to-1M-users scaling journey, latency numbers, estimation, availability math, networking, API design, queueing theory: the quantitative toolkit. |
| [Building Blocks](../building-blocks/index.md) | Load balancers, CDNs, caches, databases, replication, partitioning, messaging, search, object storage, rate limiting, IDs, probabilistic structures, gateways, geospatial indexing, distributed locks. |
| [Distributed Systems](../distributed/index.md) | CAP/PACELC, consistency models, clocks, consensus, distributed transactions, failure detection, CRDTs. |
| [Patterns](../patterns/index.md) | Microservices and DDD, event-driven architecture and CQRS, resilience, multi-region and cells, data pipelines, multi-tenancy, serverless and edge. |
| [Operations](../operations/index.md) | Observability, SRE practices, deployment, capacity and cost, security architecture. |
| [Case Studies](../case-studies/index.md) | 60 end-to-end designs, from URL shortener to LLM inference platform, each with estimates, deep dives and failure tables. |
| [Papers](../papers/index.md) | The classic systems papers (GFS, Bigtable, Dynamo, Spanner, Kafka, and more) distilled into reusable lessons. |
| [Real World](../real-world/index.md) | How companies such as Netflix, Uber, Discord and Stripe actually built and evolved their systems, from their own engineering writing. |
| [Interview](../interview/index.md) | The 45-minute playbook, signals by level, trade-off cheat sheet, common mistakes, question bank, a mock transcript. |
| [Labs](../labs/index.md) | 23 interactive simulators, from estimation, queueing and caching to Raft, replication lag, two-phase commit, message retries and vector search. |
| [Practice](../practice/index.md) | The 12-week plan, flashcards for spaced repetition, and a progress tracker saved in your browser. |
| [Reference](../reference/index.md) | Glossary, curated resources, and a one-page cheat sheet. |

## How each page is structured

Pages follow consistent templates so you always know where to look.

- **Concept pages** (Foundations, Building Blocks, Distributed Systems, Patterns, Operations) open with an
  *In one minute* summary, then *Why it matters*, *Core ideas*, *How it works under the hood*, a
  *Trade-offs* table, *Numbers to remember*, *Failure modes and gotchas*, *In the real world* with
  primary sources, a *Principal's lens* box, an *Interview angle*, *Check yourself* questions, and
  *Further reading*.
- **Case studies** follow the [design framework](framework.md): clarify, requirements, estimates, API,
  data model, high-level design, deep dives, scaling and evolution, failure modes, trade-offs, and
  interview follow-ups.
- **Paper and real-world pages** cover the context, the key ideas, what was clever, what changed later,
  and lessons you can reuse.

Two recurring elements deserve special attention:

!!! tip "Principal's lens"
    These boxes capture what a staff or principal engineer thinks about that a mid-level engineer
    tends to miss: second-order effects, operability, cost, ownership, migration paths and
    reversibility. If you read only one thing per page on a second pass, read this.

??? question "Check yourself (collapsible)"
    Questions are collapsed so you can try to answer before looking. Answer out loud or in writing
    first — that retrieval effort is what makes the knowledge stick.

## How to study effectively

Reading feels productive but fades fast. System design skill comes from **retrieval, production and
feedback**. Use these techniques deliberately:

1. **Active recall over re-reading.** After a page, close it and write the five most important ideas from
   memory. Then check. Use the *Check yourself* questions and the [flashcards](../practice/flashcards.md)
   with spaced repetition (review at increasing intervals: 1 day, 3 days, 1 week, 3 weeks).
2. **Draw every diagram yourself.** On paper or a whiteboard, without looking. If you cannot redraw the
   write path of a case study from memory, you do not own it yet. Drawing is also exactly what you do in
   an interview.
3. **Do the labs.** The [labs](../labs/index.md) turn abstract claims into felt intuition: watch tail
   latency explode at 90% utilization in the [queueing lab](../labs/queueing.md), or watch keys move
   when you add a node in the [consistent hashing lab](../labs/consistent-hashing.md). Predict the result
   before you press the button.
4. **Time-boxed mock designs.** Take a prompt from the [question bank](../interview/question-bank.md), set
   a 45-minute timer, and design it end to end using the [framework](framework.md). Only then read the
   matching case study and list what you missed. Do this at least once a week, ideally with a partner
   who plays interviewer.
5. **Write mini design docs.** For one problem per week, write a 1–2 page doc: context, requirements,
   estimates, design, alternatives considered, risks. Writing exposes gaps that talking hides, and it is
   the core artifact of staff-level work.
6. **Teach it back.** Explain a concept to a colleague, record a 5-minute voice memo, or write a short
   post. If you cannot explain why Raft needs a majority, or why the burn-rate threshold is 14.4, you
   have found what to study next.
7. **Connect theory to production.** For every concept, find where it lives in a system you work on: what
   is your service's SLO? Where is your system's single point of failure? What is the partition key of
   your largest table?

Track what you have finished in the [progress tracker](../practice/progress.md).

## Choose a learning path

Follow **one** route at a time. They draw on the same pages at different speeds and depths.

| You are | Follow | Time |
|---|---|---|
| New to system design, or unsure which to pick | **[12-week plan](../practice/index.md#the-12-week-plan)** (the default) | 12 weeks, 8–10 h/week |
| Short on weekly hours, or you like short modules with checkpoint questions | [Course track](course-track.md) | 14 weeks, 6–8 h/week |
| Interviewing in about a month | [4-week sprint](roadmap.md#the-4-week-interview-sprint) | 4 weeks, 10–12 h/week |
| A senior engineer who already knows the building blocks | [Staff+ track](roadmap.md#stage-5-staff-and-principal-judgment) | Open-ended |

The [roadmap](roadmap.md) is not a fifth route. It is the map behind all of them: five stages, each with an
exit test that tells you whether to move on.

=== "12-week plan (default)"

    For building durable, principal-grade understanding at ~8–10 hours per week.

    - **Weeks 1–2:** Foundations, with their labs.
    - **Weeks 3–5:** Building Blocks: the stateless tier and caching, then storage, then messaging and search.
    - **Weeks 6–7:** Distributed Systems theory, with the Raft, Spanner, Aurora and Percolator papers.
    - **Weeks 8–10:** Patterns, data platforms and Operations.
    - **Weeks 11–12:** Interview execution, geospatial and AI systems, and Staff+ judgment.

    Every week has timed case studies and one written deliverable.

    Full plan: [Practice — the 12-week plan](../practice/index.md#the-12-week-plan).

=== "Course track"

    For ~6–8 hours per week, in 28 modules at two a week (or one a day for four weeks).

    - **Modules 1–9:** foundations, the read path, data.
    - **Modules 10–19:** distributed systems and failure, async systems, storage and multi-region.
    - **Modules 20–25:** six product designs, timed.
    - **Modules 26–28:** the interview.

    Each module links to the exact sections to read, gives you one thing to do, and ends with checkpoint
    questions.

    Full track: [Course Track: 28 Modules](course-track.md).

=== "4-week interview sprint"

    For a candidate with an interview in about a month, studying ~10–12 hours per week.

    - **Week 1 — Toolkit:** [framework](framework.md), [latency numbers](../foundations/latency-numbers.md),
      [estimation](../foundations/estimation.md), [availability](../foundations/availability-slos.md),
      [caching](../building-blocks/caching.md), [load balancing](../building-blocks/load-balancing.md),
      [CDN](../building-blocks/cdn.md), [relational](../building-blocks/databases-relational.md) and
      [NoSQL](../building-blocks/databases-nosql.md) databases. First mock: [URL shortener](../case-studies/url-shortener.md).
    - **Week 2 — Data at scale:** [replication](../building-blocks/replication.md),
      [partitioning](../building-blocks/partitioning.md), [messaging](../building-blocks/messaging.md),
      [rate limiting](../building-blocks/rate-limiting.md), [CAP & PACELC](../distributed/cap-pacelc.md). Mocks: [rate limiter](../case-studies/rate-limiter.md),
      [news feed](../case-studies/news-feed.md), [chat](../case-studies/chat-system.md).
    - **Week 3 — Breadth of case studies:** seven mocks, from video streaming to the web crawler, each
      timed before you read the page.
    - **Week 4 — Polish:** [45-minute playbook](../interview/playbook.md),
      [common mistakes](../interview/common-mistakes.md), [mock transcript](../interview/mock-interview.md),
      [trade-off cheat sheet](../interview/tradeoffs-cheatsheet.md), daily mocks.

    Full plan: [roadmap — 4-week sprint](roadmap.md#the-4-week-interview-sprint).

=== "Staff+ track"

    For senior engineers targeting staff or principal scope. Assumes the building blocks are familiar.

    - Read every **Principal's lens** box across the site, and the
      [Staff+ architect page](../interview/staff-principal.md) and [level signals](../interview/level-signals.md).
    - Go deep on [multi-region and cells](../patterns/multi-region-cells.md),
      [distributed transactions](../distributed/distributed-transactions.md),
      [SRE](../operations/sre.md), [capacity and cost](../operations/capacity-cost.md) and
      [security architecture](../operations/security.md).
    - Read all [papers](../papers/index.md) and [real-world](../real-world/index.md) pages, and for each
      write one paragraph: "what would I have decided differently, and what did they know that I don't?"
    - For case studies, focus on *Scaling and evolution* and *Failure modes*: practice presenting the
      migration path from v1 to v3, not just the final design.
    - Write one full design doc per week for a system you know, and have it reviewed.

    Full plan: [roadmap — Stage 5](roadmap.md#stage-5-staff-and-principal-judgment).

## Sections at a glance

<div class="grid cards" markdown>

-   :material-map-marker-path:{ .lg .middle } **Learning Roadmap**

    ---

    Five stages from fundamentals to principal judgment, with exit tests, a 4-week sprint and a skills matrix.

    [:octicons-arrow-right-24: Read](roadmap.md)

-   :material-compass-outline:{ .lg .middle } **The Design Framework**

    ---

    The step-by-step method used throughout the site, with a fully worked Pastebin example.

    [:octicons-arrow-right-24: Read](framework.md)

-   :material-school-outline:{ .lg .middle } **Course Track: 28 Modules**

    ---

    A sequenced course through the whole site: fundamentals to multi-region, six product designs, and
    interview practice. Every topic links to the section that teaches it, with checkpoint questions.

    [:octicons-arrow-right-24: Start the track](course-track.md)

-   :material-speedometer:{ .lg .middle } **Foundations**

    ---

    Fundamentals, the scaling journey, latency numbers, estimation, availability math, networking, APIs
    and queueing theory.

    [:octicons-arrow-right-24: Read](../foundations/index.md)

-   :material-cube-outline:{ .lg .middle } **Building Blocks**

    ---

    Load balancers, caches, databases, replication, partitioning, queues, search, storage, locks and more.

    [:octicons-arrow-right-24: Read](../building-blocks/index.md)

-   :material-graph-outline:{ .lg .middle } **Distributed Systems**

    ---

    CAP and PACELC, consistency, clocks, consensus, transactions, failure detection, CRDTs.

    [:octicons-arrow-right-24: Read](../distributed/index.md)

-   :material-puzzle-outline:{ .lg .middle } **Patterns**

    ---

    Microservices and DDD, event-driven and CQRS, resilience, multi-region cells, data pipelines,
    multi-tenancy, serverless and edge.

    [:octicons-arrow-right-24: Read](../patterns/index.md)

-   :material-cog-outline:{ .lg .middle } **Operations**

    ---

    Observability, SRE, deployment, capacity and cost, security architecture.

    [:octicons-arrow-right-24: Read](../operations/index.md)

-   :material-layers-outline:{ .lg .middle } **Case Studies**

    ---

    60 complete designs with estimates, deep dives, evolution paths and failure tables.

    [:octicons-arrow-right-24: Read](../case-studies/index.md)

-   :material-book-open-page-variant-outline:{ .lg .middle } **Papers**

    ---

    GFS, MapReduce, Bigtable, Dynamo, Cassandra, Spanner, Kafka, Chubby, Borg, TAO, Aurora, Raft,
    Percolator, Dremel, Zanzibar.

    [:octicons-arrow-right-24: Read](../papers/index.md)

-   :material-earth:{ .lg .middle } **Real World**

    ---

    How Netflix, Uber, Discord, Stripe, Amazon, Shopify, WhatsApp, Figma, Slack, LinkedIn, Airbnb and
    Cloudflare built at scale.

    [:octicons-arrow-right-24: Read](../real-world/index.md)

-   :material-account-tie:{ .lg .middle } **Interview**

    ---

    The 45-minute playbook, level signals, cheat sheets, common mistakes and a mock transcript.

    [:octicons-arrow-right-24: Read](../interview/index.md)

-   :material-flask-outline:{ .lg .middle } **Labs**

    ---

    23 interactive simulators that build intuition for hashing, queueing, quorums, Raft and more.

    [:octicons-arrow-right-24: Read](../labs/index.md)

-   :material-cards-outline:{ .lg .middle } **Practice**

    ---

    The 12-week plan, flashcards with spaced repetition and a progress tracker.

    [:octicons-arrow-right-24: Read](../practice/index.md)

-   :material-bookshelf:{ .lg .middle } **Reference**

    ---

    Glossary, curated resources and a one-page cheat sheet.

    [:octicons-arrow-right-24: Read](../reference/index.md)

</div>
