# Mock Interview Transcript

!!! abstract "In one minute"
    A full, realistic 45-minute system design interview for **"Design a rate-limited, multi-region
    URL shortener with analytics"**, written as a dialogue between an interviewer and a strong
    senior candidate. Interleaved coach's notes explain what each exchange signals, where the
    candidate gained or lost points, and what the interviewer is likely writing down. The page ends
    with the final architecture diagram and a scored debrief. Read it once straight through for the
    flow, then a second time paying attention only to the transitions and the trade-off statements.

## Setup

- **Format:** 45 minutes, virtual, shared whiteboard. Target level: senior, with a staff stretch.
- **The interviewer's private plan:** check scoping, ID generation, cross-region consistency,
  rate limiting design, analytics pipeline isolation, and failure handling. Twists held in
  reserve: custom aliases created simultaneously in two regions; a link's destination being
  edited; a malicious link needing takedown.
- **Related material:** the [URL Shortener case study](../case-studies/url-shortener.md), the
  [Distributed Rate Limiter case study](../case-studies/rate-limiter.md),
  [Multi-Region & Cell-Based Architecture](../patterns/multi-region-cells.md) and
  [Unique ID Generation](../building-blocks/id-generation.md).

!!! tip "How to read the coach's notes"
    Green "success" notes mark strong signals. Red "failure" notes mark lost points. Blue "info"
    notes explain what the interviewer is thinking or scoring. Try covering the notes and
    predicting them before you read each one.

---

## 0:00 — The prompt

**Interviewer:** Thanks for joining. Today I'd like you to design a URL shortener. A few
specifics: it should run in multiple regions, it needs rate limiting, and link owners want
analytics on their links. Take it wherever you'd like.

**Candidate:** Sure. Let me restate to make sure I've got it. We're building a service where users
or API clients submit a long URL and get back a short one. Anyone who visits the short URL is
redirected to the long one. It's deployed in several regions, presumably for latency and
resilience. Creation and probably redirects need rate limiting, and owners can see click analytics.
I'd like to spend about five minutes on requirements and scale before designing. Does that work?

**Interviewer:** Go ahead.

!!! info "Coach's note"
    A clean restatement, and the candidate surfaced their own interpretation of *why* it's
    multi-region ("presumably for latency and resilience"), which invites correction. Asking
    permission for a five-minute budget signals a plan. The interviewer is already writing
    "structured start".

## 0:01 — Requirements

**Candidate:** Functional first. Who creates links: anonymous users on a website, authenticated
API customers, or both?

**Interviewer:** Both. Most volume comes from API customers, marketing platforms and the like.
Anonymous creation exists but is a small share.

**Candidate:** Do we need custom aliases, like `sho.rt/summer-sale`?

**Interviewer:** Yes, for paid customers.

**Candidate:** Expiry and deletion?

**Interviewer:** Links can have an optional expiry. Owners can delete links.

**Candidate:** For analytics, what dimensions and how fresh? I'm thinking click counts per link
over time, broken down by country, referrer and device type.

**Interviewer:** That's right. Customers would like to see data within about a minute. It's for
dashboards, not billing.

**Candidate:** So approximate counts within a percent or so are acceptable?

**Interviewer:** Yes, that's fine.

**Candidate:** For rate limiting: I'm assuming per-API-key limits on creation, based on the
customer's tier, and some abuse protection on redirects, per IP or per link. Is the creation limit
global across regions, or per region?

**Interviewer:** Global. If a customer's plan says 10,000 links per hour, that's across the world.

**Candidate:** Got it. Now scale. How many links created and how many redirects?

**Interviewer:** What would you assume?

**Candidate:** I'll assume 200 million new links a month and a read-to-write ratio of 100 to 1, so
20 billion redirects a month. Users are global, mostly North America, Europe and Asia. For
non-functional targets: redirect latency p99 under 50 milliseconds measured at our edge,
excluding the user's last mile; redirect availability 99.99%; creation availability 99.9% with
p99 under 300 milliseconds. Links must be durable: once we've returned a short URL, it must never
point somewhere else, and it shouldn't disappear.

