# Design a Web Search Engine

!!! abstract "The problem in one minute"
    Given a query, return the ten most useful pages out of tens of billions, in a few hundred milliseconds,
    hundreds of thousands of times per second. A search engine is three systems joined by an index format:
    a **crawler** that discovers and fetches pages, an **indexing pipeline** that turns pages into a
    compressed inverted index (plus link-based and quality signals such as PageRank), and a **serving system**
    that understands the query, fans it out to thousands of index shards, merges their top results and re-ranks
    them. The design is dominated by three forces: the index is too big for any machine (so partition it by
    document and fan out), queries must be fast despite that fan-out (so fight tail latency), and the web
    changes constantly (so split the index into freshness tiers).

## 1. Clarify the problem

This question is huge; scope it aggressively and say so.

| Question | Why it matters | Assumed answer |
|---|---|---|
| Whole-web search or site search? | Site search is one Elasticsearch cluster; web search is a planet-scale system | Whole web, but at "high level" depth |
| Index size? | Shards, storage, build time | ~50B pages in the serving index (an assumption for estimation; Google's head of search ranking [testified](https://searchengineland.com/how-google-search-ranking-works-pandu-nayak-435395) in 2023 to roughly 400B documents as of 2020) |
| Query volume? | Replicas, caching | ~100K QPS average, 300K peak |
| Latency target? | Fan-out and tail strategy | p50 ~200 ms, p99 < 1 s server-side |
| Freshness expectation? | Tiered index, incremental updates | News within minutes, popular pages within hours–days, long tail within weeks |
| Result types? | Vertical integration (images, news, maps) | Ten blue links plus snippets; verticals out of scope |
| Is the crawler in scope? | It is its own case study | Summarize; see [web crawler](web-crawler.md) |
| Personalization and ads? | Extra ranking stages | Out of scope beyond locale and language |

## 2. Requirements

**Functional**

- Accept a text query (with locale) and return ranked results with title, URL and snippet.
- Correct spelling ("did you mean"), handle synonyms and phrases.
- Reflect page changes and new pages according to freshness tiers.
- Paginate results.

**Non-functional**

- **Latency**: p50 ~200 ms, p99 < 1 s end to end at the server.
- **Availability**: 99.99%+. Degrade gracefully: partial results from 98% of shards beat an error page.
- **Relevance**: measured offline (human raters, NDCG) and online (click and abandonment metrics, A/B tests).
- **Cost efficiency**: index storage and per-query CPU dominate; caches and tiering matter.

**Out of scope**: ads, knowledge panels, AI-generated answers (see the follow-up in section 11), image/video search, query autocomplete (see [typeahead](typeahead.md)),
anti-spam internals.

## 3. Back-of-the-envelope estimates

**Corpus and index size**

- Pages: 5 × 10¹⁰. Average extracted text ~10 KB (HTML is larger; markup, scripts and boilerplate are stripped).
- Raw text: 5 × 10¹⁰ × 10 KB = **500 TB**.
- Inverted index: postings with delta-encoded doc ids, term frequencies and positions compress to roughly
  25–50% of raw text → **~125–250 TB**. Call it 200 TB.
- Document store (compressed text for snippets, plus per-doc features): ~200 TB.
- Per serving replica of the full index: ~400 TB. Much of it is on SSD with hot postings in RAM.

**Sharding**

- Document-partitioned shards of ~10M documents each: \( 5 \times 10^{10} / 10^{7} = 5{,}000 \) shards.
- Each shard's index: 200 TB / 5,000 = 40 GB postings + 40 GB doc store — comfortably fits on one server's
  SSD, with the hottest posting lists in RAM.

**Query serving**

- Queries: 100K QPS average, 300K peak. Assume a result cache absorbs ~40% (head queries repeat), so ~180K
  QPS reach the index at peak.
- With tiering (7.3), most queries are satisfied by a top tier of the ~5B best documents (500 shards); only a
  fraction spill to the full index.
- If one shard replica serves ~1,000 queries/s (each query does real work: decompress and intersect
  posting lists, score thousands of candidates), each top-tier shard needs ~180 replicas at peak, plus
  headroom: 500 × 200 = **~100,000 serving machines** for the top tier in aggregate across all regions.
  This is why per-query CPU efficiency and caching are first-class design concerns.

**Crawl and indexing**

- To refresh 50B pages on average every 2 weeks: 5 × 10¹⁰ / (14 × 10⁵ s) ≈ **36K pages/s**, at ~100 KB
  of HTML each ≈ 3.6 GB/s ≈ 29 Gbps of fetch bandwidth. Popular pages are refreshed far more often, the
  tail far less.

!!! info "The tail at scale in one line"
    If a query fans out to 100 shards and each is slow (above its own p99) 1% of the time, the probability
    that at least one is slow is \( 1 - 0.99^{100} \approx 63\% \). With fan-out, every shard's p99 becomes
    the query's median. See 7.4.

## 4. API design

```http
GET /search?q=distributed+consensus+raft&hl=en&gl=US&start=0&num=10

200 OK
{
  "query": "distributed consensus raft",
  "corrected_query": null,
  "results": [
    { "url": "https://raft.github.io/", "title": "Raft Consensus Algorithm",
      "snippet": "Raft is a consensus algorithm designed to be easy to understand ...",
      "score_debug": null }
  ],
  "estimated_total": 1240000,
  "partial": false,
  "took_ms": 182
}
```

Internal RPCs (the interesting API is between root and leaves):

```text
LeafSearch(query_tree, shard_id, k=1000, deadline_ms=80) -> [ (doc_id, score, features) ]
DocServe(doc_ids, query_terms) -> [ (doc_id, title, url, snippet) ]
IndexPublish(shard_id, version, location) -> ack     // index build -> serving
```

The `partial` flag is a deliberate API choice: when a few shards miss their deadline, return results
anyway and record it.

## 5. Data model

| Structure | Key → value | Where | Notes |
|---|---|---|---|
| URL frontier and crawl state | URL → last fetch, next due, host politeness | Crawler's stores | See [web crawler](web-crawler.md) |
| Document table | doc_id → URL, content hash, fetch time, language, quality and spam scores, PageRank | Wide-column store ([Bigtable](../papers/bigtable.md)-like), row key = reversed URL | Reversed host (`com.example.www/path`) groups a site's pages together |
| Link graph | doc_id → outlinks (and anchor text) | Same store / batch files | Input to PageRank and anchor-text indexing |
| Inverted index | term → posting list [(doc_id, tf, positions)] | Per shard, immutable segments on SSD/RAM | Doc ids sorted by static rank within a shard so early termination works |
| Forward index / doc store | doc_id → compressed text + fields | Per shard | Snippets and feature extraction for re-ranking |
| Lexicon | term → term_id, document frequency, posting offset | Per shard, in RAM | Small relative to postings |
| Result cache | normalized query + locale → result page | Distributed cache | TTL minutes; invalidated by index version |

A posting list is the heart of the system. See [search & inverted indexes](../building-blocks/search.md)
for compression (delta + variable-byte or PForDelta), skip lists for fast intersection, and segment merging.

## 6. High-level design

```mermaid
flowchart LR
    subgraph OFF["Offline and nearline"]
        CR["Crawler<br/>frontier + fetchers"]
        DS[("Document store<br/>reversed-URL rows")]
        PROC["Processing<br/>parse, dedupe, language, spam"]
        LG["Link graph +<br/>PageRank batch"]
        IB["Index builder<br/>invert, sort, compress, shard"]
        RT["Realtime indexer<br/>news and fresh pages"]
    end
    subgraph ON["Online serving"]
        FE["Frontend<br/>query understanding, spelling"]
        QC["Result cache"]
        ROOT["Root aggregator"]
        MID["Mid-level aggregators<br/>one per rack"]
        LEAF["Leaf servers<br/>thousands of index shards"]
        RR["Re-ranker<br/>ML on top candidates"]
        DOC["Doc servers<br/>snippets"]
    end
    CR --> DS --> PROC
    PROC --> LG
    PROC --> IB
    LG --> IB
    PROC --> RT
    IB -->|"publish shard versions"| LEAF
    RT -->|"fresh tier"| LEAF
    FE --> QC
    QC -->|"miss"| ROOT
    ROOT --> MID --> LEAF
    ROOT --> RR
    RR --> DOC
```

**Offline path.** The crawler fetches pages into the document store. Processing extracts text, links and
anchors, detects language, near-duplicates (shingling/SimHash) and spam, and computes quality signals. A
periodic batch computes PageRank over the link graph. The index builder assigns documents to shards, sorts
each shard's documents by static rank, inverts them into posting lists, compresses them and publishes
immutable shard versions. A realtime indexer maintains a small, frequently updated fresh tier.

**Online path.** The frontend normalizes and rewrites the query, checks the result cache, and on a miss
sends a query tree to the root. The root fans out through mid-level aggregators to one replica of every
shard in the tier; each leaf returns its local top-k by first-pass score. Aggregators merge, the root takes
the global top few hundred, the re-ranker applies an expensive model, doc servers generate query-dependent
snippets for the final ten, and the page is cached and returned.

```mermaid
sequenceDiagram
    participant U as User
    participant F as Frontend
    participant C as Result cache
    participant R as Root
    participant L as Leaf shards x500
    participant M as Re-ranker
    participant D as Doc servers
    U->>F: q = distibuted concensus
    F->>F: spell correct, tokenize, synonyms, build query tree
    F->>C: lookup corrected query
    C-->>F: miss
    F->>R: query tree, deadline 250 ms
    par fan-out via aggregators
        R->>L: LeafSearch top 1000 per shard, deadline 80 ms
        L-->>R: local top-k with features
    end
    Note over R,L: hedge slow shards after p95, accept partial after deadline
    R->>R: merge to global top 500
    R->>M: re-rank 500 candidates
    M-->>R: top 10 ordered
    R->>D: snippets for 10 doc ids
    D-->>R: titles, URLs, snippets
    R-->>F: results, partial flag
    F->>C: store with TTL
    F-->>U: results page
```

## 7. Deep dives

### 7.1 Partitioning the index: by document or by term

| Aspect | Document-partitioned (each shard = all terms for a subset of docs) | Term-partitioned (each shard = all docs for a subset of terms) |
|---|---|---|
| Query fan-out | Every shard in the tier | Only shards owning the query's terms (2–5) |
| Network per query | Small results from many shards | Must ship whole posting lists to intersect — can be MBs for common terms |
| Load balance | Even: each shard sees every query | Skewed: shards owning "the", "new" are hot |
| Index build | Embarrassingly parallel per shard | Requires a global shuffle by term |
| Failure impact | Lose a shard → lose a slice of docs (results slightly worse) | Lose a shard → queries with those terms fail |
| Adding docs | Add or rebalance shards | Touches every term's shard |

**Decision**: document partitioning. It is what large web engines have described using (see
[Web Search for a Planet](https://research.google/pubs/web-search-for-a-planet-the-google-cluster-architecture/)),
because it makes the expensive per-query work local to each shard, balances load naturally and degrades
gracefully. Its cost — every query touches every shard — is paid with replicas, caching, tiering and tail-latency
engineering.

Within a shard, **order doc ids by static rank** (PageRank and quality). Then posting lists are traversed
best-documents-first, and the leaf can **terminate early** once it has enough high-scoring candidates — a huge
CPU saving for common terms.

### 7.2 Building the index

A batch build is a MapReduce-shaped job ([GFS & MapReduce](../papers/gfs-mapreduce.md)):

1. **Map**: for each document in a shard's assignment, tokenize, normalize (case folding, Unicode, stemming
   or lemmatization per language), and emit (term, doc_id, tf, positions). Also emit anchor text from incoming
   links as terms of the *target* document — anchor text is one of the strongest relevance signals because it
   is how others describe a page.
2. **Shuffle/sort** by (shard, term, doc_id).
3. **Reduce**: write compressed posting lists, skip pointers and the lexicon; write the forward index.
4. **Validate** (term counts, sample queries vs the previous version), then **publish**: leaves download the new
   shard version, warm caches, and swap.

Full rebuilds of a 50B-document index take long and cost a lot, so the base tier is rebuilt on a cadence while
fresher tiers are updated incrementally. Google moved its indexing from batch MapReduce to incremental
processing with Percolator, described in
[Large-scale Incremental Processing Using Distributed Transactions and Notifications](https://research.google/pubs/large-scale-incremental-processing-using-distributed-transactions-and-notifications/),
which reduced the average age of documents in search results.

### 7.3 Freshness tiers and index tiers

Two orthogonal tiering ideas:

**Quality tiers.** The top tier holds the best few billion documents (by static rank) and answers most
queries. If the top tier returns too few good results (rare or very specific queries), the query cascades to
lower tiers. This cuts average fan-out by 10× or more.

**Freshness tiers.**

| Tier | Contents | Update mechanism | Lag |
|---|---|---|---|
| Realtime | News, social, pages that changed in the last minutes | In-memory incremental index fed by a stream | Seconds–minutes |
| Daily | Frequently changing popular pages | Incremental segment builds, merged periodically | Hours |
| Base | The bulk of the web | Periodic full or partial rebuild | Days–weeks |

The root queries the relevant freshness tiers in parallel and merges, with **deduplication by URL** (the
fresh copy wins). Each tier is document-partitioned in its own right, with very different sizes. This is the
search-engine form of a [lambda architecture](../patterns/data-pipelines.md): a small fast path plus a large
batch path, merged at read time.

### 7.4 Query serving and the tail

Each query fans out to hundreds of leaves through a tree of aggregators (root → per-rack mid-level → leaves)
so no single node handles hundreds of connections per query and merges happen close to the data.

**Top-k merge.** Each leaf returns its local top-k (say 1,000) with scores. The global top-N is contained in
the union of the local top-Ns, so merging is a k-way heap merge. Leaves can return fewer when the root only
needs ten results — but a second-stage re-ranker needs a deep candidate pool, which is why first-stage k is in
the hundreds to thousands.

**Tail latency.** Fan-out turns rare slowness into common slowness:

$$
P(\text{query slow}) = 1 - (1 - p)^{n}, \quad p = 0.01,\ n = 500 \Rightarrow 1 - 0.99^{500} \approx 99.3\%
$$

At 500 shards, essentially every query includes at least one leaf in its own p99 tail. Mitigations, from
[The Tail at Scale](https://research.google/pubs/the-tail-at-scale/):

- **Hedged requests**: after waiting the p95 latency for a shard, send the same request to another replica and
  take the first answer. Costs a few percent more load; collapses the tail.
- **Tied requests**: send to two replicas at once with cancellation when one starts executing.
- **Partial results with deadlines**: the root waits until its deadline, then answers with the shards it has.
  Losing 0.5% of shards loses a tiny amount of recall — usually invisible.
- **Micro-partitioning**: many more small shards than machines, so load can be rebalanced finely and recovery
  after a failure is parallel.
- **Latency-induced probation**: temporarily stop routing to replicas that are consistently slow (GC, noisy
  neighbor, failing disk).

Queueing theory explains why replicas must run well below saturation: latency explodes as utilization nears
100% ([concurrency & queueing](../foundations/concurrency-queueing.md), [queueing lab](../labs/queueing.md)).

**Latency budget** (server-side, p50 target ~200 ms):

| Stage | Budget |
|---|---|
| Frontend parsing, spelling, rewrite | 10–20 ms |
| Cache lookup | 1–2 ms |
| Fan-out network (root ↔ aggregators ↔ leaves) | 5–10 ms |
| Leaf retrieval + first-pass scoring | 40–80 ms (deadline-capped) |
| Merge | 5 ms |
| Re-ranking model on ~500 candidates | 20–50 ms |
| Snippet generation for 10 docs | 10–20 ms |
| Rendering and response | 10–20 ms |

### 7.5 Ranking: from BM25 and PageRank to learned re-ranking

Ranking is **multi-stage** because the expensive signals cannot be computed for millions of matching documents:

1. **Retrieval** at each leaf: boolean match over posting lists (with phrase and proximity constraints), scored
   by a cheap function: text relevance (BM25-like over title, body, anchors, URL) combined with static rank.
2. **First-pass ranking** at the leaf: a lightweight model over a few dozen features on the top few thousand
   matches.
3. **Re-ranking** at the root: a heavy model (gradient-boosted trees or neural rankers) on the global top few
   hundred, using query–document features, freshness, user locale and click-derived signals.
4. **Final assembly**: diversity (not ten pages from one site), dedup of near-duplicates, snippets.

**PageRank intuition.** A page is important if important pages link to it. Model a random surfer who follows a
random outlink with probability \( d \) (typically 0.85) or jumps to a random page otherwise; PageRank is the
stationary probability of being on each page:

$$
PR(p) = \frac{1 - d}{N} + d \sum_{q \rightarrow p} \frac{PR(q)}{L(q)}
$$

where \( L(q) \) is the number of outlinks of q. It is computed by power iteration over the whole link graph — a
batch job of tens of iterations over hundreds of billions of edges, naturally expressed as repeated MapReduce or
a graph-processing system. It is query-independent, so it becomes a static score at index time. Read the
original [PageRank paper](http://ilpubs.stanford.edu:8090/422/) and
[The Anatomy of a Large-Scale Hypertextual Web Search Engine](http://infolab.stanford.edu/~backrub/google.html).
Today it is one signal among hundreds, and link spam (link farms) is why spam detection must feed into it.

### 7.6 Query understanding and spelling correction

Before retrieval, the frontend rewrites the query: tokenization and normalization consistent with the index,
language detection, phrase detection ("new york" as one unit), synonym and stemming expansion, and
**spelling correction**.

Spelling correction is a **noisy channel** problem: choose the correction c maximizing
\( P(c) \cdot P(q \mid c) \). \( P(c) \) is a language model built from the corpus and, crucially, from query
logs; \( P(q \mid c) \) is an error model (edit distance weighted by keyboard proximity and observed typo
frequencies). Query logs provide the best training data of all — users who type "recieve", get poor results,
and immediately retype "receive" are labeling the correction for you. Peter Norvig's
[How to Write a Spelling Corrector](https://norvig.com/spell-correct.html) is the classic short explanation.
Product policy: auto-correct when confident ("Showing results for …"), suggest when unsure ("Did you mean …").

### 7.7 Caching

- **Result cache** at the frontend: query distributions are heavy-tailed, so caching normalized queries hits
  30–50% of traffic. TTL is short (minutes) for freshness-sensitive queries, and entries carry the index
  version so a new version can invalidate lazily.
- **Posting list cache** at leaves: the postings of common terms are reused across queries; keep them in RAM.
- **Intersection cache** for frequent term pairs.
- **Doc store cache** for snippets of popular documents.

See [caching](../building-blocks/caching.md) and the [cache eviction lab](../labs/cache-eviction.md).

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks first |
|---|---|---|---|
| v1 | 10M docs, 100 QPS | One Elasticsearch/Lucene cluster with a handful of shards; nightly crawl | Re-indexing time; relevance tuning |
| v2 | 1B docs, 5K QPS | Dedicated crawler, MapReduce index builds, document-partitioned shards with replicas, result cache, PageRank batch | Full rebuilds take days; tail latency from fan-out |
| v3 | 50B docs, 300K QPS | Quality tiers and freshness tiers, incremental indexing, aggregator trees, hedged requests, multi-stage ML ranking, multiple regions each with a full serving copy | Ranking quality and spam become the main battleground; cost per query |

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| A few leaf replicas slow (GC, disk) | Query latency tail | Per-replica latency | Hedged requests, probation, deadlines with partial results |
| Whole shard unavailable (all replicas) | Small recall loss | Coverage metric per query | Return partial results with flag; replicas across failure domains |
| Bad index version published | Relevance collapse or crashes | Pre-publish validation, canary leaves, relevance probes | Versioned shards, staged rollout, instant rollback to previous version |
| Query of death (pathological query crashes leaves) | Cascading crash across all shards | Crash correlation with query | Run on canary leaves first, blocklist the query fingerprint, leaf-side resource limits |
| Result cache cold after restart | Load spike on leaves | Cache hit ratio | Warm from logs, stagger restarts, keep capacity headroom |
| Crawler falls behind | Stale results | Freshness metrics per tier | Prioritize recrawl by change rate and importance |
| Link spam inflates PageRank | Spam ranks high | Spam classifiers, rater evaluations | Demote link farms, discount suspicious links, manual actions |
| Region outage | Capacity loss | Global load balancer health | Serve from other regions (each has a full index copy) with load shedding |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why / when to switch |
|---|---|---|---|
| Index partitioning | By document | By term | Term partitioning only for small fan-out needs and rare-term heavy workloads |
| Freshness | Tiers (realtime, daily, base) | One continuously updated index | Continuous updates on 50B docs are expensive; tiers put freshness where it matters |
| Ranking | Multi-stage, cheap to expensive | One model for all matches | Cost: heavy models are affordable only on hundreds of candidates |
| Tail handling | Hedging + partial results | Wait for all shards | Waiting for all makes p50 equal to worst-shard p99 |
| Static rank | Doc ids ordered by quality, early termination | Score every match | Early termination saves most CPU on common terms |
| Retrieval | Lexical inverted index (+ semantic signals) | Pure vector retrieval | Hybrid is the modern norm; vectors excel at paraphrase, lexical at exact terms and rare entities |

!!! tip "Principal's lens"
    - **Cost per query is the business model.** A 10% CPU saving per query is thousands of machines. Static-rank
      ordering, early termination, tiering and caching are not optimizations; they are what make the system
      affordable.
    - **Relevance changes ship like code.** Every ranking change goes through offline evaluation with human
      ratings, then online A/B experiments with guardrail metrics. Build the evaluation platform before the
      fancy model.
    - **Design for partial answers.** A search engine that insists on complete results will never meet its
      latency SLO. Coverage (fraction of shards answering) is an SLI next to latency.
    - **Adversaries shape the architecture.** Spam, link farms and SEO manipulation mean that every signal
      will be gamed; keep signals diverse and the spam pipeline close to indexing.
    - **Reprocessing is permanent.** Tokenizer, language model and feature changes require rebuilding the
      index. Make full rebuilds routine and cheap enough to do often.

## 11. Interview follow-ups

??? question "Why not partition the index by term so a query only touches a few machines?"
    Because intersecting two common terms means shipping one term's full posting list (potentially gigabytes
    across 50B docs) to the other term's machine, load is badly skewed toward common terms, and losing one
    machine breaks every query containing its terms. Document partitioning keeps work local and failure
    graceful at the cost of fan-out.

??? question "How do you get a breaking news article into results within a minute?"
    A realtime tier: the crawler gets push signals (sitemaps, feeds, known news hosts are polled frequently),
    pages go through a lightweight processing path into an in-memory incremental index, and the root queries
    that tier in parallel with the base tiers, boosting freshness for news-seeking queries.

??? question "How do you compute PageRank over hundreds of billions of edges?"
    Power iteration: initialize ranks uniformly, and in each iteration every page distributes its rank across
    its outlinks; sum incoming contributions plus the teleport term. Partition the graph by source page, run
    each iteration as a distributed join/aggregate (MapReduce or a Pregel-style graph engine), and iterate until
    the change is below a threshold (tens of iterations). Handle dangling nodes by redistributing their rank.

??? question "What does the leaf actually do for a two-word query?"
    Looks up both terms in the lexicon, reads their posting lists (from RAM or SSD), intersects them using skip
    pointers (driving the iteration from the shorter list), checks phrase/proximity using positions, computes a
    cheap score per match, keeps a bounded heap of the top k, and stops early once static-rank ordering
    guarantees remaining docs cannot beat the heap's minimum by enough.

??? question "How would you handle a 10x traffic spike from a major event?"
    The result cache absorbs repeated queries (and event queries are highly repetitive). Beyond that, shed load
    in layers: reduce the re-ranking candidate pool, lower per-leaf k, skip lower tiers, and serve slightly stale
    cached results. Keep enough replica headroom in each region to survive losing one region at peak.

??? question "Where would vector (semantic) retrieval fit?"
    As an additional retrieval source: an approximate nearest-neighbor index over document embeddings returns
    candidates that lexical matching misses (paraphrases), merged with lexical candidates before re-ranking. It
    is also document-partitioned and has the same fan-out and tail issues, plus a much higher memory cost per
    document. See the [vector database](vector-database.md) case study.

??? question "How would you add an AI-generated answer above the results?"
    Treat it as a consumer of this system, not a replacement: retrieve and re-rank as usual, pass the top
    passages to a language model, and require each claim to cite one of them. Three things change. Latency:
    generation takes seconds, so return the links first and stream the answer in. Cost: a generated answer
    costs far more than a result page, so trigger it only for queries where it helps and cache by normalized
    query. Quality: one wrong answer does more harm than one bad link in ten, so check that claims are
    grounded in the sources, suppress it on sensitive topics, and defend against instructions hidden in
    crawled pages. See [RAG platform](rag-platform.md) and [LLM serving](llm-serving.md).

## References

- Brin and Page, [The Anatomy of a Large-Scale Hypertextual Web Search Engine](http://infolab.stanford.edu/~backrub/google.html) (1998).
- Page, Brin, Motwani, Winograd, [The PageRank Citation Ranking: Bringing Order to the Web](http://ilpubs.stanford.edu:8090/422/).
- Barroso, Dean, Hölzle, [Web Search for a Planet: The Google Cluster Architecture](https://research.google/pubs/web-search-for-a-planet-the-google-cluster-architecture/).
- Dean and Barroso, [The Tail at Scale](https://research.google/pubs/the-tail-at-scale/).
- Peng and Dabek, [Large-scale Incremental Processing Using Distributed Transactions and Notifications (Percolator)](https://research.google/pubs/large-scale-incremental-processing-using-distributed-transactions-and-notifications/).
- Google Search Central, [How Search works](https://developers.google.com/search/docs/fundamentals/how-search-works).
- Peter Norvig, [How to Write a Spelling Corrector](https://norvig.com/spell-correct.html).
- [Apache Lucene](https://lucene.apache.org/) — the open-source inverted index engine behind Elasticsearch and Solr.
- Related on this site: [Search & inverted indexes](../building-blocks/search.md), [Web crawler](web-crawler.md), [Partitioning](../building-blocks/partitioning.md), [Bigtable](../papers/bigtable.md), [Resilience patterns](../patterns/resilience.md).
