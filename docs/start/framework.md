# The Design Framework

!!! abstract "In one minute"
    Every case study on this site, and every strong design interview, follows the same arc:
    **clarify → estimate → API → data model → high-level design → deep dives → bottlenecks and wrap-up.**
    The framework is not a script to recite; it is a way to make sure you solve the *right* problem,
    at the *right* scale, and spend your limited time on the parts that are genuinely hard. This page
    gives the steps, time budgets for a 45-minute interview and a real design review, a catalog of
    clarifying questions, a fully worked compact example (Pastebin), a printable checklist and the
    anti-patterns that sink otherwise good engineers.

## Why a framework

Design problems are deliberately underspecified. "Design a chat system" could mean a 1:1 messenger for a
startup or a global platform with billions of users, end-to-end encryption and channels with 500K
members. Without a structure you either dive into a favorite technology too early, or wander between
topics and run out of time before the interesting part.

A framework buys you three things:

1. **Coverage.** You will not forget the API, the data model or failure handling.
2. **Pacing.** You know when to stop estimating and start drawing.
3. **Signal.** Interviewers and reviewers can follow your reasoning, which is most of what they are
   evaluating.

It is the same structure as a good design document at a large company: context and goals, requirements,
scale, proposed design, alternatives considered, risks, and rollout. The interview is a compressed,
spoken design doc.

## The steps

```mermaid
flowchart LR
    S1["1. Clarify<br/>scope + requirements"] --> S2["2. Estimate<br/>QPS, storage, bandwidth"]
    S2 --> S3["3. API<br/>contracts"]
    S3 --> S4["4. Data model<br/>entities + access patterns"]
    S4 --> S5["5. High-level design<br/>boxes + read/write paths"]
    S5 --> S6["6. Deep dives<br/>2-3 hardest parts"]
    S6 --> S7["7. Bottlenecks<br/>failures + evolution"]
    S7 -.->|"new constraint found"| S1
```

The dotted arrow matters: real design is iterative. A deep dive that reveals a hot partition may send you
back to change the data model. Say so out loud when it happens; that is a strength, not a stumble.

### Time budgets

| Step | 45-min interview | Real design review (1–2 week cycle) |
|---|---|---|
| 1. Clarify scope and requirements | 5 min | Days: interview stakeholders, write goals and **non-goals**, get sign-off |
| 2. Estimate | 3–5 min | Capacity model from production data, growth forecast, cost estimate |
| 3. API | 3–5 min | Full interface spec, versioning and compatibility plan, review with consumers |
| 4. Data model | 3–5 min | Schema, access patterns, migration plan, data ownership and retention |
| 5. High-level design | 8–10 min | Architecture diagram, request flows, **alternatives considered** with reasons |
| 6. Deep dives | 12–15 min | Prototypes or load tests of the riskiest assumption; security, privacy review |
| 7. Bottlenecks, failures, wrap-up | 3–5 min | Failure mode analysis, SLOs, observability, rollout and rollback plan, open questions |

In the interview, the interviewer often steers the deep dives. In a design review, you choose them, and
the review meeting itself (often 30–60 minutes) is spent almost entirely on step 6 and the alternatives —
reviewers read the doc beforehand.

## Step 1 — Clarify the problem

Spend the first minutes turning a vague prompt into a scoped problem. Aim for **3–5 core functional
requirements** and an explicit list of what is out of scope, plus the non-functional requirements that
will shape the design.

### Catalog of clarifying questions

| Dimension | Questions to ask | Why it changes the design |
|---|---|---|
| **Users and use cases** | Who uses it — consumers, businesses, internal services? What are the top 3 actions? Web, mobile, API? | Determines the critical paths you optimize |
| **Scale** | How many DAU/MAU? How many items created per day? Growth expected in 1–3 years? | 1K vs 100M users is a different architecture |
| **Read/write ratio** | Read-heavy (feeds, catalogs) or write-heavy (logging, metrics, chat)? | Caching and replicas vs partitioned write paths |
| **Latency** | Interactive (< 200 ms p99)? Near-real-time (seconds)? Batch (hours)? | Sync vs async, precomputation, colocation |
| **Consistency** | Must users see their own writes immediately? Can others see stale data for seconds? Any invariants (no double-booking, no negative balance)? | Strong consistency and transactions vs eventual consistency and caching |
| **Durability** | Can we ever lose an acknowledged write? Is losing a few seconds of data on disaster acceptable (RPO)? | Sync replication, WAL, backups, cost |
| **Availability** | What is the SLO? What happens to the business if it is down for an hour? | Redundancy level, multi-zone vs multi-region |
| **Geography** | Users in one country or global? Data residency rules? | Regions, CDNs, replication topology |
| **Data characteristics** | Object sizes? Retention period? Hot vs cold access? Is data mutable? | Storage tiering, store choice |
| **Compliance and security** | PII, payments (PCI DSS), health data, right to deletion, audit logs? | Encryption, isolation, deletion pipelines |
| **Cost** | Is cost a primary constraint? Who pays per request? | Managed vs self-run, egress and storage choices |
| **Existing context** | Greenfield or replacing something? Existing infra we must use? Team size? | Migration path, build vs buy |

