# Design a Comments & Voting System (Reddit-like)

!!! abstract "The problem in one minute"
    Users post threaded comments under a post, reply to replies to any depth, and upvote or downvote
    everything; readers see the thread sorted by "best", "top", "new" or "controversial", with the long tail
    folded behind "load more" links. It looks like CRUD on a tree, but the shape of the load makes it hard:
    reads outnumber writes by orders of magnitude and concentrate on a few viral threads, votes are a
    **write-heavy stream of tiny updates to the same hot rows**, every vote must count **once per user**, and
    ranking formulas turn those counts into an order that must be fast to read and hard to game. The design
    turns on four choices: store the tree as an **adjacency list and assemble it in memory per thread**, keep
    **votes as immutable facts and counts as derived, asynchronously aggregated state**, use ranking functions
    that **only change when votes change**, and treat **manipulation and moderation as first-class pipelines**
    rather than afterthoughts.

## 1. Clarify the problem

| Question | Why it matters | Assumed answer |
|---|---|---|
| What gets votes? | Vote volume, counters | Posts and comments; up, down, or none (a user can change or retract) |
| Nesting depth? | Tree representation, rendering | Unlimited in storage; rendered to depth ~10 with "continue this thread" links |
| Thread sizes? | Loading and pagination | Median tens of comments; viral threads reach 50K–100K+ |
| Sort orders? | Ranking pipeline | Best (default), top, new, controversial, old; posts also ranked by hot |
| Show exact vote counts? | Consistency of counters, anti-abuse | Approximate is fine; counts may lag seconds and are deliberately fuzzed |
| Real-time updates? | Push infrastructure | New comments appear live in active threads; counts refresh periodically |
| Moderation model? | Workflow, data model | Community moderators plus platform safety team; reports, rules engine, ML classifiers |
| Edits and deletes? | Tree integrity | Edits allowed with history; deleted comments keep their place if they have replies |
| Logged-out readers? | Caching | Majority of thread views; served from shared caches |

## 2. Requirements

**Functional**

- Create, edit and delete comments; reply to any comment; render a thread sorted by best, top, new,
  controversial or old, with "load more comments" and "continue this thread" for large or deep threads.
- Vote up or down on posts and comments; change or remove a vote; see your own votes highlighted.
- Rank posts within a community by hot, new and top (by time window).
- Live updates in active threads; notifications for replies (via the [notification system](notification-system.md)).
- Moderation: reports, removal, locking threads, rules that act on submission, bans; audit of moderator actions.
- Anti-abuse: one vote per account per item; detect and neutralize vote manipulation and spam.

**Non-functional**

- **Read latency:** thread first page p99 < 200 ms server-side, even for a 100K-comment thread.
- **Write latency:** vote acknowledged p99 < 100 ms; comment visible to its author immediately
  (read-your-writes) and to others within a few seconds.
- **Correctness:** at most one effective vote per (user, item); counts eventually equal the sum of current votes;
  ranking may lag by seconds.
- **Availability:** reads 99.95% (degrade to cached, stale threads); votes may queue but must not be lost.
- **Scale:** sized below; viral threads must not degrade the rest of the site.

**Out of scope:** the feed and community front pages beyond ranking ([news feed](news-feed.md)), search
([search engine](search-engine.md)), media hosting, and karma/reputation as a product feature.

## 3. Back-of-the-envelope estimates

