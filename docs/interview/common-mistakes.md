# Common Mistakes

!!! abstract "In one minute"
    Most failed system design interviews are not failures of knowledge. They are failures of
    process (no requirements, no numbers, no deep dive), of judgment (over-engineering, a single
    consistency model for everything, an unexamined single point of failure) or of communication
    (silence, monologue, ignoring hints). This page catalogs 29 mistakes that interviewers see
    over and over, each with what it looks like from the interviewer's chair, why it costs you, and
    what to do instead. Most candidates have two or three signature mistakes. Record a mock
    interview, then use this page to find yours.

## How to use this page

Read the list once, then do a recorded mock with a question from the [Question Bank](question-bank.md).
Watch the recording and tick the mistakes you made. Pick the top two and do three more mocks
focused only on fixing them. Habit change beats knowledge accumulation here.

The mistakes are grouped by phase of the [45-Minute Playbook](playbook.md).

---

## Scoping and requirements

### 1. Jumping straight to the solution

**What it looks like.** The prompt is "design a ride-hailing service" and within 30 seconds the
candidate says "so we'll have a driver service and a rider service and use Kafka between them".

**Why it hurts.** You are designing for an unknown problem. Every later decision lacks a
justification, and the interviewer can't tell whether you would do the same thing on a real team.
It's also the single most common reason interviewers write "lacks structure".

**Do this instead.** Spend the first five minutes on requirements and say so explicitly: "Before
designing, let me pin down scope and scale." Even if you already know the "standard" design, the
requirements are what make *this* design defensible.

### 2. Asking questions without deciding anything

**What it looks like.** Fifteen questions in a row: "How many users? Which countries? Mobile or
web? What about payments? Do we need ratings?" The interviewer answers "you decide" to most of them.

**Why it hurts.** Requirements gathering is about producing a scoped problem, not a questionnaire.
Endless questions burn the clock and look like stalling.

**Do this instead.** Ask the 4–6 questions whose answers change the design, and for the rest state
an assumption: "I'll assume global users and design the core flows in one region first; shout if you
want multi-region from the start."

### 3. No non-functional requirements

**What it looks like.** Clear features, no targets for latency, availability, durability or scale.

**Why it hurts.** Non-functional requirements decide the architecture. "Users can send messages" is
satisfied by a single Postgres instance; "500K messages per second at p99 under 200 ms across
regions" is not. Without them you can't justify anything you build.

**Do this instead.** Always state scale (DAU, QPS), latency (p99 targets per operation),
availability (99.9% vs 99.99%), durability and consistency. See
[Availability, SLIs, SLOs & SLAs](../foundations/availability-slos.md).

### 4. Not stating the consistency requirement

**What it looks like.** The candidate never says whether a read after a write must see that write,
or whether two users can see different values.

**Why it hurts.** Consistency is the requirement that most often makes a design right or wrong. A
booking system that allows two people to reserve the same seat is broken regardless of how well
it scales. Interviewers also use it as a seniority signal.

**Do this instead.** State consistency per data type: "Seat reservation needs linearizable
writes; seat map display can be seconds stale; reviews are eventually consistent." See
[Consistency Models](../distributed/consistency-models.md).

### 5. Designing everything in scope

**What it looks like.** "Design YouTube" turns into upload, transcoding, recommendations, comments,
search, ads, live streaming, monetization, and copyright detection, each with two boxes.

**Why it hurts.** Breadth without depth gives the interviewer nothing to evaluate. Ten shallow
components score worse than three deep ones.

**Do this instead.** Pick the 2–3 core flows and write an explicit out-of-scope list: "I'll design
upload and playback. Recommendations, comments and ads are out of scope unless you'd like one
of them."

---

## Estimation

### 6. No numbers at all

**What it looks like.** The design proceeds without any estimate of traffic, storage or bandwidth.

**Why it hurts.** You can't justify sharding, caching or a particular store without knowing the
load. "We'll shard the database" for a 50 GB dataset is over-engineering; "a single Postgres" for
100K writes per second is wrong. Without numbers, both look the same.

**Do this instead.** Spend 3–4 minutes on [estimation](../foundations/estimation.md): QPS average
and peak, storage over time, working set for cache, bandwidth if media is involved.

### 7. Numbers that never get used

**What it looks like.** A careful estimate on the board, then a design that ignores it.

**Why it hurts.** It signals estimation is a ritual, not a tool. Interviewers notice when you
computed 3 TB of storage and then proposed sharding across 64 nodes for no stated reason.