You will not ask all of these. Ask the 4–6 that change the design for *this* problem, then state
assumptions for the rest: "I'll assume 100M DAU and eventual consistency for feed contents; tell me if you
want otherwise."

### Write requirements down

```text
Functional:   1) create paste  2) read paste by URL  3) expiry  (out of scope: editing, search)
Non-functional: 99.9% read availability, p99 read < 200 ms, durable once acknowledged
Scale:        1M new pastes/day, 10:1 read:write, avg 10 KB, max 1 MB
```

Keeping this visible lets you, and the interviewer, check every later decision against it.

## Step 2 — Estimate

Apply the [estimation method](../foundations/estimation.md): average and peak QPS for reads and writes,
storage over the retention period with replication, bandwidth, cache memory, and rough server counts.
Keep it to 3–5 minutes and **end each number with a consequence**: "30 writes/s peak — one relational
primary is plenty," or "6 Tbps of egress — this is a CDN problem."

If the numbers do not change any decision, say so briefly and move on. If the interviewer says "don't
worry about estimates," do one sentence of scale reasoning anyway; it anchors your choices.

## Step 3 — API

Define the external contract before the internals. For each core use case, one endpoint or RPC:

- Method and path (or RPC name), request fields, response fields, status codes.
- Pagination style (cursor, not offset, for large or changing lists).
- Idempotency for writes that clients will retry (an `Idempotency-Key` header).
- Auth model (who is the caller?), rate limits.

Keep it to the 3–5 calls that matter. Choose REST, gRPC, GraphQL, or WebSockets deliberately; see
[API design](../foundations/api-design.md) for the trade-offs.

## Step 4 — Data model

List entities, their key fields, and — most important — the **access patterns**: which queries must be
fast, at what QPS. Then choose a store that fits the access patterns, not the other way round:

- Relational for multi-entity transactions, flexible queries, and moderate scale.
- Key-value or wide-column for massive scale with known access patterns by key.
- Object storage for large blobs; keep only metadata in the database.
- Search index, time-series DB, graph store when the queries demand it.

State the **partition key** if you expect to shard, and check it against hot spots. See
[relational databases](../building-blocks/databases-relational.md),
[NoSQL](../building-blocks/databases-nosql.md) and
[partitioning](../building-blocks/partitioning.md).

## Step 5 — High-level design

Draw the minimal set of boxes that satisfies the functional requirements: clients, edge (DNS, CDN, load
balancer), stateless services, data stores, async workers and queues. Then **walk through the write path
and the read path** end to end, naming the protocol and data on each arrow.

Rules of thumb:

- Start simple — one service, one database — and add components only when a requirement or a number
  demands it. Say which requirement each new box serves.
- Separate read and write paths when their scale or latency differs by an order of magnitude.
- Put anything slow, retryable, or fan-out-heavy behind a [queue](../building-blocks/messaging.md).
- Keep services stateless so they scale horizontally behind a
  [load balancer](../building-blocks/load-balancing.md).

## Step 6 — Choose and run the deep dives

You cannot go deep everywhere. Pick the 2–3 parts where the problem is actually hard. Good ways to choose:

| Signal | Example deep dive |
|---|---|
| A number from step 2 is extreme | 6 Tbps egress → CDN strategy; 1M writes/s → partitioned ingest |
| A correctness invariant exists | Double-booking in ticketing → locking, idempotency, transactions |
| Skew or hot spots | Celebrity users, viral content → caching, request coalescing, hybrid fan-out |
| A component is a single point of failure | ID generation, leader election, the primary database |
| The interviewer keeps returning to a topic | Follow their lead — they are telling you where the signal is |

For each deep dive: state the problem, lay out 2–3 options, compare them in a small table (latency,
consistency, complexity, cost, failure behavior), **pick one and say why**, and name what would make you
switch.

