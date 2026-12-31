# Design a Globally Distributed Counter (Views, Likes, Hot Keys)

!!! abstract "The problem in one minute"
    Every large consumer product shows numbers next to content: views, likes, reactions, shares,
    followers. Each looks like `count = count + 1`, and at small scale that is all it is. At global
    scale the single number becomes the hardest write in the system: one row receives a million
    increments per second during a premiere, retries double-count, a crash loses buffered increments,
    five regions each see part of the traffic, and the read side wants the number on every feed
    impression. The core insight is that **"a counter" is several different products with different
    correctness needs**: a view count can be approximate and minutes late, a like must be idempotent per
    user, and a monetized view must be exact and auditable. A principal-level design separates those
    needs, keeps increments out of the transactional database, aggregates before it writes, turns
    increments into idempotent absolute values, and merges regions with a CRDT rather than a lock.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
|---|---|---|
| Which counters? | Views, likes (with unlike), live reactions, unique viewers | Each has different semantics (section 7.1) |
| Traffic? | 50B view events/day, 5B like/unlike actions/day, one object can take 1M increments/s | Hot-key design dominates |
| Accuracy for display? | Views: within ~1% and up to a minute late is fine. Likes: a user must never be counted twice | Approximate vs idempotent paths |
| Is any count billed or paid out on? | Yes, monetized views for creators | That count needs a separate exact, audited pipeline |
| Read pattern? | Counts shown on every feed impression; feeds request ~20 objects at once | Batch reads and caching |
| Regions? | 5 regions, active-active; users write to their nearest region | Multi-region merge without coordination |
| Freshness? | Live reactions within ~2 s; views within ~1 minute; analytics within ~5 minutes | Two tiers: live and durable |
| Unique counts? | "Unique viewers per video per day" for creators, approximate is fine | HyperLogLog |
| Can counts decrease? | Likes yes (unlike); views only via fraud correction | PN-counter or derived counts |

## 2. Requirements

**Functional**

- Increment a counter for `(object_id, counter_type)`; for likes, set or clear a per-user state.
- Read one or many counters, with the user's own like state.
- Report unique viewers per object per day.
- Correct counts after the fact (bot removal, fraud), with an audit trail for monetized counters.

**Non-functional**

- Increment path: p99 under 10 ms added to the user action, and **never** blocks it.
- Read path: p99 under 10 ms for a batch of 20 counters; 2M counter reads/s.
- Hot key: sustain 1M increments/s on one object without affecting other objects.
- Durability: display counters may lose at most a few seconds of increments on a crash; billing
  counters must lose nothing and double-count nothing.
- Availability: counting degrades gracefully; the product never fails because a counter is down.

**Out of scope**

- Inventory and balances. "Decrement stock only if positive" is an invariant, not a counter, and needs
  transactions; see [ticket booking](ticket-booking.md) and [digital wallet](digital-wallet.md).
- Ranking and trending, which consume these counts (see [top-k and leaderboards](leaderboard-top-k.md)).

## 3. Back-of-the-envelope estimates

Using 1 day ≈ 10⁵ s and peak ≈ 3x average (see
[back-of-the-envelope estimation](../foundations/estimation.md)):

**Increments**

$$
\text{views: } \frac{5 \times 10^{10}}{10^5} = 5 \times 10^5/\text{s average},\ 1.5 \times 10^6/\text{s peak}
\qquad
\text{likes: } \frac{5 \times 10^{9}}{10^5} = 5 \times 10^4/\text{s},\ 1.5 \times 10^5/\text{s peak}
$$

**The hot key.** One live premiere: 1M reactions/s on one object. That is two-thirds of the
platform's entire peak view rate, concentrated on a single key.

**Event bytes.** A view event (object ID, viewer ID, timestamp, region, client info, event ID) is about
100 bytes: \( 5 \times 10^5 \times 100 \text{ B} = 50 \) MB/s average, 150 MB/s peak, about 5 TB/day raw.
A log like Kafka handles that with a moderate cluster; it is the raw material for the exact pipeline.

**Counter state.** 10¹⁰ countable objects × 3 counter types × ~100 bytes (key, five per-region slots of
8 bytes, version, overhead) ≈ 3 TB. Only ~10⁸ objects are active on a given day; their counters
(\( 10^8 \times 50 \text{ B} = 5 \) GB) fit in a cache cluster many times over.

**Like edges.** Likes are facts, not just increments: `(user_id, object_id)` rows. If 3B of the 5B
daily actions are net-new likes at ~30 bytes, that is 90 GB/day, ~33 TB/year: the largest dataset in
the system, and the source of truth for like counts.

**Reads.** 2M counter reads/s, mostly in batches of 20 (100K batch requests/s). At a 99% cache hit
rate, the durable store sees 20K reads/s.

**Unique viewers.** A HyperLogLog sketch at standard precision is 12 KB. For the 10⁷ objects that
matter on a given day: \( 10^7 \times 12 \text{ KB} \approx 123 \) GB/day. For all 10¹⁰ objects densely:
123 TB, which is why sparse encodings matter (section 7.9).

**Single-row ceiling** (worked out in 7.2): about 1,000 increments/s per row when each increment is a
committed transaction holding a row lock for ~1 ms. The hot key needs 1,000x that.

