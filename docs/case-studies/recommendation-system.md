# Design a Recommendation System

!!! abstract "The problem in one minute"
    Build the system that fills a large consumer app's home feed and "up next" list: a video service
    or a marketplace with hundreds of millions of users and a catalog of ~100M items. You cannot run a
    heavy model over 100M items for every request, so production recommenders are a **funnel**:
    cheap **candidate generation** (two-tower embeddings with approximate nearest neighbor search,
    co-visitation, follows, trending) narrows 100M items to a few thousand; a **ranking model** scores
    a few hundred with rich features; a **re-ranking** stage applies diversity, freshness and business
    rules. Around that funnel sit the parts that decide whether it works in production: a **feature
    store** that gives training and serving the same feature values, streaming features that react in
    seconds, a training pipeline that keeps models fresh, an **experimentation platform** that tells
    you whether a change helped, and deliberate handling of **cold start** and **feedback loops**.
    YouTube's 2016 paper made the two-stage funnel the standard reference design. Since 2025, generative
    models that emit item tokens have started to replace parts of it (§7.5).

## 1. Clarify the problem

| Question you ask | Assumed answer |
|---|---|
| What product? | A video app (an e-commerce feed is analogous). Surfaces: home feed and "watch next". |
| Scale? | 200M daily active users (DAU), ~10 recommendation requests per user per day. Catalog of 100M items, ~500K new items per day. |
| What does "good" mean? | Long-term engagement: watch time and satisfied sessions, not clicks. Guardrails on diversity, creator coverage and policy-violating content. |
| Latency? | p99 under 200 ms server side for a page of 20 items. |
| Signals available? | Impressions, clicks, watch time, likes, skips, follows, search queries, plus item metadata and content embeddings. |
| Freshness? | New uploads should be recommendable within minutes. User interests should react within the session. |
| Personalization for logged-out users? | Yes, with device and session context only. |
| Constraints? | Content policy filters and regional licensing must always apply. |

## 2. Requirements

**Functional**

- `GetRecommendations(user, surface, context)` returns an ordered page of items with tokens for
  attribution.
- Ingest interaction events (impressions, plays, watch time, likes, skips) at high volume.
- Exclude already-watched, blocked, unavailable-in-region or policy-violating items.
- Support many concurrent A/B experiments on every stage of the funnel.
- Retrain and redeploy models continuously, with rollback.

**Non-functional**

- p99 < 200 ms, availability 99.95%. On partial failure, degrade to simpler candidates rather than
  return an empty page.
- Training-serving consistency: a feature must mean the same thing offline and online.
- Freshness: in-session signals within seconds; new items within ~10 minutes; models retrained at
  least daily.
- Cost efficiency: ranking compute and feature fetches dominate the bill.

**Out of scope:** search ranking (related, see [Web Search Engine](search-engine.md)), ads auctions,
and the content-understanding models that produce item embeddings from video (we consume them).

## 3. Back-of-the-envelope estimates

**Request rate.**

$$
200\text{M DAU} \times 10 = 2 \times 10^9 \text{ requests/day} \Rightarrow \frac{2 \times 10^9}{10^5} = 20{,}000 \text{ QPS average}, \approx 60{,}000 \text{ QPS peak}
$$

**Funnel sizes per request.** About 2,000 candidates from all sources → a light pre-ranker keeps 500
→ the heavy ranker scores 500 → re-ranking picks 20.

**Ranking compute.** \(60{,}000 \times 500 = 3 \times 10^7\) candidate scorings/s at peak. Assume a
ranking network of ~10 MFLOPs per candidate (a few dense layers over ~1,000 input features):

$$
3 \times 10^7 \times 10^7\ \text{FLOPs} = 3 \times 10^{14}\ \text{FLOP/s} = 300\ \text{TFLOP/s}
$$

At ~50 GFLOP/s effective per CPU core that is about 6,000 cores; on GPUs with good batching it is a
handful of accelerators. Either way the model math is affordable. **Feature fetching is not.**

**Feature bytes.** Say 1 KB of features per candidate item and 5 KB per user:

$$
60{,}000 \times 500 \times 1\ \text{KB} = 30\ \text{GB/s of item features at peak}
$$

That is too much to pull from a remote key-value store per request. Item features are shared across
all users, so rankers keep the hot item set **in process memory** (10M hot items × 1 KB = 10 GB per
host) and refresh it from a stream. Only user features (\(60{,}000 \times 5\ \text{KB} = 300\) MB/s)
come from the online feature store. The funnel's shape follows from these two numbers.

