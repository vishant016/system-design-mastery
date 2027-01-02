# Design Search Autocomplete (Typeahead)

!!! abstract "The problem in one minute"
    As a user types into a search box, show the top 5–10 completions for the current prefix, ranked by
    popularity (and optionally freshness and personal history), fast enough that suggestions keep up with
    typing — under about 100 ms end to end. The system is a classic **read-heavy, precompute-everything**
    design: an offline pipeline aggregates query logs into a prefix → top-k map, which is loaded into memory
    on a fleet of serving nodes sharded by prefix. A streaming path adds trending queries within minutes, a
    filtering layer keeps offensive or harmful suggestions out, and the client does a surprising amount of the
    latency work through debouncing and caching. The hard parts are memory layout, the freshness/cost trade-off
    of rebuilding, and policy.

## 1. Clarify the problem

| Question | Why it matters | Assumed answer |
|---|---|---|
| Suggest completions of past queries, or entities (people, products)? | Data source and ranking | Past queries for web search; entity typeahead mentioned as a variant |
| Match prefix only, or also infix/fuzzy ("yrok" → "new york")? | Index structure | Prefix of the full query, with a spelling-tolerant fallback later |
| How many suggestions? | Size of top-k lists | 10 stored, 5–8 shown |
| How fresh must popularity be? | Batch vs streaming | Daily baseline, trending within ~10 minutes |
| Personalized? | Per-user data on the hot path | Yes, blend in the user's recent searches |
| Languages and regions? | Separate indexes, normalization | Many languages; suggestions vary by country |
| Scale? | Sizing | 2B searches/day |
| Policy requirements? | A filtering subsystem that must act fast | Remove hateful, sexual, violent, personally identifying and legally ordered suggestions |

## 2. Requirements

**Functional**

- Given a prefix (and locale, and optionally the user), return up to 10 ranked completions.
- Rankings reflect aggregate popularity, with recency boost for trending queries.
- Personal recent searches appear first when they match.
- Suggestions that violate policy never appear; removals take effect within minutes.

**Non-functional**

- **Latency**: p99 server time < 20 ms; perceived end-to-end < 100 ms on broadband.
- **Availability**: 99.99% — but degrade gracefully: if suggestions fail, the search box still works.
- **Scalability**: hundreds of thousands of QPS, with heavy skew to short prefixes.
- **Freshness**: daily for the long tail, minutes for trending.
- Suggestions may be slightly stale or inconsistent across replicas: eventual consistency is fine.

**Out of scope**: the search results themselves ([search engine](search-engine.md)), spelling correction
in depth, ads in suggestions.

## 3. Back-of-the-envelope estimates

- **Searches**: 2 × 10⁹/day. An average query is ~20 characters, but clients do not send a request per
  keystroke: with debouncing and client caching, assume ~6 suggestion requests per search.
- **Suggestion QPS**: \( 2 \times 10^9 \times 6 / 10^5 = 120{,}000 \) QPS average, ~300K QPS peak.
  CDN/browser caching of non-personalized short prefixes can absorb a meaningful share of that.
- **Logged queries**: 2B/day × ~50 bytes (query + locale + timestamp + coarse metadata) ≈ 100 GB/day raw logs.
- **Distinct queries**: perhaps 30–40% of daily queries are distinct strings, many seen once. Keep only
  queries seen at least N times across a window (privacy and quality both demand a threshold); assume
  **100M candidate queries** per large locale after thresholding.
- **Index size**: the number of distinct prefixes is bounded by total characters of candidates but heavily
  shared. Cap stored prefix length at ~25 characters and only store prefixes with traffic; assume ~500M
  prefix entries across all locales. Each entry holds 10 (query_id, score) pairs ≈ 10 × 12 bytes = 120 bytes,
  plus key and overhead ≈ 150 bytes (conservative — the compact layout in 7.3, 4-byte ids and 2-byte
  scores, roughly halves the list part):

$$
5 \times 10^{8} \times 150\ \text{B} \approx 75\ \text{GB}
$$

  Plus a query-id → string dictionary: 100M × ~30 bytes ≈ 3 GB per large locale. This fits in RAM on a few
  large machines; sharding by prefix makes each shard comfortably small and gives room for replicas.
