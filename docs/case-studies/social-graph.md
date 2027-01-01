# Design a Social Graph Service (TAO-like)

!!! abstract "The problem in one minute"
    Build the service that stores who is friends with whom, who follows whom, who liked, commented on
    or was tagged in what, who is in which group and who blocked whom, and that answers questions like
    "the 50 most recent comments on this post", "how many followers does this account have", "does the
    viewer already follow this page" and "which of my friends are also friends with this person". Every
    page view asks hundreds of these questions, so reads outnumber writes by about 500 to 1 and the
    cache *is* the read capacity. The graph is too large for one machine and too interconnected to
    partition cleanly, so one-hop queries must be answerable from a single shard while two-hop queries
    need a different system. Degrees are wildly skewed: most users have a few hundred edges, a few
    accounts have a hundred million. This page is the design exercise. Its companion,
    [Memcache and TAO at Facebook](../papers/tao-memcache.md), summarizes the two 2013 papers; here we
    derive a TAO-like design from requirements and take it further into celebrity handling, mutual
    friends, "people you may know", privacy filtering, deletion, and the graph-database question.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
|---|---|---|
| Which relationships? | Friendship (symmetric), follow (asymmetric), likes, authorship, tags, group membership, blocks | A generic typed-edge model instead of one table per feature |
| How many users and edges? | 2 × 10⁹ users, ~10¹¹ objects (posts, comments, photos), ~2 × 10¹² edge rows including inverses | Sharding, storage, cache sizing |
| Degree limits? | Friendships capped at 5,000 per user; follows uncapped; top accounts have ~10⁸ followers | Celebrity handling |
| Read/write mix? | ~99.8% reads | Cache-first architecture |
| What queries online? | One-hop lists (newest first), counts, existence checks; mutual friends; precomputed recommendations | Which queries a shard must serve alone |
| Arbitrary multi-hop queries online? | No. Two-hop only through purpose-built paths; three-hop and beyond offline | Rules out a general traversal engine on the hot path |
| Consistency? | Eventual across regions; the writer sees their own writes; a few reads (blocks, auth) must be fresh | Read-after-write design, critical reads |
| Regions? | 4 regions, each serving reads locally | One primary region per shard |
| Privacy? | Every item is filtered for the viewer at read time | Graph store returns raw data; a separate layer filters |
| Deletion? | Users can delete content and accounts; deletion must reach every edge | Async, reliable cascade across shards |