**Interviewer:** Those numbers are fine.

**Candidate:** Consistency, then. A short code must map to exactly one long URL forever, so code
allocation needs to be unique globally. Strongly consistent uniqueness. But redirects can tolerate
replication lag: if a link created in Europe takes a second or two to be resolvable in Asia, that's
acceptable, as long as the creator's own region can resolve it immediately. Analytics are
eventually consistent with about a minute of lag.

**Interviewer:** Reasonable.

**Candidate:** Out of scope unless you want them: user accounts and billing, the dashboard UI,
link previews, and QR codes. I'll mention malicious-URL detection briefly but not design it.

!!! success "Coach's note"
    This is a strong requirements phase. Three things stand out. First, the candidate stated
    **non-functional requirements as numbers** without being asked, including *where* latency is
    measured. Second, **consistency was stated per data type**: strong for code uniqueness,
    read-your-writes in the home region, eventual elsewhere, minute-level for analytics. Third,
    the **global rate limit** question uncovered a requirement that makes the design materially
    harder. That's a requirement the interviewer had planned to introduce later; finding it
    unprompted earns credit.

!!! failure "Coach's note: a small miss"
    The candidate didn't ask whether owners can **edit a link's destination**. That decision
    shapes the caching strategy (immutable mappings can be cached forever). The interviewer has
    it as a twist and will bring it up later. Asking "are mappings immutable?" costs five seconds
    and would have been a senior-plus signal.

## 0:06 — Estimation

**Candidate:** Let me size this quickly, because a few numbers decide the storage and caching
approach. I'll use a month as about 2.5 million seconds.

Writes: 200 million a month divided by 2.5 million seconds is 80 per second on average. Peak at 3×
is about 250 per second. That's tiny.

Reads: 20 billion a month is 8,000 per second on average, about 25,000 at peak globally. Spread
across three regions, roughly 10K per second peak in the busiest region. And a viral link could
take a large fraction of that by itself, so hot keys matter.

Storage: a link record is about 500 bytes with the URL, owner, timestamps and metadata. 200 million
a month is 100 GB a month, 1.2 TB a year, about 6 TB over five years. With three regions each
holding a full copy and the store's own replication factor of three, that's around 50 TB of
provisioned storage over five years. Large but unremarkable.

Code length: base62 with seven characters gives 62^7, about 3.5 trillion codes. Over ten years we'd
create about 24 billion links, so seven characters leaves enormous headroom even if we waste most of
the space.

Analytics events: one per redirect, about 200 bytes after enrichment. 8,000 per second times 200
bytes is 1.6 MB per second, about 140 GB a day raw. 30 days of raw retention is around 4 TB.
Aggregates are much smaller.

**So the conclusions are:** writes are trivially small, so the write path is about correctness, not
throughput. Reads need to be served from cache close to users to hit 50 ms. Storage is not a
constraint. Analytics is the highest-volume flow by bytes, so it must be fully decoupled from
redirects.

**Interviewer:** Good. Keep going.

!!! success "Coach's note"
    Fast, rounded arithmetic, and it ended with an explicit **"so the conclusions are"**. The
    candidate also noticed the hot-key risk inside the estimate rather than as an afterthought.
    About four minutes. See [Back-of-the-Envelope Estimation](../foundations/estimation.md).

## 0:10 — API and data model

**Candidate:** The API:

```http
POST   /v1/links                 Idempotency-Key: <uuid>
       {long_url, custom_alias?, expires_at?}       -> 201 {code, short_url}
GET    /{code}                                      -> 302 Location: <long_url>
DELETE /v1/links/{code}                             -> 204
GET    /v1/links/{code}/stats?from&to&group_by=country|referrer|device
                                                    -> 200 {series: [...]}
```

The idempotency key matters because API customers retry, and without it a retry creates a second
link. We'd store the key with the response for 24 hours.

For the redirect status I'd use **302, not 301**. A 301 is cacheable by browsers indefinitely, so
repeat clicks from the same browser never reach us and we'd undercount analytics. 302 costs us a
request per click, which we're sized for anyway.

