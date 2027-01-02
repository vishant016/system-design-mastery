# Design a News Feed

!!! abstract "The problem in one minute"
    Users follow other users and see a feed of posts from the people they follow, newest or most
    relevant first. The defining decision is **when** to assemble each feed: at write time (push each
    new post into every follower's precomputed feed), at read time (pull recent posts from everyone the
    reader follows and merge), or a hybrid. Push makes reads cheap but turns a celebrity's single post
    into 100 million writes; pull makes writes cheap but makes every feed open a scatter-gather over
    hundreds of authors. Production systems use a hybrid, store feeds as lists of IDs in cache, hydrate
    them at read time, and run a ranking pipeline on top. The math decides the threshold.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
|---|---|---|
| Scale? | 2B registered users, 500M daily active users (DAU) | Sizing |
| Follow model? | Asymmetric follow (like a microblog); average user follows ~200 accounts; some accounts have 100M+ followers | Fan-out math, celebrity problem |
| Posting rate? | Average DAU creates ~0.5 posts/day | Write volume |
| Feed reads? | Average DAU opens the feed ~10 times/day, each loads ~20 posts first | Read volume |
| Ordering? | Ranked by relevance, with a chronological option | Ranking pipeline |
| Content? | Text, images, video, links | Media pipeline and CDN |
| Freshness? | New posts from followed accounts visible within seconds to a minute | Fan-out latency |
| Real-time? | Show a "new posts" indicator while the feed is open | Push channel |

## 2. Requirements

**Functional**

- Publish a post (text plus optional media).
- Get the home feed with pagination: ranked by default, chronological on request.
- Follow and unfollow; changes reflect in the feed.
- Deleted posts, blocked users and privacy changes are respected immediately.
- "New posts" indicator while viewing.

**Non-functional**

- Feed load p99 under 300 ms server-side for the first page.
- Availability 99.95%+ for reads; posting can degrade to "accepted, delivered shortly".
- Eventual consistency for others' posts (seconds); read-your-own-writes for the author.
- Cost-efficient: feeds are the highest-volume read in the product.

**Out of scope**

- Ads auction internals, the content moderation pipeline, search, direct messages.

## 3. Back-of-the-envelope estimates

**Posts.**

$$
500 \times 10^6 \times 0.5 = 2.5 \times 10^8 \text{ posts/day} \Rightarrow \frac{2.5 \times 10^8}{10^5} = 2{,}500 \text{ posts/s average}, \approx 7{,}500 \text{ peak}
$$

**Feed reads.**

$$
500 \times 10^6 \times 10 = 5 \times 10^9 \text{ feed loads/day} \Rightarrow 50{,}000/\text{s average}, \approx 150{,}000/\text{s peak}
$$

**Fan-out on write cost.** Each post is inserted into each follower's feed. With an average of ~200
followers per author (in an asymmetric graph the average follower count equals the average following
count):

$$
2{,}500 \text{ posts/s} \times 200 = 500{,}000 \text{ feed inserts/s average}, \approx 1.5\text{M/s peak}
$$

High but feasible for an in-memory store sharded across hundreds of nodes. The average hides the tail:
one post by an account with 100M followers is 100M inserts. At 1M inserts/s of spare capacity, a single
celebrity post takes 100 seconds to fan out and competes with everyone else's posts.

**Fan-out on read cost.** Each feed load fetches recent posts from ~200 followees:

$$
150{,}000 \text{ loads/s} \times 200 = 3 \times 10^7 \text{ author-timeline reads/s at peak}
$$

Even if author timelines are cached, that is 30M reads/s, and each feed load waits for the slowest of
200 parallel calls. If each call has a 1% chance of a slow response, \( 1 - 0.99^{200} \approx 87\% \) of
feed loads hit at least one, so the per-call p99 becomes the typical feed latency and the 300 ms p99
budget is hard to hold.

**Feed cache memory.** Store, per user, the most recent ~500 entries of `(post_id 8 B, author_id 8 B,
timestamp/score 4 B)` ≈ 20 B each, for users active in the last 30 days (~1B):

$$
10^9 \times 500 \times 20 \text{ B} = 10^{13} \text{ B} = 10 \text{ TB}
$$

With per-entry overhead in a sorted-set or list structure, plan ~2–3x: 20–30 TB of RAM across a cache
fleet, plus replication. Feed caches for users active in the last day only (500M) halve that. This is
why feeds hold **IDs**, never post bodies.