- **Serving fleet**: at ~50K QPS per node for in-memory lookups, 300K QPS peak needs ~6 nodes of
  compute — but you deploy by shard × replica × region. E.g. 8 shards × 3 replicas × 4 regions = 96 nodes,
  mostly for availability and locality, not CPU.

!!! info "Latency budget"
    Typing speed is ~3–5 characters per second, so a keystroke arrives every 200–300 ms. Suggestions that
    take longer than that are stale before they render. A 100 ms budget splits roughly as: 20–50 ms network
    to the nearest edge, 5–20 ms edge to serving region, < 10 ms server compute, and the rest for rendering.
    See [latency numbers](../foundations/latency-numbers.md).

## 4. API design

```http
GET /v1/suggest?q=new%20yo&locale=en-US&cursor_pos=6&client=web&v=20261226
Cookie: <session, optional>

200 OK
Cache-Control: private, max-age=300
{
  "q": "new yo",
  "suggestions": [
    { "text": "new york times", "type": "query" },
    { "text": "new york weather", "type": "query" },
    { "text": "new york knicks", "type": "query", "trending": true },
    { "text": "new year's eve 2026", "type": "personal" }
  ],
  "index_version": "2026-12-26T04"
}
```

Notes:

- `v`/`index_version` make responses cacheable and safely invalidated: a new index version changes the URL
  the client uses for cache keys.
- Personalized responses are `private` (browser-cacheable only). Non-personalized responses for short prefixes
  can be `public` and served from the CDN.
- The suggestion click is logged separately (`POST /v1/suggest/feedback`) because "shown but ignored" vs
  "chosen" is the most valuable ranking signal.

## 5. Data model

| Data | Shape | Store | Notes |
|---|---|---|---|
| Raw query log | (timestamp, normalized query, locale, region, user_hash, chosen_suggestion) | Partitioned log → data lake | Retained briefly in raw form; aggregated for privacy |
| Query stats | (locale, query) → counts per day, decayed score | Columnar tables in the warehouse | Input to the index build |
| Serving index | (locale, prefix) → top-10 [(query_id, score)] | In-memory on serving nodes, built as immutable files | Loaded atomically per version |
| Query dictionary | query_id → text | In-memory per shard | Avoids storing strings in every prefix list |
| Trending overlay | (locale, prefix) → recent boosts | In-memory, refreshed every few minutes | Small; merged at query time |
| Personal history | user → last N queries | KV store (or client-side) | Low volume per user, encrypted |
| Blocklist | patterns, exact queries, entity rules | Replicated config, pushed to all nodes | Must propagate in minutes |

### Trie with top-k at nodes vs prefix hash table

```mermaid
flowchart TB
    R["root"]
    N["n<br/>top: netflix, news, nba"]
    NE["ne<br/>top: netflix, news, new york"]
    NEW["new<br/>top: news, new york, new balance"]
    NEWY["new y<br/>top: new york, new year"]
    NB["nb<br/>top: nba, nba scores"]
    R --> N
    N --> NE
    N --> NB
    NE --> NEW
    NEW --> NEWY
```

A naive trie answers "top 10 completions of p" by walking to p's node and traversing the whole subtree —
fine for a toy, hopeless when "s" has 10 million descendants. The fix is to **precompute and cache the
top-k at every node**, so a query is a walk of |p| steps plus reading one list. At that point, the
trie's tree structure is only helping you *build* the index; for serving, a flat **prefix hash table**
(prefix → top-k list) gives the same answer in one lookup.

| Aspect | Trie with top-k at nodes | Prefix hash table (prefix → top-k) |
|---|---|---|
| Lookup cost | O(\|p\|) pointer chasing, cache-unfriendly | O(1) hash lookup |
| Memory | Node overhead (children maps, pointers) can dominate; compress with a radix trie or FST | Key strings repeated, but compact flat arrays; easy to mmap |
| Build | Natural bottom-up merge of children's top-k | Same build (via a trie or a sort), emitted as key → list |
| Fuzzy/typo tolerance | Natural: walk neighboring branches within edit distance | Hard; needs a separate structure |
| Sharding | By subtree (prefix ranges) | By prefix hash or range |
| Updates in place | Possible but contended (top-k changes ripple to ancestors) | Rebuild and swap |

**Decision**: build with a trie (or sort-based aggregation) offline, **serve from an immutable, memory-mapped
prefix → top-k table** (or a compressed finite-state transducer if memory is tight). Updates happen by
building a new version and swapping atomically, never by mutating live structures.