!!! info "What the numbers tell you"
    Total volume (1.5M/s) is large but embarrassingly parallel across objects; any partitioned system
    handles it. The design is driven by three concentrations: **one key** at 1M/s, **one transaction
    per increment** capping a row at ~10³/s, and **retries** that turn at-least-once delivery into
    double counts. Each needs its own mechanism.

## 4. API design

The counter service is internal; product services call it. See [API design](../foundations/api-design.md).

```http
POST /v1/counters:increment            // fire-and-forget from product services
{ "events": [
    { "object_id": "v_81f2", "counter": "views", "delta": 1,
      "event_id": "e_01JH...", "viewer": "u_42", "ts": "2026-12-30T10:00:00.123Z" } ] }
202 Accepted

PUT    /v1/objects/{id}/likes/me        -> 200 { "liked": true }   // idempotent set
DELETE /v1/objects/{id}/likes/me        -> 200 { "liked": false }  // idempotent clear

POST /v1/counters:batchGet
{ "object_ids": ["v_81f2", "v_19ac", "..."], "counters": ["views", "likes"], "viewer": "u_42" }
200 { "v_81f2": { "views": 1203554, "likes": 88412, "liked_by_viewer": true,
                  "as_of": "2026-12-30T10:00:41Z", "approximate": true }, ... }

GET /v1/objects/{id}/uniques?day=2026-12-29   -> { "unique_viewers": 412000, "std_error": 0.0081 }
```

Two design choices are visible here. Increments are **batched and accepted asynchronously** (`202`),
so the user action never waits on counting. Likes are **not increments at all**: the API sets a
per-user state, which is idempotent by construction, and the count is derived from it.

## 5. Data model

| Entity | Key | Attributes | Notes |
|---|---|---|---|
| `engagement_event` | append-only log, partitioned by `event_id` | object, counter, delta, viewer, ts, region | Source of truth for views; retained 7–30 days raw |
| `like_edge` | `(user_id, object_id)` | `liked`, `updated_at` | Source of truth for likes; one row per user per object |
| `counter_slot` | `(object_id, counter, region)` | `value` (absolute, monotonic), `version` (window end) | One slot per region: a G-Counter (section 7.8) |
| `counter_view` | `(object_id, counter)` | merged total, `as_of` | Cached read model, rebuilt from slots |
| `live_counter` | Redis key `live:{object_id}#{salt}` | integer | Seconds-fresh display tier for hot objects |
| `uniques_sketch` | `(object_id, day)` | HyperLogLog registers | Mergeable across regions and days |
| `billing_count` | `(object_id, day)` | exact validated count, audit references | Produced by the exact pipeline only |