**Post storage.** 250M posts/day x ~1 KB of text and metadata = 250 GB/day, ~90 TB/year before
replication. Media dominates: if 20% of posts carry a 500 KB image (after compression), that is
\( 5 \times 10^7 \times 500 \text{ KB} = 25 \text{ TB/day} \) of new media, served from a CDN.

## 4. API design

```http
POST /v1/posts
Idempotency-Key: 0b6f...
{ "text": "Launch day!", "media_ids": ["m_8812"], "visibility": "public" }
201 { "post_id": "7281937465012345856", "created_at": "2026-12-26T10:15:00Z" }

GET /v1/feed?mode=ranked&limit=20&cursor=eyJzIjoiZjoxOTI4IiwibyI6NDB9
200 {
  "items": [ { "post_id": "...", "author": {...}, "text": "...", "media": [...],
               "counts": { "likes": 1204, "replies": 88 }, "reason": "followed" } ],
  "next_cursor": "eyJzIjoiZjoxOTI4IiwibyI6NjB9",
  "new_items_token": "w:1798280100"
}

GET /v1/feed/new-count?since=w:1798280100     -> { "count": 7 }
POST   /v1/follows    { "followee_id": "u_42" }
DELETE /v1/follows/u_42
POST   /v1/media/uploads  -> { "media_id", "upload_url" }   // direct upload to object storage
```

Cursors are opaque, encoded server state, not page numbers. Section 7.4 explains why.

## 5. Data model

| Entity | Key | Contents | Store and why |
|---|---|---|---|
| `post` | `post_id` (time-ordered 64-bit; see [unique ID generator](unique-id-generator.md)) | author, text, media refs, visibility, created_at, deleted flag | Sharded KV / wide-column; point reads at very high QPS, cached |
| `author_timeline` | `author_id` + `post_id` desc | Post IDs by author | Wide-column partitioned by author; used by pull and by feed rebuilds |
| `follow` | `(follower_id, followee_id)` and the reverse index | created_at | Graph store or two sharded tables (followers of X, followees of Y); see [TAO](../papers/tao-memcache.md) |
| `home_feed` | `user_id` | Bounded list of `(post_id, author_id, ts)` | In-memory cache cluster (Redis-like lists or sorted sets), rebuildable |
| `engagement` | `post_id` | like, reply, share counters | Sharded counters with write batching |
| `media` | `media_id` | Object storage key, renditions, dimensions | Metadata KV; bytes in object storage behind a CDN |
| `features` | `user_id`, `post_id`, pairs | Ranking features | Feature store (online KV plus offline warehouse) |

The **home feed is a cache, not the source of truth.** It can always be rebuilt from the follow graph and
author timelines. That property lets you evict feeds of inactive users, lose a cache node without data
loss, and change fan-out policy without a migration.

## 6. High-level design

```mermaid
flowchart LR
    APP["Mobile and web clients"] --> GW["API gateway"]
    GW --> PS["Post service"]
    GW --> FS["Feed service<br/>assemble, rank, hydrate"]
    PS --> PDB[("Posts and author timelines")]
    PS --> LOG[["Post events log"]]
    LOG --> FO["Fan-out workers"]
    FO --> GRAPH[("Follow graph")]
    FO --> FC[("Home feed cache<br/>lists of post IDs")]
    FS --> FC
    FS --> CEL["Celebrity post cache<br/>recent posts of big accounts"]
    FS --> RANK["Ranking service<br/>light and heavy rankers"]
    FS --> HYD["Hydration<br/>post, author, counts, media"]
    HYD --> PCACHE[("Post and user cache")]
    HYD --> CDN["CDN URLs for media"]
    LOG --> RT["Realtime notifier<br/>new-posts signal"]
    RT -.-> APP
```

**Write path.** The post service validates and stores the post, appends its ID to the author's timeline,
and publishes a `PostCreated` event. Fan-out workers consume it: if the author is a "normal" account,
they read the author's follower list in pages and append the post ID to each active follower's home feed
in the cache. If the author is a celebrity, they skip fan-out; the post is added to the celebrity post
cache instead.

**Read path.** The feed service reads the user's precomputed home feed (IDs), merges in recent posts from
the celebrities the user follows (pull), filters out anything deleted, blocked or muted, ranks the
candidates, hydrates the top page with post bodies, author profiles, engagement counts and media URLs,
and returns it with a cursor.

