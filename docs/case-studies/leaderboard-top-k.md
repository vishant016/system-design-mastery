# Design a Leaderboard and Top-K System

!!! abstract "The problem in one minute"
    This page covers two problems that interviewers often treat as one, and the difference between
    them is the lesson.

    **(a) A real-time game leaderboard.** Each player has one score. You need fast updates, "what is my
    rank?", "show the top 100" and "show the players around me". The data is keyed by player and every
    player lives in exactly one place. A Redis sorted set handles this elegantly, and even sharded
    boards can return an **exact** global top-K.

    **(b) Top-K heavy hitters over a stream**, such as trending hashtags or the most viewed videos in the
    last hour. Here you are counting events, the key space is huge and keeps changing, and a single item's
    count is spread across many machines. Exact answers need a shuffle by key or a batch job. Fast answers
    use **approximate** structures (Count-Min Sketch plus a heap, Space-Saving), whose error you must
    size and explain.

## 1. Clarify the problem

| Question you ask | Assumed answer |
|---|---|
| **(a)** How many players on one leaderboard? | 50M players in a global season leaderboard. Thousands of smaller boards (per region, per event, per friend group). |
| **(a)** Score semantics: best score, or cumulative points? | Cumulative season points. Some event boards keep the best single-match score. |
| **(a)** How fresh must rank be after a match? | Visible within ~1 s. |
| **(a)** Exact rank for everyone? | Exact for the top 10K. "Top 12%" is acceptable for the long tail. |
| **(a)** Ties? | The player who reached the score first ranks higher. |
| **(a)** Resets? | Weekly event boards and monthly seasons. Final standings feed rewards, so they must be durable and auditable. |
| **(b)** What are we ranking? | Most viewed videos (and, as a variant, trending hashtags). |
| **(b)** Windows? | Last 1 minute, last 1 hour, last 24 hours. Global and per country. |
| **(b)** Exact or approximate? | Approximate is fine for the real-time UI. Daily numbers used for payouts or reports must be exact. |
| **(b)** Freshness? | Top-K lists updated every ~10–30 s. |

## 2. Requirements

**Functional**

- (a) Submit a score update. Get top N. Get a player's rank and score. Get the players ranked around a
  player. Get a friends-only leaderboard. Roll leaderboards over by period and archive the final standings.
- (b) Ingest view and hashtag events. Return the top K (K ≤ 1,000) items per window and dimension
  (global, country). Mark "trending" items (rising fast), which differs from "most popular".

**Non-functional**

- (a) p99 update and rank query < 50 ms. 99.95% availability during events. Leaderboard state can
  be rebuilt from durable score events. Server-authoritative scores (anti-cheat).
- (b) Handle 10⁵ events/s average and spikes 3–5x higher. Bounded memory. Top-K read latency < 50 ms
  (served from cache). Documented error bounds.

**Out of scope:** matchmaking, the anti-cheat models themselves, and the video recommendation system
that consumes the trending list.

## 3. Back-of-the-envelope estimates

### (a) Game leaderboard

- Score updates: 50M daily active players × 10 matches/day = \(5 \times 10^8\)/day ≈
  \(5 \times 10^8 / 10^5\) = **5K updates/s** average, ~15K/s at peak, more during live events.
- Reads (my rank after a match, top-100 page views): about 2x writes, so ~10K/s average and ~30K/s peak.
- Memory for one 50M-member sorted set: Redis stores each member in a skip list plus a hash table.
  Budget roughly 100 bytes per member including a 16-byte member id (measure with `MEMORY USAGE` on
  real data):

$$
5 \times 10^7 \times 100\ \text{B} = 5\ \text{GB}
$$

- CPU: `ZADD` and `ZREVRANK` are O(log N), and \(\log_2(5 \times 10^7) \approx 26\), so a few
  dozen comparisons and a few microseconds each. One Redis primary handles on the order of 100K such operations per second.