**Embedding index.** 100M items × 128 dimensions × 4 bytes = **51 GB** of float32 vectors. An HNSW
graph with about 32 base-layer links of 4 bytes adds ~128 B per item, another 12.8 GB, so ~64 GB per
index replica: it fits on one large-memory host. Assume one replica serves ~2,000 QPS for top-1,000
queries (the two-tower quota in §6) at high recall: \(60{,}000 / 2{,}000 = 30\) replicas at peak, ~45 with 50% headroom. Int8
quantization would cut the vectors to 12.8 GB.

**Events.** Each DAU sees \(10 \times 20 = 200\) impressions and produces ~100 other events (plays,
watch-time heartbeats, likes, skips), so ~300 events per DAU:
\(200\text{M} \times 300 = 6 \times 10^{10}\) events/day = 600K/s average, ~1.8M/s peak. At ~200 B each,
that is **12 TB/day** of raw events into the log (see [Queues, Pub/Sub & Logs](../building-blocks/messaging.md)).

**Training data.** Each request shows 20 items: \(2 \times 10^9 \times 20 = 4 \times 10^{10}\)
impressions/day. Logging ~2 KB of served features per impression would be 80 TB/day. Downsample
negatives: with a ~5% positive rate there are \(2 \times 10^9\) positives and \(3.8 \times 10^{10}\)
negatives; keep 10% of negatives (and weight them by 10 in the loss) for
\(2 \times 10^9 + 3.8 \times 10^9 = 5.8 \times 10^9\) rows/day × 2 KB ≈ **11.6 TB/day**, roughly 2–3 TB
after columnar compression. Thirty days of training data is then ~60–90 TB.

**Latency budget (p99, server side, 200 ms).**

| Stage | Budget | Notes |
|---|---|---|
| Request parsing, user context and user features | 10 ms | One online store read, cached session state |
| Candidate generation (sources in parallel) | 30 ms | ANN, co-visitation, follows, trending, fresh |
| Filtering and pre-ranking | 15 ms | Bloom filter of watched items, policy and region filters, dot-product scorer |
| Feature assembly for 500 candidates | 20 ms | In-process item cache + user features |
| Heavy ranking | 60 ms | Split into 5 batches of 100 across ranker replicas |
| Re-ranking and business rules | 10 ms | Diversity, freshness boosts, quotas |
| Network, serialization, slack | 55 ms | Tail latency of fan-out calls |

Stage p99s do not simply add (they rarely all hit at once), but budgeting per stage with timeouts
keeps one slow stage from blowing the whole request. Sources that miss their deadline are dropped,
not waited for.

## 4. API design

```http
GET /v1/recommendations?surface=home&page_size=20&page_token=...
Authorization: Bearer <user session>
X-Client-Context: {"device":"tv","country":"BR","local_hour":21}

200 OK
{
  "request_id": "rq_5f1a",
  "items": [
    {"item_id": "v_9912", "rec_token": "rq_5f1a.0.cg=two_tower", "reason": "Because you watched ..."},
    {"item_id": "v_1203", "rec_token": "rq_5f1a.1.cg=covisit"}
  ],
  "next_page_token": "..."
}

POST /v1/events:batch
{ "events": [
  {"type": "impression", "rec_token": "rq_5f1a.0.cg=two_tower", "ts": 1767001234},
  {"type": "watch", "item_id": "v_9912", "rec_token": "rq_5f1a.0.cg=two_tower",
   "watch_ms": 412000, "ts": 1767001301}
]}
```

- The **`rec_token`** ties every downstream event to the request, position and candidate source that
  produced it. Attribution, position-bias modeling and training-data joins all depend on it.
- Pagination continues the **same ranked list** (stored briefly server-side keyed by `request_id`),
  so page 2 is consistent with page 1 and does not repeat items.

Internal RPCs: `Retrieve(user_embedding, k, filters)`, `GetFeatures(entity_ids, feature_set)`,
`Rank(context, candidates[])`, `Rerank(scored_candidates, rules)`. Each has its own deadline from the
budget above.

## 5. Data model

| Data | Key | Store | Notes |
|---|---|---|---|
| Item metadata | `item_id` | Wide-column or document store + search index | Owner, language, region rights, policy labels |
| Item embeddings | `(model_version, item_id)` | ANN index (in memory) + object storage snapshots | **Versioned with the model**: query and item vectors must come from the same model |
| User recent history | `user_id` | Low-latency KV (sharded, replicated) | Last ~200 interactions, updated by the stream |
| Online features | `(entity, feature_view)` | KV store (Redis-class or wide-column) | User and item aggregates, latest value only |
| Offline features | `(entity, feature, event_time)` | Data lake tables | Full history for point-in-time training joins |
| Event log | partitioned by time | Kafka → data lake | Impressions, plays, watch time, with `rec_token` |
| Training examples | `(request_id, item_id)` | Data lake | Served features + labels joined later |
| Experiments | `(experiment, layer)` | Config service | Bucket ranges, parameters, start and end |