Assumptions for sizing (illustrative, not any company's numbers): 50M daily active users, 500M thread views per
day, 10M new comments per day, 300M votes per day.

**Reads.**

$$
\frac{5 \times 10^{8}\ \text{thread views/day}}{10^{5}\ \text{s/day}} = 5{,}000\ \text{RPS avg},\ \approx 15{,}000\ \text{RPS peak}
$$

Each view renders ~200 comments, so the comment-object read rate at peak is \( 15{,}000 \times 200 = 3 \times 10^{6} \)
objects/s. That only works from memory, with batched multi-gets, and with logged-out traffic (assume half) served
from shared caches.

**Writes.**

- Comments: \( 10^{7} / 10^{5} = 100 \)/s average, ~300/s peak. A single viral thread can take 50 comments/s.
- Votes: \( 3 \times 10^{8} / 10^{5} = 3{,}000 \)/s average, ~9,000/s peak. A viral post can draw 1,000+ votes/s on
  itself and its top comments: **the hot-key problem**, not the total, is what breaks naive designs (see the [sharding and hot keys lab](../labs/sharding.md)).
- Read:write ratio for comments ≈ 3 × 10^6 object reads per second vs ~300 writes: ~10,000:1.

**Storage.**

- Comments: \( 10^{7} \times 1\ \text{KB} = 10\ \text{GB/day} \approx 3.6\ \text{TB/year} \) before replication and indexes.
- Votes: \( 3 \times 10^{8} \times 40\ \text{B} \approx 12\ \text{GB/day} \approx 4.4\ \text{TB/year} \) raw; the vote store is
  larger than the comment store in row count by 30x.
- Hot-thread cache: the 10K most active threads × ~2,000 comments × ~1 KB ≈ **20 GB**, easily held in a
  memory cache cluster with replicas ([caching](../building-blocks/caching.md)).

**Counter updates.** Applying 9,000 votes/s as individual `UPDATE ... SET ups = ups + 1` statements is fine in
aggregate but fatal for one row taking 1,000 updates/s: each update holds a row lock for a few milliseconds, so a
single row tops out at a few hundred updates per second. Aggregating votes per item per second turns 1,000
updates into one.

## 4. API design

```http
GET /v1/posts/p_88/comments?sort=best&limit=200&depth=10
-> 200
{ "post_id": "p_88", "sort": "best", "tree_version": 18231,
  "comments": [
    { "id": "c_1", "parent_id": null, "depth": 0, "author": "u_7", "body": "...", "score": 4312,
      "created_at": "2026-12-30T09:14:02Z", "my_vote": 1, "status": "visible",
      "replies": [
        { "id": "c_9", "parent_id": "c_1", "depth": 1, "...": "...", "replies": [] },
        { "kind": "more", "parent_id": "c_1", "count": 57, "children": ["c_31","c_44","..."] } ] },
    { "kind": "more", "parent_id": null, "count": 1840, "cursor": "best:0.8127:c_412" } ] }

POST /v1/comments:batchGet          { "post_id": "p_88", "ids": ["c_31","c_44", "..."], "sort": "best" }
POST /v1/posts/p_88/comments        Idempotency-Key: 4b1e...   { "parent_id": "c_9", "body": "..." }
-> 201 { "id": "c_9917", "status": "visible" | "pending_review" }

PUT  /v1/votes/c_9                  { "dir": 1 }        # 1, 0 (retract) or -1; idempotent "set" semantics
-> 202 { "target": "c_9", "dir": 1 }

GET  /v1/posts/p_88/live            (Server-Sent Events: new_comment, comment_removed, scores)
POST /v1/reports                    { "target": "c_9", "reason": "spam" }
POST /v1/mod/actions                { "target": "c_9", "action": "remove", "reason": "rule 3" }
```

Design notes:

- **Votes are a "set", not an "increment".** `PUT /votes/{target}` with the desired direction is naturally
  idempotent: a retried request sets the same state. An `increment` API would double-count on retries.
- **"More" stubs carry the child ids** (or a cursor for the top level), so expanding them is a batched point
  lookup rather than a new tree traversal; this is the same shape as Reddit's historical "load more comments".
- **Personalization is an overlay.** `my_vote` and the author's own just-posted comments are merged in by the API
  after fetching a shared, cacheable thread; the bulk of the response is identical for every reader.
- **Scores are approximate.** The API returns a display score, not raw up and down counts (section 7.5).

## 5. Data model

```mermaid
erDiagram
    POST ||--o{ COMMENT : "has"
    COMMENT ||--o{ COMMENT : "parent of"
    USER ||--o{ COMMENT : "writes"
    USER ||--o{ VOTE : "casts"
    COMMENT ||--o{ VOTE : "receives"
    COMMENT ||--|| COMMENT_COUNTS : "summarized by"
    POST {
        bigint post_id PK
        bigint community_id
        bigint author_id
        timestamp created_at
        string status
    }
    COMMENT {
        bigint comment_id PK
        bigint post_id
        bigint parent_id
        int depth
        bigint author_id
        string body
        timestamp created_at
        string status
    }
    VOTE {
        bigint user_id PK
        bigint target_id PK
        bigint post_id
        int dir
        timestamp updated_at
    }
    COMMENT_COUNTS {
        bigint target_id PK
        bigint ups
        bigint downs
        double best_score
        double controversy
        bigint applied_offset
    }
    USER {
        bigint user_id PK
        timestamp created_at
        double trust_score
    }
```

| Data | Partition key | Access patterns | Store | Why |
|---|---|---|---|---|
| Comments | `post_id` | Whole thread by post; point lookup by id; insert | Relational (sharded by `post_id`) | A thread is one partition, so "all comments of p_88" is one indexed range scan; transactions for edits and moderation |
| Votes | `user_id`, clustered by (`post_id`, `target_id`) | Upsert one vote; "my votes in this thread" | Wide-column or sharded relational | Dedup by primary key; one partition per user makes the overlay query a single range scan |
| Counts and scores | `target_id` | Read many by id; batched increments | KV store / cache with durable backing | Derived state, rebuilt from votes if needed |
| Thread structure cache | (`post_id`, `sort`) | Read ordered ids per thread | In-memory cache | Precomputed order for hot threads |
| Comment bodies cache | `comment_id` + version | Multi-get 200 at a time | Memcached/Redis | Bodies change rarely; shared by all sorts |
| Vote and comment events | `target_id` / `post_id` | Stream to aggregators, ranking, anti-abuse | Partitioned log (Kafka) | Single writer per key, replayable |
| Moderation log | (`community_id`, time) | Audit, appeals | Append-only store | Accountability |

**Why votes are partitioned by user, not by target.** The two hot read patterns are "did this user already vote,
and which way" (every vote write needs it, to compute the delta) and "this user's votes in this thread" (every
logged-in page view needs it). Both live in one user partition. "All votes on this comment" is needed only for
audits and recounts, which run on the event log or a warehouse copy. Counts per target come from the counts store,
never from scanning votes.