**Conclusion:** a single global board for 50M players fits on **one** Redis primary with replicas.
Don't shard it on day one. You shard because there are many boards (natural sharding by board id), or
because one board outgrows a node, which happens at roughly 500M+ members or 100K+ writes/s.

### (b) Top-K heavy hitters

- 10B view events/day → \(10^{10} / 10^5 = 10^5\) events/s average and ~\(3 \times 10^5\)/s peak.
- Distinct videos viewed per hour: assume 100M. An exact hash map of `video_id → count` at ~50 B per
  entry is ~5 GB per hourly window per dimension. That is feasible when spread over a cluster, but it
  multiplies quickly with sliding windows × countries × time granularities.
- A Count-Min Sketch with error ε = \(10^{-5}\) of the stream length and failure probability
  δ = \(10^{-3}\) needs \(w = \lceil e/\varepsilon \rceil \approx 271{,}829\) columns and
  \(d = \lceil \ln(1/\delta) \rceil = 7\) rows of 4-byte counters:

$$
271{,}829 \times 7 \times 4\ \text{B} \approx 7.6\ \text{MB per window}
$$

- Error in absolute terms over one hour: \(N = 10^5 \times 3{,}600 = 3.6 \times 10^8\) events, so the
  overestimate is at most \(\varepsilon N = 3{,}600\) views with probability 0.999. If the 100th most viewed
  video in an hour has ~100K views, a 3.6K overcount cannot meaningfully reorder the list. **Always tie
  ε back to the count of the K-th item.** That is how you show the error is acceptable.

## 4. API design

```http
# (a) Leaderboard
POST /v1/leaderboards/{board_id}/scores
{"player_id": "p_8812", "delta": 35, "match_id": "m_77120"}      # match_id = idempotency key
-> 200 {"score": 4120, "rank": 18233}

GET /v1/leaderboards/{board_id}/top?limit=100
GET /v1/leaderboards/{board_id}/players/{player_id}             -> {"score": 4120, "rank": 18233, "percentile": 99.96}
GET /v1/leaderboards/{board_id}/players/{player_id}/around?radius=5
GET /v1/leaderboards/{board_id}/friends/{player_id}

# (b) Top-K
GET /v1/topk/videos?window=1h&country=IN&k=100
-> 200 {"window_end": "2026-12-26T10:05:00Z", "approximate": true,
        "items": [{"id": "v_19ab", "count_estimate": 912345}, ...]}
```

Score updates come from the **game server**, never from the client, and carry the `match_id` so that
a retried request doesn't add points twice. The top-K API returns `approximate` and `window_end`, so
consumers know what they are getting. Being honest in the API prevents misuse later (someone paying
creators from a sketch).

## 5. Data model

**(a) Leaderboard**

| Data | Key | Store | Why |
|---|---|---|---|
| Score events | `match_id` | Kafka topic `score-events` keyed by `player_id`, plus a durable table | Source of truth. Replayable. Audit trail for rewards and disputes. |
| Player season score | `(season, player_id)` | Wide-column or relational table | Durable materialized score. Survives cache loss. |
| Live ranking | `lb:{board_id}:{period}` sorted set, member = `player_id`, score = composite | Redis (primary + replica) | O(log N) rank and range queries |
| Final standings | `(board_id, period, rank)` | Relational / object storage snapshot | Rewards are computed from an immutable snapshot |
| Score histogram | `(board_id, bucket)` counts | Redis hash or small table | Percentile for the long tail |

**(b) Top-K**

| Data | Key | Store |
|---|---|---|
| Raw events | partitioned by `video_id` | Kafka (see [Kafka](../papers/kafka.md)), then archived to object storage |
| Per-window sketches | `(window_start, dimension)` | Operator state in the stream processor, checkpointed |
| Published top-K lists | `topk:{entity}:{window}:{dimension}` | Redis / KV store, read through a cache or CDN |
| Exact daily counts | `(date, video_id)` | Data warehouse, produced by a batch job |

## 6. High-level design