## Step 7 — Bottlenecks, failures and wrap-up

In the last minutes:

- **What breaks first at 10x?** Name it and the fix (add read replicas, shard by user ID, move to a
  log-based pipeline).
- **Failure walk-through.** For each stateful component: what if it is slow, down, or partitioned? What
  is the blast radius? How do you detect it?
- **Operations.** SLOs, key metrics and alerts, deploy and rollback, data migration.
- **Summary.** Restate the design in three sentences and the main trade-offs you chose. Mention what you
  would do with more time.

## Worked example: design Pastebin

A compact run of the whole framework. The [URL shortener case study](../case-studies/url-shortener.md)
covers a close cousin in more depth.

### 1. Clarify

| Question | Assumed answer |
|---|---|
| Core actions? | Create a text paste, read it by URL, optional expiry. Out of scope: editing, search, comments. |
| Accounts? | Anonymous allowed; logged-in users can list and delete their pastes. |
| Size limits? | Max 1 MB per paste; average ~10 KB. |
| Expiry? | Options: 1 hour, 1 day, 1 week, 1 month, never. Default 1 month. |
| Scale? | 1M new pastes/day; reads 10x writes; viral pastes possible. |
| Consistency? | A paste must be readable immediately after creation by its creator (read-your-writes). |
| Availability and durability? | Reads 99.9%; no loss of acknowledged pastes. |
| Privacy? | Unlisted by default (URL is the secret); IDs must not be guessable. |

### 2. Estimate

- **Writes:** \( 10^6 / 10^5 = 10 \) writes/s avg, ~30 peak.
- **Reads:** 10M/day → 100 RPS avg, ~300 peak; a viral paste could add 10K RPS on **one key**.
- **Content storage:** \( 10^6 \times 10 \text{ KB} = 10 \) GB/day → 3.65 TB/year → ~18 TB over
  5 years (object storage handles replication internally).
- **Metadata:** ~200 B/paste → 200 MB/day → ~365 GB over 5 years — fits one relational database.
- **Bandwidth:** reads \( 100 \times 10 \text{ KB} = 1 \) MB/s avg; trivial.
- **Cache:** ~2M distinct pastes read per day; 20% hot → \( 4 \times 10^5 \times 10 \text{ KB} = 4 \) GB
  — one cache node.
- **IDs:** 5 years × 365M = ~1.8B pastes. Base62 with 8 characters gives
  \( 62^8 \approx 2.2 \times 10^{14} \) — about 120,000x headroom, which also makes random guessing
  impractical.

**Consequence:** scale is modest. The interesting problems are the hot-key spike, expiry at volume,
unguessable IDs, and abuse — not raw throughput.

### 3. API

```http
POST /v1/pastes
Content-Type: application/json
Idempotency-Key: 6f1c...

{ "content": "...", "expires_in": "1w", "syntax": "python", "visibility": "unlisted" }

201 Created
{ "id": "aZ3kP9xQ", "url": "https://paste.example/aZ3kP9xQ",
  "expires_at": "2027-01-02T10:00:00Z", "delete_token": "..." }

GET /v1/pastes/{id}          -> 200 { id, content, syntax, created_at, expires_at } | 404 | 410
GET /raw/{id}                -> 200 text/plain (CDN-cacheable)
DELETE /v1/pastes/{id}       -> 204 (requires owner auth or delete_token)
```

The `Idempotency-Key` makes client retries safe: a retried create returns the original paste instead
of creating a duplicate.

### 4. Data model

```mermaid
erDiagram
    USER ||--o{ PASTE : "owns"
    USER {
        bigint user_id
        string email
        timestamp created_at
    }
    PASTE {
        string paste_id
        bigint owner_id
        string content_key
        int size_bytes
        string syntax
        timestamp created_at
        timestamp expires_at
        string delete_token_hash
    }
```

- **Metadata** in a relational database (PostgreSQL): `paste_id` primary key, index on `expires_at` for
  cleanup, index on `owner_id` for "my pastes." ~365 GB over 5 years: one primary plus replicas.
- **Content** in object storage keyed by `paste_id`: cheap, durable, effectively unlimited, and lets
  the database stay small. Trade-off: a read needs two lookups (metadata + blob), hidden by caching.
  Alternative: inline pastes under ~4 KB in the database row to save a hop for the common small case.

### 5. High-level design