## 6. High-level design

```mermaid
flowchart LR
    U["Clients"] --> CDN["CDN / edge cache<br/>logged-out threads"]
    CDN --> API["Thread API"]
    U -->|"votes, comments"| WAPI["Write API"]
    API --> TC[("Thread structure cache")]
    API --> BC[("Comment body cache")]
    API --> CC[("Counts store")]
    API --> VS[("Vote store")]
    TC -->|"miss"| CDB[("Comments DB<br/>sharded by post")]
    WAPI --> CDB
    WAPI --> VS
    WAPI --> LOG["Event log<br/>partitioned by target"]
    LOG --> AGG["Vote aggregator"]
    AGG --> CC
    AGG --> RANK["Ranking and tree builder"]
    RANK --> TC
    LOG --> ABUSE["Anti-abuse and moderation"]
    ABUSE --> WAPI
    LOG --> LIVE["Live update fan-out"]
    LIVE --> U
```

**Read path (thread page).**

1. Logged-out requests hit the CDN with a short TTL (10–30 s); most views of a viral thread never reach your
   servers ([CDN](../building-blocks/cdn.md)).
2. The thread API fetches the **thread structure** for (post, sort) from cache: ordered child-id lists per parent,
   plus the counts needed to select what to show. On a miss it loads the thread's rows from the comments shard (one
   range scan by `post_id`), builds the structure, and caches it with request coalescing so one rebuild serves all
   concurrent misses.
3. It selects the ~200 comments to render (section 7.1), multi-gets their bodies and current counts, and emits
   "more" stubs for the rest.