```mermaid
flowchart LR
    subgraph LB["(a) Game leaderboard"]
        GS["Game servers<br/>authoritative scores"] -->|"score event"| SAPI["Leaderboard API"]
        SAPI -->|"append"| SK[["Kafka score-events"]]
        SAPI -->|"ZINCRBY"| RZ[("Redis sorted sets<br/>per board and period")]
        SK --> SW["Score writer"]
        SW --> SDB[("Durable scores<br/>and snapshots")]
        Players["Players"] -->|"top, rank, around"| SAPI
    end
    subgraph TK["(b) Top-K heavy hitters"]
        Ev["View and hashtag events"] --> EK[["Kafka keyed by item"]]
        EK --> Pre["Stage 1<br/>local pre-aggregation"]
        Pre --> Agg["Stage 2<br/>per-key windows, sketch + heap"]
        Agg -->|"every 10-30 s"| TopStore[("Top-K lists<br/>Redis or KV")]
        EK --> Lake[("Object storage")]
        Lake --> Batch["Daily exact batch job"]
        Batch --> TopStore
        Readers["Apps and dashboards"] -->|"read"| TopStore
    end
```

### (a) Write and read path

1. The game server finishes a match and calls `POST /scores` with `match_id`.
2. The API appends the event to Kafka first (a duplicate append is harmless, because the score writer
   is idempotent on `match_id`). It then runs **one Lua script** that does `SET dedupe:{match_id} NX`
   with a TTL and, only if the key was new, applies `ZINCRBY` (cumulative), `ZADD ... GT` (best score,
   Redis 6.2+) or the composite-score update from section 7.1. Because the dedupe check and the
   mutation are a single atomic script, a retry after a crash at any step neither loses nor
   double-counts points. (Setting the dedupe key in a separate command *before* the mutation would
   lose the points if the API crashed in between, since the retry would be treated as a duplicate.) On a
   Redis Cluster a script may only touch keys in one hash slot, so put the board in a hash tag:
   `dedupe:{season12}:m_77120` and `lb:{season12}`.
3. It returns the new score and `ZREVRANK`, so the player sees their rank immediately.
4. A consumer writes durable season scores asynchronously. If Redis is lost, rebuild the sorted set
   from the durable table, or replay Kafka.

The core read operations and their complexity (from the Redis sorted set documentation):

| Need | Command | Complexity |
|---|---|---|
| Update score | `ZINCRBY lb k player` or `ZADD lb GT score player` | O(log N) |
| Rank of a player | `ZREVRANK lb player` | O(log N) |
| Top 100 | `ZRANGE lb 0 99 REV WITHSCORES` (`ZREVRANGE` is deprecated since Redis 6.2) | O(log N + M) |
| Around me | `ZREVRANK`, then `ZRANGE lb r-5 r+5 REV` | O(log N + M) |
| Shared rank for ties (1, 2, 2, 4) | `ZCOUNT lb (score +inf` then add 1 | O(log N) |
| Friends board | `ZMSCORE lb f1 f2 ... f200`, sort in the app | O(F) |

```mermaid
sequenceDiagram
    participant G as Game server
    participant A as Leaderboard API
    participant R as Redis primary
    participant K as Kafka score-events
    participant W as Score writer
    participant D as Durable store
    G->>A: POST score delta 35, match m_77120
    A->>K: append score event (acks=all, idempotent on match_id)
    A->>R: Lua script - SET dedupe:m_77120 NX EX 86400, apply score only if new
    alt first time seen
        R-->>A: applied, score 4120
    else duplicate retry
        R-->>A: already applied, no change
    end
    A->>R: ZREVRANK lb:season12 p_8812
    R-->>A: rank 18233
    A-->>G: score 4120, rank 18233
    K->>W: consume event
    W->>D: upsert season score (idempotent on match_id)
```