Online stores hold only the **latest** value per key and serve single-digit-millisecond reads; the
offline store holds **history** for training. Keeping those two consistent is the feature store's job
(§7.2). See [NoSQL Databases](../building-blocks/databases-nosql.md) and
[Caching](../building-blocks/caching.md).

## 6. High-level design

```mermaid
flowchart LR
    App["Client app"] --> GW["API gateway"]
    GW --> Orch["Recommendation orchestrator<br/>deadlines, fallbacks"]
    Orch --> CG1["Two-tower ANN<br/>retrieval"]
    Orch --> CG2["Co-visitation<br/>item to item"]
    Orch --> CG3["Follows, trending,<br/>fresh items"]
    Orch --> FS[("Online feature store")]
    Orch --> Rank["Ranking service<br/>multi-task model"]
    Rank --> RR["Re-ranker<br/>diversity, rules"]
    RR --> Orch
    App -->|"events"| EV[["Event stream"]]
    EV --> SP["Stream processor<br/>real-time features"]
    SP --> FS
    EV --> Lake[("Data lake<br/>logs, offline features")]
    Lake --> Train["Training pipelines"]
    Train --> Reg[("Model registry")]
    Reg -.-> Rank
    Reg -.-> CG1
```

**Serving path.**

1. The orchestrator loads the user's context: recent history, session events, user features, and
   experiment assignments.
2. It fans out to **candidate sources in parallel**, each with a quota and a deadline: two-tower ANN
   (~1,000), co-visitation from recent watches (~500), subscriptions (~200), trending in region
   (~200), fresh uploads (~100). Results are unioned and deduped.
3. **Filters** remove watched items (a per-user Bloom filter of the watch history, see
   [Probabilistic Data Structures](../building-blocks/probabilistic.md)), unavailable and
   policy-blocked items. A **pre-ranker** (dot product or a tiny model) keeps the top 500.