```mermaid
flowchart LR
    C["Client"] --> CDN["CDN<br/>caches GET /raw"]
    CDN --> LB["Load balancer"]
    LB --> API["Paste API<br/>stateless, N instances"]
    API --> RC["Cache<br/>hot pastes"]
    API --> DB[("Postgres primary<br/>+ read replicas")]
    API --> OS[("Object storage<br/>paste content")]
    API -->|"abuse scan event"| Q["Queue"]
    Q --> W["Workers<br/>abuse scan, cleanup"]
    W --> DB
    W --> OS
```

**Write path:** API validates size and rate limits → generates a random 8-character base62 ID → writes
content to object storage → inserts the metadata row with `INSERT ... ON CONFLICT DO NOTHING` (retry
with a new ID on the rare collision) → returns the URL → publishes an async abuse-scan event. Writing
the blob first means a crash never leaves metadata pointing at missing content; orphaned blobs are
cleaned up later.

**Read path:** CDN → on miss, API → cache → on miss, metadata from a replica (fall back to the primary
if the row is not found, which covers replication lag for read-your-writes) → check `expires_at` (return
410 if expired) → fetch content from object storage → populate cache → respond with
`Cache-Control` set to the remaining lifetime.

### 6. Deep dives

=== "Hot pastes"

    A paste linked from a popular site can draw 10K+ RPS to one key. Pastes are **immutable**, which
    makes caching easy: serve `GET /raw/{id}` from the CDN with `Cache-Control: max-age` bounded by
    the expiry time. Behind the CDN, request coalescing (one origin fetch per key per cache node)
    prevents a thundering herd on a miss. Deletes need a CDN purge call, so delete becomes
    "mark deleted + purge"; a few seconds of stale reads after delete is an accepted trade-off.

=== "Expiry at volume"

    Options: (a) check `expires_at` on every read (always correct, no cleanup), (b) a background
    sweeper that deletes rows by the `expires_at` index in small batches, (c) object storage lifecycle
    rules. Decision: **(a) for correctness plus (b) for space reclamation**, with lifecycle rules as a
    safety net. Batch deletes (e.g., 1,000 rows at a time) avoid long locks and replication lag spikes.
    ~1M expirations/day is ~12/s — easy if spread out, painful if all "1 month" pastes expire at the
    same moment, so add jitter.

=== "IDs and privacy"

    A sequential counter encoded in base62 is compact but **enumerable**: anyone can walk all pastes.
    Random 8-character IDs (~47 bits of entropy) are unguessable in practice and need no coordination.
    Collision probability is tiny (at 1.8B stored IDs, each new ID collides with probability
    ~\( 1.8 \times 10^9 / 2.2 \times 10^{14} \approx 10^{-5} \)), and the conditional insert handles
    it. See [unique ID generation](../building-blocks/id-generation.md).

=== "Abuse"

    Pastebins attract leaked credentials and malware. Rate-limit creates per IP and per account
    ([rate limiting](../building-blocks/rate-limiting.md)), scan content asynchronously, and support
    takedown. Async scanning keeps write latency low; the trade-off is a short window where bad content
    is reachable.

### 7. Bottlenecks and wrap-up

- **At 10x (10M pastes/day):** still ~100 writes/s and ~3.6 TB metadata over 5 years. Add replicas; consider
  partitioning metadata by `paste_id` hash only past ~100x.
- **Failures:** object storage slow → serve from cache/CDN, fail writes fast with a retryable error;
  primary down → automatic failover (writes unavailable ~30 s, reads continue from replicas); cache
  down → origin load rises ~10x at a 90% hit rate (~30 → ~300 RPS at peak, more if a viral paste
  misses the CDN) — the DB and object store can absorb that, which is worth verifying.
- **SLOs:** read availability 99.9% and p99 < 200 ms measured at the load balancer; write success 99.9%.
- **Summary:** stateless API, metadata in Postgres, content in object storage, CDN for immutable reads,
  random IDs for privacy, lazy-plus-sweeper expiry. The main trade-offs: two-hop reads hidden by caching,
  and seconds of staleness after deletes in exchange for CDN offload.

## Printable checklist