**Interviewer:** What about the cost of all those requests?

**Candidate:** It's the product. Analytics is a paid feature, and the redirect is cheap to serve
from cache. If a customer explicitly didn't want analytics, we could offer 301 per link, but I'd
default to 302.

**Candidate:** Data model. Two very different shapes:

- `links`: key `code`; values `long_url`, `owner_id`, `created_at`, `expires_at`, `status`. The hot
  access pattern is a point lookup by code. There's a secondary pattern, "list my links" by
  `owner_id`, which is low-volume.
- `click_aggregates`: key `(code, hour_bucket)`, with counters by country, referrer and device. Append
  and increment heavy, read rarely.
- Raw click events go to object storage for reprocessing.

For `links`, a point-lookup workload with multi-region replication fits a key-value or wide-column
store with built-in cross-region replication well. A relational database would also handle the
volume, since we only have 80 writes a second. The deciding factor is multi-region replication,
which I'll come back to.

!!! success "Coach's note"
    The **302 vs 301** reasoning tied directly to the analytics requirement, and the candidate
    defended it under a light challenge with a business argument. The idempotency key on a
    creation API is a mark of someone who has run real APIs. See
    [API Design](../foundations/api-design.md).

!!! info "Coach's note: what the interviewer is thinking"
    "Fits a key-value store... a relational database would also work" is the right instinct:
    the candidate isn't choosing NoSQL by reflex. The interviewer notes that store selection is
    deferred to the multi-region discussion, which is where the real constraint is.

## 0:14 — High-level design

**Candidate:** I'll draw the end-to-end flow, then pick places to go deep. Three regions to start:
US, EU, Asia. Each region is a full stack.

Redirect path, numbered:

1. The user's DNS lookup for `sho.rt` resolves via latency-based DNS or anycast to the nearest
   healthy region.
2. The regional load balancer sends the request to a stateless **redirect service**.
3. The redirect service checks a small in-process cache, then a regional **Redis cache cluster**.
4. On a miss it reads the regional replica of the **link store**, then populates the cache.
5. It returns a 302 and, asynchronously, emits a click event to a local buffer that ships to the
   regional **event log**.

Create path:

1. The request hits the **API gateway**, which authenticates the API key and applies the **rate
   limiter**.
2. The **link service** checks the idempotency key, gets a code from the **ID allocator**, writes
   the link to the regional link store, and returns.
3. The link store replicates asynchronously to the other regions.

Analytics path:

1. A **stream processor** in each region consumes click events, enriches them with geo-IP and
   device parsing, and aggregates per code per minute.
2. Aggregates go to an **analytics store** (a columnar OLAP database) that the stats API queries.
3. Raw events go to object storage.

The two hardest parts, I think, are **code generation and consistency across regions**, including
custom aliases, and the **global rate limiter**. Analytics is mostly a well-understood streaming
pipeline. I'd like to go deep on those two, unless you'd prefer otherwise.

**Interviewer:** Let's start with code generation.

!!! success "Coach's note"
    Numbered paths, the read path and write path walked separately, analytics explicitly off the
    critical path, and the most important transition of the interview: **naming the hard parts
    and proposing the deep dives while offering the interviewer the choice**. This is a textbook
    driving signal.

## 0:18 — Deep dive 1: code generation and cross-region consistency

**Candidate:** The problem: generate seven-character codes in three regions, with no collisions and
no cross-region call on the create path. Three options.

**Option A, hash and truncate.** Hash the long URL, take seven base62 characters. Same URL gives the
same code, which is either a feature or a bug. Collisions are possible, so every create needs a
check-and-insert, and with multiple regions that check needs global coordination. I'd reject it.

**Option B, random codes with a conditional insert.** Generate random seven characters, insert if
absent. With 3.5 trillion codes and billions used, collision probability per insert is low, but
"insert if absent" must be globally linearizable, which means a cross-region round trip on every
create, about 100 to 200 milliseconds. That eats our 300-millisecond budget.