4. **Feature assembly** joins user, item and user×item features (for example "has this user watched
   this creator before").
5. The **ranker** predicts several objectives per candidate (click, expected watch time, like,
   dismiss) and combines them into one score.
6. The **re-ranker** enforces diversity, freshness boosts, creator caps and business rules, then
   returns 20 items with `rec_token`s. The impression list and served features are logged.

**Learning path.** Events flow to a stream processor (real-time counters and session features) and
to the lake. Training pipelines join impressions with labels that arrive later (watch time is known
only after the session), train candidate and ranking models, evaluate them offline, and publish to the
registry. New models go through shadow scoring and an A/B test before full rollout.

```mermaid
sequenceDiagram
    participant C as Client
    participant O as Orchestrator
    participant U as User tower
    participant A as ANN index
    participant F as Feature store
    participant K as Ranker
    participant X as Re-ranker
    C->>O: GET recommendations
    O->>F: user features, recent history
    O->>U: embed user from history and context
    U-->>O: 128-d user vector
    par candidate sources
        O->>A: top 1000 nearest items
    and
        O->>O: co-visitation, follows, trending
    end
    O->>O: union, filter watched and blocked, pre-rank to 500
    O->>K: rank 500 with features, 5 batches
    K-->>O: multi-objective scores
    O->>X: re-rank for diversity and rules
    X-->>O: 20 items
    O-->>C: items with rec tokens
    O->>O: log impressions and served features
```

## 7. Deep dives

### 7.1 Candidate generation: two towers, ANN and multiple sources

Covington, Adams and Sargin's 2016 YouTube paper split the problem into **candidate generation**,
which selects a few hundred videos from millions, and **ranking**, which scores those few hundred
with many more features. Candidate generation was framed as extreme multiclass classification ("which
video will this user watch next?") trained with sampled negatives, and served by nearest neighbor
search in the learned dot-product space. The ranking model predicted expected watch time using
weighted logistic regression, and the paper's "example age" feature let the model learn the strong
preference for fresh content. Most of today's designs are refinements of that blueprint.

**Two-tower model.** A **user tower** maps user history and context to a vector \(u\); an **item tower**
maps item ID, metadata and content embeddings to a vector \(v\). Relevance is \(u \cdot v\). The towers
never see each other's inputs, which is exactly what makes retrieval cheap: precompute every \(v\),
index them, and at request time compute one \(u\) and run an ANN query. Training uses in-batch
negatives (other items in the batch), which over-penalizes popular items because they appear as
negatives more often; Yi et al. (RecSys 2019, YouTube) correct this by subtracting the log of each
item's estimated sampling probability, with frequencies estimated from the stream.

**Why multiple sources?** A single embedding space smooths over things users care about. Each source
covers a gap:

| Source | Strength | Weakness |
|---|---|---|
| Two-tower ANN | Personalized, generalizes to unseen combinations | Blurs niche intents; depends on embedding freshness |
| Item-to-item co-visitation ("watched X then Y") | Precise, strong for "watch next", easy to explain | Needs history; popularity dominated |
| Matrix factorization / collaborative filtering | Strong for users with rich history | Cold start; batch-trained |
| Follows / subscriptions | High intent | Narrow; can trap users |
| Trending in region and topic | Timely, covers cold users | Not personalized |
| Fresh uploads | Gives new items exposure | Low precision without engagement data |

**Merging.** Give each source a quota and let the pre-ranker reconcile, rather than comparing raw
scores across sources (they are not on one scale). Log the source in the `rec_token` so you can
measure each source's contribution and turn off ones that add latency without wins.

**ANN index.** HNSW in memory is the default at 100M items (see
[Search & Inverted Indexes](../building-blocks/search.md) for HNSW and IVF-PQ details). Filtering by
region rights inside the ANN query is tricky when the filter is selective; partition the index by
large regions or over-fetch and post-filter. Measure ANN recall against exact search on sampled
queries: an index quietly at 85% recall is a hidden quality regression.

**Freshness of the index.** Item embeddings change when the item tower is retrained. Rebuild the full
index per model version and swap atomically; between rebuilds, insert new items incrementally (HNSW
supports inserts) using the current model's item tower. **Never mix vectors from two model versions**
in one index, and serve the user tower of the same version: a v12 user vector against v11 item
vectors returns nonsense with no error. The registry treats `(user tower, item index)` as one
deployable unit.

### 7.2 Ranking, the feature store and training-serving skew

The ranker sees ~1,000 features: user aggregates (watch time by topic over 7 days), item aggregates
(CTR in the last hour), cross features (user's affinity to this creator), context (device, time),
and embeddings. Modern rankers are **multi-task**: they predict click, watch time, like, share and
dismiss, then combine them with tuned weights. YouTube's 2019 "watch next" paper used multi-gate
mixture-of-experts for several objectives and a separate shallow tower to model position bias.

**Training-serving skew** is the most common way a recommender silently underperforms. Three causes:

1. **Different code** computes the feature offline (a SQL job) and online (a service), with subtly
   different logic, defaults or time zones.
2. **Time travel (label leakage)**: the training join uses a feature value computed *after* the
   impression happened, for example an item's CTR including the click you are trying to predict.
3. **Staleness mismatch**: offline features are exact; online ones lag by minutes, so the model
   learned on information it will not have at serving time.

| Approach | How | Pros | Cons |
|---|---|---|---|
| Two implementations | Batch SQL for training, service code for serving | Easy to start | Skew guaranteed eventually |
| Single feature definitions (feature store) | One definition compiles to a batch backfill and a streaming job; **point-in-time joins** by event timestamp | Consistent semantics, reuse across teams | Platform investment; streaming and batch still differ in edge cases |
| **Log served features** ("log and wait") | Serving logs the exact feature vector used; training joins it with labels later | Zero skew by construction | New features need weeks of logging before training; logging cost (§3) |

**Decision:** both of the last two. A feature store (Feast-style definitions, an online KV store
and an offline lake) for definition, discovery and backfills, and **served-feature logging** for the
production training set. Backfilled features are used to evaluate a candidate feature before it has
been logged long enough; once it is logged, training switches to logged values. Monitor skew directly:
sample requests, recompute features offline, and alert when distributions diverge.

**Real-time features** come from the event stream: a stream processor keeps windowed counters per
item (impressions, plays in the last 5 minutes and hour) and per user (topics watched this session),
writing to the online store. Two details matter. Use **event time with watermarks**, not processing
time, so a backlog replay does not inflate "last 5 minutes" counts. And make updates **idempotent**
(keyed by event id within the window, or exactly-once sinks) so a consumer restart does not
double-count; see [Data Pipelines](../patterns/data-pipelines.md) and the
[ad click aggregation case study](ad-click-aggregation.md), which solves the same windowing problem.

**Model freshness.** Interests and catalogs drift daily, so a stale ranker loses quality week over
week. Typical cadence: a full retrain daily on a sliding window, plus **incremental training**
(warm-starting from the previous checkpoint on the last hours of data) several times a day.
ByteDance's Monolith paper describes going further, with online training that pushes parameter
updates to serving within minutes, which matters most for sparse ID embeddings of new items and users.
Every model passes offline gates (AUC or log loss on a held-out recent day, calibration, slice
metrics) before shadow scoring, then an A/B test.

```mermaid
flowchart LR
    Logs[("Impressions with<br/>served features")] --> Join["Label join<br/>watch time, likes"]
    Join --> DS[("Training dataset<br/>negatives downsampled")]
    DS --> TR["Train or warm-start<br/>ranker"]
    TR --> Eval["Offline eval<br/>log loss, calibration, slices"]
    Eval -->|"pass"| Shadow["Shadow scoring<br/>on live traffic"]
    Shadow --> AB["A/B experiment"]
    AB -->|"win"| Prod["Promote in registry"]
    Eval -->|"fail"| Stop["Block and alert"]
```

The label join has a subtlety: watch time arrives minutes or hours after the impression. Wait a
fixed **attribution window** (for example 24 h) before emitting a training example, or emit early and
correct later. Downsampled negatives must be re-weighted, or the model's predicted probabilities are
inflated, which breaks any downstream logic (like multi-objective weighting or ads blending) that
assumes calibrated scores.

### 7.3 Re-ranking, position bias and feedback loops

The ranker scores items independently. A page is not a set of independent items: ten near-identical
videos from one creator each score high and together make a bad page.

**Diversity.** Greedy **maximal marginal relevance (MMR)**: pick items one by one, maximizing
\(\lambda \cdot \text{score}(i) - (1 - \lambda) \cdot \max_{j \in \text{picked}} \text{sim}(i, j)\),
where similarity comes from item embeddings or shared creator and topic. Add hard rules on top: at
most 2 items per creator per page, at least one fresh item, no more than 3 items in one topic.

**Business and policy rules** run last and are non-negotiable: region availability, age ratings,
blocked creators, borderline-content demotion. Keep them in a separately owned, auditable rule engine,
not buried in model features, because policy changes must take effect immediately.

**Feedback loops.** The model trains on what it showed. Items it never shows collect no positives,
so their predicted scores stay low, so they are never shown: popularity bias that compounds. Position
bias adds to it: slot 1 gets clicks partly because it is slot 1.

| Problem | Mitigation |
|---|---|
| Rich-get-richer popularity | Exploration slots (for example 3–5% of impressions for under-exposed items), sampling-bias correction in retrieval, creator-level exposure guardrails |
| Position bias | Log position; train with a position feature (set to a constant at serving) or a separate bias tower; randomize a small slice of traffic to estimate propensities |
| Selection bias in labels | Inverse propensity weighting using logged serving probabilities |
| Filter bubbles | Diversity constraints, topic exploration, explicit "not interested" signals weighted heavily |
| Optimizing a proxy (clicks) | Optimize watch time and satisfaction surveys; penalize dismissals and quick bounces |

Exploration has a measurable cost in short-term engagement; treat the exploration budget as a
deliberate investment, owned by someone, and measure its long-term return in holdout experiments.

### 7.4 Experimentation and cold start

**A/B testing infrastructure.** Assign users by `hash(user_id, layer_salt) mod 1000` into buckets.
Experiments in different **layers** (retrieval, ranking, UI) are orthogonal, so a user can be in one
experiment per layer at the same time, which is how large teams run hundreds of experiments at once.
Assignments are logged with every request so analysis can join on them.

How many users does a test need? For a two-sided test at 5% significance and 80% power, a common
approximation per arm is

$$
n \approx \frac{16 \sigma^2}{\delta^2}
$$

Watch time per user is highly skewed; say its standard deviation is 1.5x its mean. To detect a 0.5%
relative change: \(n \approx 16 \times 1.5^2 / 0.005^2 = 36 / (2.5 \times 10^{-5}) = 1.44 \times 10^6\)
users per arm. With 200M DAU that is under 1% of traffic per arm, which is why large platforms can
run many experiments in parallel. Variance reduction using pre-experiment behavior (CUPED-style
regression adjustment) cuts the required sample substantially.

- **Metrics**: one primary (for example watch time per DAU, or satisfied sessions), guardrails
  (latency, crash rate, diversity, creator coverage, complaint rate), and diagnostics per funnel
  stage (recall of the candidate stage, calibration of the ranker).
- **Duration**: at least one to two full weeks to cover weekly cycles and novelty effects.
- **Long-term effects**: keep a small **long-running holdout** that does not get new launches, to
  measure cumulative impact and catch changes that win short-term but hurt retention.
- **Interleaving** (mixing two rankers' results in one list and counting which one's items win
  engagement) detects ranking differences with far fewer users; use it to screen candidates before a
  full A/B test.
- **Two-sided markets**: changes that shift exposure between creators affect creators in both arms,
  which violates independence. Use creator-side experiments or cluster randomization for those.

**Cold start, users.** No history means the two-tower user vector is weak. Use context (country,
language, device, time, referrer), onboarding topic picks, and popular-in-region candidates. Because
the user tower consumes **session events** at request time, personalization improves after a handful
of interactions in the first session, without waiting for retraining. A contextual bandit over
coarse topics is a principled way to learn a new user's interests quickly.

**Cold start, items.** 500K new items/day have no engagement. The item tower must work from
**content features** (title and description embeddings, visual embeddings, creator history, language),
so a new item gets a meaningful embedding at upload and can be retrieved immediately. Give new items
an exploration budget: show them to a small, matched audience, measure early engagement, and let
the item's real signals take over as they accumulate. Measure "time to first 1,000 impressions" for
new items as a freshness SLO.

### 7.5 Generative recommenders: semantic IDs and what they replace

The newest production systems treat recommendation as sequence generation. Two ideas matter:

- **Semantic IDs.** Quantize each item's content embedding into a short tuple of codes (for example
  three or four tokens from small codebooks), so similar items share a prefix. The model then learns
  over a vocabulary of thousands of tokens instead of an embedding row for each of 100M items, and a new
  item inherits what the model knows about its prefix. That directly helps cold start.
- **Generative retrieval.** A transformer reads the user's history as tokens and generates the next
  items' semantic IDs with beam search, constrained to IDs that exist. There is no ANN index to keep in sync
  ([TIGER](https://arxiv.org/abs/2305.05065), 2023).

| System | What it replaced | Reported result |
|---|---|---|
| [OneRec](https://arxiv.org/abs/2506.13695), Kuaishou, 2025 | The whole cascade, end to end | Served 25% of QPS at 10.6% of the traditional pipeline's operating cost; app stay time +0.54% and +1.24% in its two apps |
| [PLUM](https://arxiv.org/abs/2510.07784), YouTube, 2025 | Retrieval, as a language model adapted to semantic IDs | Better retrieval than a heavily optimized production model with large embedding tables |
| [GenRecs Tokenization](https://engineering.fb.com/2026/10/19/ml-applications/genrecs-tokenization-transforming-ads-recommendation-at-meta-with-stable-model-vocabulary/), Meta ads, 2026 | Item IDs, in both retrieval and ranking models | +0.35% conversions, together with other model changes |

These are each company's own numbers on its own traffic. What does not change: policy filters, diversity
rules, served-feature logging, exploration and A/B tests. What does: serving looks like
[LLM inference](llm-serving.md) (GPU batches, KV cache, beam search inside a 200 ms budget), the
tokenizer becomes a versioned artifact like the item index (changing it invalidates the model), and
generated IDs must be checked against the live catalog.

**Decision:** keep the funnel, add generative retrieval as **one more candidate source** with its own quota
and `rec_token` label, and let an A/B test decide whether it earns a larger share. Use semantic IDs as
features in the existing ranker first; that is the cheapest way to get the cold-start benefit. Collapse the cascade
only if ranking compute, not feature fetching or organization, is what limits you.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks first |
|---|---|---|---|
| **v1** | 100K DAU, 100K items | Batch item-to-item co-visitation and popularity computed nightly, served from a KV store; simple heuristics | No personalization for new users; nightly staleness |
| **v2** | 10M DAU, 10M items | Two-tower retrieval + ANN, GBDT or small DNN ranker, feature pipelines in batch + a few streaming counters, A/B framework | Training-serving skew; ranker latency; index rebuild time |
| **v3** | 200M DAU, 100M items | Multi-source retrieval with quotas, multi-task DNN ranker, feature store + served-feature logging, incremental training, re-ranking service, layered experiments, exploration budget | Feature fetch bandwidth (solved by in-process item caches), embedding table size, experiment interference |
| **v4** | 1B+ users, multiple surfaces | Shared retrieval and feature platform across surfaces; near-real-time training for sparse embeddings; GPU ranking with larger sequence models over user history; generative retrieval on semantic IDs (§7.5); per-region serving cells | Cost of sequence models; organizational ownership of shared features |

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Feature store latency spike | Ranking deadline missed | Stage latency p99 | Per-feature defaults, serve with stale cached features, drop to pre-ranker order |
| Ranker down or overloaded | Empty or slow pages | Error rate, queue depth | Fallback to pre-ranker scores; precomputed per-user lists as last resort; never an empty page |
| Model/index version mismatch | Irrelevant retrieval, no errors | Retrieval quality canary (ANN recall, CTR by source) | Deploy user tower and item index as one versioned unit; refuse mismatched pairs |
| Training-serving skew | Gradual quality loss | Skew monitor comparing logged vs recomputed features | Served-feature logging, shared definitions |
| Bad model passes offline eval | Engagement drop | A/B guardrails, online metrics by slice | Shadow then canary rollout, instant rollback in registry |
| Stream processor lag or replay | Stale or double-counted real-time features | Consumer lag, counter anomalies | Event-time windows, idempotent updates, features carry freshness timestamps |
| Feedback loop narrowing content | Lower diversity, creator churn | Diversity and coverage metrics, long-term holdout | Exploration slots, diversity constraints, exposure guardrails |
| Data pipeline delivers partial day | Model trained on biased data | Row counts and label rates vs history | Data validation gates before training |
| Abuse: fake engagement to boost items | Polluted signals, bad recommendations | Anomaly detection on engagement sources | Filter suspicious events before training and real-time features |
| Hot item (viral video) | Hot keys in feature store | Key-level QPS | In-process item caches, replicate hot keys (see [Distributed Cache](distributed-cache.md)) |

## 10. Trade-offs and alternatives

| Decision | Option A | Option B | Guidance |
|---|---|---|---|
| Retrieval | Single two-tower source | Multiple sources with quotas | Multiple sources; measure each one's marginal contribution |
| Architecture | Retrieve-rank-rerank funnel | End-to-end generative model | Funnel by default; trial generative retrieval as one source (§7.5) |
| Ranking objective | Clicks | Watch time + satisfaction, multi-task | Click-only optimizes for clickbait; use richer objectives with guardrails |
| Feature consistency | Recompute offline | Log served features | Log served features for production training; backfills for exploration |
| Model updates | Daily batch | Continuous / online training | Daily + intraday warm starts; online training only where sparse ID freshness pays |
| Feature fetching | Remote store per candidate | In-process item cache + remote user features | In-process for item features at high QPS |
| Inference hardware | CPU | GPU | CPU for small models and simplicity; GPU once models grow to sequence/attention over long histories |
| Exploration | None | Fixed budget + bandits | Always some; size it with holdout experiments |

!!! tip "Principal's lens"
    - **The metric is the product decision.** Choosing "watch time + satisfaction with diversity
      guardrails" over "CTR" shapes the whole system more than any model architecture. Get product
      and policy leaders to own the objective explicitly.
    - **Data correctness beats model cleverness.** Most quality regressions come from skew, leakage,
      broken joins and silent pipeline failures. Invest in served-feature logging, data validation and
      skew monitors before the next model architecture.
    - **Version the funnel as a unit.** User tower, item index, ranker and feature definitions have
      compatibility constraints. A registry that deploys them together and rolls back together prevents
      the worst class of silent failures.
    - **Feedback loops are long-term risks with short-term costs to fix.** Exploration and diversity
      lose a little engagement this week to avoid a narrow, stale catalog next year. Someone senior
      must defend that budget with long-term holdout data.
    - **Platform, not per-surface stacks.** Home, watch-next, search and notifications all need
      retrieval, features and experimentation. Shared platforms with per-surface models avoid N
      inconsistent copies of user features.

## 11. Interview follow-ups

??? question "Why not just run the ranking model over the whole catalog?"
    100M items × 60K QPS is \(6 \times 10^{12}\) scorings per second, about 200,000x the ranking
    budget computed above. The funnel exists because cost scales with candidates scored. Cheap
    retrieval (precomputed item vectors plus ANN) narrows to thousands; expensive models run on
    hundreds.

??? question "Your offline AUC improved but the A/B test is flat. What could be wrong?"
    Training-serving skew (the model used features that differ or lag online), label leakage that
    inflated offline metrics, the offline metric not reflecting the online objective (AUC on clicks vs
    watch time), position bias in the evaluation data, or re-ranking rules overriding the ranker's
    differences. Check skew monitors, recompute offline metrics on logged served features, and inspect
    per-slice results.

??? question "How do you make a video uploaded one minute ago recommendable?"
    Compute its embedding from content features with the item tower at upload, insert it into the ANN
    index incrementally (or a small "fresh items" index scanned exactly), and add a fresh-content
    candidate source with an exploration budget. Real-time counters then pick up its early engagement
    within seconds, and the ranker uses them.

??? question "Should we replace the funnel with one generative model?"
    Not as a first step. Add generative retrieval over semantic IDs as another candidate source and
    measure its marginal contribution. Kuaishou reports an end-to-end model serving a quarter of its
    traffic at much lower operating cost, so the direction is real, but you take on LLM-style serving,
    a tokenizer that must be versioned with the model, and you still need policy filters, diversity
    rules and exploration around it.

??? question "How do you prevent training-serving skew?"
    Single feature definitions that compile to both batch and streaming jobs, point-in-time correct
    joins, and logging the exact features used at serving time so the production training set is built
    from them. Monitor by sampling requests and comparing logged feature values with offline
    recomputation.

??? question "What happens to the page if the ranker is down?"
    The orchestrator's deadline expires, and it falls back to the pre-ranker order (or to the
    candidate sources' own scores), still applying filters and business rules. As a last resort, serve
    a precomputed list per user or popular-in-region items. Never return an empty page, and track
    fallback rate as an SLI.

??? question "How do you avoid the system only ever recommending popular items?"
    Correct sampling bias in retrieval training, reserve exploration slots for under-exposed items,
    add diversity and creator-exposure constraints in re-ranking, model position bias, and use
    inverse propensity weighting. Measure catalog coverage and long-term holdouts.

??? question "How large an A/B test do you need to detect a 0.5% change in watch time?"
    Using \(n \approx 16\sigma^2/\delta^2\) with relative standard deviation 1.5 and relative effect
    0.005: \(16 \times 2.25 / 0.000025 \approx 1.44\)M users per arm, before variance reduction. Run at
    least one to two weeks for weekly seasonality and novelty, and keep long-term holdouts.

## References

- Covington, Adams and Sargin, [Deep Neural Networks for YouTube Recommendations](https://research.google/pubs/deep-neural-networks-for-youtube-recommendations/), RecSys 2016.
- Yi et al., [Sampling-Bias-Corrected Neural Modeling for Large Corpus Item Recommendations](https://research.google/pubs/sampling-bias-corrected-neural-modeling-for-large-corpus-item-recommendations/), RecSys 2019.
- Zhao et al., [Recommending What Video to Watch Next: A Multitask Ranking System](https://research.google/pubs/recommending-what-video-to-watch-next-a-multitask-ranking-system/), RecSys 2019.
- Cheng et al., [Wide & Deep Learning for Recommender Systems](https://arxiv.org/abs/1606.07792), 2016.
- Naumov et al., [Deep Learning Recommendation Model for Personalization and Recommendation Systems (DLRM)](https://arxiv.org/abs/1906.00091), 2019.
- Liu et al., [Monolith: Real Time Recommendation System With Collisionless Embedding Table](https://arxiv.org/abs/2209.07663), 2022.
- Rajput et al., [Recommender Systems with Generative Retrieval (TIGER)](https://arxiv.org/abs/2305.05065), NeurIPS 2023.
- Kuaishou, [OneRec Technical Report](https://arxiv.org/abs/2506.13695), 2025; Google, [PLUM: Adapting Pre-trained Language Models for Industrial-scale Generative Recommendations](https://arxiv.org/abs/2510.07784), 2025.
- Gomez-Uribe and Hunt, [The Netflix Recommender System: Algorithms, Business Value, and Innovation](https://doi.org/10.1145/2843948), ACM TMIS 2015.
- Malkov and Yashunin, [Efficient and robust approximate nearest neighbor search using Hierarchical Navigable Small World graphs](https://arxiv.org/abs/1603.09320).
- Uber Engineering, [Meet Michelangelo: Uber's Machine Learning Platform](https://www.uber.com/blog/michelangelo-machine-learning-platform/) (feature store and ML platform).
- [Feast documentation](https://docs.feast.dev/) (open-source feature store).
- Related on this site: [Search & Inverted Indexes](../building-blocks/search.md), [Data Pipelines](../patterns/data-pipelines.md), [Caching](../building-blocks/caching.md), [News Feed](news-feed.md), [Ad Click Aggregation](ad-click-aggregation.md), [Deployment & Release Engineering](../operations/deployment.md).