- [ ] Restated the problem and listed 3–5 core functional requirements
- [ ] Stated what is explicitly out of scope
- [ ] Asked about scale, read/write ratio, latency, consistency, durability, geography
- [ ] Wrote non-functional requirements as numbers (SLO, p99, RPO)
- [ ] Estimated average and peak QPS for reads and writes
- [ ] Estimated storage with retention and replication, plus bandwidth and cache memory
- [ ] Turned every estimate into a design consequence
- [ ] Defined the core API calls, including idempotency and pagination
- [ ] Listed entities and access patterns; chose stores with reasons; named partition keys
- [ ] Drew a high-level diagram and walked the write path and the read path
- [ ] Picked 2–3 deep dives based on the hardest parts, compared options, made decisions
- [ ] Checked for hot keys, single points of failure, and consistency invariants
- [ ] Walked through failures of each stateful component and the blast radius
- [ ] Named what breaks first at 10x and how the design evolves
- [ ] Mentioned SLOs, observability, deploy and rollback
- [ ] Summarized the design and its main trade-offs

## Anti-patterns

| Anti-pattern | What it looks like | Do this instead |
|---|---|---|
| **Jumping to the solution** | "We'll use Kafka and Cassandra" in minute one | Clarify and estimate first; let requirements pick technology |
| **Requirement sprawl** | Designing 12 features shallowly | Scope to 3–5 core features; park the rest explicitly |
| **Estimation theater** | Ten minutes of arithmetic that changes nothing | 3–5 minutes, then "therefore …" |
| **Buzzword architecture** | Boxes named after products with no explanation of why | Explain the mechanism and the trade-off for each component |
| **Diagram without flows** | A box diagram never walked through | Trace a write and a read request across every arrow |
| **One-size consistency** | Everything strongly consistent, or everything eventual | Decide per data type: balances strong, like counts eventual |
| **Ignoring failure** | Happy path only | For each stateful component, ask: slow, down, partitioned? |
| **Premature scale** | Sharding a 10 GB dataset, multi-region for an internal tool | Design for current scale plus 10x, and describe the path to 100x |
| **Monologue** | 20 minutes without checking in | Pause at each step: "Does this match what you had in mind?" |
| **Defending instead of adapting** | Arguing when the interviewer adds a constraint | Treat new constraints as gifts; revise the design visibly |

!!! tip "Principal's lens"
    At principal level the framework expands in two directions. **Upstream:** the most valuable
    clarifying question is often "what problem are we really solving, and what happens if we do
    nothing?" — the cheapest system is the one you do not build. **Downstream:** a design is not done
    when the diagram is drawn; it is done when you have a migration path from today's system, a rollout
    plan with a rollback at every step, an owner for every component, and an explicit list of
    decisions that are hard to reverse (data model, partition key, public API, consistency model)
    versus easy to reverse (instance types, cache sizes). Spend review time in proportion to
    irreversibility. See [Thinking like a Staff+ architect](../interview/staff-principal.md).

## Check yourself

??? question "You have 45 minutes. At minute 20 you are still discussing requirements. What do you do?"
    State assumptions for everything unresolved, write them down, and move to a high-level design
    immediately. Requirements should take about 5 minutes; deep dives need 12–15 minutes and are where
    most of the signal comes from.

??? question "Why define the API before the data model?"
    The API captures what clients need; the data model should be derived from those access patterns.
    Designing tables first tends to produce a schema that is elegant but slow for the actual queries.

??? question "How do you choose deep dives when the interviewer does not steer?"
    Look for what makes this problem hard: extreme numbers from estimation, correctness invariants,
    skew and hot keys, and single points of failure. Pick 2–3 and announce the choice so the
    interviewer can redirect.

??? question "In the Pastebin example, why random IDs instead of a counter?"
    Counters are enumerable, which defeats unlisted pastes, and require coordination. Random 8-character
    base62 IDs are unguessable, coordination-free, and collide so rarely that a conditional insert with
    retry is enough.

??? question "What is the difference between a design interview and a design review?"
    The interview is a compressed, spoken design with an interviewer steering; signal comes from
    reasoning and trade-offs. A review is asynchronous and evidence-based: written alternatives,
    data from production or prototypes, a rollout and rollback plan, and sign-off from owners of
    affected systems.

## Further reading

- [The 45-minute playbook](../interview/playbook.md) — the interview-specific version of this framework.
- [Common mistakes](../interview/common-mistakes.md) and [signals by level](../interview/level-signals.md).
- [Back-of-the-envelope estimation](../foundations/estimation.md).
- [Design Docs at Google](https://www.industrialempathy.com/posts/design-docs-at-google/) — Malte Ubl on how design documents are written and reviewed.
- [StaffEng](https://staffeng.com/) — Will Larson's essays and interviews on staff-plus engineering work, including technical direction.