**Option C, range allocation.** A small, strongly consistent coordinator, something like etcd or
a consensus-backed table, hands out ranges of integers: say a million at a time. Each link-service
instance leases a range and assigns IDs from it locally, with no coordination per create. The
integer is encoded in base62. The only cross-region call is to lease a new range, once per million
links per instance.

I'd choose C. The cost is gaps when an instance dies with part of a range unused, which we don't
care about given the code space.

**Interviewer:** Sequential codes are guessable. Is that a problem?

**Candidate:** Yes. Competitors could enumerate links and scrape private destinations. I'd apply a
reversible permutation before encoding: a keyed block cipher over the integer space, like a small
Feistel network. It's a bijection, so uniqueness is preserved, and codes look random without a
lookup table.

**Interviewer:** And custom aliases? Two customers in different regions both ask for
`summer-sale` at the same moment.

**Candidate:** Right, ranges don't help there. The alias is user-chosen, so uniqueness needs a
global check. Options: route all custom-alias creation to one home region and do a conditional
insert in a linearizable store there, or use a globally consistent database with consensus across
regions. Either way, custom-alias creation pays cross-region latency, maybe 150 to 250
milliseconds. That's acceptable because custom aliases are a small fraction of creates and a paid
feature where users are filling in a form, not hammering an API.

I'd go with a dedicated alias table in a strongly consistent store, keyed by alias, with a
conditional insert. Generated codes and custom aliases share the same namespace, so I'd reserve a
prefix scheme or character pattern to keep them from colliding. For example, generated codes are
exactly seven characters and custom aliases must be at least eight, or contain a hyphen.

**Interviewer:** OK. Now, a link is created in the EU. A second later, someone in Asia clicks it. What
happens?

**Candidate:** With async replication, the Asia replica may not have it yet, so the lookup misses.
Returning 404 would be a correctness bug from the user's perspective. Fix: on a miss in the
local store, the redirect service checks whether the code could have been created recently
elsewhere. Since codes come from ranges, and ranges are allocated per region, the decoded integer
tells us which region owns it. So a miss on a code owned by another region triggers a fallback
read from that home region. That costs one cross-region round trip, but only for links in their
first seconds of life, and we cache the result. For codes owned by the local region, a miss is a
genuine 404.

**Interviewer:** And if the home region is down?

**Candidate:** Then links created in the last few seconds before the outage that haven't replicated
are unavailable until it recovers. That's our RPO for redirects: a few seconds of new links.
Everything older is fully replicated and served. I think that's the right trade-off; making it
zero would require synchronous cross-region replication on every create.

!!! success "Coach's note"
    This deep dive is the strongest part of the interview. Highlights:

    - **Three options compared on the axes that matter here** (coordination, latency budget,
      failure behavior) instead of generic pros and cons.
    - **The permutation to prevent enumeration** shows security awareness without being prompted
      about it specifically.
    - **Per-operation consistency:** cheap uncoordinated creates for generated codes,
      coordinated creates for custom aliases, justified by volume and user expectation.
    - **Encoding the home region in the ID** to make the replication-lag fallback cheap is an
      elegant, staff-flavored move: it uses a property of an earlier decision to solve a later
      problem.
    - **Stating the RPO honestly** when the home region is down.

    See [Unique ID Generation](../building-blocks/id-generation.md) and
    [Consistency Models](../distributed/consistency-models.md).

!!! info "Coach's note: a detail an expert interviewer may probe"
    The permutation and "decode the integer to find the home region" interact: the region must
    be recoverable *after* reversing the permutation, which works because the permutation is
    keyed and reversible. A sharper candidate would say this explicitly. Not a deduction here,
    but a probe the interviewer could use.

## 0:26 — Deep dive 2: global rate limiting

**Candidate:** Moving on to rate limiting. There are three places it matters:

1. **Creation, per API key, global across regions.** This is a fairness and contract limit.
2. **Redirects, per client IP or per link.** This is abuse protection: bots hammering links to
   inflate analytics or to probe the code space.
3. **The stats API, per API key.** Analytics queries are expensive.

The hard one is the first, because the limit is global. Algorithm: token bucket, since customers
should be allowed bursts up to a cap but held to a sustained rate.

Where do the counters live? Three options.