**Do this instead.** End every estimate with a conclusion: "So storage fits on one node, the read
rate needs a cache, and bandwidth is the real cost driver." Refer back to the numbers when you
make decisions.

### 8. False precision and slow arithmetic

**What it looks like.** Computing 86,400 × 365 × 1.37 on the board, or spending four minutes on a
calculation that changes nothing.

**Why it hurts.** Time is the scarcest resource in the interview. Precision beyond one significant
figure rarely changes a design decision.

**Do this instead.** Use round numbers: a day is about 10⁵ seconds, a year about 3 × 10⁷.
Round aggressively and say so. Practice with the [Estimation Calculator](../labs/estimation-calculator.md)
until order-of-magnitude reasoning is fast.

---

## Architecture

### 9. Buzzword soup

**What it looks like.** "We'll put Kafka here, Redis there, Cassandra for storage, Elasticsearch for
search, Kubernetes for orchestration, and a service mesh." No reason given for any of them.

**Why it hurts.** Naming technologies is not design. Interviewers will ask "why Cassandra?" and if
the answer is "it scales", the candidate has signaled that they know names but not mechanisms.

**Do this instead.** Describe the *capability* you need first, then optionally name an example:
"I need an append-only, partitioned log with multiple consumers and replay, something like Kafka."
Be ready to explain the mechanism. See the [Trade-off Cheat Sheet](tradeoffs-cheatsheet.md).

### 10. Over-engineering v1

**What it looks like.** A startup-scale internal tool designed with multi-region active-active,
CQRS, event sourcing, 12 microservices and a custom consensus layer.

**Why it hurts.** It shows poor judgment about cost and complexity, the single most important
staff-level skill. Every component you add is a component someone operates at 3 a.m.

**Do this instead.** Design for the stated scale with headroom of about 10×, and describe what
you'd change at 100×. "For v1, a single-region Postgres with read replicas is enough. Here's what
would trigger sharding."

### 11. Under-engineering for the stated scale

**What it looks like.** A single database server for 1 million writes per second, or a single
WebSocket server for 100 million concurrent connections.

**Why it hurts.** It suggests the candidate doesn't know the limits of the components. A
well-indexed relational primary handles roughly 5K–20K writes per second; a connection server
handles on the order of 100K–1M idle connections.

**Do this instead.** Know the [numbers to remember](../foundations/latency-numbers.md) and check
each component against the estimate: "One primary handles about 10K writes a second, we need 200K,
so we need roughly 20–40 partitions with headroom."

### 12. Ignoring the write path

**What it looks like.** A detailed read path with caching and CDN, and the write path is "the
service writes to the database".

**Why it hurts.** The write path is where most correctness problems live: ordering, duplicates,
transactions, replication lag, cache invalidation. It's also usually harder to scale.

**Do this instead.** Walk the write path first, step by step, including what happens on retry and
how the write propagates to caches, indexes and replicas.

### 13. Unaddressed single points of failure

**What it looks like.** One load balancer, one database primary with no replica, one ID allocator,
one queue broker, drawn as single boxes and never discussed.

**Why it hurts.** It suggests failure isn't part of your mental model. At senior levels and above,
interviewers expect you to find SPOFs without being asked.

**Do this instead.** After the high-level design, walk each box and say how it survives the loss of
one instance and what the failover time is. See [Failure Modes](../distributed/failure-modes.md)
and the [Availability lab](../labs/availability.md).

### 14. A box called "the service"

**What it looks like.** A diagram where one box labeled "backend" or "service" does all the
interesting work, with arrows to a database.

**Why it hurts.** All the hard problems are hidden inside that box. The interviewer can't evaluate
what isn't shown.

**Do this instead.** Split by responsibility and scaling profile: ingestion vs query, real-time vs
batch, stateful vs stateless. Each box should have one clear job you can describe in a sentence.

### 15. Ignoring the data model

**What it looks like.** "We'll store it in a database" without tables, keys or access patterns.

**Why it hurts.** The data model determines the store, the partition key, the indexes and most
performance characteristics. Choosing a store without a data model is guessing.

**Do this instead.** Write down the main entities, their primary keys, and the 2–3 most important
access patterns. Choose the partition key from the access patterns. See
[Partitioning](../building-blocks/partitioning.md).

### 16. Cache as a magic speed-up

**What it looks like.** "Add a cache" in front of everything without discussing hit rate,
invalidation, consistency, or cold-start behavior.

**Why it hurts.** Caches introduce staleness, stampedes and a new failure mode where losing the
cache overloads the database. An interviewer will almost always ask about invalidation.