```mermaid
sequenceDiagram
    participant A as Author app
    participant P as Post service
    participant L as Post events log
    participant F as Fan-out worker
    participant G as Follow graph
    participant C as Feed cache
    A->>P: POST /v1/posts
    P->>P: store post, append to author timeline
    P->>L: PostCreated (post_id, author_id)
    P-->>A: 201 post_id
    L->>F: consume PostCreated
    F->>G: is author a celebrity (follower count)
    alt normal author (under threshold)
        loop pages of 1,000 followers
            F->>G: next page of active followers
            G-->>F: follower IDs
            F->>C: pipeline LPUSH and LTRIM per follower feed
        end
    else celebrity
        F->>C: add to celebrity recent-posts list only
    end
```

```mermaid
sequenceDiagram
    participant U as Reader app
    participant S as Feed service
    participant C as Feed cache
    participant K as Celebrity cache
    participant R as Ranking service
    participant H as Hydration
    U->>S: GET /v1/feed?mode=ranked
    par gather candidates
        S->>C: read home feed IDs (up to 500)
    and
        S->>K: recent posts of followed celebrities
    end
    S->>S: merge, filter deleted, blocked, muted
    S->>R: score about 500 candidates
    R-->>S: ordered list
    S->>S: store ranked list for this session
    S->>H: hydrate top 20
    H-->>S: post bodies, authors, counts, media URLs
    S-->>U: 20 items and cursor
```

## 7. Deep dives

### 7.1 Fan-out on write vs on read vs hybrid

| Approach | Write cost per post | Read cost per feed load | Latency | Freshness | Main problem |
|---|---|---|---|---|---|
| Fan-out on write (push) | O(followers) | O(1) cache read | Fast reads | Delayed by fan-out time | Celebrities: 100M writes per post; wasted work for inactive followers |
| Fan-out on read (pull) | O(1) | O(followees) scatter-gather + merge | Slow, tail-sensitive | Always fresh | Expensive reads at 150K/s; p99 dominated by slowest of ~200 calls |
| Hybrid | O(followers) for normal authors only | O(1) + O(celebrities followed) | Fast | Fresh enough | Choosing and maintaining the threshold; two code paths |

**Choosing the threshold.** Let a celebrity threshold be T followers. Pushing a post from an author with
F followers costs F writes; pulling it costs one read per feed load by each of those followers who opens
the feed before the post ages out. The post is worth pushing when the follower base is small enough that
fan-out completes quickly and cheaply, and worth pulling when F is so large that the write burst hurts.

A practical rule: authors with more than ~10K–100K followers (tune with real data) are pulled. They are a
tiny fraction of accounts, so each reader follows only a handful of them, which keeps the read-side merge
to a few cached lists instead of 200. Their recent posts are few and extremely hot, so a dedicated cache
replicated widely handles the read load.

**Reduce push cost further:**

- **Fan out only to active users.** Skip followers who have not opened the app in, say, 30 days. When an
  inactive user returns, rebuild their feed on read from the follow graph and author timelines (pull
  once, then resume push). This alone can cut fan-out writes by a large factor in products where many
  accounts are dormant.
- **Bound the feed.** Keep only the most recent ~500 IDs (`LTRIM`); older content is reached through
  pagination fallback to pull.
- **Batch writes.** Pipeline inserts per cache shard, grouping followers by shard.

**Follow and unfollow.** On follow, backfill a few recent posts of the new followee into the follower's
feed (or let the next read pull them). On unfollow, do not scan the feed; filter at read time by checking
the follow set, and let the entries age out.