**Central counter in one region.** Exact, but every create in Asia pays a round trip to the US.
That's 150 milliseconds or more on the create path. Rejected.

**Static split per region.** Give each region a third of the quota. No coordination, but a
customer whose traffic is all in the EU gets a third of what they paid for. Rejected.

**Local buckets with periodic rebalancing.** Each region has a token bucket per API key in its
regional Redis. Every few seconds, a background process in each region publishes its observed
consumption per key, and each region's share of the global rate is adjusted in proportion to
recent demand. The cost is that during a sudden shift, the global total can briefly overshoot, by
a few percent for a few seconds.

**Interviewer:** Is overshoot acceptable?

**Candidate:** For this purpose, yes. These limits enforce fairness and plan tiers, not billing or
safety. A customer getting 3% extra for five seconds harms no one. If the limit protected a
downstream system with a hard capacity, I'd enforce a conservative local limit too.

**Interviewer:** What happens if the regional Redis for rate limiting goes down?

**Candidate:** Fail open, with a safety net. The gateway falls back to an in-memory token bucket per
instance, with the region's share of the limit divided by the number of instances in the region. It's approximate, but it
prevents a rate-limiter outage from becoming a creation outage. For redirect abuse protection, also
fail open, since the redirect's availability target is 99.99% and the abuse limits are
best-effort.

I could go further into how the rebalancing works: whether to gossip between regions or publish
consumption to a shared log, and how to dampen oscillation when traffic shifts...

**Interviewer:** Let's leave it there. I'd like to hear about analytics.

!!! failure "Coach's note"
    The rate limiting content was good, but this section ran long, and the candidate was about to
    go into **rebalancing mechanics** at 0:31 when the interviewer cut in. That's a mild
    **gold-plating** signal and a time-management deduction. The candidate should have checked
    the clock at 0:30 and offered: "I can go further into rebalancing, but I want to leave time
    for analytics and failures." See [When deep dives run long](playbook.md#when-deep-dives-run-long).

!!! success "Coach's note"
    The substance was strong: rate limiting identified in **three places with three purposes**,
    the **global-limit options compared and rejected with numbers**, and an explicit,
    reasoned answer to whether overshoot is acceptable. **Fail-open with a local fallback** is
    exactly the judgment the interviewer was probing. See
    [Rate Limiting](../building-blocks/rate-limiting.md) and the
    [Rate Limiter lab](../labs/rate-limiter.md).

## 0:31 — Analytics pipeline

**Candidate:** Sure. The principle is that analytics must never affect redirect latency or
availability. So the redirect service writes click events to a local in-memory buffer and returns
the 302 immediately. A background thread ships batches to the regional log every 100 milliseconds
or 500 events, whichever comes first. If the log is unavailable, the buffer fills to a bound, then
we drop events and count the drops. Losing some analytics during a log outage is acceptable;
slowing redirects is not.

For hot links: if a link goes viral at 20,000 clicks per second, we don't want 20,000 events per
second for one key in the stream processor. Each redirect instance pre-aggregates: it keeps local
counters per code and dimension and emits a combined event per second. That cuts event volume for
hot keys by orders of magnitude.