## 6. High-level design

```mermaid
flowchart LR
    U["Browser / app<br/>debounce + local cache"]
    CDN["CDN edge<br/>caches public short prefixes"]
    GW["Suggest frontend<br/>fan-out + merge + filter"]
    subgraph SERVE["Serving shards (in-memory)"]
        S1["Shard a-f"]
        S2["Shard g-m"]
        S3["Shard n-z + other scripts"]
    end
    TR["Trending overlay"]
    PH["Personal history store"]
    BL["Policy blocklist"]
    LOG["Query + click log stream"]
    STR["Stream aggregator<br/>windowed counts"]
    LAKE[("Data lake")]
    BUILD["Daily index build<br/>aggregate, rank, filter"]
    ART[("Versioned index files")]

    U --> CDN --> GW
    GW --> S1
    GW --> S2
    GW --> S3
    GW --> TR
    GW --> PH
    GW --> BL
    U -->|"searches and clicks"| LOG
    LOG --> STR --> TR
    LOG --> LAKE --> BUILD --> ART
    ART -->|"load new version"| SERVE
```

**Read path.** The client debounces keystrokes, checks its local cache, and sends `GET /suggest`. Public
short-prefix responses may be answered by the CDN. Otherwise the frontend routes to the shard owning the
prefix, fetches the user's recent matching queries and the trending overlay in parallel, merges, applies the
policy filter, and returns. Every external call has a tight timeout; missing personal or trending data just
means a less-tailored answer.

**Write path (offline).** Searches and suggestion clicks stream into a log. A daily batch job aggregates
counts over a window with time decay, applies quality and privacy thresholds and policy filters, computes
top-k per prefix, and writes immutable index files per shard. Serving nodes download, verify and atomically
swap to the new version. A streaming job computes windowed counts for the last minutes/hours to detect
trending queries and publishes a small overlay.

```mermaid
sequenceDiagram
    participant C as Client
    participant F as Suggest frontend
    participant S as Prefix shard
    participant P as Personal history
    participant T as Trending overlay
    C->>C: keystroke, wait 50 ms debounce, check local cache
    C->>F: GET suggest q=new yo
    par lookups with 15 ms timeouts
        F->>S: top10 for prefix new yo
        S-->>F: ranked query ids and scores
    and
        F->>P: recent queries for user matching new yo
        P-->>F: new year's eve 2026
    and
        F->>T: boosts for prefix new yo
        T-->>F: new york knicks plus 3x
    end
    F->>F: merge, dedupe, apply blocklist, take top 8
    F-->>C: suggestions with cache headers
    C->>C: render if prefix still matches input
```

## 7. Deep dives

### 7.1 Data collection and the index build

The pipeline, in stages ([data pipelines](../patterns/data-pipelines.md)):