The 5,000-friend cap is not arbitrary: Facebook imposes one, and it shows up as a sharp cutoff in the
degree distribution of its graph ([Ugander et al., 2011](https://arxiv.org/abs/1111.4503)).

## 2. Requirements

**Functional**

- Create, read, update and delete **objects** (typed nodes with a small key-value payload).
- Add, delete and change the type of **associations** (typed, directed, timestamped edges), with the
  **inverse edge maintained automatically** for types that have one (FRIEND ↔ FRIEND,
  FOLLOWS ↔ FOLLOWED_BY, AUTHORED ↔ AUTHORED_BY).
- List a node's edges of one type **newest first**, paged; count them; check whether specific edges
  exist.
- Mutual friends between two users; "followers you know" for an account.
- Serve "people you may know" (PYMK) recommendations.
- Delete a user and everything they own, across all shards.

**Non-functional**

- Read latency on a cache hit: p50 ~1 ms, p99 < 30 ms; on a miss p99 < 200 ms. These match what the
  TAO paper measured from clients (hits about 1 ms at p50 and 25–33 ms at p99; misses up to about
  190 ms at p99) ([Bronson et al., 2013](https://www.usenix.org/conference/atc13/technical-sessions/presentation/bronson)).
- Writes: p99 < 100 ms in the shard's primary region, plus one inter-region round trip elsewhere.
- Read availability 99.99%+, preferring stale data to errors.
- Cross-region staleness usually under 1 s; inverse edges converge within seconds and are never left
  inconsistent permanently.
- **Read-after-write for the writer**: after I follow someone, my own next page shows it.
- Aggregate throughput: 5 × 10⁸ reads/s and 10⁶ writes/s at peak (section 3).

**Out of scope**

- Feed generation and ranking (see [news feed](news-feed.md)), full-text and typeahead search over the
  graph, the content of posts and media, ad targeting.

## 3. Back-of-the-envelope estimates

All figures are assumptions for this exercise unless cited. 1 day ≈ 10⁵ s.

**Degrees.** Published Facebook numbers give a sense of scale: 721M active users and 69 billion
friendships in 2011 ([Backstrom et al., 2011](https://arxiv.org/abs/1111.4570)), about 190 friends per
user on average, and "approximately 130 friends" on average according to Facebook's Unicorn paper
([Curtiss et al., VLDB 2013](https://www.vldb.org/pvldb/vol6/p1150-curtiss.pdf)). Assume 200 social
edges (friends and follows) per user.

**Edges.** Social edges: \( 2 \times 10^9 \times 200 = 4 \times 10^{11} \) rows (both directions
counted). Activity edges (likes, comments, tags, memberships) are more numerous; assume
\( 1.6 \times 10^{12} \). Total ~\( 2 \times 10^{12} \) association rows.

**Row size.** id1 (8 B) + type (4 B) + id2 (8 B) + time (8 B) + version (8 B) + payload. TAO's trace
found 39.5% of associations carry no data and the rest average 97.8 bytes, so about 60 bytes of payload
on average. With storage-engine overhead and the secondary index on `(id1, type, time)`, budget
~200 bytes per row:

$$
2 \times 10^{12} \times 200 \text{ B} = 400 \text{ TB}
$$

Objects: \( 10^{11} \times \sim 700 \text{ B} \) (TAO's average object payload was 673 bytes) ≈ 70 TB.
About **0.5 PB per complete copy**, and every region holds one.

**Shards.** With 2¹⁶ = 65,536 logical shards, each holds ~7.5 GB. Packing ~100 logical shards per
database server gives ~650 database servers per region.

**Reads.** Peak 5 × 10⁸ reads/s across 4 regions. TAO measured a **96.4%** overall read hit rate. With
a similar rate, 4% of reads go to databases:

$$
5 \times 10^8 \times 0.04 = 2 \times 10^7 \text{ queries/s} \div 4 \text{ regions} \div 650 \text{ servers} \approx 7{,}700 \text{ queries/s per server}
$$

Sustainable for indexed point and range queries on SSDs, with little headroom. If the hit rate fell to
92%, database load would **double**.

**Writes.** 10⁶ writes/s, about half of them `assoc_add` (TAO's trace: 52.5% of writes). Each edge with
an inverse is two row writes on two shards, plus a count update for each.

**Cache.** Assume ~2 × 10⁵ requests/s per cache server (the TAO paper's follower hardware had 144 GB
of RAM, and its measured peak throughput per follower rises with the hit rate). Then 5 × 10⁸ reads/s
needs ~2,500 cache servers worldwide, organized into many tiers.

**Celebrities.** An account with 10⁸ followers has a FOLLOWED_BY list of \( 10^8 \times \sim 30 \text{ B} = 3 \)
GB. No cache stores that as one item, and no page needs it.

**Friends-of-friends.** The Unicorn paper reports that users with ~130 friends have about **48,000
friends-of-friends**, because friends tend to have more friends than average. Materializing that list
for 10⁹ users at 4 bytes per entry would take over **178 TB**, versus 484 GB for the friend lists alone
([Curtiss et al., 2013](https://www.vldb.org/pvldb/vol6/p1150-curtiss.pdf)).

!!! info "What the numbers tell you"
    (1) **Miss rate, not hit rate, sizes the databases.** At 96% hits, four points of misses are
    20 million queries a second; losing four more points doubles it. The cache tier is part of the
    capacity plan, not an optimization. (2) **One-hop queries must be single-shard**, because a page
    issues hundreds of them; storing each node's edge lists on that node's shard makes every list,
    count and existence check one request to one server. (3) **Two-hop results are about 370× larger
    than one-hop ones** (48,000 versus 130) and cannot be stored per user, so they need either an in-memory
    engine built for joins or offline computation. (4) **Skew is the design driver** for the top
    accounts: their lists are gigabytes, their counts are hot rows, and their objects are read
    millions of times a second.

## 4. API design

The storage API is deliberately small and shaped like the product's queries, following TAO's
objects-and-associations API:

```text
# objects: id -> (otype, key/value data)
obj_add(otype, data, colocate_with_id=None)  -> id
obj_get(id)                                  -> (otype, data, version) | not_found
obj_update(id, partial_data)                 -> ok
obj_delete(id)                               -> ok

# associations: (id1, atype, id2) -> (time, data); at most one per triple
assoc_add(id1, atype, id2, time, data)       -> ok     # also writes inverse(atype) if configured
assoc_delete(id1, atype, id2)                -> ok     # also deletes the inverse
assoc_change_type(id1, atype, id2, newtype)  -> ok

# association queries: the list (id1, atype) is ordered newest first by time
assoc_get(id1, atype, id2_set, high=None, low=None) -> [assoc]   # existence and data for given id2s
assoc_count(id1, atype)                              -> int
assoc_range(id1, atype, pos, limit)                  -> [assoc]   # by position, limit capped per type
assoc_time_range(id1, atype, high, low, limit)       -> [assoc]   # by time window

# our additions
assoc_page(id1, atype, cursor=None, limit)   -> ([assoc], next_cursor)  # cursor = (time, id2)
read option: consistency = "default" | "critical"                      # critical goes to the primary region
```

Two additions over the paper's API are worth defending:

- **Cursors instead of positions.** `assoc_range` by position is unstable on a list whose head keeps
  growing: if three new followers arrive while a client pages, page two repeats three entries from page
  one. A cursor of `(time, id2)` from the last item returned is served by a keyset seek on the
  `(id1, atype, time, id2)` index (`WHERE (time, id2) < (t, i) ORDER BY time DESC, id2 DESC LIMIT n`),
  so inserts at the head never cause a repeat or a skip. The `id2` tie-break matters because times are
  application-assigned and coarse (TAO's is a 32-bit field, typically seconds), so many edges share
  one. Emulating the cursor with `assoc_time_range(high = t)` plus a client-side filter fails when more
  than `limit` edges share the cursor's time: the page filters down to nothing and paging stalls.
  A cursor is not a snapshot: an edge added with an older time (a backdated import, or a write that
  reaches this region's replica late) lands behind the cursor and is missed, which is acceptable for
  browsing a list.
- **An explicit consistency option** per read, so the few callers that need the primary region's value
  (authentication, a block just created) say so, and everyone else gets the fast local read.

The `limit` of a single association query is capped per association type (TAO enforces a per-atype
upper bound, typically 6,000 edges returned per query), so a client that wants a long list must page.
The cap is on one query's result, not on a node's degree.

Product-level endpoints sit on top in separate services:

```http
GET /v1/users/{a}/mutual-friends?with={b}&limit=20        -> { "count": 37, "sample": [...] }
GET /v1/accounts/{x}/followers-you-know?viewer={v}         -> { "count": 4, "sample": [...] }
GET /v1/users/{v}/people-you-may-know?limit=20             -> ranked candidates with reasons
```

## 5. Data model

A worked example, in the style of the TAO paper's check-in figure:

```mermaid
flowchart LR
    A(["User: Alice"]) -->|"FRIEND"| B(["User: Bob"])
    B -->|"FRIEND"| A
    A -->|"AUTHORED"| P["Post 632"]
    P -->|"AUTHORED_BY"| A
    C(["User: Cathy"]) -->|"AUTHORED"| CM["Comment 771"]
    P -->|"COMMENT"| CM
    B -->|"LIKES"| P
    P -->|"LIKED_BY"| B
    A -->|"FOLLOWS"| S(["Page: Celebrity"])
    S -->|"FOLLOWED_BY"| A
```

Repeatable actions with their own content (a comment) are **objects**; relationships and at-most-once
actions (a like, a follow, accepting an invitation) are **associations**. Some edges have no inverse
because nothing traverses them backwards (post → comment here).

**Tables on every shard** (a MySQL-style layout; any store with ordered secondary indexes and atomic
local transactions works):

```sql
CREATE TABLE objects (
  id       BIGINT PRIMARY KEY,         -- top 16 bits = logical shard
  otype    INT NOT NULL,
  version  BIGINT NOT NULL,
  data     BLOB                        -- serialized key/value pairs, schema per otype
);

CREATE TABLE assocs (
  id1      BIGINT NOT NULL,
  atype    INT NOT NULL,
  id2      BIGINT NOT NULL,
  time     BIGINT NOT NULL,            -- application-assigned, usually creation time
  version  BIGINT NOT NULL,
  data     VARBINARY(255),
  PRIMARY KEY (id1, atype, id2),               -- existence checks, at most one edge per triple
  KEY by_time (id1, atype, time, id2)          -- newest-first lists and cursors
);

CREATE TABLE assoc_counts (
  id1 BIGINT NOT NULL, atype INT NOT NULL, count BIGINT NOT NULL, version BIGINT NOT NULL,
  PRIMARY KEY (id1, atype)
);
```

A count table exists because `SELECT COUNT(*)` over a 10⁸-row list is not a query you run per page
view. The edge insert and the count increment commit in **one local transaction**, since both rows
live on id1's shard.

**Type configuration** lives in a small, versioned registry, not in code: for each atype, its inverse
type (if any), payload schema, per-query limit, whether counts are maintained, cache arena, and privacy
class. Adding a new product feature is usually a new atype, not a new table or a new service.

**IDs.** 64-bit, with the logical shard embedded. A new object's shard is chosen at creation: random
for users, and **the parent's shard** for children that are always read with their parent (a comment
on a post, a photo in an album), so that rendering the parent and its children hits one shard. An
object never changes shard; moving data means moving the whole logical shard.

## 6. High-level design

```mermaid
flowchart TB
    subgraph R2["Region B (replica region for shard S)"]
        WEB2["Web and app servers<br/>graph client library"] --> F2["Follower tiers<br/>many, in-memory"]
        F2 -->|"misses, writes"| L2["Leader tier<br/>one per region"]
        L2 -->|"read misses"| DB2[("MySQL replica<br/>of shard S")]
        DB2 -->|"replication stream<br/>with invalidates, refills"| L2
        L2 -->|"invalidate, refill"| F2
    end
    subgraph R1["Region A (primary region for shard S)"]
        WEB1["Web and app servers"] --> F1["Follower tiers"]
        F1 -->|"misses, writes"| L1["Leader tier"]
        L1 --> DB1[("MySQL primary<br/>of shard S")]
        L1 -->|"invalidate, refill"| F1
    end
    L2 -->|"writes forwarded"| L1
    DB1 -->|"async replication"| DB2
    DB1 -->|"daily snapshots"| DW[("Data warehouse")]
    DW --> PY["PYMK batch<br/>candidates and features"]
    PY --> CS[("Candidate store")]
    CS --> PO["PYMK online ranking"]
    WEB2 --> PO
    DEL["Deletion framework"] --> F2
```

**Read path.** The client library hashes the id's shard to one server in its region's nearest
follower tier. A hit returns in about a millisecond. A miss goes to the leader for that shard in the
region, which either has it cached or reads the **local** database, primary or replica. Reads never
leave the region unless marked critical.

**Write path.** The follower forwards the write to its region's leader for the shard. If this region
holds the shard's primary database, the leader writes it; otherwise it forwards to the leader in the
primary region. For an association with an inverse, the forward edge commits on id1's shard together
with a pending-inverse row, and an outbox worker applies the inverse on id2's shard shortly afterwards
(section 7.3; TAO instead writes the inverse synchronously, before the forward edge). The primary
leader returns a **changeset**; the leaders and the originating follower apply it to their caches
before replying, which gives the writer read-after-write.

**Propagation.** Other follower tiers learn about the write asynchronously: the leader sends
invalidations (objects) or refills (association lists) to the followers in its region. In a replica
region, the copies of those messages that travel in the database replication stream arrive only
**after** the data has reached the local replica (section 7.4).

```mermaid
sequenceDiagram
    participant C as Client (region B)
    participant F as Follower (B)
    participant LB as Leader (B)
    participant LA as Leader (A, primary)
    participant D1 as Primary DB, shard of id1
    participant W as Outbox worker (A)
    participant D2 as Primary DB, shard of id2
    C->>F: assoc_add(alice, FOLLOWS, celeb)
    F->>LB: forward write
    LB->>LA: forward to primary region
    LA->>D1: one transaction with (alice, FOLLOWS, celeb), its count, pending-inverse row
    D1-->>LA: ok, new version
    LA-->>LB: changeset
    LB->>LB: update cache
    LB-->>F: changeset
    F->>F: update cache
    F-->>C: ok, Alice sees the follow at once
    W->>D1: read pending row
    W->>D2: apply (celeb, FOLLOWED_BY, alice) and its count, if newer
    W->>D1: delete pending row
    Note over W,D2: asynchronous and retried until done, other tiers get refills later
```

## 7. Deep dives

### 7.1 Why objects and associations, not a key-value cache or a general graph

**Versus a generic key-value cache.** The natural memcache design stores "Alice's friend list" as one
value. Every new friend invalidates and reloads the whole list, every reader fetches the whole list to
show ten entries, and the control logic for herds and races lives in thousands of clients that do not
coordinate. The TAO paper lists exactly these failures (inefficient edge lists, distributed control
logic, expensive read-after-write) as the reasons for building a graph-aware cache
([Bronson et al., 2013](https://www.usenix.org/conference/atc13/technical-sessions/presentation/bronson)).

**Versus a general graph query language.** A typed-edge API with six read calls is not expressive,
and that is the point. Each call is answerable from one shard, cacheable, and predictable in cost.
A language that allows `MATCH (a)-[:FRIEND*2..3]->(b)` makes it trivial to write a query that touches
millions of edges on thousands of machines, from a page render.

**Why time-ordered lists.** Most graph data is old, but most queries want the newest few items: the
latest comments, recent likes, new followers. Ordering each `(id1, atype)` list by time and caching its
**newest prefix** makes the common query a prefix read.

**Most lookups are empty.** In TAO's production trace, `assoc_get` found an edge only 19.6% of the
time, and 45% of `assoc_count` calls returned zero. Two consequences for the design: cache **negative
results** (TAO stores a count entry in 14 bytes and a "no edges of this type" entry in 10 bytes), and
answer queries from what is cached when possible (a cached count of zero answers any range query on
that list).

### 7.2 Storage layout and sharding

**Edges live with their source.** An association `(id1, atype, id2)` is stored on **id1's shard**.
Every list, count and existence query on `(id1, atype)` is then a single-shard query. The cost: an edge
with an inverse is two writes on two shards.

**Why not partition by community?** If friends were co-located, two-hop queries would be local. The
TAO paper's answer, from running the real graph, is that it is "not possible to group users so that
cross-partition requests are rare". The Facebook graph is nearly one connected component (99.91% of
active users in 2011; [Ugander et al.](https://arxiv.org/abs/1111.4503)), with an average distance of
4.74 between users ([Backstrom et al.](https://arxiv.org/abs/1111.4570)). Graph partitioners cut such
graphs badly, and the cut changes as edges are added. Hash-style placement with explicit co-location
of parent and child objects is simpler and balances load.

**Logical shards, physical hosts.** 65,536 logical shards are mapped to database hosts through a
directory and to cache servers with consistent hashing (see
[partitioning](../building-blocks/partitioning.md#directory-based-lookup-partitioning)). Rebalancing
moves whole logical shards: copy, catch up from the replication stream, flip the directory entry. The
cache mapping changes independently, and
[consistent hashing](../building-blocks/partitioning.md#consistent-hashing) keeps that churn small.

**What lives in the cache.** Objects, association-list **prefixes** (never a random window), and
counts, in separate memory arenas by type so a noisy type cannot evict an important one.

### 7.3 Inverse edges and the consistency gap

Writing FRIEND(alice, bob) means writing `(alice, FRIEND, bob)` on Alice's shard and `(bob, FRIEND,
alice)` on Bob's. There is no single-shard transaction that covers both. TAO's choice: the tier member
that receives the write calls the member for id2's shard, which writes the inverse; once that
succeeds, it writes the forward edge. **There is no atomicity**: a failure can leave one direction
without the other, and these "hanging" associations are repaired by an asynchronous job. This matters
at scale: by 2021, 52% of TAO's association types and 56% of its association write volume were
bidirectional, and TAO had since strengthened these writes into failure-atomic cross-shard
transactions completed by a background fixer process
([Cheng et al., VLDB 2021](https://www.vldb.org/pvldb/vol14/p3014-cheng.pdf)).

Even without failures there is a visible gap:

- Between the two commits, a reader can see one direction and not the other.
- Across regions, the two shards replicate independently, so a reader in a replica region can see
  Alice in Bob's friend list and not Bob in Alice's for up to the replication lag of one shard.

The options, in order of cost:

| Approach | Guarantee | Cost | When |
|---|---|---|---|
| Best-effort pair plus repair job (TAO) | Eventually repaired; hanging edges exist for a while | Cheapest; needs a repair scanner | Social data where a brief asymmetry is harmless |
| **Forward write plus outbox** | The inverse is applied eventually, without a full repair scan | One extra local row; an ordered, version-checked applier | Good default; keep a sampled symmetry check for bugs |
| Two-phase commit across the two shards | Atomic commit | Blocking on coordinator failure; latency; locks across shards | Rarely worth it for social edges |
| Atomic *reads* over non-atomic writes (RAMP-style) | Readers never see half a write | Extra metadata and some read work | When product logic breaks on fractured reads |

The outbox version: in one local transaction on id1's shard, write (or delete) the forward edge,
adjust its count and insert a pending-inverse row that carries the operation and its version. A worker
applies `(id2, inv(atype), id1)` on id2's shard and then deletes the pending row. If the worker dies
after applying but before deleting, the row is still there and the inverse is applied again, so the
applier must tolerate retries and reordering:

- **Counts must be idempotent too.** The edge write is an upsert keyed by the triple, so repeating it
  is harmless, but repeating "count + 1" is not. Apply the inverse edge and its count change in one
  transaction on id2's shard, and change the count only if a row was actually inserted or removed.
- **Adds and deletes must not pass each other.** A follow quickly followed by an unfollow leaves two
  pending rows. If the add is retried after the delete has been applied, the inverse comes back with
  no forward edge. Apply pending rows for the same triple in order, and make each apply conditional on
  its version being newer than the one id2's shard last recorded for that triple; a delete leaves a
  versioned tombstone (expired once no older pending row can exist) so a late add is rejected. For a
  symmetric type such as FRIEND, either side can originate a write, so the versions must be comparable
  across shards, for example hybrid logical clock timestamps with last-writer-wins.
- **What it does not fix.** Readers can still see one direction without the other until the worker
  runs, and the writer's read-after-write covers only the forward side (Alice sees her follow at once;
  the celebrity's follower count catches up a moment later). It also cannot catch code that writes
  one side directly, so a low-rate sampled symmetry checker stays.

This is the [transactional outbox](../distributed/distributed-transactions.md#the-dual-write-problem-and-the-transactional-outbox)
applied inside one storage system.

For reads that must not observe half of a multi-shard write, Facebook later designed RAMP-TAO, which
layers read atomicity over TAO. It guards only recent, transactionally written data (3% of writes), and
its prototype reported a 0.42% memory overhead, with over 99.93% of read transactions completing in one
round ([Meta Engineering, 2021](https://engineering.fb.com/2021/08/18/core-infra/ramp-tao/);
[Cheng et al., VLDB 2021](https://www.vldb.org/pvldb/vol14/p3014-cheng.pdf)).

**Product rule:** never derive a security decision from the inverse edge. "Can Bob see Alice's
friends-only post?" should read Alice's side (the owner's list), which is where her intent was
written.

### 7.4 Caching tiers: followers, leaders and invalidation

**Two levels.** One cache tier per region could in principle be made as large as needed, but large
tiers have hot spots and all-to-all connection counts that grow quadratically. So each region has one
**leader tier** and several **follower tiers**. Clients talk to a nearby follower tier only. Followers
send misses and writes to the leader for the shard; only leaders talk to databases.

**What the leader buys.** One leader per shard per region means one place where:

- concurrent writes to a shard are **serialized**;
- concurrent misses for the same key are **coalesced** into one database query, which solves the
  [thundering herd](../building-blocks/caching.md#thundering-herd-and-cache-stampede) inside the cache;
- the number of in-flight queries per shard is capped, protecting the database.

**Write-through with refills.** The leader writes the database and then updates its own cache. It
tells other followers about the change asynchronously. Objects get an **invalidation**; association
lists get a **refill**, because followers cache only a contiguous prefix of each list, and invalidating
a list on every new like would throw away thousands of cached edges to add one. Messages carry version
numbers, so a follower ignores a message older than what it has.

**Invalidation from the replication stream.** The primary leader embeds the invalidations and refills
in the database replication stream, and in a replica region they are delivered only once the
**replicated transaction** has reached the local database. Delivering them earlier would let a
follower refill through a leader that reads a replica without the write, caching the old value with
nothing left to fix it. The one exception is a write forwarded from this region: its leader already
holds the new value from the changeset, so it notifies its followers at once, and they get the same
messages a second time when the transaction replicates (TAO does exactly this). This is the same principle as memcache's `mcsqueal`, which tails the database commit log to
issue deletes ([Nishtala et al., NSDI 2013](https://www.usenix.org/conference/nsdi13/technical-sessions/presentation/nishtala)),
and it is covered in more depth on the [paper page](../papers/tao-memcache.md#tao-a-graph-aware-write-through-cache).

**Hit rate is a capacity number.** From section 3, a four-point drop doubles database load. Cache
deploys are rolled out gradually, a failed leader's followers fall back to the database directly, and
database headroom is sized for a realistic miss spike, not the steady state (see
[cache failure modes](../building-blocks/caching.md#cache-failure-modes)).

### 7.5 Read-after-write for the writer

Users notice one kind of staleness above all others: their own action not appearing. The design
guarantees read-after-write **within the follower tier that took the write**:

1. The primary leader returns a changeset (the new rows and versions). In TAO it also carries the
   inverse edge, which each tier applies to id2's shard; with the outbox, the inverse arrives later
   through the normal refill path.
2. The replica-region leader (if any) and the originating follower apply it before replying.
3. The client keeps talking to the same follower tier, so its next read hits the updated cache.

Version numbers resolve a race: if the follower's cached value was already stale when the changeset
arrives (another tier's refill has not landed yet), the follower invalidates instead of applying.

**Where it breaks.**

- **Failover between tiers.** If the client's follower fails and requests move to a backup tier before
  the refill arrives there, the user can briefly not see their own write.
- **Eviction in a replica region.** If the freshly applied entry is evicted and reloaded from a replica
  database that has not yet received the write, the value goes back in time. The TAO paper calls this
  rare, because replication is usually faster than eviction.
- **Other users.** Bob, reading through a different tier, sees Alice's follow after the refill: usually
  well under a second in the same region, plus replication lag elsewhere.

**Critical reads.** For the few decisions that must not use stale data (checking credentials, enforcing
a block that was just created), the client marks the read critical and it is proxied to the primary
region. It is slower, so it is rare by design. Facebook later reimplemented read-your-writes across its
read-optimized stores with FlightTracker, which tracks a user's recent writes explicitly
([Shi et al., OSDI 2020](https://www.usenix.org/conference/osdi20/presentation/shi)). See
[session guarantees](../distributed/consistency-models.md#session-guarantees) and
[replication lag anomalies](../building-blocks/replication.md#replication-lag-and-its-anomalies).

### 7.6 Multi-region: one primary region per shard

Each region holds a **complete copy** of the graph, because any page can touch any shard and
cross-region reads on the critical path would add tens of milliseconds per hop. Each logical shard has
one **primary region** whose database takes its writes; the other regions hold asynchronous replicas.

- **Reads are always local.** Read latency does not depend on where the primary is.
- **Writes are forwarded** by the local leader to the primary region's leader: one inter-region round
  trip per write. With writes at 0.2% of requests, that is affordable.
- **Place primaries together where possible.** An edge and its inverse on shards mastered in different
  regions cost an extra inter-region hop. TAO prefers to put all primary databases in one region.
- **Lag is usually under a second**, per the TAO paper, and that is the staleness other users see.
- **Replica database down.** Misses in that region are redirected to the leaders in the primary region,
  and an extra tailer on the primary delivers invalidations across regions until the replica recovers.
- **Primary database failure.** A replica is promoted. Writes that fail during the switch are reported
  to the client as failed and are not retried automatically, which keeps the semantics simple:
  the client decides.

Why not multi-primary? Two regions accepting writes to the same edge list would need conflict
resolution for every edge type. Most social edges would merge fine (sets of edges are close to a
CRDT), but counts, type changes and deletes interleaved with adds would not, and the write rate does
not justify the complexity. See [multi-region architecture](../patterns/multi-region-cells.md).

### 7.7 Hot objects and celebrities

An account with 10⁸ followers stresses the system in five different ways, each with its own fix.

| Stress | Why | Fix |
|---|---|---|
| Its profile object is read millions of times per second | Every view of every post by the account reads it | **Shard cloning** (several followers in a tier serve the shard) and a **client-side cache**: the follower reports the item's access rate; above a threshold the client caches it and sends its version on later reads, so the follower can reply "unchanged" without the data |
| Its FOLLOWED_BY list is gigabytes | 10⁸ edges | Cache only the newest prefix; cap each query (6,000); page with cursors; no product surface needs the full list online |
| "Does viewer V follow it?" on every view | Checking V in a 10⁸ list misses the cached prefix and hits the database | **Query from the small side**: `assoc_get(V, FOLLOWS, {celeb})` on V's short list, which is equivalent because the inverse exists; use `assoc_count` to choose the direction |
| Its follower count is updated on every follow | One count row, thousands of increments per second after a viral moment | Serialize through the leader and batch increments, or split the count into N rows on the same shard (a [sharded counter](distributed-counter.md#73-sharded-counters)) so each increment still commits with its edge; show an approximate number ("12.3M") |
| Its posts are fanned out to 10⁸ feeds | A feed problem, not a graph problem | Pull model for celebrity posts; see [news feed](news-feed.md#71-fan-out-on-write-vs-on-read-vs-hybrid) |

The direction trick and the client-side cache both come from the TAO paper's sections on hot spots
and high-degree objects. The paper also describes a time-bound trick for existence checks between two
high-degree nodes: an edge to an object cannot be older than the object, so the search can be limited
to edges newer than the object's creation time. If the cached prefix of the list reaches back past that
time, the follower can answer from its cache, including "no such edge", without going to the database.

**Insert hot spot.** All new FOLLOWED_BY edges for the account land on one shard and at the right end
of one index range. A database shard handles thousands of such inserts per second; beyond that, queue
the follow and apply it in batches (the user's own FOLLOWS edge, on the user's shard, is written
synchronously so the user sees it at once).

See also [hot partitions and the celebrity problem](../building-blocks/partitioning.md#hot-partitions-and-the-celebrity-problem)
and [hot keys](../building-blocks/caching.md#hot-keys).

### 7.8 Graph queries: mutual friends and people you may know

**Mutual friends** of A and B is an intersection of two lists, each on its own shard and each at most
5,000 entries. Fetch both (two requests, in parallel), build a hash set of the smaller, probe with the
larger: \( O(m + n) \), at most 10,000 ids or 80 KB. Cheap. Two details:

- Lists are ordered by time, not id, so merge-intersection needs a sort first; hashing is simpler.
- The result must be **filtered for the viewer**: a mutual friend who hides their friend list from the
  viewer must not appear. Filter before counting, or the count leaks what the list hides.

**"Followers you know"** for viewer V and celebrity X would intersect V's followees (hundreds) with X's
followers (10⁸). Never fetch the big side. For each of V's friends \( f \), ask whether \( f \) follows
X: one batched `assoc_get` per shard over V's friends, each answered from a short FOLLOWS list.

**Friends-of-friends.** With ~48,000 friends-of-friends per user, the live computation is 130 list
fetches across ~130 shards, a merge of tens of thousands of ids, and then features for each candidate
(mutual count, shared school or workplace, contact-book matches, recency). Facebook's Unicorn index
serves friends-of-friends online by running the inner query, then an outer query over its results,
and found that "friends-of-friends-of-friends adds virtually no benefit"; it also had to truncate inner
result sets, because latency passed 100 ms at around 5,000 inner terms
([Curtiss et al., 2013](https://www.vldb.org/pvldb/vol6/p1150-curtiss.pdf)). Supernodes make it worse:
Twitter's Who to Follow paper notes that two-hop neighborhoods are "surprisingly large due to the
presence of supernodes"
([Gupta et al., WWW 2013](https://archives.iw3c2.org/www2013/proceedings/p505.pdf)).

**PYMK architecture: offline candidates, online ranking.**

```mermaid
flowchart LR
    SNAP["Daily graph snapshot"] --> GEN["Batch candidate generation<br/>friends-of-friends, shared<br/>schools and workplaces, contacts"]
    GEN --> FEAT["Batch features<br/>mutual count, overlap, affinity"]
    FEAT --> STORE[("Candidate store<br/>~200 per user, keyed by user")]
    RT["Real-time sources<br/>new friendships, contact uploads,<br/>profile views"] --> ONL["Online PYMK service"]
    STORE --> ONL
    ONL --> FILT["Filters<br/>already friends, pending,<br/>dismissed, blocked, privacy"]
    FILT --> RANK["Ranking model<br/>fresh features"]
    RANK --> OUT["Top 20 with reasons"]
```

- **Batch** does the expensive two-hop join once a day on a snapshot, where a full scan is cheap per
  edge and supernodes can be handled by sampling.
- **Real-time sources** cover what the snapshot cannot: new users (whose graph is empty in yesterday's
  snapshot) and edges formed minutes ago ("you just friended Bob; here are Bob's close friends").
- **Online ranking** applies fresh features and filters; the filter step reads the live graph so a
  person you friended an hour ago is not recommended.

Public systems show both ends of this spectrum. Twitter's first Who to Follow service loaded the
entire follow graph (over 20 billion edges among active users by 2012) into memory on each server of a fleet running
Cassovary, at about 5 bytes per edge, refreshed from daily FlockDB snapshots, and wrote about 100
recommendations per user into a sharded MySQL store, with a separate real-time path for new users
([Gupta et al., 2013](https://archives.iw3c2.org/www2013/proceedings/p505.pdf)). LinkedIn went the
other way for its second-degree network: its LIquid graph database is an in-memory index of edges
built to answer second-degree queries at request time. By 2023 it held 270 billion edges and served
2 million queries per second, and moving PYMK onto it from the legacy system raised PYMK's throughput
from 120 to 18,000 queries per second and cut latency from over a second to under 50 ms on average
([LinkedIn Engineering, 2023](https://www.linkedin.com/blog/engineering/graph-systems/how-liquid-connects-everything-so-our-members-can-do-anything)).
LinkedIn's LIquid team rejected pre-materializing second-degree connections because it would cost
"roughly 250 times the base write rate"
([LinkedIn Engineering, 2020](https://www.linkedin.com/blog/engineering/graph-systems/liquid-the-soul-of-a-new-graph-database-part-1)).

The choice depends on how central two-hop data is to the product. For LinkedIn, the value of the
network is mostly in the second degree, which justifies an in-memory graph cluster. For a product where
two-hop data feeds a recommendation widget, offline candidates plus online ranking is far cheaper.

### 7.9 Graph database or sharded relational store?

| Concern | Sharded MySQL (or KV) plus graph-aware cache | General graph database (Neo4j, Neptune, JanusGraph) | In-memory graph index (LIquid, Cassovary) |
|---|---|---|---|
| One-hop lists, counts, existence | Excellent: one shard, one index range | Good | Excellent |
| Two-hop online | Fan-out across shards; expensive | Natural on one machine; crosses machines when partitioned | Designed for it |
| Three or more hops online | No | Possible, cost unbounded on a social graph | Limited; usually truncated |
| Scale to 10¹² edges | Proven (TAO) | Storage can scale on a distributed backend (JanusGraph on Cassandra or HBase), but social graphs do not partition cleanly, so traversals cross machines and slow down | All edges in RAM across a cluster: expensive (LIquid: 270 billion edges) |
| Operations: backups, bulk loads, migrations, replicas | Mature, well understood | Varies | Rebuilt from logs or snapshots |
| Query expressiveness | Six calls | Cypher or Gremlin | Datalog-style (LIquid) or custom algorithms |

The TAO paper argues for MySQL on exactly the operational row: beyond the API, a store must support
backups, bulk import and deletion, format migrations, replica creation, asynchronous replication and
consistency monitoring, with atomic write transactions and few latency outliers. Twitter's FlockDB, a
sharded store of adjacency lists on MySQL, listed "multi-hop queries (or graph-walking queries)" as an
explicit **non-goal**; in April 2010 it stored more than 13 billion edges with peaks of 20,000 writes
and 100,000 reads per second ([FlockDB README](https://github.com/twitter-archive/flockdb)).

**Recommendation.** Serve one-hop OLTP from a sharded store with a graph-aware cache. Serve two-hop from
a purpose-built path: an in-memory index if it is core to the product, offline candidates plus online
ranking if not. Run three-hop and deeper analytics offline. A general graph database fits when the
graph fits on one machine (or partitions naturally, as in some fraud, knowledge and dependency graphs)
and expressive traversal is the product. See the graph family in
[NoSQL databases](../building-blocks/databases-nosql.md).

### 7.10 Privacy filtering on read

The TAO paper explains why Facebook resolves privacy at read time: every item is filtered for the
current viewer, which makes it infeasible to do most aggregation and filtering when content is
created. The graph store therefore returns **raw** data, and a privacy layer in the application tier
decides what this viewer may see. Consequences for the design:

- **The graph cache is viewer-independent.** It caches objects and edges, never per-viewer results.
  That is what keeps hit rates high.
- **Over-fetch and page.** If 20 visible comments are needed and filtering drops some, fetch 30, filter,
  and fetch more if still short. Cap the loop so a heavily filtered list does not scan forever.
- **Blocks are checked both ways** and batched: `assoc_get(viewer, BLOCKS, {authors})` and
  `assoc_get(author, BLOCKS, {viewer})` for every author on the page, grouped by shard.
- **Counts can leak.** "1,234 friends" next to a list that shows 800 to this viewer tells them that
  434 people are hidden. Whether the count is raw or filtered is a product decision; make it
  deliberately, per type.
- **Fresh blocks need more than read-after-write.** A block must take effect immediately, but
  read-after-write covers only the blocker's own follower tier. The checks that matter run on the
  blocked person's requests, through another tier and possibly another region, where the new BLOCKS
  edge may not have arrived yet. Making every block check a critical read would send every page's
  checks to the primary region, so instead also write each new block to a small "recent blocks" store
  that is replicated synchronously to all regions and consulted on every render; an entry can be
  dropped once the BLOCKS edge has reached every region's replica, after which the ordinary graph read
  has it.
- **Policy lives in one place.** Rules such as "friends of friends can see this" are evaluated by an
  authorization layer over graph reads; see [authorization service](authorization-service.md) and
  Google's [Zanzibar](../papers/zanzibar.md) for a relationship-based model built for this.

### 7.11 Deletion across shards

Unfollowing is an `assoc_delete`, which removes both directions and updates both counts. Deleting an
account is a different problem: the user's objects, every edge from them, every inverse edge on
other users' shards, their comments on other people's posts, and derived data in caches, indexes and
the recommendation store. It can be millions of rows on thousands of shards.

Treat it as a durable, asynchronous workflow: mark the user deleted (reads filter them immediately),
enumerate what they own from the type registry (which atypes are owned, which cascade, which are
shared), delete in batches with retries and checkpoints, and keep a short restore window in case the
deletion was a mistake. Facebook built DELF for this: developers annotate data types with deletion
semantics, and the framework executes deletions asynchronously and reliably, with temporary
reversibility, at billions of deletions per day
([Cohn-Gordon et al., USENIX Security 2020](https://www.usenix.org/conference/usenixsecurity20/presentation/cohn-gordon)).

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks next |
|---|---|---|---|
| v1 | 10⁶ users | One MySQL: `friends(user_id, friend_id, created_at)` with both directions, look-aside memcache with whole lists as values | Lists invalidated on every change; one database |
| v2 | 10⁸ users | Shard by user id with co-location of children; memcache with leases and invalidation from the commit log; count tables | Client-side cache logic everywhere; cross-region read-after-write needs remote markers |
| v3 | 10⁹ users, multi-region | Objects-and-associations API; graph-aware write-through cache in leader and follower tiers; primary region per shard; refills for lists; critical reads | Celebrities; two-hop products; inverse-edge repair backlog |
| v4 | Mature | Shard cloning and client caches for hot objects; outbox for inverses or atomic reads; offline PYMK plus online ranking, or an in-memory two-hop engine; a deletion framework | Cost of full copies per region; privacy rules in many services |

The hard migration is v2 to v3: moving product code from direct SQL plus memcache to a typed API.
Build the API as a library over the existing tables first, migrate callers type by type, and only then
replace the cache underneath it, so the storage layout never changes during the client migration.

## 9. Failure modes and mitigations

| Failure | Symptom | Detection | Mitigation |
|---|---|---|---|
| Inverse write fails after forward write | One-directional friendship | Repair job backlog; sampled symmetry checks | Outbox-driven inverse; repair scanner; read the owner's side for decisions |
| Follower server dies | Its shards miss in that tier | Timeouts, marked down | Clients fail over to a backup tier; brief read-after-write violations |
| Leader server dies | Misses and writes for its shards | Timeouts | Followers read the database directly; writes go to another leader-tier member, which queues invalidations for the original |
| Invalidations lost | Stale entries in a tier | Sampled staleness probes | Messages queued to disk and replayed; bulk invalidation of a shard after a leader replacement |
| Replica database behind or down | Stale reads in a region | Replication lag metric | Mark it down; redirect misses to the primary region's leaders; cross-region invalidation tailer |
| Primary database failure | Writes to its shards fail | Health checks | Promote a replica; fail in-flight writes to the client, no silent retry |
| Cache hit rate drops 4 points | Database load doubles | Hit rate per tier and type | Gradual cache deploys; herd protection at leaders; headroom for miss spikes |
| Celebrity object hot | One follower saturates | Per-key access rate | Shard cloning; client-side versioned cache; throttling |
| Existence checks on huge lists | Database queries for every miss | Miss rate by atype | Query from the low-degree side; time-bounded checks |
| PYMK batch job fails | Recommendations go stale | Candidate age | Serve yesterday's candidates; real-time sources keep working |
| Account deletion stalls | Deleted users' edges still visible | Deletion backlog age | Reads filter deleted users at once; durable, checkpointed deletion jobs |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why |
|---|---|---|---|
| Data model | Typed objects and associations, six read calls | Generic KV; general graph query language | Single-shard, cacheable, predictable queries |
| Edge placement | On id1's shard, inverse written separately | Community partitioning | Social graphs do not partition cleanly; one-hop must be one shard |
| Inverse consistency | Outbox-driven inverse (TAO: best effort plus repair) | 2PC across shards | Asymmetry for a second is harmless; blocking commits are not |
| Cache | Leader and follower tiers, write-through, refills for lists | Look-aside memcache | Leaders serialize writes and coalesce misses; lists update incrementally |
| Invalidation | From the database replication stream | Issued by web servers after commit | Ordered after the data; durable and replayable |
| Cross-region | Primary region per shard, local reads | Multi-primary | Writes are 0.2%; conflict resolution is not worth it |
| Freshness | Eventual, read-after-write for the writer, critical reads | Strong consistency everywhere | Cost and latency at 5 × 10⁸ reads/s |
| Two-hop | Offline candidates plus online ranking (or in-memory engine if core) | Live fan-out traversal | 48,000 friends-of-friends per user; supernodes |
| Pagination | `(time, id2)` cursors | Offsets | Lists grow at the head while clients page |
| Privacy | Filter at read time in the app tier | Precomputed per-viewer views | Views multiply by viewers; raw data caches better |

!!! tip "Principal's lens"
    - **Restrict the API to gain control.** The six-call API looks limiting, but it lets the cache
      understand its contents, serialize writes, refill lists and keep inverses in step. Resist every
      request to add "just one" multi-hop query to the storage API; give that need its own system.
    - **Plan capacity on the miss rate.** Publish hit rate per tier as an SLI, size databases for a
      realistic miss spike, and treat cache deploys as database-risky changes.
    - **Decide which side of an edge is authoritative** for every decision that matters (privacy,
      blocks, billing), and read that side. Inverses are for navigation, not for policy.
    - **Skew is the common case at the top.** Design the celebrity paths (cloning, direction choice,
      approximate counts, pull-based fan-out) on day one; they are cheap to build early and painful
      to retrofit in an incident.
    - **Deletion is a product requirement with legal weight.** Give it a framework, a backlog SLO and
      an owner, not a script.

## 11. Interview follow-ups

??? question "Why store each edge on the source node's shard instead of hashing the edge itself?"
    Because the queries are lists, counts and existence checks anchored at one node. With all
    `(id1, atype)` edges on id1's shard, each of those is one request to one server and one index range.
    Hashing individual edges would spread a node's list over every shard and turn every list query into
    a scatter-gather.

??? question "Alice accepts Bob's friend request. Bob refreshes in another region and does not see Alice. Why, and is it a bug?"
    The write went to the primary region and updated Alice's follower tier synchronously. Bob's region
    gets the change through asynchronous replication, usually within a second, and Bob's follower tier
    refills after the replicated transaction arrives. It is expected eventual consistency, not a bug,
    unless it persists; then look for a lost refill or a stuck replica.

??? question "How do you check whether a user follows an account with 100 million followers?"
    Ask the question from the small side. Check for `(user, FOLLOWS, account)` on the user's short,
    likely cached list instead of looking for the user inside the account's huge FOLLOWED_BY list, most
    of which is not cached. Use `assoc_count` to decide the direction when both sides might be large.

??? question "Why does the leader send refills for association lists but invalidations for objects?"
    Followers cache only a contiguous, newest-first prefix of each list. Invalidating the list on each
    new edge would discard thousands of cached edges to add one, and the next reader would reload the
    whole prefix. A refill tells the follower to update the list it already has. Objects are small and
    reloaded whole, so invalidation is simpler and safe.

??? question "Why not precompute friends-of-friends for every user?"
    Each user has tens of thousands of friends-of-friends (about 48,000 for ~130 friends in Facebook's
    Unicorn paper), so storing them takes over 100 TB, and every new friendship must update the lists
    of both people and of all their friends: hundreds of writes for one edge (LinkedIn put the cost
    of maintaining second-degree sets at roughly 250 times the base write rate). Compute candidates offline on a snapshot, add real-time sources for new
    edges, and rank online.

??? question "When would you pick a graph database instead?"
    When the graph fits on one machine or partitions naturally, when multi-hop traversal is the product
    (fraud rings, dependency analysis, knowledge graphs), and when the query rate is moderate. For a
    global social graph with 10¹² edges, no clean partition and hundreds of millions of reads per second of mostly one-hop
    queries, a sharded store with a graph-aware cache is the proven choice.

??? question "A user blocks someone. How do you make sure it takes effect everywhere immediately?"
    The block is written like any edge and the blocker sees it at once through read-after-write, but
    that guarantee covers only the blocker's follower tier. Enforcement checks both directions on
    every render, batched per shard, and those checks run on the blocked person's requests, through a
    tier or region that may not have the new edge yet. So the block is also written to a small "recent
    blocks" store, replicated synchronously to every region and consulted on every render, whose
    entries are dropped once the edge has reached every region's replica. Critical reads to the primary
    region work too, but only for a few checks; doing it for every check on every page is too slow.

??? question "How would you delete an account with 10 million edges?"
    Mark the account deleted so every read filters it immediately, then run a durable, checkpointed
    asynchronous job driven by type annotations: which objects the user owns, which edges cascade, which
    inverse edges on other shards to remove, which counts to decrement. Batch per shard, retry
    idempotently, keep a short restore window, and track the backlog against an SLO.

## References

- Bronson et al., [TAO: Facebook's Distributed Data Store for the Social Graph](https://www.usenix.org/conference/atc13/technical-sessions/presentation/bronson),
  USENIX ATC 2013 ([PDF](https://www.usenix.org/system/files/conference/atc13/atc13-bronson.pdf)).
- Nishtala et al., [Scaling Memcache at Facebook](https://www.usenix.org/conference/nsdi13/technical-sessions/presentation/nishtala), NSDI 2013.
- Curtiss et al., [Unicorn: A System for Searching the Social Graph](https://www.vldb.org/pvldb/vol6/p1150-curtiss.pdf), VLDB 2013 —
  friends-of-friends sizes and the apply operator.
- Cheng et al., [RAMP-TAO: Layering Atomic Transactions on Facebook's Online TAO Data Store](https://www.vldb.org/pvldb/vol14/p3014-cheng.pdf),
  VLDB 2021, and the [Meta Engineering summary](https://engineering.fb.com/2021/08/18/core-infra/ramp-tao/).
- Shi et al., [FlightTracker: Consistency across Read-Optimized Online Stores at Facebook](https://www.usenix.org/conference/osdi20/presentation/shi), OSDI 2020.
- Cohn-Gordon et al., [DELF: Safeguarding deletion correctness in Online Social Networks](https://www.usenix.org/conference/usenixsecurity20/presentation/cohn-gordon),
  USENIX Security 2020.
- Ugander, Karrer, Backstrom and Marlow, [The Anatomy of the Facebook Social Graph](https://arxiv.org/abs/1111.4503), 2011.
- Backstrom, Boldi, Rosa, Ugander and Vigna, [Four Degrees of Separation](https://arxiv.org/abs/1111.4570), 2011.
- Gupta et al., [WTF: The Who to Follow Service at Twitter](https://archives.iw3c2.org/www2013/proceedings/p505.pdf), WWW 2013.
- Twitter, [FlockDB](https://github.com/twitter-archive/flockdb) (archived repository and README).
- LinkedIn Engineering, [LIquid: The soul of a new graph database, Part 1](https://www.linkedin.com/blog/engineering/graph-systems/liquid-the-soul-of-a-new-graph-database-part-1) (2020)
  and [How LIquid connects everything so our members can do anything](https://www.linkedin.com/blog/engineering/graph-systems/how-liquid-connects-everything-so-our-members-can-do-anything) (2023).
- Related on this site: [Memcache and TAO at Facebook](../papers/tao-memcache.md), [Caching](../building-blocks/caching.md),
  [Partitioning](../building-blocks/partitioning.md), [Replication](../building-blocks/replication.md),
  [News feed](news-feed.md), [Distributed counter](distributed-counter.md),
  [Recommendation system](recommendation-system.md), [Authorization service](authorization-service.md),
  [Zanzibar](../papers/zanzibar.md), [LinkedIn](../real-world/linkedin.md).