The stream processor consumes from the log, partitioned by code, and aggregates into one-minute
windows by country, referrer and device. Delivery is at-least-once, so a processor crash can
double-count a window, and a doubled window blows well past the 1% accuracy budget. So I'd make
the sink writes idempotent: because the log is partitioned by code, one processor owns each code's
window, and it writes the window's full aggregate under a deterministic key, `(code, minute,
dimension)`, rather than incrementing. A replay recomputes the same value from the same offsets and
overwrites instead of double-adding.

Aggregates are written to the analytics store per region. The stats API queries all three regions
and merges, or we replicate aggregates to a single global analytics store. I'd replicate
aggregates, since they're small and it makes queries simpler.

**Interviewer:** Why not just increment a counter in the link store on each click?

**Candidate:** Two reasons. It puts a write on the redirect's critical path, coupling redirect
latency to write latency. And a viral link becomes a hot row receiving tens of thousands of
increments per second, which no single partition handles well. Separating the flows keeps the
redirect path read-only.

!!! success "Coach's note"
    Concise and well judged: **fire-and-forget with bounded buffers and counted drops**,
    **pre-aggregation for hot keys**, and **idempotent window writes** for at-least-once
    delivery. The "why not just increment a counter" answer named both the coupling and the hot
    row. See [Ad Click Aggregation](../case-studies/ad-click-aggregation.md) and
    [Data Pipelines](../patterns/data-pipelines.md).

!!! info "Coach's note: what was missing"
    Bot filtering. Analytics customers care a great deal whether clicks are human. A one-sentence
    mention ("we tag known bots by user agent and behavioral signals, and expose human-only
    counts") would have rounded this out.

## 0:35 — Twist: editable destinations

**Interviewer:** New requirement: customers want to change where a link points after creating it.
Marketing teams fix typos or swap campaign pages. What changes?

**Candidate:** That's a meaningful change, and I should have asked about it up front. Until now the
mapping was immutable, so I could cache it essentially forever. Now caches across three regions can
serve a stale destination.

What staleness is acceptable? I'd guess a customer fixing a typo expects the change within seconds,
not minutes.

**Interviewer:** Within a minute is fine.

**Candidate:** Then: the edit writes to the home region's link store with a version number. The
replication stream to the other regions carries the update; each region runs a small consumer that
deletes the key from its regional Redis and broadcasts an invalidation to redirect instances for
the in-process cache. As a safety net, cache entries get a TTL: say five minutes in Redis and 10
seconds in-process. So a lost invalidation is stale for at most five minutes, and normally the
change is visible within a couple of seconds.

There's a classic race: a redirect instance reads the old value from a lagging replica after the
invalidation has already happened, and repopulates the cache with stale data. To avoid that, cache
fills include the version, and the invalidation leaves a short-lived tombstone with the new version
so an older version can't be written back.

**Interviewer:** Does the 302 decision still hold?

**Candidate:** Even more so. With 301, browsers would cache the old destination indefinitely, and we
could never fix it.

!!! success "Coach's note"
    **Owning the earlier miss** ("I should have asked about it up front") is a positive signal,
    not a negative one; it shows self-awareness. The answer combined **event-driven invalidation
    with a TTL safety net** and addressed the **stale-fill race with versions**, which is exactly
    the subtlety the interviewer was fishing for. Connecting back to 301 vs 302 showed the design
    hangs together. See [Caching](../building-blocks/caching.md) and
    [TAO & Memcache](../papers/tao-memcache.md).

## 0:38 — Failures

**Candidate:** Let me spend a few minutes on what breaks. Component by component:

| Failure | Impact | Mitigation |
|---|---|---|
| A whole region goes down | Users routed there fail until DNS shifts | Health-checked latency DNS or anycast moves traffic within a minute or two; other regions have all replicated links; RPO is seconds of new links |
| Redis cache cluster down in a region | All reads hit the link store replica | Replicas sized to absorb peak regional reads (~10K/s); request coalescing so one viral code produces one store read; in-process cache absorbs the hottest keys |
| ID allocator coordinator unavailable | Instances can't lease new ranges | Each instance holds a spare range; at our write rate, a range of a million lasts hours; alert well before exhaustion |
| Event log down | Analytics delayed or partially lost | Bounded buffers, counted drops; redirects unaffected |
| Bad deploy of the redirect service | Global redirect outage | Deploy one region at a time with canaries; automatic rollback on error-rate SLO burn |

The scariest failure is the last one, because the same bug reaches every region. Region-by-region
rollout turns a global outage into a regional one, and DNS failover can route around a bad region.

**Interviewer:** What about malicious links? Someone creates a phishing link and we need it gone
everywhere.

**Candidate:** At creation, an async check against threat-intelligence lists, with suspicious links
held in a "pending" state for high-risk anonymous creates. For takedown, it's the same path as an
edit: status changes to `blocked`, invalidations propagate, and the redirect service serves a
warning page instead of a 302. Because it's a security action, I'd also push the blocked code to an
edge blocklist that's checked before the cache, so it takes effect in seconds even if an
invalidation is lost.

!!! success "Coach's note"
    A compact failure table with **impact and mitigation per component**, and the candidate
    identified the **correlated failure** (a bad global deploy) as the scariest one: a staff-level
    instinct. Reusing the edit path for takedown, plus a separate fast path because takedowns are
    security-critical, shows good design economy. See
    [Failure Modes & Detection](../distributed/failure-modes.md) and
    [Deployment & Release Engineering](../operations/deployment.md).

!!! failure "Coach's note"
    No **SLIs or SLOs** were defined beyond the original latency target, and no **cost**
    discussion. Cross-region replication of links and analytics has a real egress cost, and the
    candidate never mentioned it. These were the two missing elements for a confident staff signal.

## 0:42 — Wrap-up

**Candidate:** Let me summarize. It's a three-region, active-active read design. Redirects are
served from a regional stack with a two-level cache in front of a replicated key-value store, and
return 302 so analytics see every click. Creates use range-based IDs with a keyed permutation, so
generated codes need no cross-region coordination; custom aliases go through a strongly consistent
store because they're rare and need global uniqueness. The home region is encoded in the ID, which
makes the replication-lag fallback cheap. Rate limits are token buckets with regional shares
rebalanced every few seconds, accepting brief small overshoot. Analytics are fully off the redirect
path, pre-aggregated for hot keys and written idempotently.

The key trade-offs are eventual consistency for redirects across regions in exchange for fast
creates, and approximate global rate limiting in exchange for no cross-region calls. With more time,
I'd define SLOs per path, look at the egress cost of replication, and design bot filtering for
analytics.

**Interviewer:** Great. We have a couple of minutes, any questions for me?

**Candidate:** Yes. How does your team decide when a cross-region consistency requirement justifies
a globally consistent database versus async replication with fallbacks like this one?

!!! success "Coach's note"
    A crisp summary, the trade-offs restated, and **naming the gaps** (SLOs, cost, bot filtering)
    partially offsets the earlier misses because it shows awareness. The closing question is about
    a real engineering judgment, which leaves a good final impression.

---

## The final diagram

```mermaid
flowchart LR
    U["Users and API clients"] --> DNS["Latency DNS / anycast"]
    DNS --> LB["Regional load balancer"]
    subgraph REG["One region (repeated in US, EU, Asia)"]
        LB --> GW["API gateway<br/>auth + rate limiter"]
        LB --> RS["Redirect service<br/>in-process cache"]
        GW --> LS["Link service<br/>idempotency"]
        GW -.->|"token buckets"| RL[("Rate limit Redis")]
        LS -->|"lease ranges"| IDA["ID range allocator"]
        LS --> KV[("Link store<br/>regional replica")]
        RS --> RC[("Redis cache")]
        RS -->|"on miss"| KV
        RS -->|"async click batches"| LOG[["Event log"]]
        LOG --> SP["Stream processor<br/>1-min windows"]
        SP --> OB[("Object storage<br/>raw events")]
        INV["Invalidation consumer"] -.->|"delete keys"| RC
    end
    KV <-->|"async cross-region replication"| PEER["Other regions"]
    KV -.->|"change stream"| INV
    LS -->|"custom alias conditional insert"| ALIAS[("Global alias store<br/>strongly consistent")]
    SP -->|"aggregates"| OLAP[("Analytics store")]
    STATS["Stats API"] --> OLAP