The model follows one rule from the [comments and voting](comments-voting.md#72-counting-votes-at-scale)
case study: **facts are the source of truth, counts are projections**. Every count can be rebuilt from
the event log or the like edges.

## 6. High-level design

```mermaid
flowchart LR
    subgraph REGION["Each of 5 regions"]
        APP["Product services<br/>play, like, react"] --> AGG["In-process aggregator<br/>100 ms flush"]
        AGG --> LIVE["Live tier<br/>Redis, salted hot keys"]
        AGG --> LOG[["Event log<br/>keyed by event_id"]]
        LOG --> S1["Stream stage 1<br/>dedupe, salted partial sums"]
        S1 --> S2["Stream stage 2<br/>per-object totals"]
        S2 --> SLOT[("Counter slots<br/>absolute values")]
        S2 --> HLL[("Unique-viewer sketches")]
        SLOT --> VIEW["Count read API<br/>cache + batchGet"]
        LIVE --> VIEW
    end
    SLOT <-->|"slot values, async"| XR["Cross-region replication<br/>G-Counter merge"]
    LOG --> LAKE[("Data lake")]
    LAKE --> BATCH["Exact batch pipeline<br/>billing counts, reconciliation"]
```

Three tiers with different contracts:

1. **Live tier** (seconds fresh, approximate, may lose a few seconds on failure): in-process
   aggregation flushed into salted Redis counters. Used for live reaction tickers and "just went
   viral" displays.
2. **Durable tier** (about a minute fresh, deduplicated, survives failures): event log → two-stage
   stream aggregation → absolute per-region slot values → merged read model. This is what feeds show.
3. **Exact tier** (hours fresh, audited): batch recomputation from the raw log with full bot and fraud
   filtering. Only this tier is used for money.

```mermaid
sequenceDiagram
    participant P as Product service
    participant A as In-process aggregator
    participant R as Redis live tier
    participant L as Event log
    participant F as Stream job
    participant S as Counter slots
    P->>A: +1 views v_81f2 (event_id e1)
    P->>A: +1 views v_81f2 (event_id e2)
    Note over A: map v_81f2 -> 2, events buffered
    A->>R: INCRBY live:v_81f2#5 2 (every 100 ms)
    A->>L: produce e1, e2 (batched, idempotent producer)
    L->>F: e1, e2
    F->>F: dedupe by event_id, sum per window
    F->>S: upsert slot(v_81f2, views, us) = 1203554 if version newer
```

## 7. Deep dives

### 7.1 Exact vs approximate: decide per use case first

The most valuable minute in this design is spent classifying the counters. Treating everything as
"must be exact" makes the system expensive and fragile; treating everything as approximate gets you
sued by creators.

| Counter | Needed accuracy | Freshness | Duplicate tolerance | Right model |
|---|---|---|---|---|
| Video views (display) | ~1% | 1 minute | Small overcount acceptable | Aggregated events, durable tier |
| Monetized views | Exact after validation | Hours | None | Batch over raw log, audited |
| Likes | Exact per user, total eventually consistent | Seconds | None per user | Set of edges; count derived |
| Live reactions | Rough | 1–2 s | Acceptable | Live tier only, never stored per event |
| Unique viewers | ~1% | Daily | Built-in | HyperLogLog |
| Followers | Exact relations, approximate display | Seconds | None per relation | Edge set + derived count |
| Rate-limit counters | Approximate, fast | Milliseconds | Acceptable | See [rate limiter](rate-limiter.md) |
| Stock, seats, balances | Exact invariant | Immediate | None | Not a counter: transactions |

A useful interview move is to say this table out loud before drawing anything: it shows that you
know "distributed counter" is not one problem.

### 7.2 Why one row with `UPDATE ... SET n = n + 1` fails

```sql
UPDATE counters SET n = n + 1 WHERE object_id = 'v_81f2';   -- autocommit
```

The row lock is taken by the update and **held until commit**, and commit waits for the write-ahead
log to be durable (and, with synchronous replication, for a replica's acknowledgment). The next
incrementer of the same row waits for all of that. If the lock hold time is \( t \), one row
serializes at most \( 1/t \) increments per second, regardless of how many cores or replicas you add:

| Commit setup | Lock hold time \( t \) | Max increments/s on one row |
|---|---|---|
| Local NVMe, no sync replica | ~0.2–0.5 ms | ~2,000–5,000 |
| Cloud block storage or sync replica in another zone | ~1–2 ms | ~500–1,000 |

Group commit helps throughput across *different* rows; it does not help one row, because the second
updater cannot even start until the first commits.

**Queueing makes it worse before it hits the ceiling.** Model the row as an M/M/1 queue with service
rate \( \mu = 1{,}000 \)/s (1 ms per increment). The mean time an increment spends waiting plus being
served is \( W = 1/(\mu - \lambda) \):

| Arrival rate \( \lambda \) | Utilization | Mean time in system |
|---|---|---|
| 500/s | 50% | 2 ms |
| 900/s | 90% | 10 ms |
| 990/s | 99% | 100 ms |
| ≥ 1,000/s | ≥ 100% | Unbounded: timeouts, then retries, then a [retry storm](../labs/retry-storm.md) |

At 1M/s demand the row is a thousand times over capacity. See
[concurrency and queueing](../foundations/concurrency-queueing.md) and the [queueing lab](../labs/queueing.md).

The same ceiling appears in managed stores: DynamoDB documents a per-partition maximum of 1,000 write
units per second ([partition key design](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-partition-key-design.html)),
and Firestore's [distributed counters](https://firebase.google.com/docs/firestore/solutions/counters)
guide exists because a single document cannot be updated at an unlimited rate.

### 7.3 Sharded counters

Split one logical counter into \( N \) sub-counters (`v_81f2#0` … `v_81f2#N-1`) on different
partitions. Each increment picks one at random; a read sums all \( N \).

- **Write capacity** scales linearly: \( N \times 1/t \). At 1,000/s per sub-counter, 1M/s needs
  \( N = 1{,}000 \), spread over enough nodes that no single node commits more than it can.
- **Read cost** scales linearly too. A hot object read 100K times/s with \( N = 1{,}000 \) would mean
  10⁸ row reads per second. Never sum on the read path: a background job (or each read node, once per
  second) sums the shards and caches the total.
- **Adaptive N.** Almost all counters need \( N = 1 \). Promote a counter to \( N > 1 \) only when it is
  detected as hot, and record \( N \) in the counter's metadata so readers know how many shards to sum.
  Increasing \( N \) is safe (new shards start at zero) as long as readers learn the new \( N \) before
  any writer uses it; otherwise readers skip the new shards and the total briefly drops. Decreasing it
  requires folding shards together first.

Sharded counters are a tactical fix for a known-hot row in a transactional store. At 1M/s, one
committed transaction per increment is the wrong unit of work no matter how it is spread; the
real fix is to **aggregate before writing**.

### 7.4 Write-behind buffering: aggregate in memory, flush in batches

**In-process aggregation.** Each of 500 application servers keeps a concurrent map
`(object, counter) → pending delta`, and a background thread flushes every interval \( T \) with
`INCRBY` (or a batched `UPDATE ... SET n = n + :delta`).

For the hot key at 1M/s spread evenly over 500 servers with \( T = 100 \) ms:

$$
\frac{10^6}{500} \times 0.1 \text{ s} = 200 \text{ increments per flush per server}
\Rightarrow 500 \times 10 = 5{,}000 \text{ writes/s instead of } 10^6
$$

**The caveat most designs miss: aggregation only helps hot keys.** The batching factor for a key is
the number of increments one server sees for it in one interval. For a long-tail video with 10 views
per second, each server sees \( 10/500 \times 0.1 = 0.002 \) increments per interval, so every
increment is flushed alone and the factor is 1. Because most traffic is long tail, in-process
aggregation does not reduce *total* write volume much; it only defuses the hot keys. To reduce total
volume, **route by key first** so that all increments for a key meet in one place, which is exactly
what a key-partitioned stream does (section 7.7).

**What you lose on a crash.** A server crash loses at most its unflushed deltas: for the hot key,
200 increments per server. Losing the whole fleet at once loses \( 10^6 \times 0.1 = 10^5 \) increments
of the hot key. For views that is noise. For billing it is unacceptable, which is why the exact tier
reads the event log, not these buffers. That only holds if raw events reach the log independently of
the aggregation map: the map feeds the live tier, while each raw event is produced to the log within
milliseconds (`acks=all`), and for billable events the counter service returns `202` only after the
log has acknowledged, so the calling service retries with the same `event_id` in the background.
Bound the buffer: if flushing fails, keep a capped amount and
drop beyond it (and count the drops) rather than grow memory until the process dies.

**Redis INCR with periodic flush to the durable store.** Redis executes commands one at a time on
the shard that owns a key, so `INCRBY` is atomic without locks. A common v2 design:

1. Writers: `INCRBY cnt:{id} delta` and `SADD dirty:{slot} {id}`.
2. A flusher per slot every few seconds: pop a batch of dirty IDs; for each, atomically read and
   reset the delta (a short Lua script: read, `DECRBY` by the amount read, write the amount into a
   `pending:{flush_id}` hash). In Redis Cluster a script may only touch keys in one hash slot, so give
   the counter, dirty-set and pending keys a shared hash tag per bucket (`cnt:{b17}:v_81f2`,
   `dirty:{b17}`, `pending:{b17}:{flush_id}`) and run one flusher per bucket.
3. Apply the whole batch to the durable store **in one transaction that also records `flush_id`**.
   If that `flush_id` is already recorded, the batch was applied before and is skipped.
4. Delete `pending:{flush_id}`. After a crash, any pending hash is replayed, and step 3 makes the
   replay a no-op if it had already landed.

The naive version (`GETSET cnt 0`, then write to the database) loses the delta if the flusher dies
between the two steps, and double-applies it if the database write is retried after a timeout.
Redis also loses acknowledged writes on failover, because replication to replicas is asynchronous: a
few milliseconds of increments, and possibly a flusher's reset of a delta it has already applied to
the database. The promoted replica still holds that delta, the next flush applies it again under a new
`flush_id`, and the `flush_id` check cannot catch it. Acceptable for display counts only, which is why
v2 uses this path for views and nothing billable.

### 7.5 One key, one million increments per second

No single mechanism handles this. Layer them and quantify each layer:

| Layer | Mechanism | Load on the hottest component |
|---|---|---|
| 0. Raw demand | 1M reactions/s on `v_81f2` | 1,000,000/s |
| 1. Client batching | Apps send "+n since last send" every 1–2 s, server caps `n` per client | Requests drop sharply; increments unchanged |
| 2. In-process aggregation | 500 servers, 100 ms flush | 5,000 writes/s |
| 3. Key salting | Spread over 8 sub-keys on different Redis shards | ~625 writes/s per shard |
| 4. Read coalescing | 200 read nodes each refresh the total once per second (8 `GET`s) | 1,600 reads/s across 8 shards |

**Key salting with consistent hashing.** The live counter for a hot object becomes
`live:{v_81f2}#{s}` for \( s \in [0, S) \). Because the salt changes the hash, each sub-key lands on an
independent position of the hash ring (or a different hash slot in Redis Cluster), spreading load
across nodes; see [partitioning](../building-blocks/partitioning.md) and the
[consistent hashing lab](../labs/consistent-hashing.md). Random placement does not guarantee distinct
nodes: with 8 salts on a 50-node cluster, the chance that all 8 land on different nodes is

$$
\prod_{i=1}^{7} \left(1 - \frac{i}{50}\right) \approx 0.55
$$

so about half the time two sub-keys share a node. That is fine (a node carries two shares instead of
one); if it matters, pick salt values by checking their placement. Writers choose a salt at random;
readers fetch all \( S \) sub-keys (one `MGET` per shard) and sum. \( S \) is stored in the object's
counter metadata and only ever increases while the object is hot.

**Hot-key detection.** Each aggregator tracks its top keys per interval with a heavy-hitters sketch
(Count-Min plus a small heap; see [probabilistic data structures](../building-blocks/probabilistic.md)).
Keys above a threshold (say 10,000/s cluster-wide) are promoted: \( S \) is raised, and their reads
are served from a per-node cache refreshed every second. The [sharding lab](../labs/sharding.md) shows
how one hot key skews a partitioned cluster.

**Read-side request coalescing.** When the hot object's cached total expires, each read node issues
one refresh and makes concurrent readers wait on that single in-flight request (single-flight), so
100K reads/s on the object cost about one refresh per node per second.

**The durable tier for the same key** never sees 1M/s either: the stream's stage 1 pre-aggregates
per salted key per second (section 7.7), so stage 2 receives a handful of partial sums per second.

### 7.6 Idempotency: at-least-once delivery meets `+1`

Every hop retries: the client retries the HTTP call, the producer retries the log write, the stream
job replays from its last checkpoint after a failure. Retries plus non-idempotent increments mean
double counts. DynamoDB's own documentation spells it out for atomic counters: updates are not
idempotent, so a retried increment can overcount, and such counters are inappropriate where that cannot
be tolerated ([DynamoDB atomic counters](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/WorkingWithItems.html#WorkingWithItems.AtomicCounters)).

Four techniques, from most to least preferred:

1. **Model the action as a set, not an increment.** A like is the row `(user_id, object_id, liked)`.
   Writing it twice is harmless; the count is derived from changes in that set (see the delta
   technique in [comments and voting](comments-voting.md#72-counting-votes-at-scale)). This removes
   the duplicate problem for every counter that has a natural "who" dimension.
2. **Ship deltas, store absolutes.** The stream job keeps the running total per object in its
   checkpointed state and writes **absolute values with a version** (`value = 1,203,554 as of window
   10:00:40`). Rewriting the same absolute value after a replay is idempotent; a conditional write
   (`only if version is newer`) rejects stale replays.
3. **Deduplicate by event ID** within a bounded window. Clients attach a unique `event_id`; the stream
   keeps recently seen IDs in keyed state. The cost is real:

    $$
    10^6 \text{ events/s} \times 600 \text{ s} = 6 \times 10^8 \text{ IDs} \times \sim 64 \text{ B} \approx 38 \text{ GB}
    $$

    for a 10-minute window, spread across the job's tasks. A Bloom filter at 1% false positives needs
    about 9.6 bits per ID (\( 6 \times 10^8 \times 9.6 \) bits ≈ 720 MB) but silently **drops** 1% of
    legitimate events as "duplicates", an undercount that is fine for views and unacceptable for money.
4. **Accept a small overcount** where the business does (display views), and measure it by comparing
   with the exact tier.

**Exactly-once in the pipeline** comes from the log's idempotent producer, the stream engine's
checkpoints, and a sink that is either transactional or idempotent (technique 2); the
[Flink and Kafka exactly-once overview](https://flink.apache.org/2018/02/28/an-overview-of-end-to-end-exactly-once-processing-in-apache-flink-with-apache-kafka-too/)
explains the mechanics. It covers duplicates created *inside* the pipeline. Duplicates created
*before* it (a client retrying an HTTP call) still need an event ID.

### 7.7 Stream-processing counts: Kafka plus Flink windows

The durable tier is a streaming aggregation (see [data pipelines](../patterns/data-pipelines.md) and
the [Kafka paper notes](../papers/kafka.md)):

```mermaid
flowchart LR
    SRC[["Events keyed by event_id<br/>uniform partitions"]] --> DD["Dedupe<br/>keyed by event_id, 10 min TTL"]
    DD --> ST1["Stage 1<br/>key = object, salt<br/>1 s tumbling partial sums"]
    ST1 --> ST2["Stage 2<br/>key = object<br/>running total in state"]
    ST2 -->|"every 10 s, absolute + version"| SINK[("Counter slots")]
    ST2 -->|"1 min event-time windows"| ROLL[("Per-minute rollups<br/>analytics")]
    DD -.->|"late beyond allowed lateness"| SIDE[["Late events<br/>side output"]]
    SIDE --> FIX["Batch correction"]
```

- **Partition the log by `event_id`, not `object_id`.** Keying by object would send the 1M/s hot key
  to one partition (about 100 MB/s on one partition, more than one broker partition and one consumer
  should carry). Uniform keys spread the expensive per-event work; the shuffle to object happens
  inside the job after deduplication, the same technique as in
  [ad click aggregation](ad-click-aggregation.md#74-hot-ads-and-skew).
- **Two-stage aggregation for skew.** Stage 1 is keyed by `(object, salt)` and emits partial sums
  every second; stage 2 is keyed by `object` and adds partials. The hot key's stage-2 load is
  \( S \) partial sums per second rather than a million events.
- **Windows.** Tumbling event-time windows (1 minute) produce analytics rollups; watermarks decide when
  a window is complete; events later than the allowed lateness go to a side output and a batch
  correction. See the [Flink windows documentation](https://nightlies.apache.org/flink/flink-docs-stable/docs/dev/datastream/operators/windows/)
  and [event time and watermarks](https://nightlies.apache.org/flink/flink-docs-stable/docs/concepts/time/).
- **Display totals are not windowed.** They are the running total in stage-2 state, emitted
  periodically as absolute values; windows are for time-bucketed analytics.
- **Reconciliation.** The exact batch pipeline recomputes daily totals from the raw log in the lake;
  if the streaming total drifts beyond a threshold, the correction is fed into stage 2 as an adjustment
  to its running total (or kept as a per-object offset that the sink adds), so the next emission carries
  it. Writing the batch result straight into the slot does not work: stage 2 still holds the old running
  total and overwrites the correction with a newer version ten seconds later.

### 7.8 Multi-region: per-region counters merged as a CRDT

Five regions all accept increments for the same object. The options:

| Approach | Write latency | Behavior under partition | Correctness |
|---|---|---|---|
| Single home region per object, others forward | Cross-region RTT for 4 of 5 regions | Remote regions cannot count | Exact but slow and fragile |
| Replicate `+n` deltas between regions | Local | Fine | A redelivered delta double-counts, a lost one is lost forever |
| Multi-region table with last-writer-wins | Local | Fine | Concurrent increments to one item in two regions lose one of them |
| **Per-region slots, merged as a G-Counter** | Local | Regions diverge, then converge | Idempotent, order-independent merge |

**G-Counter.** Each region owns one slot of the counter and is the only writer of that slot. A slot
holds the region's **absolute** total, which only grows. Regions replicate slot values; the merge is
the element-wise maximum, and the counter's value is the sum of slots:

$$
\text{merge}(a, b)[r] = \max(a[r], b[r]) \qquad \text{value} = \sum_{r} \text{slot}[r]
$$

Max is idempotent (applying the same message twice changes nothing), commutative and associative
(order does not matter), so replication can be at-least-once, out of order, and delayed by a
partition, and every region still converges to the same value. Example: US = 700, EU = 250, AP = 50,
total 1,000. A delayed message carrying the old value US = 650 arrives in EU later; `max(700, 650)`
keeps 700, so nothing goes backwards.

**PN-Counter** for counts that decrease: two G-Counters, P for increments and N for decrements, and
value \( = \sum P - \sum N \). Likes with unlikes fit this shape. One wrinkle: a like counted in US
and its unlike counted in EU before US's slot has replicated makes EU see \( 0 - 1 = -1 \). Route a
user's like and unlike to the same region (their home region, which also holds their like edges) and
clamp the displayed value at zero.

Cost: five slots × 8 bytes = 40 bytes per G-Counter, 80 bytes per PN-Counter; trivial next to the
counter keys themselves. Background: [CRDTs](../distributed/crdts.md), the original
[CRDT paper by Shapiro et al.](https://inria.hal.science/inria-00555588), and the
[CRDT lab](../labs/crdt.md) to watch a G-Counter converge. Commercial systems ship this directly,
for example [Redis active-active databases](https://redis.io/docs/latest/operate/rs/databases/active-active/)
and [Riak data types](https://docs.riak.com/riak/kv/latest/developing/data-types/).

```mermaid
flowchart LR
    US["US region<br/>slot US = 700"] -->|"send US=700"| EU["EU region<br/>slot EU = 250"]
    EU -->|"send EU=250"| AP["AP region<br/>slot AP = 50"]
    AP -->|"send AP=50"| US
    US -.->|"late duplicate US=650"| EU
    EU --> MERGE["merge = max per slot<br/>value = 700 + 250 + 50 = 1000"]
```

Within a region, the region's slot is itself fed by the stream job of section 7.7, so the slot is
already a deduplicated absolute value: exactly what a state-based CRDT needs. Deduplication is per
region, though: a client retry that fails over to a different region is counted in both regions'
slots, and the merge (correctly) keeps both. Accept that for views, or route retries back to the region
that received the first attempt.

### 7.9 Unique counts with HyperLogLog

"How many distinct people watched this video today?" is a different question from "how many views?",
and exact answers need memory proportional to the number of distinct viewers. HyperLogLog hashes each
viewer ID, uses the first \( p \) bits to choose one of \( m = 2^p \) registers, and stores in each
register the longest run of leading zeros (plus one) seen in the remaining bits. The estimate's
standard error is

$$
\frac{1.04}{\sqrt{m}}
$$

([Flajolet et al., 2007](https://algo.inria.fr/flajolet/Publications/FlFuGaMe07.pdf)). With
\( m = 2^{14} = 16{,}384 \) registers of 6 bits, a sketch is \( 16{,}384 \times 6 / 8 = 12{,}288 \)
bytes (12 KB) with standard error \( 1.04 / 128 \approx 0.81\% \), which matches
[Redis's HyperLogLog](https://redis.io/docs/latest/develop/data-types/probabilistic/hyperloglogs/).
About 95% of estimates fall within two standard errors (±1.6%).

Design points:

- **Mergeable.** The union of two sketches is the register-wise maximum, which is itself a CRDT. Merge
  per-region sketches, per-day sketches into weekly ones, per-server sketches into a global one. You
  cannot merge exact distinct counts that way, and you cannot *intersect* HLLs accurately.
- **Memory is the trap.** 12 KB × 10¹⁰ objects is 123 TB. Use sparse representations for small
  cardinalities (Redis and [HyperLogLog++](https://research.google/pubs/hyperloglog-in-practice-algorithmic-engineering-of-a-state-of-the-art-cardinality-estimation-algorithm/)
  both start sparse), keep dense sketches only for active objects (about 123 GB/day for 10⁷ objects),
  and expire daily sketches after they are rolled into longer periods.
- **Privacy.** A sketch does not store identifiers, but hash viewer IDs with a secret salt anyway, and
  decide which identifier defines "unique" (account, device, or cookie), because that definition is a
  product decision that changes the number more than the algorithm's error does.

See [probabilistic data structures](../building-blocks/probabilistic.md) for the mechanics.

### 7.10 What the user sees: display consistency is a policy

Different readers hit different caches and regions, so two refreshes can show different numbers.
Choose explicit policies instead of letting them emerge:

- **Monotonic display per viewer.** The client remembers the largest value it has shown for an object
  and never displays a smaller one. This hides cross-replica lag at zero server cost.
- **Rounding hides lag.** "1.2M views" does not change for minutes even as the exact total moves.
  Exact numbers are shown only where they are stable or small.
- **Read your own action.** The user's own like comes from their like edge (strongly consistent in
  their home region), and the client optimistically adjusts the count by one. The public total catches
  up seconds later.
- **Verification holds.** Some platforms deliberately slow or pause public count updates while
  traffic is validated for spam or fraud, so displayed counts can stall and then jump. Whether to do
  this is a trust decision, not a technical limitation; if you do, label it and keep it separate
  from the exact tier that pays creators.
- **Corrections only move through the exact tier.** When fraud filtering removes views, the batch
  pipeline lowers the slot through the stream's state (section 7.7) and bumps the slot's **rebase
  epoch**. That is the one case where a G-Counter's "never decrease" rule is deliberately broken, so
  it runs as a separate, versioned rebase, not as a merge: replicas compare `(epoch, value)` pairs
  lexicographically, otherwise every other region's max-merge would keep the old, higher value forever.

### 7.11 Storage choice

| Store | Increment semantics | Idempotent? | Hot key limit | Multi-region | Use it for |
|---|---|---|---|---|---|
| Relational row | Locked read-modify-write | Yes, with a dedupe table in the same transaction | ~10³/s per row | Single writer region | v1, and low-rate exact counters |
| Redis `INCRBY` | Atomic, in memory | No | One shard, order of 10⁵ ops/s | Active-active variants use CRDT counters | Live tier |
| Wide-column counter columns | Server-side increments | No: a timed-out increment may or may not have applied, and retrying can double count | Per partition | Per datacenter | Approximate counts only |
| Key-value atomic add (for example DynamoDB `ADD`) | Atomic per item | No (documented) | 1,000 writes/s per partition | Last-writer-wins tables lose concurrent increments | Moderate-rate approximate counts |
| **KV with versioned absolute upserts** | Stream computes; store just stores | Yes | Stream pre-aggregates | Per-region slots, CRDT merge | **Durable tier (chosen)** |

**Decision.** The durable store does not increment anything. It stores absolute values computed by
the stream, keyed by `(object_id, counter, region)`, in a partitioned KV store with conditional writes
(see [key-value store](key-value-store.md) and [NoSQL databases](../building-blocks/databases-nosql.md)).
Redis holds the live tier. The exact tier lives in the data lake and the warehouse.

## 8. Scaling and evolution

| Stage | Load | Design | What breaks next |
|---|---|---|---|
| v1 | 100 increments/s | `UPDATE ... SET n = n + 1` in the same transaction as the like row | First viral object: row-lock queueing, p99 explodes |
| v2 | 50K increments/s, occasional hot objects | Likes as edges with derived counts; views via Redis `INCRBY` with in-process aggregation and an idempotent flush; sharded rows for a few known-hot counters | Redis shard for the hottest key; crash loses buffered views; one region only |
| v3 | 1.5M increments/s, 1M/s on one key, 5 regions | Event log + two-stage stream aggregation, absolute versioned upserts, salted live tier, HLL uniques, per-region G-Counter slots merged asynchronously | Cost of raw event retention; creator disputes over counts |
| v4 | Monetized counts | Separate exact batch pipeline with validation, audit trail and reconciliation against the streaming tier | Operating two definitions of "a view" and explaining them |

The highest-leverage early move is v2's change in **modeling**: likes stop being increments and
become edges. It removes the duplicate problem permanently and costs little.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| App server crash with buffered deltas | Lost increments (≤ one flush interval per server) | Drop counters, process restarts | Short flush interval; exact tier reads the log, not buffers |
| Retry after timeout | Double count | Exact-tier vs streaming drift | Edges for likes; event-ID dedupe; absolute versioned writes |
| Redis primary failover | Last few ms of live increments lost; in the v2 flush design, an already-flushed delta can be flushed again | Failover events | Live tier is advisory; durable tier is rebuilt from the log |
| Flusher dies between read-reset and DB write | Lost or doubled delta | Pending-hash age | `pending:{flush_id}` plus idempotent batch apply |
| Stream job restored from checkpoint | Replayed events | Job restarts | Idempotent sink with version condition |
| Hot key on one log partition | Consumer lag for everything on that partition | Per-partition lag | Key the log by `event_id`; two-stage aggregation |
| Cross-region link partition | Regions show different totals | Replication lag per slot | Expected; CRDT merge converges when the link heals |
| PN-counter negative transient | "−1 likes" displayed | Value < 0 | Route a user's actions to one region; clamp at zero |
| Late events beyond lateness | Minute rollups slightly low | Side-output volume | Batch correction; widen lateness for mobile-heavy traffic |
| Bot traffic inflation | Inflated views, creator payouts at risk | Anomaly detection, fraud models | Exact tier filters; displayed views corrected by versioned rebase |
| 32-bit counter overflow | Wraps negative at about 2.1 billion | Range checks in tests | 64-bit everywhere: \( 2^{63} \approx 9.2 \times 10^{18} \) lasts ~292,000 years at 1M/s |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why |
|---|---|---|---|
| Where increments are summed | In memory and in a key-partitioned stream | In the database | Databases serialize per row; streams aggregate per key for free |
| Likes | Edge set, count derived | PN-counter of raw increments | Idempotent per user by construction |
| Durable writes | Absolute values with version | `+delta` writes | Replays and retries become no-ops |
| Hot keys | Detect and salt adaptively | Salt every key | Salting multiplies read cost; most keys are cold |
| Multi-region | Per-region slots, max-merge | Single home region; LWW tables | Local writes, partition tolerance, no lost increments |
| Uniques | HyperLogLog, sparse first | Exact sets | 12 KB per object vs memory proportional to viewers |
| Money | Separate exact batch tier | One pipeline for everything | Approximate display and audited billing have incompatible requirements |

!!! tip "Principal's lens"
    - **Name the counters' contracts before designing.** Display, idempotent-per-user and billing
      counts are three systems. Writing the table in 7.1 into the design doc prevents years of
      "why don't these numbers match" escalations.
    - **Counts are projections; protect the facts.** If the event log and the like edges are
      durable, any count bug is a recompute, not a data loss incident.
    - **The hot key is a product event, not a surprise.** Premieres, launches and live events are
      scheduled; pre-promote known objects to salted keys before they go live.
    - **Approximate on purpose, and say so.** Publish the expected error and freshness of each
      displayed number internally, and monitor drift against the exact tier, so "approximate" is a
      measured property rather than an excuse.
    - **Two definitions of a view will exist.** Decide early which one creators are paid on, make
      it auditable, and make sure the displayed count can never be used as evidence against it.

## 11. Interview follow-ups

??? question "Why does a single counter row top out around a thousand increments per second?"
    Each increment holds the row lock until its transaction commits, and commit waits for a durable
    log write (plus a replica acknowledgment if replication is synchronous). With a ~1 ms hold time
    the row serializes at most ~1,000 increments per second, and queueing delay grows sharply as you
    approach that (10 ms mean at 90% utilization, 100 ms at 99%). Hardware does not help because the
    bottleneck is serialization on one row.

??? question "A celebrity's live stream gets 1M reactions/s. Walk through the path."
    Clients batch reactions every second or two. Each of 500 app servers aggregates in memory and
    flushes every 100 ms (5,000 writes/s total for the key). The key is salted across 8 Redis shards
    (~625 writes/s each). Readers refresh the summed total once per second per node with
    single-flight. The durable tier receives events keyed by `event_id`, and two-stage aggregation
    turns the hot key into a few partial sums per second. Nothing touches a database row per reaction.

??? question "How do you avoid double counting when a client retries a like?"
    Do not count likes as increments. Store the edge `(user, object, liked)`; a retried `PUT` is a
    no-op. Derive the count from edge changes (old state vs new state) emitted through an outbox or
    change data capture, deduplicated by event ID, and applied by a single writer per object.

??? question "Why is a G-Counter safe to replicate at-least-once when replicating `+1` is not?"
    A G-Counter replicates each region's absolute total, and merging takes the maximum per region.
    Receiving the same value twice, or an older value late, never changes the result. Replicating
    `+1` operations requires each operation to arrive exactly once; a duplicate double-counts and a
    loss is permanent.

??? question "How many bytes do you need to count unique viewers for 10 million videos per day, and how accurate is it?"
    With 2¹⁴ registers per HyperLogLog, each sketch is 12 KB and has a standard error of
    1.04/√16384 ≈ 0.81%. Ten million dense sketches are about 123 GB per day, less with sparse encoding
    for small videos. Sketches merge by register-wise max across regions and days.

??? question "Product asks for exact view counts. What do you say?"
    Ask what "exact" is for. If it is payouts, build a batch tier over the raw log with bot filtering
    and an audit trail; that number is exact, validated and hours late. If it is display, exactness
    is not observable to users and costs a lot (deduplicating every event across regions
    synchronously); offer measured approximate counts with a stated error and freshness instead.

??? question "What happens to counts during a region partition?"
    Each region keeps counting locally into its own slot and shows totals with stale remote slots.
    When the link heals, slot values replicate and the max-merge converges every region to the same
    total. The merge loses no increments and double-counts none, because each region is the only
    writer of its slot. (A client retry that lands in a second region is still counted twice, since
    event-ID deduplication is per region.)

## References

- [Firestore: Distributed counters](https://firebase.google.com/docs/firestore/solutions/counters) —
  sharded counters and their read cost.
- [Amazon DynamoDB: Atomic counters](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/WorkingWithItems.html#WorkingWithItems.AtomicCounters)
  and [partition key design](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-partition-key-design.html) —
  non-idempotent increments and per-partition throughput limits.
- [Redis: INCR](https://redis.io/docs/latest/commands/incr/) and
  [HyperLogLog](https://redis.io/docs/latest/develop/data-types/probabilistic/hyperloglogs/).
- Flajolet, Fusy, Gandouet, Meunier. [HyperLogLog: the analysis of a near-optimal cardinality estimation algorithm](https://algo.inria.fr/flajolet/Publications/FlFuGaMe07.pdf), 2007;
  Heule, Nunkesser, Hall. [HyperLogLog in Practice](https://research.google/pubs/hyperloglog-in-practice-algorithmic-engineering-of-a-state-of-the-art-cardinality-estimation-algorithm/), EDBT 2013.
- Shapiro, Preguiça, Baquero, Zawirski. [A comprehensive study of Convergent and Commutative Replicated Data Types](https://inria.hal.science/inria-00555588), 2011.
- [Apache Flink: Windows](https://nightlies.apache.org/flink/flink-docs-stable/docs/dev/datastream/operators/windows/)
  and [end-to-end exactly-once with Kafka](https://flink.apache.org/2018/02/28/an-overview-of-end-to-end-exactly-once-processing-in-apache-flink-with-apache-kafka-too/).
- [Redis active-active databases](https://redis.io/docs/latest/operate/rs/databases/active-active/) —
  CRDT-based counters in a commercial store.
- Related pages: [CRDTs](../distributed/crdts.md), [CRDT lab](../labs/crdt.md),
  [probabilistic data structures](../building-blocks/probabilistic.md),
  [partitioning](../building-blocks/partitioning.md), [sharding lab](../labs/sharding.md),
  [comments and voting](comments-voting.md), [ad click aggregation](ad-click-aggregation.md),
  [rate limiter](rate-limiter.md).
