# Practice

!!! abstract "In one minute"
    Reading about system design builds vocabulary; only practice builds judgment. This section gives
    you a repeatable loop (attempt cold, compare against a strong answer, write down the gaps,
    re-attempt), a 12-week plan that walks every page of this site in a sensible order, a weekly
    mock-interview routine, and 20 "design doc kata" prompts with hard constraints. Budget roughly
    8–10 hours a week. Track what you have done in the [Progress Tracker](progress.md) and keep the
    numbers and definitions warm with the [Flashcards](flashcards.md).

## Why practice beats reading

Most engineers who stall at senior level in system design are not missing facts. They know what a
cache, a queue and a replica are. What they lack is the ability to *choose under constraints*, out
loud, in a fixed time, and to defend the choice when someone pushes on it. That is a skill, and
skills come from deliberate practice: a specific goal, an attempt at the edge of your ability,
immediate feedback, and a second attempt that fixes what the feedback exposed.

Passive reading feels productive because everything makes sense while you read it. The test is
whether you can produce the design with a blank page and a timer. If you cannot, you have
recognition, not recall. Every week of the plan below therefore ends with you *producing*
something: a design, an estimate, a doc, or a recorded mock.

## The deliberate practice loop

```mermaid
flowchart LR
    A["1. Attempt cold<br/>timer on, no notes"] --> B["2. Compare<br/>against case study or rubric"]
    B --> C["3. Gap list<br/>specific, written down"]
    C --> D["4. Targeted study<br/>only the gaps"]
    D --> E["5. Re-attempt<br/>48-72 hours later"]
    E -->|"new gaps"| C
    E -->|"clean run"| F["Move on<br/>schedule a review in 3 weeks"]
```

### 1. Attempt cold

Pick a prompt, set a 45-minute timer, and design on paper or a whiteboard tool with no notes open.
Follow [the design framework](../start/framework.md): clarify, estimate, API, data model,
high-level design, deep dives, failure modes. Speak out loud even when alone; the habit of
narrating trade-offs is half the interview. Save the artifact (photo, file, or recording).

### 2. Compare

Open the matching case study (or, for kata prompts, the building-block pages they exercise) and
compare section by section. Do not just skim for "did I mention Kafka". Compare *decisions*:

- Did you ask the clarifying questions that actually change the design?
- Were your estimates within roughly 3× of the reference, and did they drive a decision?
- Did you pick the same data store? If not, can you articulate why yours is defensible or wrong?
- Did you find the two or three hard parts, or did you spend 20 minutes on the easy parts?
- Did you cover what happens when each component is slow, down or partitioned?

### 3. Write the gap list

A gap list is concrete and checkable. "Weak on databases" is useless. Useful entries look like:

| Gap (bad) | Gap (good) |
|---|---|
| Caching | Could not explain how to prevent a cache stampede on a hot key expiring |
| Estimation | Forgot replication factor 3 when sizing storage; off by 3× |
| Consistency | Said "eventual consistency" without saying what the user would actually see |
| Time management | Spent 18 minutes on requirements, never reached failure modes |
| Communication | Did not state the trade-off when choosing fan-out on write |

Keep one running gap list for the whole 12 weeks. Patterns in it tell you where to invest.

### 4. Targeted study

Study *only* the gaps. If the gap is cache stampede, read that section of
[Caching](../building-blocks/caching.md), run the [Cache Eviction lab](../labs/cache-eviction.md),
and add a flashcard. Twenty focused minutes on a named gap beats two hours of re-reading.

### 5. Re-attempt

Two or three days later, redo the same prompt from scratch, timer on. Spacing matters: an
immediate redo tests short-term memory, not understanding. If the re-attempt is clean, schedule a
third pass in three weeks (the tracker helps). If not, the new gaps go back on the list.

!!! tip "Principal's lens"
    Senior engineers practice designs. Principal engineers also practice *reviews*. Once a week,
    take a design you did not write (a case study here, an engineering blog post, a design doc at
    work) and write a one-page critique: the riskiest assumption, the first thing that breaks at
    10× load, the most expensive line item, and what you would ask the author. Reviewing is the
    day-to-day job at staff+ level, and it trains the same muscles from the other side.

## The 12-week plan