```

And the redirect read path when a link is brand new in another region:

```mermaid
sequenceDiagram
    participant C as Client (Asia)
    participant R as Redirect service (Asia)
    participant K as Link store (Asia)
    participant H as Link store (EU, home)
    C->>R: GET /aZ3kP9q
    R->>R: in-process cache miss
    R->>K: lookup aZ3kP9q
    K-->>R: not found
    R->>R: decode ID, home region is EU
    R->>H: fallback lookup
    H-->>R: long_url, version 1
    R->>R: cache with short TTL
    R-->>C: 302 Location long_url
```

---

## Scored debrief

The scoring below uses a 1–4 scale per dimension (1 = no hire signal, 2 = weak, 3 = solid for the
level, 4 = strong for the level), a common shape for structured interview feedback. Actual rubrics
vary by company.

| Dimension | Score (senior bar) | Evidence |
|---|---|---|
| Problem scoping | 4 | Numbers-based NFRs, consistency per data type, uncovered the global rate-limit requirement unprompted. Missed asking about mutability. |
| Estimation | 4 | Fast, rounded, ended with conclusions that drove decisions (writes trivial, cache near users, analytics decoupled). |
| High-level design | 4 | Numbered read/write/analytics paths, each component justified, analytics off the critical path. |
| Depth | 4 | ID generation with permutation, region-encoded IDs for lag fallback, versioned cache fills, idempotent window writes. |
| Trade-offs | 4 | Every major decision had alternatives and costs; overshoot and RPO stated honestly. |
| Failure handling | 3 | Good component table, correlated deploy failure identified; fail-open reasoning strong. No SLIs/SLOs. |
| Operability and cost | 2 | No SLOs, no discussion of replication egress cost, deploy story brief. |
| Communication | 3 | Drove well and checked in at boundaries; one deep dive overran and needed an interviewer cut. |

**Overall recommendation:** *Strong hire at senior (L5). Borderline at staff (L6).*

**Why not a confident staff signal?** At staff level, interviewers commonly expect operability and
cost to be part of the design, not an afterthought, and expect the candidate to manage time
without being cut off. Three changes would likely have moved this interview over the staff bar:

1. **Ask whether mappings are mutable** in requirements, and design the cache strategy around the
   answer from the start.
2. **Define SLIs and SLOs** for redirect and create paths (for example, redirect success rate and
   p99 latency per region, with an error budget driving deploy freezes), and say what you'd page
   on.
3. **Spend 60 seconds on cost**: cross-region replication and egress, the cost of 140 GB a day of
   raw events, and a tiering plan (raw events to cold storage after 30 days).

!!! tip "Principal's lens"
    The single most impressive moment in this interview was not the most technical one. It was
    encoding the home region into the ID so that a later problem (replication lag) became cheap
    to solve. Principals look for decisions that compound: an early choice that makes later
    choices easier. When you make a decision in an interview, ask yourself what *else* it buys
    you, and say it out loud.

## Practice with this transcript

- Redo the interview yourself without reading the candidate's answers, then compare.
- Rewrite the rate-limiting section to fit in four minutes and end with your own time check
  instead of an interviewer cut.
- Write the 60-second SLO and cost section the candidate was missing.
- Swap the twist: instead of editable destinations, the interviewer asks for **per-link click
  limits** ("this link stops working after 10,000 clicks"). How does that change the redirect
  path? (Hint: it puts a counter on the critical path; consider approximate limits with regional
  budgets, the same idea as the global rate limiter.)

## Check yourself

??? question "Why did the candidate choose 302 over 301, and why did the edit twist strengthen that choice?"
    302 responses aren't cached permanently by browsers, so every click reaches the service and
    is counted. With editable destinations, a 301 would also cause browsers to keep the old
    destination indefinitely, making edits ineffective for anyone who had clicked before.

??? question "What problem does encoding the home region in the ID solve?"
    Replication lag across regions. When a lookup misses locally, the service can decode the ID
    to see whether it was allocated by another region and, if so, fall back to that region's
    store. Local misses for locally owned codes are genuine 404s, so the fallback cost applies
    only where it's needed.

??? question "Why is a few percent of overshoot acceptable for the global rate limit?"
    Because the limit enforces plan tiers and fairness, not a hard capacity or billing constraint.
    Exactness would require a cross-region round trip per create. If the limit protected a
    capacity-bound downstream system, a conservative local limit would be added.

??? question "How do idempotent window writes give effectively-once analytics on an at-least-once pipeline?"
    Each window aggregate is written with a deterministic key derived from the code, window and
    dimension, and since the log is partitioned by code, a single processor computes each
    window in full. A replay after a crash re-reads the same offsets, recomputes the same
    aggregate and overwrites it instead of incrementing, so duplicates don't inflate counts.