**Do this instead.** Say what is cached, the expected hit rate, the invalidation strategy, and what
happens when the cache is empty. See [Caching](../building-blocks/caching.md).

### 17. Exactly-once wishful thinking

**What it looks like.** "Kafka gives us exactly-once, so no duplicates."

**Why it hurts.** End-to-end exactly-once requires idempotent or transactional sinks. Interviewers
probe this specifically because many candidates get it wrong, and duplicate charges or double
counts are real production incidents.

**Do this instead.** Assume at-least-once delivery and design idempotent consumers: idempotency
keys, deduplication tables, upserts, or transactional writes of output and offset together. See
[Queues, Pub/Sub & Logs](../building-blocks/messaging.md).

---

## Depth and trade-offs

### 18. Decisions without trade-offs

**What it looks like.** "We'll use NoSQL." Full stop.

**Why it hurts.** Trade-off reasoning is the core skill being tested. A decision without its cost
gives the interviewer nothing to grade.

**Do this instead.** Use the four-part form: decision, driving requirement, cost, when you'd switch.
"Wide-column store because writes are 50K per second keyed by user; we lose joins and ad-hoc
queries, which is fine because analytics go to the warehouse."

### 19. Gold-plating one component

**What it looks like.** Twenty minutes on the perfect sharding scheme while the rest of the system
is three unexplained boxes and the interviewer has no idea how a request flows.

**Why it hurts.** An unbalanced interview leaves rubric dimensions empty. The interviewer can't
award points for architecture, failure handling or operations they never saw.

**Do this instead.** Finish the end-to-end high-level design before any deep dive. Timebox deep
dives to about seven minutes each, then explicitly move on.

### 20. Staying shallow everywhere

**What it looks like.** The design is complete but every component is described at the level of
"this service handles matching".

**Why it hurts.** At senior levels, depth is a required signal. Interviewers need to see that you
can reason about data structures, algorithms, protocols, or storage internals.