Twitter's engineers described this kind of hybrid timeline design publicly; see Raffi Krikorian's
[Timelines at Scale](https://www.infoq.com/presentations/Twitter-Timeline-Scalability/) talk.

### 7.2 Feed storage: lists of IDs in cache

Store `(post_id, author_id, timestamp)` tuples, not post content:

- A post's text can be edited, deleted or hidden; with IDs, hydration always reflects the current state.
- Memory: 20 bytes per entry instead of ~1 KB.
- One post body is cached once (in the post cache), not 200 times.

Data structure: a capped list (newest first) works for chronological feeds; a sorted set keyed by score
works if you pre-rank. Shard by `user_id` with [consistent hashing](../building-blocks/partitioning.md);
replicate for availability. Because the feed is rebuildable, a lost shard degrades to slower pull-based
reads for affected users rather than losing data. See [caching](../building-blocks/caching.md) and the
[distributed cache](distributed-cache.md) case study.

**Hydration** is a multi-get of 20–50 posts, their authors and their counters, served by look-aside
caches with very high hit rates (popular posts are hot). Watch for the "fan-in" problem: a viral post is
hydrated millions of times a minute; replicate hot keys or keep them in process memory. Facebook's
[TAO](../papers/tao-memcache.md) paper describes a graph-aware cache built for exactly this access
pattern.

### 7.3 Ranking pipeline

A ranked feed is a funnel: cheap stages over many candidates, expensive stages over few.

```mermaid
flowchart LR
    CG["Candidate generation<br/>about 1,000 to 2,000"] --> L1["Light ranker<br/>simple model, about 500 kept"]
    L1 --> L2["Heavy ranker<br/>neural model, about 100 scored"]
    L2 --> BL["Blending and policy<br/>diversity, freshness, ads"]
    BL --> OUT["Final page of 20"]
    SRC1["In-network: home feed and celebrity posts"] --> CG
    SRC2["Out-of-network: embeddings, trending, topics"] --> CG
    FEAT[("Feature store<br/>user, post, author, pair")] --> L1
    FEAT --> L2
```

1. **Candidate generation.** In-network candidates come from the precomputed feed and the celebrity
   pull. Out-of-network candidates (recommended posts from accounts you do not follow) come from
   approximate nearest-neighbor search over user and post embeddings, trending pools, and topic graphs.
2. **Light ranker.** A cheap model (logistic regression or a small tree ensemble) over a few features
   prunes candidates to a few hundred within a few milliseconds.
3. **Heavy ranker.** A larger neural model predicts several engagement probabilities (like, reply, share,
   dwell, "not interested") per candidate; a weighted combination becomes the score. This is the
   expensive step, often on GPUs or optimized CPU inference.
4. **Blending and policy.** Apply rules models do not handle well: author diversity (no more than two
   consecutive posts from one author), freshness boosts, filtering of low-quality or policy-violating
   content, insertion of ads at allowed positions.

Latency budget for a 300 ms p99: ~30 ms candidate fetch, ~20 ms light ranking, ~80 ms heavy ranking,
~20 ms blending, ~50 ms hydration, the rest for network and margin. Ranking must degrade gracefully: if
the heavy ranker times out, serve the light-ranked order; if ranking is entirely down, serve
chronological.

Two public codebases show this funnel and how it changed. Twitter's
[2023 release](https://github.com/twitter/the-algorithm) has many candidate sources, a light ranker, a heavy
ranker with thousands of hand-built features, and filters. X's
[2026 release](https://github.com/xai-org/x-algorithm) keeps the stages but replaces most feature engineering
with a transformer that reads the user's recent engagement sequence and predicts an action probability per
candidate. The system consequence: less feature-store traffic, more GPU serving, and a user-history read
that must be fresh. Neither release reproduces production ranking, so use them as architecture references. See
[recommendation system](recommendation-system.md).

### 7.4 Pagination with cursors

Offset pagination (`?page=3`) breaks on feeds: new posts arrive at the top and shift everything, so the
user sees duplicates or misses items; and the ranked order itself is recomputed per request.

- **Chronological feed:** the cursor encodes the last seen `post_id` (time-ordered IDs make "older than
  X" a simple range read). New items arriving at the top do not affect pages below.
- **Ranked feed:** the first request ranks ~500 candidates and stores the ranked ID list in a session
  cache (key `feed_session:{id}`, TTL ~30 minutes). The cursor encodes `(session_id, offset)`. Later pages
  read slices from the stored list, so they are consistent and cheap. When the session is exhausted or
  expired, start a new ranking pass that excludes IDs already shown.
- **New posts at the top:** the client sends `new_items_token` to the `new-count` endpoint; pulling to
  refresh starts a new session.

Cursors should be opaque and signed, so clients cannot construct them and you can change the encoding.
See [API design](../foundations/api-design.md).

### 7.5 Media

- Clients upload media **directly to object storage** using a pre-signed URL from the media service, so
  large uploads never pass through application servers. See [object storage](../building-blocks/object-storage.md).
- An asynchronous pipeline generates renditions (thumbnails, several resolutions, modern formats for
  images; adaptive bitrate renditions for video, as in [video streaming](video-streaming.md)) and strips
  metadata such as GPS location.
- Posts can be published before all renditions are ready; the post references the `media_id` and the
  hydration layer returns whatever renditions exist.
- Feeds return CDN URLs sized for the client's screen; the [CDN](../building-blocks/cdn.md) serves the
  bytes. Media egress, not feed computation, is usually the largest line item in the bill.

### 7.6 Real-time updates and consistency expectations

**New-posts indicator.** While a user has the app open, a lightweight push channel (WebSocket or
server-sent events through a connection gateway like the one in the [chat system](chat-system.md)) delivers
a hint: "N new posts". It does not push the posts themselves; the client fetches on refresh. For celebrity
posts with millions of online followers, jitter the hint over tens of seconds so the refresh traffic does
not arrive as one spike.

**Consistency model** (see [consistency models](../distributed/consistency-models.md)):

| Expectation | Mechanism |
|---|---|
| Author sees own post immediately | Client inserts it locally; the feed service merges the author's own recent posts at read time (read-your-writes) |
| Followers see new posts within seconds | Fan-out lag SLO, measured from post creation to feed insert |
| Deleted or hidden posts disappear immediately | Filtering at hydration time against the current post state; IDs in feeds are never trusted alone |
| Blocks and unfollows take effect immediately | Read-time filter against block and follow sets |
| Counts (likes) may lag | Counters are eventually consistent; exact counts are not promised |

### 7.7 Cold start

- **New user, no follows:** the home feed is empty, so the out-of-network sources carry the experience:
  onboarding topic and account selection, popular content in the user's region and language, and
  exploration that learns quickly from early engagement. Use pull for these users until they follow
  enough accounts.
- **New post, no engagement:** the ranker has no engagement features; rely on author features and content
  features, and reserve a small amount of exposure to explore new posts so good content can be discovered.
- **New author, no followers:** similar exploration budget in out-of-network candidate sources.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks next |
|---|---|---|---|
| v1 | 100K DAU | Pull on read: a SQL query joining follows and posts, ordered by time, with an index on `(author_id, created_at)` | Query latency as follow counts grow |
| v2 | 10M DAU | Fan-out on write into cached feeds; posts cached; async workers | Celebrities cause fan-out backlogs; memory for inactive users |
| v3 | 500M DAU | Hybrid fan-out, active-user-only push, ranking funnel, session-cached ranked lists, media on CDN | Ranking cost and latency; hot posts in hydration |
| v4 | Multi-region | Regional feed caches and fan-out, globally replicated posts and graph, per-region ranking capacity | Cross-region fan-out lag; cost of GPU ranking |

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Fan-out backlog (viral event, many posts) | New posts appear late | Fan-out queue lag | Autoscale workers; prioritize active users; temporarily lower celebrity threshold |
| Feed cache node lost | Affected users have empty feeds | Cache miss rate per shard | Rebuild on read from graph and author timelines; replicas |
| Ranking service down or slow | Feed latency up or errors | Ranking latency and timeout rate | Timeouts with fallback to light ranker, then chronological |
| Hot post in hydration | Cache shard overload | Per-key QPS | Hot-key replication, in-process caching |
| Deleted post still visible | Trust and safety or legal issue | Audits, reports | Hydration-time filtering; never serve from feed IDs without checking |
| Celebrity cache stale | Missing celebrity posts | Freshness metric | Write-through on post creation; short TTL |
| Graph service degraded | Fan-out and filtering slow | Graph latency | Cache follower pages; degrade to delayed fan-out |
| Thundering herd after big event | Read spike, refresh storms | Request rate | Jittered new-post hints, client backoff, autoscaling ahead of known events |

## 10. Trade-offs and alternatives

- **Push vs pull is a spectrum,** not a binary: the threshold, active-user filtering and feed length are
  all knobs to tune with data.
- **Ranked vs chronological:** ranking raises engagement and cost and complexity; keep chronological as a
  fallback and a user option. In the EU it is also a legal one: Article 38 of the
  [Digital Services Act](https://eur-lex.europa.eu/eli/reg/2022/2065/oj) makes very large platforms offer at
  least one recommender option not based on profiling, so size the chronological path for real traffic.
- **IDs vs denormalized feed entries:** IDs need hydration (extra reads) but keep edits, deletes and
  privacy correct; denormalized entries are faster but stale.
- **Precomputed ranking vs ranking at read:** precomputing saves read latency but ranks with stale
  features and wastes work for users who never open the app. Rank at read for active sessions.
- **Graph store choice:** a purpose-built graph cache like TAO vs sharded relational tables. The access
  pattern (fetch followers in pages, check edges) fits both; the cache layer matters more than the store.

!!! tip "Principal's lens"
    - **Fan-out policy is a cost lever.** Writes to inactive users, unbounded feed lengths and
      over-replicated caches cost real money every second. Model cost per DAU and tune the threshold and
      active-user window with experiments, not intuition.
    - **The feed is a cache; treat it like one.** Designing it as rebuildable gives you safe migrations,
      cheap failover and freedom to change ranking without data migrations.
    - **Ranking quality and system design are coupled.** The candidate budget, feature freshness and
      latency budget limit what the ML team can do. Negotiate those budgets explicitly, with fallbacks.
    - **Integrity checks belong in the read path.** Blocks, deletions and policy takedowns must apply
      instantly regardless of what any cache holds.
    - **Plan for known spikes.** Elections, finals and launches produce predictable surges; pre-scale and
      rehearse rather than relying on autoscaling reacting in time.

## 11. Interview follow-ups

??? question "Why not push to everyone, including celebrities, with more workers?"
    The cost is not just throughput: 100M writes per celebrity post, many to inactive users, spikes cache
    load and delays every other author's fan-out queued behind it. Pull for a few huge accounts costs a
    handful of extra cached reads per feed load, which is far cheaper.

??? question "How do you handle a user who follows 5,000 accounts?"
    Push still works for normal authors, since cost scales with followers, not with followees. On read, the
    feed already contains their posts. The celebrity merge grows if they follow many celebrities; cap the
    number pulled per read and rely on ranking to pick the best candidates.

??? question "How do you make sure a deleted post vanishes from millions of feeds?"
    Do not try to remove it from every feed list. Mark it deleted in the post store (and invalidate its
    cache entry); hydration drops it. Feed entries age out naturally.

??? question "How would you implement the 'N new posts' indicator?"
    The client holds a watermark token. A realtime channel sends a hint when new items land in that user's
    feed (from fan-out) or when a followed celebrity posts. The client shows the count and fetches on
    refresh; the server never pushes full posts into the open feed.

??? question "How do you paginate a ranked feed without duplicates?"
    Rank once per session, store the ordered ID list with a TTL, and serve pages as slices with a cursor of
    `(session_id, offset)`. When starting a new session, exclude IDs recently shown.

??? question "What changes for a product where most users are inactive?"
    Fan-out on write wastes most of its work. Push only to recently active users and rebuild feeds on
    return; with low activity rates, a pull-heavy design with good author-timeline caching may be cheaper
    overall.

??? question "How would you test a change to the celebrity threshold?"
    Run it as an experiment on a slice of authors or regions, measuring fan-out cost, cache memory, feed
    latency, freshness lag and engagement. Lowering the threshold shifts cost from writes to reads, so
    both dashboards must be watched together.

## References

- Raffi Krikorian, [Timelines at Scale](https://www.infoq.com/presentations/Twitter-Timeline-Scalability/) (InfoQ, 2013) — Twitter's hybrid fan-out home timeline.
- Bronson et al., [TAO: Facebook's Distributed Data Store for the Social Graph](https://www.usenix.org/conference/atc13/technical-sessions/presentation/bronson) (USENIX ATC 2013).
- Facebook Engineering, [TAO: The power of the graph](https://engineering.fb.com/2013/06/25/core-infra/tao-the-power-of-the-graph/).
- [twitter/the-algorithm](https://github.com/twitter/the-algorithm) (2023) and its successor
  [xai-org/x-algorithm](https://github.com/xai-org/x-algorithm) (2026) — open-sourced recommendation pipelines.
- Related pages: [caching](../building-blocks/caching.md), [messaging](../building-blocks/messaging.md),
  [partitioning](../building-blocks/partitioning.md), [CDN](../building-blocks/cdn.md),
  [object storage](../building-blocks/object-storage.md), [event-driven architecture](../patterns/event-driven.md),
  [TAO and Memcache](../papers/tao-memcache.md), [chat system](chat-system.md).