1. **Normalize** each logged query: Unicode normalization ([NFKC](https://www.unicode.org/reports/tr15/)),
   case folding, whitespace collapsing, stripping trailing punctuation. Without this, "New York", "new  york"
   and "new york " compete as three different suggestions.
2. **Aggregate** counts per (locale, region, query) per day.
3. **Score** with time decay so last week matters more than last year:

$$
\text{score}(q) = \sum_{d=0}^{D} c_d(q) \cdot e^{-\lambda d}
$$

   where \( c_d \) is the count d days ago. A half-life of ~7 days (\( \lambda = \ln 2 / 7 \)) is a reasonable
   start. Add signals: click-through rate on the suggestion (popular but never chosen suggestions demote),
   query success (did the user click a result?), and length normalization.
4. **Threshold**: drop queries below a minimum count or minimum number of distinct users. This is both a quality
   filter (removes junk) and a privacy control (a query typed by one person — say, containing their address —
   must never be suggested to others).
5. **Filter** through policy classifiers and blocklists (7.4).
6. **Build top-k per prefix**: for each query, emit (prefix, query, score) for each prefix up to the cap; group by
   prefix and keep the top 10 with a bounded heap. This is a textbook MapReduce/Spark job — the prefix emission
   blows data up ~20×, so combine early (a map-side top-k per prefix).
7. **Package** per shard into immutable files with a checksum and version, then **canary**: load on a few
   nodes, compare suggestion diffs for the top 100K prefixes against yesterday, and alert on large unexpected
   changes before rolling out.

Daily vs weekly rebuilds: weekly is cheaper and was common historically; daily is the norm when trends matter.
With a streaming overlay, the full rebuild cadence becomes a cost knob rather than a freshness requirement.

### 7.2 Real-time trending

The daily build cannot surface "earthquake" twenty minutes after it happens. A streaming job reads the query
log, keeps sliding-window counts (5 min, 1 h) per normalized query, and compares them with the query's
baseline from the daily index. A query whose short-window rate is many times its baseline is **trending**.

- Counting every distinct query exactly is memory-expensive; use a [count-min sketch](../building-blocks/probabilistic.md)
  for approximate counts plus a heavy-hitters structure for candidates, as in [leaderboard & top-K](leaderboard-top-k.md).
- The output is small (thousands of trending queries per locale), so it is published as an overlay:
  prefix → [(query, boost)] for each prefix of each trending query.
- Merge at query time: re-sort the union of the shard's top-10 and the overlay. A pure multiplier (base score × boost) is not enough: a brand-new query like "earthquake" has a near-zero base score, so give overlay entries a score derived from their short-window rate, e.g. final = max(base, base × boost, trend score), calibrated so a strong trend can enter the top-k.
- **Trending is the most abuse-prone path**: coordinated groups can push a phrase. Require diversity of users,
  regions and networks before boosting, and send trending candidates through the strictest policy filter —
  arguably with human review for some categories.

### 7.3 Serving: memory, sharding and hot prefixes

**Sharding by prefix.** Route each request by its prefix so that one shard answers it. Two choices:

| Strategy | Pros | Cons |
|---|---|---|
| Range by first characters (a–f, g–m, …) | Simple; contiguous subtrees | Uneven: "s" and "c" are huge in English, "x" is tiny; scripts differ by locale |
| Range with split points chosen from traffic and size | Balanced | Needs a routing map and re-splitting over time |
| Hash of the first N characters | Even distribution | Lose subtree locality (fine for a flat hash table) |

Use **ranges with data-driven split points** computed during the build (so each shard holds similar bytes and
traffic), published together with the index version — the same idea as range partitioning in
[partitioning](../building-blocks/partitioning.md). Since the index is only ~75 GB, another valid option is
**no sharding at all**: replicate the whole index on every node with 128–256 GB RAM. That removes routing
entirely and is often the right answer until the index outgrows one machine.

**Hot prefixes.** Single-character and two-character prefixes receive a disproportionate share of traffic.
They are also the most cacheable: their answers barely change and are not personalized much. Cache them at
the CDN and in the frontend's local memory; the shard sees mostly longer, rarer prefixes.

**Memory layout.** Store strings once in a dictionary; prefix entries hold 4-byte query ids and 2-byte
quantized scores; the table is a sorted array or perfect hash in a memory-mapped file. Memory-mapping lets a
new version load in the background and swap with a pointer flip, and lets the OS page cache share it across
processes. Avoid per-node object overhead (a Java `HashMap` of `String` objects can be 5–10× larger than the
raw data).

### 7.4 Client-side latency work

Most of the latency budget is on the client and network, so the client is part of the design:

- **Debounce** 30–100 ms: send only after a short pause. Lower values feel snappier but multiply QPS.
- **Cancel or ignore stale responses**: a response for "new y" arriving after the user typed "new yo" must not
  overwrite newer results. Tag requests with the prefix and render only if it still matches the input.
- **Local cache** keyed by (prefix, index_version). Backspacing is free. Prefetch: when "new" returns, the
  client can filter its results locally for "new " while waiting.
- **HTTP caching**: `Cache-Control: max-age` of minutes for non-personalized prefixes ([MDN](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cache-Control)).
- **Connection reuse** (HTTP/2 or HTTP/3) to avoid a TLS handshake per keystroke; warm the connection when the
  search box gains focus.
- **IME composition**: for languages typed through input methods (Chinese, Japanese), do not query on
  intermediate composition states; wait for `compositionend` or query with the composed text.

### 7.5 Filtering offensive and harmful suggestions

Autocomplete is a product that *speaks* for the company: a suggestion appears without the user asking for it.
Policies typically exclude sexually explicit, hateful, violent, dangerous, and personally identifying
suggestions, and those subject to legal removal (Google documents its
[autocomplete policies](https://support.google.com/websearch/answer/7368877)).

Defense in depth:

1. **Build time**: classifiers and blocklists over candidate queries; thresholds on distinct users.
2. **Serve time**: a fast blocklist check (exact strings, token patterns, entity + term combinations) on every
   response, so a removal takes effect when the blocklist propagates (minutes) rather than at the next index
   build (a day).
3. **Prefix sensitivity**: some prefixes (a person's name) should get only conservative suggestions;
   maintain a list of sensitive entities with stricter rules.
4. **Feedback loop**: a "report inappropriate prediction" control feeds human review.

The blocklist is configuration pushed to every node; treat pushing it as a deploy (versioned, validated,
canaried), because a bad regex that blocks everything is an outage.

### 7.6 Personalization and multi-language

**Personalization** that matters most is simple: the user's own recent searches. Keep the last ~100 queries
per user (encrypted, with a user-visible delete control), match by prefix, and place matches at the top.
Store them client-side when possible — it removes a network hop and a privacy liability. Server-side
personalization beyond that (location, language, interests) is applied as re-ranking features on the merged
candidate list, never by building a per-user index.

**Multi-language**: build a separate index per locale (or per language × country), because "fútbol"
suggestions differ by country and scripts have different prefix semantics. Normalization differs (accent
folding helps Spanish users who type without accents but hurts in languages where accents change meaning),
CJK has no spaces (prefix of characters works; for Japanese also support kana readings), and some markets type
in transliteration ("namaste" in Latin script for Hindi) — map transliterated prefixes to native-script
suggestions with a transliteration model as a separate candidate source.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks first |
|---|---|---|---|
| v1 | 100 QPS | SQL `LIKE 'prefix%'` on a queries table with an index, ordered by count | Sorting large candidate sets per request; stale counts |
| v2 | 10K QPS | Nightly job builds prefix → top-10 table into Redis or an in-memory service; client debounce | Rebuild time grows; Redis memory; no trending |
| v3 | 300K QPS, many locales | Immutable mmapped index per locale, sharded by data-driven ranges, CDN for short prefixes, streaming trending overlay, policy service, personal history, canaried index rollouts | Policy and abuse, not throughput, become the hard problems |

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Bad index build (bug, corrupt input) | Garbage or empty suggestions everywhere | Canary diff against previous version, null-rate checks | Never auto-promote without diff checks; keep last good version for instant rollback |
| Offensive suggestion goes live | Reputational and legal damage | User reports, monitoring of trending path | Serve-time blocklist with minutes-level propagation, stricter rules for trending |
| Shard down | Prefixes in that range return nothing | Error rate per shard | Replicas per shard; frontend falls back to partial answer or nothing (search still works) |
| Personal history store slow | Latency blowup | p99 per dependency | Hard timeouts (10–15 ms) and drop the personal component |
| Trending manipulation | Spam suggestions | Unusual user/IP concentration | User diversity thresholds, rate-limited contribution per user, human review |
| Cache serving old version after a removal | Removed suggestion still visible | Audit sampling | Version in cache key; short max-age; serve-time blocklist applies even to cached frontends |
| Traffic spike (major event) | Shards overloaded on a few prefixes | QPS per prefix | CDN caching, frontend hot-prefix cache, load shedding of personalization |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why / when to switch |
|---|---|---|---|
| Serving structure | Flat prefix → top-k table | Live trie with top-k | Trie when you need fuzzy matching or in-place updates |
| Freshness | Daily build + streaming overlay | Fully streaming index | Streaming everything is costly and makes policy review harder |
| Sharding | Data-driven prefix ranges | Full replication | Replicate fully while the index fits in RAM |
| Ranking | Decayed popularity + CTR + trending boost | Learned ranking model | ML ranking pays off at large scale with click data; adds latency |
| Personalization | Recent history, client-side where possible | Server-side per-user models | Privacy, complexity |
| Fuzzy matching | Fallback path for zero-result prefixes | Always fuzzy | Fuzzy everywhere costs latency and adds odd suggestions |

!!! tip "Principal's lens"
    - **Precompute because the read/write ratio allows it.** Popularity shifts slowly relative to request rate;
      any design that computes top-k at request time is spending money to be slower.
    - **Index builds are deploys.** A new index version changes what millions of users see. Version it, canary
      it, diff it, and make rollback a pointer swap. Most real incidents in this system are bad data, not
      crashed servers.
    - **Policy is the product's hardest requirement.** Engineering can deliver 10 ms lookups in a quarter; a
      trustworthy policy pipeline with legal removals, sensitive-entity handling and abuse defense takes
      ongoing cross-functional ownership. Design the serve-time override path first.
    - **Graceful degradation is the availability strategy.** Suggestions are an enhancement. Every dependency
      gets a timeout, and the absence of suggestions should be invisible rather than an error.
    - **Privacy by construction**: thresholds on distinct users, short raw-log retention, and user-deletable
      history are cheaper to build in than to retrofit after an incident.

## 11. Interview follow-ups

??? question "How do you support typos, like 'amzon' → 'amazon'?"
    Add a fallback path when the exact prefix has few results: generate candidates within edit distance 1–2
    of the prefix (a trie or FST supports bounded-edit-distance traversal efficiently; alternatively use a
    symmetric-delete index), score by popularity discounted by edit distance, and merge. Keep it off the
    common path to protect latency.

??? question "Why not compute the top-k at request time from the trie?"
    Because traversing the subtree of a short prefix touches millions of nodes. Caching top-k at each node
    turns an O(subtree) query into O(|prefix|), at the cost of memory and a rebuild on popularity changes —
    a trade worth making when reads outnumber popularity changes by orders of magnitude.

??? question "How do you remove a suggestion immediately for legal reasons?"
    Add it to the serve-time blocklist, which is replicated to every frontend within minutes and applied to
    every response, including those from caches that sit behind the frontend. Then also exclude it from the
    next index build. Purge CDN entries for affected prefixes if public caching is used.

??? question "How would you design entity typeahead (e.g. searching for people on a social network)?"
    The candidate set is entities, not queries, and ranking is personal (friends first). A common design keeps
    a small per-user index of first-degree connections (fetched on page load and searched client-side) and a
    global prefix index for everyone else, merged by a frontend. Facebook described this layered approach in
    [The Life of a Typeahead Query](https://engineering.fb.com/2010/05/17/web/the-life-of-a-typeahead-query/).

??? question "Would you use a language model to generate suggestions?"
    Not on the keystroke path by default: a 20 ms p99 and hundreds of thousands of QPS make a model call per
    request slow and expensive, and generated text needs the same policy review as logged queries. Use models
    offline instead: to generate and score candidates for rare prefixes, classify policy risk and cluster
    near-duplicates, then ship the results in the same immutable index. A small model at request time can
    pay off for long, unseen prefixes, behind a timeout and the serve-time filter.

??? question "What is the effect of halving the debounce interval?"
    Roughly up to double the request rate for fast typists, with diminishing latency benefit because typing
    gaps are already 200–300 ms. Measure: user-perceived latency (time from keystroke to render) vs QPS cost.
    Local prefix filtering often gives the latency benefit without the extra requests.

??? question "How do you keep replicas consistent when a new index version rolls out?"
    You do not need strict consistency, but you want a user's consecutive requests not to flip between
    versions. Include the version in responses and cache keys, roll out region by region, and optionally pin a
    session to a version via the frontend. Old and new versions coexist briefly; that is acceptable.

## References

- Facebook Engineering, [The Life of a Typeahead Query](https://engineering.fb.com/2010/05/17/web/the-life-of-a-typeahead-query/).
- Google, [How Google autocomplete works in Search](https://blog.google/products-and-platforms/products/search/how-google-autocomplete-works-search/) and [autocomplete policies](https://support.google.com/websearch/answer/7368877).
- Unicode, [UAX #15: Unicode Normalization Forms](https://www.unicode.org/reports/tr15/).
- MDN, [Cache-Control](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cache-Control) and [compositionend event](https://developer.mozilla.org/en-US/docs/Web/API/Element/compositionend_event).
- Related on this site: [Caching](../building-blocks/caching.md), [CDN & Edge](../building-blocks/cdn.md), [Probabilistic data structures](../building-blocks/probabilistic.md), [Search & inverted indexes](../building-blocks/search.md), [Leaderboard & top-K](leaderboard-top-k.md), [Cache eviction lab](../labs/cache-eviction.md).