4. For a logged-in user it overlays `my_vote` (one range scan in the user's vote partition) and the user's own
   recent comments, so authors always see their reply even if the shared cache has not caught up.

**Write path (vote).** The write API authenticates, rate-limits and upserts the vote row, computing the delta
from the previous direction; the delta event reaches the log through an outbox written in the same transaction
(or the vote store's change stream), never as a second, separate call. It returns immediately. Aggregators consume the log,
sum deltas per target over a short window, and apply them to the counts store; the ranking service recomputes
scores and patches the cached thread order. Section 7.2 has the details.

**Write path (comment).** The comment is checked synchronously against cheap rules (rate limits, banned
communities, the community's rules engine), inserted into the thread's shard, and published as an event. The tree
builder appends it to cached structures; live subscribers of the thread get a push; asynchronous classifiers may
later remove it.

## 7. Deep dives

### 7.1 Storing and loading comment trees

**Representations.** There are four classic ways to store a tree in a database:

| Model | Schema | Read whole thread | Read a subtree | Insert | Fit for comments |
|---|---|---|---|---|---|
| Adjacency list | `parent_id` on each row | One range scan if every row also has `post_id` | Recursive query ([`WITH RECURSIVE`](https://www.postgresql.org/docs/current/queries-with.html)) or in-memory | O(1) | **Best**: cheap writes, trivial schema |
| Materialized path | `path` like `0001.0042.0107` (PostgreSQL [`ltree`](https://www.postgresql.org/docs/current/ltree.html)) | Range scan | Prefix scan, ordered depth-first | O(1), needs parent's path | Good for subtree queries; ordering is by creation, not score |
| Nested sets | `lft`, `rgt` intervals | Range scan | Range scan | Renumbers up to half the tree | Bad: write-heavy threads |
| Closure table | (`ancestor`, `descendant`, `depth`) rows | Join | Index lookup | depth + 1 rows | Flexible but O(n × depth) rows; overkill here |

**Decision: adjacency list with `post_id` on every row, assembled in memory.** The dominant query is "the whole
thread for one post, sorted by score", not "arbitrary subtree by path". Materialized paths order siblings by
creation time, which is useless when siblings must be ordered by a changing score. A thread of 2,000 comments is
~2,000 small rows: load the skeleton (id, parent, counts, created_at, status, without bodies) in one scan, build
parent → children lists in memory, sort each list, cache the result. Even 100K comments is a few megabytes of
skeleton. Reddit's open-source code took this approach: its `CommentTree` stored, per link, a mapping from each
comment id to its child ids (with `None` holding the top-level comments), derived depth and parents on load, and
took a per-post lock for each read-modify-write; the same file records two Cassandra-based layouts that were
abandoned (unreliable counters, garbage-collection pressure, insufficient regular-case performance)
([`comment_tree.py`](https://github.com/reddit-archive/reddit/blob/master/r2/r2/models/comment_tree.py)).

**Selecting what to render.** You cannot send 50K comments. The renderer has a budget (say 200 comments) and a
depth limit (say 10), and should spend the budget on the comments a reader most wants: high-ranked top-level
comments *and* the best replies under them. A best-first traversal does this:

```python
def select(tree, sort_key, budget=200, max_depth=10, max_children_first=8):
    shown, stubs = [], []
    frontier = [(-sort_key(c), c.id, c) for c in tree.children(None)]  # top-level candidates; id breaks ties
    heapify(frontier)
    while frontier and len(shown) < budget:
        _, _, c = heappop(frontier)
        shown.append(c)
        kids = tree.children(c.id)                                    # already sorted by sort_key
        if kids and c.depth + 1 > max_depth:
            stubs.append(continue_thread(c)); continue                # "continue this thread" link
        for k in kids[:max_children_first]:
            heappush(frontier, (-sort_key(k) + depth_penalty(k), k.id, k))
        if len(kids) > max_children_first:
            stubs.append(more_stub(c.id, kids[max_children_first:]))  # "load more (n)"
    stubs += leftovers_as_stubs(frontier)                             # remaining candidates per parent
    return shown, stubs
```

The `depth_penalty` keeps the page from becoming one deep chain; the stubs carry the remaining child ids, so
"load more" is a batched lookup plus the same selection over that subtree. Top-level pagination uses a cursor of
(sort value, id) against the cached ordering, never `OFFSET` ([API design](../foundations/api-design.md)).

**Deletion keeps the shape.** A deleted or removed comment with replies stays in the tree as a tombstone
("[deleted]" or "[removed]") so its replies keep their parent; a deleted leaf disappears. The status lives on the
row; bodies of removed comments are kept for moderators and appeals but never served publicly.

### 7.2 Counting votes at scale

**The naive design and why it fails.** `INSERT vote; UPDATE comment SET ups = ups + 1` in one transaction is
correct and simple, and it is the right v1. It fails on hot items: every vote on a viral comment serializes on one
row lock, so p99 latency explodes exactly when the most people are watching, and the comment rows (which readers
also need) are under constant write churn.

**Separate facts from aggregates.** The vote row is the **fact**; counts are **derived**. This is the same principle
as a double-entry ledger in the [payment system](payment-system.md): the source of truth is immutable(ish) facts,
balances are projections you can rebuild.

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant W as Write API
    participant V as Vote store
    participant L as Event log
    participant A as Aggregator
    participant S as Counts store
    participant R as Ranking
    C->>W: PUT vote c_9 dir +1
    W->>V: one transaction: upsert (u_7, c_9) returning old dir, plus outbox row
    V-->>W: old dir was -1, committed
    W-->>C: 202 accepted
    V->>L: outbox relay or CDC: event c_9 delta up +1, down -1
    loop every second per partition
        A->>L: read batch of events
        A->>A: sum deltas per target in memory
        A->>S: apply summed deltas, record log offset
        A->>R: targets whose counts changed
    end
    R->>R: recompute best, controversy, hot
```

Mechanics that make this correct:

- **Dedup is the primary key.** `PRIMARY KEY (user_id, target_id)` guarantees at most one vote row per user per
  item. The upsert returns the previous direction, so the emitted event is a **delta** (changing a downvote to an
  upvote is up +1, down −1; retracting an upvote is up −1). A retried `PUT` with the same direction produces a zero
  delta and no event. Reading the old direction and writing the new one must be one atomic step: a relational
  `INSERT ... ON CONFLICT ... RETURNING` under the row lock, or a conditional write (a lightweight transaction) in a
  wide-column store. A blind write cannot report the old value, and two racing devices would both compute their
  delta from the same stale direction.
- **The vote row and its event commit together.** If the API upserts the row and *then* publishes to the log as a
  separate call, a crash in between loses the delta forever: the client's retry sees the direction already set,
  computes a zero delta and emits nothing. Write the event to an outbox table in the same transaction as the vote
  (a relay publishes it), or derive events from the vote store's change data capture, where each change record
  carries the old and new direction. Either way the log may deliver an event twice, which the next bullet handles.
- **Single writer per target.** The log is partitioned by `target_id`, so all deltas for one comment go to one
  aggregator, which sums them in memory for ~1 s and writes one update. 1,000 votes/s on one comment become one
  write per second. No locks, no contention.
- **Exactly-once effects on counts.** Each count row stores the offset of the last event applied to it
  (`applied_offset`), written in the same atomic update as the new counts. After a crash the aggregator resumes from
  its last committed consumer offset, which may be behind, and skips any event whose offset is at or below the
  target's `applied_offset`. This works because every event for a target lands in the same partition, in order;
  changing the partition count breaks it, so rebuild counts from a snapshot when you repartition
  ([messaging](../building-blocks/messaging.md), [data pipelines](../patterns/data-pipelines.md)). Outbox or CDC
  duplicates carry their own event id; dedupe them by that id before summing.
- **Periodic reconciliation.** A batch job recounts votes per target from the vote store or the warehouse and
  corrects drift. Counts are a cache of a query; treat them that way.

**Sharded counters: the alternative.** If you do not have a log, spread a hot counter over N sub-rows
(`c_9#00` … `c_9#15`), increment a random one, and sum on read. Google's Firestore documents this pattern for its
[distributed counters](https://firebase.google.com/docs/firestore/solutions/counters): write throughput scales with
the number of shards, and reads must load and sum every shard (or read a roll-up updated "at a slower cadence").
Sharded counters fix write contention but make reads N times more expensive; for a read-heavy system with
viral hot spots, **log-based aggregation is the better default** and sharded counters a tactical fix for a few
known-hot rows. Pick N adaptively: only shard a counter once it is hot.

**What the user sees immediately.** The client optimistically shows its own vote (arrow lit, score ±1). The server
overlay returns `my_vote` from the vote store, which is read-your-writes for that user, while the public count
catches up within seconds.

### 7.3 Ranking: hot, best, controversial

Ranking functions turn counts and time into a sort key. Reddit's open-source
[`_sorts.pyx`](https://github.com/reddit-archive/reddit/blob/master/r2/r2/lib/db/_sorts.pyx) is the clearest primary
source for the classic formulas.

**Hot (posts).** With score \( s = \text{ups} - \text{downs} \) and \( t \) the submission time in epoch seconds:

$$
\text{hot}(s, t) = \operatorname{sign}(s) \cdot \log_{10}\!\big(\max(|s|, 1)\big) + \frac{t - 1134028003}{45000}
$$

Properties worth knowing:

- **Logarithmic votes, linear time.** The first 10 net votes count as much as the next 90. And 45,000 s is 12.5 hours:
  a post needs **10x the net score** to rank level with one submitted 12.5 hours later. A post with score 1,000 and a
  post with score 10 submitted 25 hours later tie (3 = 1 + 2).
- **It does not decay over time.** The time term is the *submission* time, a constant. A post's hot value only changes
  when its votes change, and newer posts simply start higher. That is a huge systems advantage: precomputed sorted
  listings stay valid as time passes, and a new vote only repositions one item. Reddit's listing code exploits this,
  incrementally inserting into cached sorted lists for sorts whose membership depends only on the sort value, and
  caps those precomputed listings at 1,000 items (`precompute_limit = 1000` in
  [`queries.py`](https://github.com/reddit-archive/reddit/blob/master/r2/r2/lib/db/queries.py)).
- Scores grow without bound as time passes, so implementations use the formula's value only for ordering, in floating
  point, with the epoch offset keeping magnitudes moderate.

**Best (comments): the lower bound of the Wilson score interval.** Sorting comments by net score favors early comments
(more time, more eyes); sorting by the fraction of upvotes favors a comment with 2 up and 0 down over one with 100 up and
10 down. Evan Miller's [How Not To Sort By Average Rating](https://www.evanmiller.org/how-not-to-sort-by-average-rating.html)
argues for ranking by the **lower bound of a confidence interval** on the true upvote fraction: "given these votes,
the true fraction is at least this much, with confidence \( 1 - \alpha \)". With \( n = u + d \),
\( \hat p = u / n \) and \( z \) the normal quantile:

$$
\text{best}(u, d) = \frac{\hat p + \dfrac{z^{2}}{2n} - z \sqrt{\dfrac{\hat p (1 - \hat p)}{n} + \dfrac{z^{2}}{4n^{2}}}}{1 + \dfrac{z^{2}}{n}}
$$

Miller's example uses 95% confidence (\( z = 1.96 \)); Reddit's code uses \( z = 1.281551565545 \), commented "80% confidence". Worked
values with Reddit's \( z \):

| Votes (up / down) | Fraction up | Best score | Note |
|---|---|---|---|
| 1 / 0 | 100% | 0.378 | One vote proves little |
| 2 / 0 | 100% | 0.549 | |
| 10 / 1 | 91% | 0.739 | |
| 100 / 10 | 91% | 0.868 | Same fraction, more evidence, ranks higher |
| 600 / 400 | 60% | 0.580 | |
| 5,500 / 4,500 | 55% | 0.544 | Net score 1,000 but ranks below 600 / 400 |

New comments with few votes start low but not at the bottom, and climb as evidence accumulates, so late good comments
can overtake early ones. Like hot, the value depends only on (u, d), so it changes only on votes. A small precomputed
lookup table for low counts (Reddit's code precomputes every u < 400, d < 100) avoids repeated square roots.

**Controversial.** Reddit defines it as large *and* balanced:

$$
\text{controversy}(u, d) =
\begin{cases}
(u + d)^{\min(u, d) / \max(u, d)} & u > 0,\ d > 0 \\
0 & \text{otherwise}
\end{cases}
$$

100 up / 100 down scores \( 200^{1} = 200 \); 500 / 400 scores \( 900^{0.8} \approx 231 \); 1,000 / 100 scores only
\( 1100^{0.1} \approx 2 \).

**Top and new** are trivial keys (net score; creation time), with top filtered by time window for posts (day, week,
all time). Personalized ranking (an ML model per user) belongs to the [recommendation system](recommendation-system.md)
and [news feed](news-feed.md) designs; it breaks the "shared cached ordering" property, so most products keep comment
sorts non-personalized.

**Where ranking runs.** The ranking service consumes "counts changed" notifications, recomputes the affected
comments' scores (microseconds each), and **patches** the cached sibling lists for each active sort: remove and
re-insert one id in a sorted list. Only cold threads are rebuilt from scratch on demand.

### 7.4 Caching hot threads and real-time updates

**Three cache layers with different keys.**

| Layer | Key | TTL / invalidation | Serves |
|---|---|---|---|
| CDN / edge | URL (post, sort, page) for logged-out users | 10–30 s TTL; purge on moderation removal | The bulk of viral traffic |
| Thread structure | (post, sort) → sibling lists with scores | Patched in place by ranking; rebuilt on miss | Ordering and selection |
| Comment bodies | comment id + version | Invalidated on edit or moderation | Hydration, shared across all sorts |

Splitting structure from bodies matters: a vote changes ordering but not text, so a vote never invalidates 2,000
cached bodies; an edit changes one body but not the ordering.

**Hot-thread protection.** When a thread goes viral, its cache keys become hot keys: replicate them across cache
nodes (read any replica), coalesce concurrent misses into one rebuild (single-flight), and serve slightly stale data
while rebuilding (stale-while-revalidate). See [hot keys and stampedes](../building-blocks/caching.md). A thread that
exceeds a size threshold (say 20K comments) switches to precomputed per-sort structures maintained incrementally
rather than built on read.

**Read-your-writes without killing the cache.** The author of a new comment must see it at once, but you cannot
invalidate a viral thread's cache on every comment. The API merges the user's own recent comments (from a small
per-user store with a short TTL) into the cached thread before returning it. Everyone else sees the comment when the
tree builder appends it, typically within a second or two.

**Real-time updates.** Clients viewing an active thread subscribe to a per-thread channel over SSE or WebSockets.
What you push depends on the rate:

- **Small threads:** push each new comment; the client inserts it inline.
- **Busy threads:** push "N new comments" every few seconds; the reader clicks to load them. No human reads 50
  comments per second, and pushing them all would mean a 100K-viewer thread fans out 5M messages per second.
- **Scores:** push batched score updates for visible comments every 5–10 s, never per vote.

The fan-out layer is the same shape as live comments on a stream: see [live streaming](live-streaming.md) (live
comments for million-viewer rooms) and [chat system](chat-system.md) for connection management.

### 7.5 Moderation and anti-abuse

**Moderation pipeline.** Run cheap checks synchronously and expensive ones asynchronously:

1. **On submit (synchronous, < 50 ms):** authentication, [rate limits](../building-blocks/rate-limiting.md) per account,
   IP and device; community bans; the community's rules engine (keyword and regex rules, minimum account age or reputation
   to post); duplicate-text detection.
2. **After publish (asynchronous, seconds):** spam and toxicity classifiers, link reputation, image hashing. Actions:
   remove, hold for review, or reduce visibility. Removal is a status change propagated as an event, which purges
   caches and pushes `comment_removed` to live viewers.
3. **Human review:** report queues per community and for the platform safety team, ordered by severity and report
   volume (weighted by reporter reliability). Every moderator action is written to an append-only log for audit and
   appeals.

**Vote manipulation.** One-vote-per-account is enforced by the primary key; the real problem is many accounts. Defenses,
in order of how much they buy:

- **Raise the cost of an account that counts.** Votes from brand-new, unverified or low-reputation accounts can be
  accepted (so the user sees their arrow lit) but given zero or reduced weight in ranking. The UI does not reveal this.
- **Keep votes as facts, weight them later.** Because counts are derived from vote rows, a trust job can mark votes as
  invalid after the fact (a ring was discovered) and the aggregator recomputes counts and rankings. This is the payoff of
  separating facts from aggregates.
- **Detect coordinated voting.** Build a co-voting graph: accounts that repeatedly vote on the same targets within short
  windows, share IP ranges, devices or creation dates, or arrive from the same external referrer (brigading) form dense
  clusters. Score clusters offline; act in batches.
- **Velocity checks.** An item that gains votes far faster than its views predict, or from users who never viewed it,
  is suspicious. Compare votes to impressions per item.
- **Obfuscate the feedback loop.** If manipulators can see exactly whether their votes counted, they can tune their bots.
  Reddit has said its displayed scores include "some slight fuzzing" to frustrate reverse engineering and are not simply
  ups minus downs ([TechCrunch, 2016](https://techcrunch.com/2016/12/06/reddit-overhauls-upvote-algorithm-to-thwart-cheaters-and-show-the-sites-true-scale/)).
  Show approximate counts; never expose raw up and down totals publicly.

Bloom filters and HyperLogLog help at the edges (for example "has this device voted on this item" pre-checks and unique
viewer counts), but the authoritative dedup is the vote store's primary key. See
[probabilistic data structures](../building-blocks/probabilistic.md).

## 8. Scaling and evolution

| Stage | Load | Design | What breaks first |
|---|---|---|---|
| v1 | 1K votes/s, small threads | One PostgreSQL: comments with `parent_id` and `post_id`, votes table with `(user_id, target_id)` PK, counts updated in the same transaction; recursive CTE or in-app assembly; page cache | Hot-row lock contention on viral items; big threads assembled on every request |
| v2 | 10K votes/s, viral threads | Event log + aggregator for counts; thread structure and body caches with coalescing; CDN for logged-out reads; read replicas; ranking patches cached order | One database for all threads; cache stampedes; manipulation at scale |
| v3 | 100K votes/s, global | Comments sharded by `post_id`, votes by `user_id`; incremental per-sort structures for mega threads; live fan-out tier; trust and anti-abuse pipelines; per-region read caches | Cross-team ownership of ranking and safety; operating many stores |

Reddit's own evolution is instructive: in 2025 it reported moving its comment backend from a legacy Python monolith to a
Go service backed by PostgreSQL, memcached and Redis-based change data capture, validated with tap-compare on reads and
shadow "sister" datastores for writes, and halving p99 latency for create, update and increment
([InfoQ](https://www.infoq.com/news/2025/11/reddit-comments-go-migration/)). The pattern (migrate reads first behind a
comparison harness, then writes against mirrored stores) is reusable for any high-traffic core model.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Viral thread cache stampede | DB shard overload, timeouts for every thread on the shard | Miss rate and rebuild latency per key | Single-flight rebuild, stale-while-revalidate, hot-key replication, precomputed structures for huge threads |
| Hot row on a viral comment | Vote latency spikes | Lock waits, per-key write rate | Log-based aggregation (single writer per key); sharded counters for known-hot rows |
| Aggregator lag | Scores and order stale | Consumer lag per partition | Votes are durable in the log; scale consumers; the UI shows optimistic own votes |
| Aggregator double-apply after crash | Inflated counts | Reconciliation drift | Store applied offset with counts; periodic recount from votes |
| API crash between vote write and event publish | Vote recorded but never counted | Reconciliation drift | Transactional outbox or CDC from the vote store, never a separate publish call |
| Shard holding a viral post saturated | Neighbors on the shard suffer | Per-shard CPU and latency | Caches absorb reads; move hot posts' reads to dedicated replicas; shard by post so blast radius is bounded |
| Vote store unavailable | Votes cannot be recorded | Error rate | Queue votes client-side and retry (idempotent PUT); reads continue from caches |
| Mass manipulation campaign | Distorted rankings, trust damage | Velocity, co-voting clusters, referrer spikes | Zero-weight new accounts, retroactive invalidation, fuzzed counts, batch enforcement |
| Spam wave | Threads flooded | Classifier and report rates | Rate limits, rules engine, raise posting thresholds per community, temporary slow mode |
| Moderation removal not propagated to caches | Removed content still visible | Removal-to-purge latency | Removal events purge CDN and caches; short CDN TTLs; removal check at render |
| Deep reply chains | Stack overflows or huge pages | Depth metrics | Depth limit with "continue this thread"; iterative traversal |
| Live fan-out overload on a mega thread | Push tier saturates | Messages per second per channel | Switch to "N new comments" summaries; sample; batch scores |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | When to switch |
|---|---|---|---|
| Tree storage | Adjacency list + `post_id`, assembled and cached | Materialized path / closure table | Frequent subtree queries independent of threads (analytics, moving subtrees) |
| Counts | Votes as facts, log-based aggregation | Synchronous counter updates | Small scale with no hot items: synchronous is simpler and exact |
| Hot counters | Single writer per key via partitioned log | Sharded counters | No log infrastructure, few known-hot keys |
| Comment ranking | Wilson lower bound ("best") | Net score, average, ML ranking | ML when you can afford per-user ranking and lose shared caching |
| Post ranking | Hot with log votes and submission-time term | Time-decayed score (gravity) | When you want old items to sink even with fresh votes; costs periodic recomputation |
| Display counts | Approximate, fuzzed | Exact up/down totals | Small, trusted communities |
| Freshness | Seconds-stale counts and order | Strongly consistent counts | Never needed for display; correctness lives in the vote rows |
| Real-time | Push for small threads, summaries for big ones | Push everything | Never at viral scale |

!!! tip "Principal's lens"
    - **Facts vs projections is the whole design.** Votes are immutable-ish facts; counts, rankings and cached trees
      are projections. That one decision gives you idempotency, hot-key relief, retroactive manipulation cleanup and
      rebuildability. Most bad designs here store the projection as the truth.
    - **Pick ranking functions with systems properties in mind.** Hot and best change only when votes change, so
      sorted structures can be maintained incrementally and cached for everyone. A formula that decays with wall-clock
      time or personalizes per user forces recomputation and kills shared caching; make that trade knowingly.
    - **Plan for the viral thread, not the average one.** Averages are tiny; the one thread with 100K viewers sets
      your cache design, push strategy and shard layout. Bound the blast radius so it cannot take neighbors down.
    - **Integrity is a product surface with adversaries.** Anything you display (exact counts, rank changes) is
      feedback for manipulators. Keep enforcement delayed and batched, and keep the raw data needed to undo it.
    - **Moderation is a workflow, not a flag.** Audit logs, appeals, propagation to caches and clear ownership between
      community moderators and platform safety matter as much as the classifier.

## 11. Interview follow-ups

??? question "How do you guarantee one vote per user per comment under retries and concurrent requests?"
    The vote store's primary key is `(user_id, target_id)`, and the API has "set direction" semantics (`PUT` with
    1, 0 or −1). An upsert returns the previous direction, so the emitted event is a delta; a retry with the same
    direction produces a zero delta. Concurrent requests from two devices serialize on that key, and the last write
    wins, which is the intended semantics for "my current vote".

??? question "A comment gets 2,000 votes per second. What happens in your design?"
    Each vote is an upsert in the voter's partition (spread across users, so no contention) and an event in the log
    partition for that comment. One aggregator owns that partition, sums deltas in memory, and writes the count once
    per second. Ranking recomputes that one comment's score and patches its position in cached sibling lists. Readers
    see counts that lag by about a second.

??? question "Why does Reddit's hot formula use the logarithm of votes but not divide by age?"
    The log makes early votes matter most and makes manipulation by sheer volume expensive (10x the votes buys a fixed
    boost equal to 12.5 hours of recency). Using submission time as an additive term instead of dividing by age means a
    post's value never changes unless votes change, so cached sorted listings stay valid and only voted items need
    repositioning. Newer posts simply start higher.

??? question "Why rank comments by the Wilson lower bound instead of upvote percentage?"
    Percentage ignores sample size: a comment with 1 up and 0 down would beat one with 100 up and 10 down. The lower
    bound of the confidence interval asks "how good is this comment at least, given the evidence?", so comments need
    both a high ratio and enough votes. It also lets late, good comments overtake early ones, which net score does not.

??? question "How do you load a 100K-comment thread in under 200 ms?"
    Never load bodies for all of it. Keep a cached skeleton (ids, parents, counts) with per-sort sibling orders, run a
    budgeted best-first selection to pick ~200 comments within a depth limit, multi-get their bodies from cache, and
    return "load more" stubs carrying child ids. For threads that large, the per-sort structures are maintained
    incrementally by the ranking service rather than built on read.

??? question "A vote ring is discovered a week later. How do you undo its effect?"
    Mark the ring's vote rows invalid (or zero their weight) in the trust system, then have the aggregator recompute
    counts for the affected targets from the vote facts and re-rank. Because counts and rankings are projections, this
    is a replay, not a data repair. Ban or restrict the accounts in a batch so the operators cannot tell which signal
    caught them.

??? question "Would you use a materialized path (ltree) instead of parent_id?"
    For this workload, no. Materialized paths make subtree scans cheap and give depth-first order by creation, but
    comments are displayed ordered by score among siblings, which changes constantly, and the main query is the whole
    thread, which a `post_id` index already serves. Add a path column only if you need subtree queries outside the
    thread view (for example "all replies under this comment" for moderation tools).

??? question "How do new comments appear live without melting the push tier on a viral thread?"
    Subscribers to a thread channel get individual comments only while the thread's comment rate is low. Above a
    threshold the server sends periodic "N new comments" summaries and batched score updates every few seconds, and the
    client fetches on demand. Removal events are always pushed promptly.

## References

- reddit (archived source), [`r2/lib/db/_sorts.pyx`](https://github.com/reddit-archive/reddit/blob/master/r2/r2/lib/db/_sorts.pyx) — hot, confidence (best), controversy and Q&A sorts.
- reddit (archived source), [`r2/models/comment_tree.py`](https://github.com/reddit-archive/reddit/blob/master/r2/r2/models/comment_tree.py) and [`r2/lib/db/queries.py`](https://github.com/reddit-archive/reddit/blob/master/r2/r2/lib/db/queries.py) — comment tree storage and precomputed listings.
- Evan Miller, [How Not To Sort By Average Rating](https://www.evanmiller.org/how-not-to-sort-by-average-rating.html), 2009.
- PostgreSQL docs, [`WITH` queries (recursive CTEs)](https://www.postgresql.org/docs/current/queries-with.html) and [`ltree`](https://www.postgresql.org/docs/current/ltree.html).
- Google Firebase docs, [Distributed counters](https://firebase.google.com/docs/firestore/solutions/counters).
- Devin Coldewey, [Reddit overhauls upvote algorithm to thwart cheaters and show the site's true scale](https://techcrunch.com/2016/12/06/reddit-overhauls-upvote-algorithm-to-thwart-cheaters-and-show-the-sites-true-scale/), TechCrunch, 2016.
- Leela Kumili, [Reddit Migrates Comment Backend from Python to Go Microservice to Halve Latency](https://www.infoq.com/news/2025/11/reddit-comments-go-migration/), InfoQ, 2025.

**Related pages on this site:** [News feed](news-feed.md) · [Leaderboard and top-K](leaderboard-top-k.md) ·
[Live streaming](live-streaming.md) · [Chat system](chat-system.md) · [Notification system](notification-system.md) ·
[Caching](../building-blocks/caching.md) · [Partitioning](../building-blocks/partitioning.md) ·
[Queues, pub/sub and logs](../building-blocks/messaging.md) · [Probabilistic data structures](../building-blocks/probabilistic.md) ·
[Rate limiting](../building-blocks/rate-limiting.md) · [Event-driven, CQRS and event sourcing](../patterns/event-driven.md) ·
[TAO and memcache](../papers/tao-memcache.md) · [Sharding and hot keys lab](../labs/sharding.md) · [Cache eviction lab](../labs/cache-eviction.md) ·
[Bloom filter lab](../labs/bloom-filter.md) · [Rate limiter lab](../labs/rate-limiter.md)