This is the site's **default route**, and the one to follow if you are unsure. It reaches every case study,
lab, paper and real-world page. Use the exit tests in the [roadmap](../start/roadmap.md) to check yourself at
the end of weeks 2, 5, 7, 9 and 10. Other routes (the [course track](../start/course-track.md), the
[4-week sprint](../start/roadmap.md#the-4-week-interview-sprint)) are compared in
[Choose a learning path](../start/index.md#choose-a-learning-path); follow one at a time.

Each week assumes roughly 8–10 hours: about 4 hours reading, 1 hour on labs, 3–4 hours on
case-study attempts, and 1 hour on the deliverable. If you have less time, stretch the plan to 18
or 24 weeks rather than skipping the attempts; the attempts are the point.

| Week | Theme | Read | Lab | Case studies to attempt | Deliverable |
|---|---|---|---|---|---|
| 1 | Method and numbers | [Start here](../start/index.md), [Roadmap](../start/roadmap.md), [Framework](../start/framework.md), [Fundamentals](../foundations/core-concepts.md), [Scaling journey](../foundations/scaling-journey.md), [Latency numbers](../foundations/latency-numbers.md), [Estimation](../foundations/estimation.md) | [Estimation calculator](../labs/estimation-calculator.md) | [URL shortener](../case-studies/url-shortener.md); extra practice: [Pastebin](../case-studies/pastebin.md) | One-page estimate sheet (QPS avg/peak, storage over 5 years, bandwidth, cache size) for a URL shortener, a photo app and a chat app |
| 2 | Reliability and interfaces | [Availability and SLOs](../foundations/availability-slos.md), [Networking](../foundations/networking.md), [API design](../foundations/api-design.md), [Concurrency and queueing](../foundations/concurrency-queueing.md) | [Availability](../labs/availability.md), [Queueing](../labs/queueing.md) | [Unique ID generator](../case-studies/unique-id-generator.md); extra practice: [DNS service](../case-studies/dns.md) | Write SLIs, SLOs and an error-budget policy for a checkout API, plus its public API sketch |
| 3 | The stateless and caching tier | [Load balancing](../building-blocks/load-balancing.md), [CDN](../building-blocks/cdn.md), [Caching](../building-blocks/caching.md), [Rate limiting](../building-blocks/rate-limiting.md) | [Load balancer](../labs/load-balancer.md), [Cache eviction](../labs/cache-eviction.md), [Rate limiter](../labs/rate-limiter.md), [Tail latency](../labs/tail-latency.md) | [Distributed rate limiter](../case-studies/rate-limiter.md), [Distributed cache](../case-studies/distributed-cache.md), [Search autocomplete](../case-studies/typeahead.md); extra practice: [Photo sharing](../case-studies/photo-sharing.md), [Comments and voting](../case-studies/comments-voting.md), [CDN](../case-studies/cdn.md) | 2-page design doc: a caching layer in front of a product catalog, including invalidation and stampede protection |
| 4 | Storage and data distribution | [Relational databases](../building-blocks/databases-relational.md), [NoSQL](../building-blocks/databases-nosql.md), [Replication](../building-blocks/replication.md), [Partitioning](../building-blocks/partitioning.md), [Unique IDs](../building-blocks/id-generation.md) | [Consistent hashing](../labs/consistent-hashing.md), [Quorum](../labs/quorum.md), [Sharding and hot keys](../labs/sharding.md), [LSM-tree](../labs/lsm-tree.md), [Replication lag](../labs/replication-lag.md) | [Key-value store](../case-studies/key-value-store.md); papers [Dynamo](../papers/dynamo.md), [Bigtable](../papers/bigtable.md), [Cassandra](../papers/cassandra.md); extra practice: [Social graph](../case-studies/social-graph.md) | Decision record: choose a store for a 2 TB/year orders table with 5K writes/s; compare three options in a table |
| 5 | Messaging, search and blobs | [Messaging](../building-blocks/messaging.md), [Search](../building-blocks/search.md), [Object storage](../building-blocks/object-storage.md), [Probabilistic structures](../building-blocks/probabilistic.md), [Gateway and discovery](../building-blocks/gateway-discovery.md) | [Bloom filter](../labs/bloom-filter.md), [Message retries](../labs/message-retries.md) | [Notification system](../case-studies/notification-system.md), [Distributed message queue](../case-studies/distributed-message-queue.md); paper [Kafka](../papers/kafka.md); extra practice: [Email service](../case-studies/email-service.md), [Logging platform](../case-studies/logging-platform.md), [Calendar](../case-studies/calendar.md) | Sequence diagram plus failure table for "order placed, then email, push and SMS sent exactly once to the user's eyes" |
| 6 | Distributed theory I | [CAP and PACELC](../distributed/cap-pacelc.md), [Consistency models](../distributed/consistency-models.md), [Time and clocks](../distributed/time-clocks.md), [Consensus](../distributed/consensus.md), [Distributed locks](../building-blocks/distributed-locks.md) | [Raft](../labs/raft.md), [Quorum](../labs/quorum.md) again, [Logical clocks](../labs/logical-clocks.md), [Gossip](../labs/gossip.md) | [Distributed job scheduler](../case-studies/job-scheduler.md); papers [Chubby and ZooKeeper](../papers/chubby-zookeeper.md), [Spanner](../papers/spanner.md), [Raft](../papers/raft.md); extra practice: [Workflow engine](../case-studies/workflow-engine.md), [Lock service](../case-studies/lock-service.md) | Explain to a non-expert, in one page, why a 2-node cluster cannot safely elect a leader and what a fencing token fixes |
| 7 | Distributed theory II: money and contention | [Distributed transactions](../distributed/distributed-transactions.md), [Failure modes](../distributed/failure-modes.md), [CRDTs](../distributed/crdts.md) | Re-run [Raft](../labs/raft.md) with partitions, [2PC vs sagas](../labs/two-phase-commit.md), [CRDT playground](../labs/crdt.md) | [Payment system](../case-studies/payment-system.md), [Ticket booking](../case-studies/ticket-booking.md), [Collaborative editor](../case-studies/collaborative-editor.md); papers [Aurora](../papers/aurora.md), [Percolator](../papers/percolator.md); [Stripe](../real-world/stripe.md); extra practice: [Digital wallet](../case-studies/digital-wallet.md), [E-commerce checkout](../case-studies/ecommerce-checkout.md), [Stock exchange](../case-studies/stock-exchange.md), [Fraud detection](../case-studies/fraud-detection.md), [Hotel reservation](../case-studies/hotel-reservation.md), [Distributed counter](../case-studies/distributed-counter.md) | 2-page design doc: idempotent payment API with a ledger, reconciliation job and saga for refunds |
| 8 | Service architecture | [Microservices and DDD](../patterns/microservices.md), [Event-driven and CQRS](../patterns/event-driven.md), [Resilience](../patterns/resilience.md), [Multi-tenancy](../patterns/multi-tenancy.md) | [Queueing](../labs/queueing.md) with retries in mind, [Retry storms](../labs/retry-storm.md) | [News feed](../case-studies/news-feed.md), [Chat system](../case-studies/chat-system.md); [Discord](../real-world/discord.md), [Slack](../real-world/slack.md), [WhatsApp](../real-world/whatsapp.md); extra practice: [Community chat](../case-studies/community-chat.md), [Food delivery](../case-studies/food-delivery.md), [Video conferencing](../case-studies/video-conferencing.md), [Multiplayer game](../case-studies/multiplayer-game.md) | Bounded-context map plus a resilience review (timeouts, retries, breakers, bulkheads) for a 6-service system |
| 9 | Global scale and data platforms | [Multi-region and cells](../patterns/multi-region-cells.md), [Data pipelines](../patterns/data-pipelines.md) | [Availability](../labs/availability.md) with regions | [Ad click aggregation](../case-studies/ad-click-aggregation.md), [Metrics and monitoring](../case-studies/metrics-monitoring.md), [Leaderboard and top-K](../case-studies/leaderboard-top-k.md); papers [GFS and MapReduce](../papers/gfs-mapreduce.md), [Dremel](../papers/dremel.md); [Netflix](../real-world/netflix.md), [Amazon](../real-world/amazon.md), [LinkedIn](../real-world/linkedin.md); extra practice: [Recommendation system](../case-studies/recommendation-system.md), [Experimentation platform](../case-studies/experimentation-platform.md), [Data lakehouse](../case-studies/data-lakehouse.md) | Migration plan: single-region service to active-active in two regions, with phases, rollback points and data-consistency risks |
| 10 | Operating it | [Observability](../operations/observability.md), [SRE](../operations/sre.md), [Deployment](../operations/deployment.md), [Capacity and cost](../operations/capacity-cost.md), [Security](../operations/security.md), [Serverless and edge](../patterns/serverless-edge.md) | Re-run [Estimation](../labs/estimation-calculator.md) with cost, [Autoscaling](../labs/autoscaling.md) | [Video streaming](../case-studies/video-streaming.md), [File sync](../case-studies/file-sync.md), [Object store](../case-studies/object-store.md); papers [Borg](../papers/borg.md), [TAO and Memcache](../papers/tao-memcache.md), [Zanzibar](../papers/zanzibar.md); [Cloudflare](../real-world/cloudflare.md); extra practice: [Live streaming](../case-studies/live-streaming.md), [Feature flags](../case-studies/feature-flags.md), [CI/CD platform](../case-studies/ci-cd-platform.md), [Container orchestrator](../case-studies/container-orchestrator.md), [Distributed tracing](../case-studies/distributed-tracing.md), [Authentication and SSO](../case-studies/auth-sso.md), [Code judge](../case-studies/code-judge.md) | Monthly cost model (compute, storage, egress) for the video platform at 10M DAU, with the three biggest levers to cut it |
| 11 | Interview execution | [Interview hub](../interview/index.md), [45-minute playbook](../interview/playbook.md), [Signals by level](../interview/level-signals.md), [Trade-off cheat sheet](../interview/tradeoffs-cheatsheet.md), [Common mistakes](../interview/common-mistakes.md), [Mock transcript](../interview/mock-interview.md), [Geospatial indexing](../building-blocks/geospatial.md) | Any lab you scored weakest on, [Geohash](../labs/geohash.md) | [Ride hailing](../case-studies/ride-hailing.md), [Proximity service](../case-studies/proximity-service.md), [Web crawler](../case-studies/web-crawler.md); [Uber](../real-world/uber.md), [Shopify](../real-world/shopify.md), [Figma](../real-world/figma.md), [Airbnb](../real-world/airbnb.md); extra practice: [Maps and navigation](../case-studies/maps-navigation.md) | Two recorded 45-minute mocks, each with a scored rubric and gap list |
| 12 | Staff+ thinking | [Thinking like a staff+ architect](../interview/staff-principal.md), [Question bank](../interview/question-bank.md), [Cheat sheet](../reference/cheatsheet.md), [Glossary](../reference/glossary.md), [Papers hub](../papers/index.md) | [Vector search](../labs/vector-search.md); then teach any lab to someone else | [Web search engine](../case-studies/search-engine.md), [LLM inference platform](../case-studies/llm-serving.md), [RAG platform](../case-studies/rag-platform.md); redo your weakest earlier case; extra practice: [Authorization service](../case-studies/authorization-service.md), [Vector database](../case-studies/vector-database.md) | A real design review: write a 3–5 page design doc for a system at work (or a kata below) and get one person to critique it |

By the end you will have attempted the 26 core case studies at least once, run all 23 labs, read all fourteen paper
summaries and the twelve real-world architectures, and produced 12 written deliverables. Those deliverables
are your portfolio; reread them in week 12 and notice how your week-1 self reasoned. The 34 "extra practice" case studies bring the total to 60. They
do not fit in the weekly hours; use them as second-pass material after week 12, or in place of a core case
you already know well.

!!! warning "Do not skip the deliverables"
    Writing is where vague understanding gets exposed. If you cannot write two pages on why your
    payment API is idempotent, you will not be able to say it fluently under interview pressure
    either. At principal level, the written design doc *is* the job.

## Weekly mock-interview routine

From week 3 onward, do one mock per week. From week 9 onward, do two.

| Day | Activity | Time |
|---|---|---|
| Monday | Pick the prompt for the week (a case study you have not attempted, or a kata below). Do not read the case study. | 5 min |
| Wednesday | **Mock**: 45 minutes, timer, out loud, recorded (video or audio plus whiteboard). Use a partner as interviewer if possible; otherwise interview yourself using the follow-up questions at the end of the case study. | 45 min |
| Wednesday | **Self-score immediately** with the rubric below, before looking at any reference. | 15 min |
| Thursday | Watch or listen to the recording at 1.5×. Note filler, unstated assumptions, missing trade-offs, and time spent per phase. Then compare with the reference and update the gap list. | 45 min |
| Saturday | Targeted study on the top two gaps. Add flashcards for any fact you fumbled. | 60 min |
| Following Monday | Re-attempt last week's prompt in 25 minutes (compressed) before starting the new one. | 25 min |

### Self-scoring rubric

Score each dimension 1–4 (1 = missing, 2 = present but shallow, 3 = solid, 4 = would impress a
principal interviewer). See [Signals by level](../interview/level-signals.md) for what each level
looks like in more detail.

| Dimension | What a 4 looks like |
|---|---|
| Problem framing | Asked the 3–5 questions that change the architecture; stated assumptions and scope explicitly |
| Estimation | Numbers computed quickly, roughly right, and *used* to justify a decision (shard count, cache size, store choice) |
| High-level design | Clear diagram; read and write paths walked end to end; nothing unexplained on the board |
| Deep dives | Found the hardest 2–3 problems unprompted; compared at least two options for each with trade-offs |
| Failure handling | Covered slow, down and partitioned dependencies; blast radius; degradation modes |
| Evolution | Explained what breaks first at 10× and how to migrate without downtime |
| Communication | Drove the conversation, checked in with the interviewer, stayed on time, no dead air |

Aim for an average of 3 by week 8 and 3.5 by week 12. A single 1 in failure handling or framing
is usually enough to fail a senior loop, so fix those first.

## Using the Flashcards and Progress Tracker

**[Flashcards](flashcards.md)** cover the facts you must be able to produce instantly: latency
numbers, estimation constants, definitions, and the trade-off behind each major pattern. Use them
for 10 minutes a day, ideally on the days you do not do a mock. Mark cards you hesitate on as
"again", even if you eventually got them right; hesitation in an interview costs the same as not
knowing. Whenever a mock exposes a fumbled fact, that fact becomes a card.

**[Progress Tracker](progress.md)** keeps a checklist of every page, lab and case study, stored in
your browser. Tick items only when you have *produced* something: a page is done when you can
explain its "In one minute" box from memory; a case study is done when you have attempted it cold
and compared. Use the tracker on Mondays to pick the week's work and to spot sections you have
been avoiding.

## Design doc kata: 20 practice prompts

These prompts are deliberately different from the case studies so you cannot lean on a reference
answer. Each has constraints that force specific decisions. Treat each as a 45-minute interview
or, better, a 2-page design doc with a diagram, estimates, a data model, a failure table, and an
"alternatives considered" section. After each one, find the building-block and pattern pages that
cover the hard parts and compare.

1. **Feature-flag service.** 5,000 services evaluate flags on every request (2M evaluations/s
   total). Evaluation must add under 1 ms p99, so it must happen in-process. Flag changes must
   reach every instance within 10 s globally. The flag service going down must never take down a
   caller. *Exercises:* push vs pull config distribution, static stability, caching.
2. **Global session store.** 200M active sessions, 50K logins/s at peak, reads at 500K/s. A user
   must not be able to use a revoked session for more than 30 s anywhere in the world. Three
   regions. *Exercises:* replication, consistency vs latency, revocation lists.
3. **Webhook delivery platform.** 20K customers, 300M events/day, customer endpoints are slow or
   down 5% of the time. Deliver at least once, in order per customer resource, retry for 72 hours,
   and never let one slow customer delay the others. *Exercises:* per-tenant queues, backoff,
   head-of-line blocking, fairness.
4. **Distributed counter for "likes".** 1B posts, viral posts receive 100K likes/s, counts may lag
   by up to 5 s but must never go backwards for a viewer, and a user can like a post only once.
   *Exercises:* sharded counters, hot keys, idempotency, monotonic reads.
5. **Inventory reservation for a flash sale.** 10K units, 2M users arriving in the first 60 s, no
   overselling ever, reservations expire after 10 minutes unpaid. *Exercises:* contention,
   queuing users, atomic decrements, leases.
6. **Audit log service.** Every write in a 300-service company must be recorded (40K events/s),
   retained 7 years, tamper-evident, and queryable by user or resource within 2 s for the last 90
   days. *Exercises:* append-only storage, hash chaining, tiered storage, indexing cost.
7. **Multi-tenant SaaS database layer.** 50K tenants, the top 10 tenants generate 40% of load,
   one tenant must not degrade others, and the largest tenant must be movable without downtime.
   *Exercises:* tenant placement, cells, noisy neighbors, online migration.
8. **Email inbox search.** 500M mailboxes averaging 2 GB, new mail must be searchable within
   10 s, queries p99 under 300 ms, and a user's data must never appear in another user's results.
   *Exercises:* per-user index partitioning, inverted indexes, tiering cold mailboxes.
9. **Price alert system for a travel site.** 100M alerts ("tell me when NYC to LON drops below
   $400"), 50K price updates/s, alerts must fire within 1 minute of a qualifying change.
   *Exercises:* inverting the query (match updates to alerts), range indexes, fan-out.
10. **Code deployment system.** 3,000 services, 20K hosts across 4 regions, deploys must be
    progressive (canary, then 1 cell, then region by region), automatically rolled back on SLO
    regression, and the deploy system itself must survive a region loss. *Exercises:*
    orchestration state machines, health signals, blast radius.
11. **Rate-limited public API gateway.** 1M API keys, limits per key per minute and per day,
    1M RPS global, limiter adds under 2 ms, and a limiter outage must fail open for paid tiers and
    closed for free tiers. *Exercises:* token buckets, local vs global counters, failure policy.
12. **Image thumbnail service.** 2B images, 30 sizes requested on demand, 100K RPS reads, 95% CDN
    hit rate target, and origin compute must be bounded during a cache purge. *Exercises:* lazy
    generation, request coalescing, CDN tiers, thundering herd.
13. **Real-time multiplayer game lobby and matchmaking.** 5M concurrent players, match players of
    similar skill within 30 s, cross-region latency under 80 ms for matched players.
    *Exercises:* bucketing, regional sharding, latency-aware placement.
14. **Event ticketing waitlist with fairness.** For a 50K-seat event with 5M people in line,
    position must be fair (first come, first served from queue entry), and bots must not gain an
    advantage. *Exercises:* virtual waiting room, tokens, admission control, abuse.
15. **Recommendation candidate store.** Serve 500 candidate items per user for 300M users at 200K
    RPS with p99 under 50 ms, refreshed by a nightly batch job and an hourly streaming job.
    *Exercises:* bulk-loading key-value stores, versioned swaps, lambda vs kappa.
16. **Geo-replicated configuration store.** 10K keys, read by 100K processes, writes 10/s,
    linearizable writes, reads may be up to 5 s stale but a process must see its own writes.
    *Exercises:* consensus, leases, watch APIs, session guarantees.
17. **Usage-based billing pipeline.** 1M customers, 5B usage events/day, invoices must be exact
    (no double counting, no drops), and a late event up to 7 days old must still be billed.
    *Exercises:* exactly-once effects, deduplication, watermarks, reconciliation.
18. **Live comments on a sports stream.** 10M concurrent viewers on one stream, 50K comments/s,
    every viewer sees comments within 2 s, ordering is "roughly right". *Exercises:* fan-out at
    extreme scale, sampling, edge fan-out, WebSockets vs SSE.
19. **Secrets manager.** 100K services fetch secrets at startup and on rotation, secrets encrypted
    at rest with keys in an HSM-backed KMS, every access audited, and a full KMS outage must not
    stop running services. *Exercises:* envelope encryption, caching with TTL, static stability.
20. **Batch-to-streaming migration.** A nightly 6-hour ETL feeds finance dashboards; the business
    wants 5-minute freshness without breaking existing reports or doubling cost. Design the
    target and the 6-month migration path with parallel runs and cutover criteria.
    *Exercises:* stream processing, backfills, dual running, reversibility.

!!! example "How to grade a kata"
    For each prompt, write down before you start: the one decision you expect to be hardest, and
    the number you expect to dominate cost. After you finish, check whether you were right. Over
    20 katas, that prediction accuracy is a good proxy for architectural intuition.

## Further reading

- [The Design Framework](../start/framework.md): the step-by-step structure every attempt should follow.
- [The 45-Minute Playbook](../interview/playbook.md): time allocation and phrasing for the interview itself.
- [Question Bank](../interview/question-bank.md): more prompts, grouped by difficulty.
- [Resources](../reference/resources.md): books, courses and blogs to deepen the gaps you find.
- [Google SRE books](https://sre.google/books/): free, and the best source for writing realistic SLO and incident deliverables.