!!! note "Order of operations"
    Appending to Kafka *before* mutating Redis means that a crash between the two leaves the durable
    log ahead of the cache, which a replay or reconciliation fixes. The reverse order can show a
    player points that were never recorded, and that becomes a dispute when rewards are paid.

### (b) Stream path

Events land in Kafka keyed by `video_id`. Stage 1 (pre-aggregation) collapses events per item over
about one second. Stage 2 owns a disjoint set of keys and maintains windowed counts or sketches plus a
top-K heap. Every 10–30 s it publishes its partial top-K, and a tiny merger combines the partials into
the global list. A nightly batch job recomputes exact counts from the archived events and overwrites
the daily lists. The streaming and batch combination is covered in
[Data Pipelines](../patterns/data-pipelines.md).

## 7. Deep dives

### 7.1 Ties, score encoding and resets

**Ties.** Redis orders equal scores lexicographically by member, which is arbitrary from a player's
point of view. To make "first to reach the score ranks higher", encode a tie-breaker into the score.
Redis scores are IEEE 754 doubles, which represent integers exactly up to \(2^{53}\). Split the bits:

$$
\text{composite} = \text{points} \times 2^{22} + (2^{22} - 1 - t)
$$

where \(t\) is seconds since the season started. With \(t < 2^{22}\) s (about 48 days) and
points \(< 2^{31}\), the composite stays below \(2^{53}\) and is exact. Earlier achievers get a larger
remainder and rank higher. The application decodes points with an integer division. With cumulative
scoring you cannot simply `ZINCRBY` the composite, because the time remainder must be *replaced*, not
added. Use a small Lua script that reads, recomputes and writes atomically, or keep points in a hash
and store only the composite in the sorted set.

**Periodic resets.** Never "reset" a 50M-member key in place. Write to a new key per period
(`lb:weekly:2026-W52`) from the first second of the period, so the switch is a name change with no
migration. When the period closes:

1. Stop accepting late writes for the old period after a short grace window.
2. Snapshot final standings to durable storage (`ZRANGE ... REV` in pages, or rebuild from the durable
   score table, which is the auditable path) and compute rewards from that snapshot.