**Do this instead.** Pick the hardest component and go two levels down: the data structure (a
geohash grid or a quadtree), the algorithm (how matching ranks candidates), the failure behavior
(what happens when the matching service's in-memory index is rebuilding).

### 21. Ignoring hot spots and skew

**What it looks like.** Partitioning by user ID and assuming uniform load, in a system where some
users have 100 million followers.

**Why it hurts.** Real workloads are Zipfian. Hot keys, celebrity users, viral content and
time-based hot partitions are among the most common scaling failures in production.

**Do this instead.** Ask "what is the hottest key and how hot is it?" for every partitioned store.
Mitigations include key splitting, local caching, request coalescing and special handling for
heavy hitters.

---

## Reliability and operations

### 22. Happy path only

**What it looks like.** The interview ends without discussion of what happens when anything fails.

**Why it hurts.** Production systems spend much of their engineering effort on failure. Its absence
caps your level signal at mid level regardless of the quality of the rest.

**Do this instead.** Reserve five minutes for failures. For each critical component: what happens
when it's slow, down or partitioned; blast radius; detection; mitigation. See
[Resilience Patterns](../patterns/resilience.md).

### 23. Retries without limits

**What it looks like.** "If it fails, we retry."

**Why it hurts.** Unbounded retries turn a partial outage into a total one: retry storms multiply
load exactly when the system is weakest. Experienced interviewers will ask "how many times, how
fast?"

**Do this instead.** Retries with exponential backoff and jitter, a retry budget, timeouts shorter
than the caller's, idempotency so retries are safe, and circuit breakers to stop retrying a dead
dependency. See [Amazon Builders' Library](../real-world/amazon.md) for well-known writing on this.

### 24. No observability or deployment story

**What it looks like.** No mention of metrics, alerting, rollout or rollback.

**Why it hurts.** At staff level, how a system is operated is part of its design. A design you
can't observe or roll back is not finished.

**Do this instead.** Name 2–3 SLIs and their SLOs, what you'd alert on, and how you'd deploy
(canary, progressive rollout, feature flags). See [Observability](../operations/observability.md)
and [Deployment](../operations/deployment.md).

### 25. Ignoring cost

**What it looks like.** Replicating petabytes to five regions, or keeping every event forever in
hot storage, without mentioning money.

**Why it hurts.** Cost is a real design constraint, and senior engineers are expected to reason
about it. Egress, storage tiers and idle capacity often dominate a large system's bill.

**Do this instead.** Mention the dominant cost driver and one lever: "Bandwidth is the biggest
cost, so CDN offload ratio is the key metric; old video moves to cold storage after 90 days." See
[Capacity, Performance & Cost](../operations/capacity-cost.md).

---

## Communication

### 26. Silent thinking

**What it looks like.** Thirty seconds or more of silence while the candidate thinks or draws.

**Why it hurts.** The interviewer can only grade what they hear. Silence also makes it impossible
for them to help you when you're heading the wrong way.

**Do this instead.** Think out loud, even when uncertain: "I'm weighing two options for the
partition key. User ID gives locality but celebrity hot spots; post ID spreads load but makes
'all posts by user' a scatter-gather." If you need silence, ask for it with a time box.

### 27. Not checking in (or checking in constantly)

**What it looks like.** Either a 20-minute monologue that ignores the interviewer's attempts to
redirect, or "Is that OK? Should I continue? Is this what you want?" every 60 seconds.

**Why it hurts.** The first misses hints and signals the candidate wouldn't collaborate in a design
review. The second signals the candidate can't drive and needs approval.

**Do this instead.** Check in at phase boundaries: after requirements, after the high-level
design, and when choosing deep dives. Between those, drive.

### 28. Defending every decision to the death (or abandoning it instantly)

**What it looks like.** Either arguing with every challenge, or reversing course at the slightest
pushback: "Oh, you're right, let's not use a cache."

**Why it hurts.** Both suggest you don't actually understand the trade-off. Interviewers push back
to see if you can reason about the merits.

**Do this instead.** Restate the concern, evaluate it with numbers, and then either defend with
reasons or update with reasons. "Given 10K reads a second I'd keep the cache; at 100K I'd agree we
need a different approach." See [Handling pushback](playbook.md#handling-pushback).

---

## AI system prompts

### 29. Treating the model as a magic box

**What it looks like.** "We send it to the LLM and it answers", or an agent with ten tools in the first five
minutes. No token cost, no way to measure quality, no limit on what the model can do.

**Why it hurts.** It hides the hard part, the same way "the service" does. The model is the one component that
can be wrong without returning an error, and its cost grows with every token you send.

**Do this instead.** Say what goes into the prompt and how many tokens that is, how you would detect a bad answer
before and after release, what happens when the provider is slow or down, and what the model is *not* allowed to
do. Start with one call, and justify every step toward an [agent](tradeoffs-cheatsheet.md#40-llm-workflow-vs-agent).
See [RAG Platform](../case-studies/rag-platform.md).

---

## Self-audit checklist

Use this after every mock interview.

- [ ] Restated the problem and spent no more than ~5 minutes on requirements
- [ ] Stated non-functional requirements as numbers, including consistency per data type
- [ ] Wrote an out-of-scope list
- [ ] Estimated QPS, storage and memory and stated the "so what"
- [ ] Defined the API and the data model with keys and access patterns
- [ ] Walked both the write path and the read path end to end
- [ ] Every major decision stated with its cost
- [ ] Went genuinely deep on at least one component
- [ ] Identified and mitigated single points of failure and hot spots
- [ ] Discussed failures, observability and rollout
- [ ] For AI prompts: token cost, evaluation plan and limits on model actions stated
- [ ] Described evolution at 10× and 100×
- [ ] Thought out loud, checked in at phase boundaries, summarized at the end

!!! tip "Principal's lens"
    Nearly every mistake on this page also shows up in real design docs. "No numbers", "no
    consistency requirement", "happy path only" and "decisions without trade-offs" are the four
    most common reasons a design review sends a doc back. Practicing against this list improves
    your interviews and your day job at the same time.

## Check yourself

??? question "You realize at minute 30 that you never discussed the write path. What do you do?"
    Say it directly: "I want to make sure I cover the write path, since that's where the
    correctness risks are." Walk it in two or three minutes, focusing on ordering, retries and
    propagation to caches and indexes. Naming the gap yourself is far better than having the
    interviewer find it.

??? question "Why is 'we'll add a cache' a weak statement on its own?"
    Because a cache adds staleness, invalidation complexity, stampede risk on cold start, and a
    failure mode where losing it overloads the database. A strong statement includes what's cached,
    expected hit rate, invalidation strategy and behavior when the cache is empty.

??? question "How do you avoid over-engineering while still showing you can handle scale?"
    Design v1 for the stated scale with roughly 10× headroom, then describe explicitly what breaks
    first at 100× and how you'd evolve. That shows judgment and scale knowledge together.

??? question "What's the difference between being driven and checking in appropriately?"
    Checking in happens at phase boundaries and offers the interviewer a choice while you propose
    a default ("I'd go deep on X next, unless you prefer Y"). Being driven means waiting for the
    interviewer to tell you what to do next.