3. Expire the old key, or delete it with `UNLINK`, which frees memory in a background thread. A
   synchronous `DEL` of a 5 GB key would block the event loop. (Redis still deletes synchronously by
   default; Valkey 8.0 and later default `lazyfree-lazy-user-del` to `yes`, so `DEL` behaves like
   `UNLINK`. Write `UNLINK` and you don't have to know which one you run on.)

### 7.2 Sharding one huge leaderboard: hash vs score range

When one board outgrows a node, you have two choices with opposite trade-offs.

=== "Hash by player"
    `shard = hash(player_id) mod S`. Writes spread evenly, and each player lives on exactly one shard.

    - **Top K:** ask every shard for its local top K and merge. This is **exact**, because the global
      top K is a subset of the union of the local top-K lists (each player's full score is on one
      shard). Cost: S calls of O(log N + K).
    - **Rank of a player:** \(\text{rank} = \sum_{s} \text{ZCOUNT}_s(\text{score}, +\infty)\), so a
      scatter-gather over all S shards for every rank query. That is fine for S = 16 with parallel
      calls, but it hurts at S = 256 and high QPS.

=== "Range by score"
    Shard *i* holds scores in \([b_i, b_{i+1})\). A shard map tracks each shard's member count.

    - **Rank of a player:** count of all higher shards (cached) + the local `ZREVRANK`. One call.
    - **Top K:** usually served by the top shard alone.
    - **Costs:** a score change can move a player between shards (a non-atomic two-shard move). The
      score distribution shifts during a season (everyone starts at 0), so boundaries need
      rebalancing. The bottom shard is hot at season start and the top shard is read-hot all the time.

**Decision:** hash sharding for writes and exact top-K, plus a **score histogram** for rank. Keep a
counter per score bucket (for example 10K buckets) and update it on every score change. A player's
approximate rank is the sum of the counts of the buckets above them plus an interpolated position
within their bucket: one O(buckets) read, no fan-out. Show exact ranks only for the top ~10K (merged
from the shards' top lists), and show "top 12%" below that. This is also better product design,
because rank 18,233,104 and rank 18,233,105 are meaningless to a player.

| Approach | Update cost | Exact top K | Rank query | Hot spots | Rebalancing |
|---|---|---|---|---|---|
| Single sorted set | O(log N) | yes | O(log N) | one node | none |
| Hash-sharded | O(log N) on one shard | yes (merge S lists) | fan-out to S shards | none | adding shards means rehashing (see [consistent hashing](../building-blocks/partitioning.md)) |
| Score-range sharded | O(log N), sometimes a 2-shard move | yes (top shard) | one shard + cached counts | top and bottom shards | continuous, as scores drift |
| Hash-sharded + histogram | O(log N) + O(1) | yes for top K | approximate, O(buckets) | none | rare |

### 7.3 Counting heavy hitters: exact vs approximate

For problem (b) the trap is to say "just use a sorted set of video ids". The **key space is the
problem**: 100M distinct videos per hour times windows times countries. Three families of solutions:

=== "Exact: shuffle by key"
    Partition events by `video_id` (the Kafka key) so each item is counted entirely on one
    partition. Each partition keeps an exact hash map per window and a local top-K heap. Merging the
    local top-K lists is then **exact**, for the same reason as the hash-sharded leaderboard: partitions
    hold disjoint keys. This is the MapReduce word-count pattern done continuously (see
    [GFS & MapReduce](../papers/gfs-mapreduce.md)). The cost is memory proportional to distinct keys,
    and hot keys concentrate on one partition.

=== "Approximate: Count-Min Sketch + heap"
    A CMS is a \(d \times w\) array of counters with *d* hash functions. To add an item, increment
    one counter per row. To estimate, take the minimum across rows. It never undercounts, and it
    overcounts by at most \(\varepsilon N\) with probability \(1 - \delta\), where
    \(w = \lceil e/\varepsilon \rceil\) and \(d = \lceil \ln 1/\delta \rceil\). A CMS cannot list
    its keys, so pair it with a min-heap (plus a hash map) of the current top K: on each event,
    update the CMS, read the estimate, and if it beats the heap minimum, insert or update the item.
    Memory is fixed (megabytes) whatever the key count. See
    [Probabilistic Data Structures](../building-blocks/probabilistic.md).

=== "Approximate: Space-Saving / HeavyKeeper"
    Space-Saving keeps *m* (item, count, error) slots. A new item that finds the table full replaces
    the minimum-count item and inherits its count + 1, recording the inherited amount as error. It
    guarantees that every item with true frequency above \(N/m\) is in the table, and it often
    identifies the top K exactly on skewed data. Redis's `TOPK` commands implement HeavyKeeper, a
    related "count with exponential decay" design that pairs a sketch with a min-heap of K items.
    They ship in Redis Open Source since version 8 (a separate module before that). Check that your
    managed or Redis-compatible service has them before you design around them.

```python
# Count-Min Sketch + top-K heap, one window, one partition (illustrative)
class TopK:
    def __init__(self, k, width, depth):
        self.k, self.w, self.d = k, width, depth
        self.rows = [[0] * width for _ in range(depth)]
        self.heap = {}                                    # item -> estimate (size <= k)

    def add(self, item, n=1):
        est = float("inf")
        for i in range(self.d):
            j = hash((i, item)) % self.w                  # d independent hash functions
            self.rows[i][j] += n
            est = min(est, self.rows[i][j])
        if item in self.heap or len(self.heap) < self.k:
            self.heap[item] = est
        else:
            victim = min(self.heap, key=self.heap.get)    # use a real heap in production
            if est > self.heap[victim]:
                del self.heap[victim]
                self.heap[item] = est
```

### 7.4 Why merging partial top-K lists is approximate, and how to fix it

When the *same item* can be counted on several partitions (events partitioned randomly or by user,
not by item), each partition only sees part of the item's count. Merging local top-K lists can then be
badly wrong:

| Item | Partition 1 | Partition 2 | Partition 3 | Global |
|---|---|---|---|---|
| A | 40 (rank 11) | 40 (rank 11) | 40 (rank 11) | **120 (rank 1)** |
| B | 100 (rank 1) | 0 | 0 | 100 |

With K = 10, item A is missing from every local list, so the merged answer never contains the true
global #1. Fixes, in order of preference:

1. **Make keys disjoint.** Partition by item key, and the merge becomes exact. This is the default.
2. **Two-stage aggregation for hot keys.** A viral video can be 5% of all traffic, which is too much for
   one partition. Stage 1 runs on randomly partitioned data and pre-aggregates for ~1 s, emitting
   `(item, partial_count)`. Stage 2 is keyed by item and sums the partials. The hot key's stage-2
   traffic drops from events/s to (stage-1 instances)/s.
3. **Merge sketches, not lists.** Count-Min Sketches with identical dimensions and hash seeds merge
   exactly by adding the arrays element-wise. The merged sketch estimates every item's global count
   with the usual \(\varepsilon N\) bound. You still need candidates, which are the union of the
   partitions' heaps, so ask each partition for its top \(K' \gg K\) (for example 10K for a top 100).
4. **Threshold algorithms.** Distributed top-K algorithms such as TPUT fetch local lists in rounds
   with a threshold that guarantees exactness. They are worth naming if the interviewer pushes.

### 7.5 Time windows and "trending"

- **Tumbling minute sketches.** Keep one CMS + heap per minute. "Last hour" = element-wise sum of
  the last 60 minute sketches (a ring buffer). Because the CMS is linear, you can also maintain a running
  hour sketch by adding the new minute and subtracting the expired one. Candidates for the hour are the
  union of the minute heaps, but an item that is steadily #150 every minute can be #50 for the hour.
  Keep minute candidate lists longer than K for that reason.
- **Memory:** 60 minute sketches × 7.6 MB ≈ 460 MB per dimension. That is too much for 200 countries,
  so use smaller sketches for small countries, where N and therefore \(\varepsilon N\) are smaller anyway.
- **24 hours:** use hourly sketches (24 × 7.6 MB) and correct them nightly with the exact batch result.
- **Trending ≠ top.** The all-time-popular music video is in the top 100 every hour. Trending means
  *growth relative to a baseline*, for example
  \(\text{score} = \frac{c_{\text{now}} + \alpha}{c_{\text{baseline}} + \beta}\) using the same hour
  last week as the baseline, with smoothing constants to stop tiny items from producing huge ratios.
  Another option is exponentially decayed counters. Then filter spam and coordinated manipulation
  before publishing. This is a product decision as much as a data structure decision.

## 8. Scaling and evolution

| Stage | (a) Leaderboard | (b) Top-K |
|---|---|---|
| **v1** (1M players, 1K events/s) | One Redis with AOF + replica. Score table in Postgres. | A SQL `GROUP BY ... ORDER BY count DESC LIMIT 100` every minute on an events table, or one process with exact counters. |
| **v2** (50M players, 100K events/s) | Redis per board family, boards distributed by board id. Kafka score log. Snapshots for rewards. | Kafka keyed by item → stream processor (Flink, Kafka Streams) with exact per-key counts, merged top-K, cached results. Nightly batch for exact daily numbers. |
| **v3** (500M players, 1M+ events/s) | Hash-sharded mega-boards + score histograms. Regional boards merged into a global board every few seconds. | Two-stage aggregation for hot keys, CMS + heap or Space-Saving for minute windows, sketch merging, per-country sketches sized by traffic. |

**What breaks first:** for (a), memory and the single-thread CPU of one Redis key during a launch
event. For (b), the hot key (a viral item saturating one partition) and window state size for
sliding windows.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Redis primary fails | Writes fail for seconds. Asynchronous replication may lose the last updates. | Sentinel or cluster failover events | Automatic failover. Reconcile from the Kafka score log since the last checkpoint. |
| Redis data lost entirely | Leaderboard empty | Member count drops to zero | Rebuild from the durable score table (50M rows in minutes with pipelined `ZADD`). Serve a stale snapshot meanwhile. |
| Duplicate score submissions | Inflated scores | Dedupe-hit metric | `match_id` idempotency key in Redis and in the durable store |
| Cheating / forged scores | Unfair rankings, reward fraud | Anomaly detection on score velocity | Server-authoritative scores, signed match results, shadow removal with `ZREM`, rewards computed from audited snapshots |
| Big key blocks Redis | Latency spike for every board on that node | Slow log, event loop latency | `UNLINK`, paginated reads, never `ZRANGE 0 -1` on big keys |
| Hot item in the stream | One partition lags, top-K goes stale | Per-partition consumer lag | Two-stage aggregation, key salting |
| Stream processor restart | Gap or double count in windows | Checkpoint age | Checkpointed state, replay from Kafka offsets (see [Ad Click Aggregation](ad-click-aggregation.md) for exactly-once) |
| Sketch undersized | Wrong items in the top K | Compare with nightly exact results (precision@K) | Size ε from the K-th item's count. Alert when precision@K drops below 0.95. |
| Clock skew across producers | Events land in the wrong window | Event time vs processing time lag | Event-time windows with watermarks |

## 10. Trade-offs and alternatives

| Decision | Choice | Alternative | When to switch |
|---|---|---|---|
| Live ranking store | Redis sorted sets | A relational table with an index on score (`ORDER BY score DESC LIMIT 100` is fast, but `COUNT(*) WHERE score > x` for rank is O(N)) | Small boards, or when you need SQL joins |
| Rank for the long tail | Histogram percentile | Exact rank via fan-out | Competitive ladders where exact rank is the product |
| Leaderboard durability | Kafka log + durable table, Redis as a view | Redis AOF `everysec` as the only copy | Never for anything tied to rewards |
| Heavy hitters | Key-partitioned exact counts | CMS + heap / Space-Saving | When distinct keys × windows × dimensions exceed memory budget |
| Real-time vs accuracy | Stream approximate + batch exact | Stream only with exact state (kappa) | When exactly-once streaming state is affordable and trusted |

See the [Trade-off Cheat Sheet](../interview/tradeoffs-cheatsheet.md) for the general shape of
"approximate fast path, exact slow path".

!!! tip "Principal's lens"
    - **Ask what the number is used for.** A rank shown in a game UI tolerates approximation. A rank
      that pays prize money needs an audited snapshot from a durable log. Design the money path first
      and treat Redis as a cache of it.
    - **"Exact" depends on partitioning, not on the data structure.** Merged top-K lists are exact when
      keys are disjoint across partitions and wrong when they are not. Spotting which case you are in
      is the most common senior-level signal in this question.
    - **Size sketches from the product requirement.** "ε = 1e-5" means nothing to a product manager.
      "The 100th item has ~100K views, so our worst-case overcount of 3.6K can't change its rank
      meaningfully" is a defensible engineering decision. Then *measure* precision@K against the batch
      job every night.
    - **Most popular is boring. Trending is the product.** Velocity against a baseline, spam
      resistance, and per-region freshness matter more to users than a perfect count.
    - **Cost.** A 5 GB sorted set on a replicated pair costs little. Sliding windows × 200 countries ×
      exact maps is where the cloud bill grows. Sketches turn gigabytes into megabytes and should be
      the default above a key-cardinality threshold.

## 11. Interview follow-ups

??? question "Why does a Redis sorted set give O(log N) rank queries?"
    It combines a hash table (member → score, for O(1) score lookups) with a skip list ordered by
    (score, member). Skip list nodes store span widths, so walking down the levels accumulates the
    number of elements skipped. That gives rank in O(log N) without scanning, and range reads from a
    rank cost O(log N + M).

??? question "How do you show a friends-only leaderboard for a player with 300 friends?"
    Don't maintain a sorted set per friend group, because one score change would fan out to every
    friend's set. Read the friend list, fetch all their scores in one `ZMSCORE` (or a pipelined batch)
    from the global board, and sort 300 numbers in the application. That costs O(F log F) per view and
    needs no extra writes. Cache the result for a few seconds.

??? question "Your global board grows to 1B players. What changes?"
    Memory (~100 GB) and write rate exceed a single node. Hash-shard by player across ~16–32 Redis
    primaries. Top K is an exact merge of per-shard top K. Rank switches to a histogram estimate
    beyond the top ~10K, or to a scatter-gather `ZCOUNT` if exact rank is a hard product requirement.
    Optionally run regional boards and merge them into a global one every few seconds.

??? question "Merging each partition's top 10 to get the global top 10: correct or not?"
    Correct only if partitions hold disjoint keys, meaning events are partitioned by the item being
    counted. If an item's events are spread across partitions, an item can be #11 everywhere and #1
    globally, so the merge misses it. Fix by repartitioning by key (with two-stage aggregation for hot
    keys), merging mergeable sketches, or asking each partition for a much longer list.

??? question "What are the Count-Min Sketch's error guarantees and how do you pick its size?"
    It never underestimates. With width \(w = \lceil e/\varepsilon \rceil\) and depth
    \(d = \lceil \ln 1/\delta \rceil\), the estimate exceeds the true count by at most
    \(\varepsilon N\) with probability at least \(1 - \delta\), where *N* is the total count in the
    sketch. Choose ε so that \(\varepsilon N\) is small relative to the K-th largest count, then verify
    precision@K against an exact batch job.

??? question "How would you compute the exact top 100 videos for yesterday for creator payouts?"
    Not from the stream. Run a batch job over the archived raw events: map to `(video_id, 1)`, reduce
    by key, then take the top K per reducer and merge (exact, because keys are disjoint after the
    shuffle). Deduplicate and filter invalid views first. The streaming numbers are for the live UI.
    The batch numbers are the record. This is the lambda split discussed in
    [Data Pipelines](../patterns/data-pipelines.md).

??? question "How do you handle a player whose score must be removed for cheating after rewards were computed?"
    Remove them from the live board with `ZREM`, record a correction event in the durable log, and
    recompute the affected period's snapshot as a new version. Whether rewards are clawed back or
    others are bumped up is a policy decision. The system must make it possible by keeping immutable,
    versioned snapshots rather than overwriting history.

## References

- [Redis sorted sets](https://redis.io/docs/latest/develop/data-types/sorted-sets/): skip list + hash table, tie ordering, complexity, and the leaderboard use case.
- [Redis Top-K (HeavyKeeper)](https://redis.io/docs/latest/develop/data-types/probabilistic/top-k/): a sketch plus min-heap top-K structure, with sizing guidance.
- Cormode and Muthukrishnan, [An Improved Data Stream Summary: The Count-Min Sketch and its Applications](https://doi.org/10.1016/j.jalgor.2003.12.001), Journal of Algorithms, 2005.
- Metwally, Agrawal and El Abbadi, [Efficient Computation of Frequent and Top-k Elements in Data Streams](https://www.cs.ucsb.edu/research/tech-reports/2005-23) (Space-Saving), ICDT 2005 / UCSB technical report.
- Gong et al., [HeavyKeeper](https://www.usenix.org/conference/atc18/presentation/gong), USENIX ATC 2018.
- Related on this site: [Probabilistic Data Structures](../building-blocks/probabilistic.md), [Caching](../building-blocks/caching.md), [Partitioning](../building-blocks/partitioning.md), [Data Pipelines](../patterns/data-pipelines.md), [Search Autocomplete](typeahead.md) (top-K queries per prefix), [Bloom filter lab](../labs/bloom-filter.md).
