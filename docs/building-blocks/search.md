# Search & Inverted Indexes

!!! abstract "In one minute"
    Full-text search inverts the database's question: instead of "what words are in document 7?"
    it answers "which documents contain *kafka*?" by keeping a sorted **postings list** of document
    IDs for every term. Text is normalized by an **analysis pipeline**, matches are ranked with
    **BM25**, and indexes are built from **immutable segments** that are periodically merged, which
    gives near-real-time (about 1 s) visibility rather than read-your-writes. Engines like
    Elasticsearch shard documents across nodes and **scatter-gather** every query. Modern search
    adds **vector retrieval** (approximate nearest neighbors) and blends both with rank fusion. The
    search index is always a *derived* view: the source of truth lives elsewhere and is synced by CDC.

## Why it matters

A relational `LIKE '%kafka%'` scans every row and cannot rank. A B-tree index helps prefix match on
one column only. Product search, log search, document search, autocomplete and retrieval for LLM
applications all need: match any word anywhere, tolerate morphology and typos, rank by relevance,
filter and aggregate, and do it over billions of documents in under 100 ms. That is the inverted
index's job.

You will meet search in interviews as a component ("users can search posts") and as a whole problem
([web search engine](../case-studies/search-engine.md), [typeahead](../case-studies/typeahead.md)).
The principal-level skill is knowing what the index *cannot* do: it is eventually consistent,
expensive to re-shard, and poor at being a primary database.

## Core ideas

### The inverted index

Given three documents:

| doc ID | text |
|---|---|
| 1 | "Kafka is a distributed log" |
| 2 | "Distributed systems need logs" |
| 3 | "Search uses an inverted index" |

After analysis (lowercase, stem, drop stop words) the index looks like:

| Term (dictionary) | Postings list: doc ID (term frequency) [positions] |
|---|---|
| distribut | 1 (1) [3], 2 (1) [0] |
| index | 3 (1) [4] |
| invert | 3 (1) [3] |
| kafka | 1 (1) [0] |
| log | 1 (1) [4], 2 (1) [3] |
| need | 2 (1) [2] |
| search | 3 (1) [0] |
| system | 2 (1) [1] |
| use | 3 (1) [1] |

Parts of a real index:

- **Term dictionary.** All distinct terms, sorted, so you can do exact and prefix lookups. Lucene
  stores it in a compact finite-state transducer (FST) held in memory, mapping each term to the
  file offset of its postings.
- **Postings lists.** Sorted doc IDs per term, plus optional term frequencies (for scoring),
  **positions** (for phrase queries like `"distributed log"`, which requires position of *log* =
  position of *distributed* + 1) and offsets (for highlighting).
- **Doc values / columnar store.** Per-field columnar data for sorting, faceting and aggregations
  (an inverted index answers "which docs have X", a column answers "what is X for doc 7").
- **Stored fields.** The original document, compressed, returned in results.

### Query evaluation: intersecting postings

`kafka AND log` intersects two sorted lists. A naive merge walks both lists, O(m + n). When one list
is short (*kafka*: 50K docs) and the other huge (*log*: 300M docs), you want to *leap* through the
long list. **Skip lists** (or per-block maximum doc IDs) let the iterator `advance(target)` past
thousands of entries without decoding them. The general strategy is: drive iteration from the
rarest term and advance the others to its candidate.

For top-k ranked retrieval, engines avoid scoring every match. **WAND** and **Block-Max WAND** keep
the current k-th best score and skip blocks whose maximum possible score cannot beat it; Lucene
added block-max WAND in version 8, which made large disjunctive queries dramatically cheaper when
an exact total hit count is not required.

### Compression

Postings dominate index size, so they are aggressively compressed:

1. **Delta encoding.** Store gaps instead of IDs: `[1000, 1003, 1010]` becomes `[1000, 3, 7]`.
   Common terms have small gaps.
2. **Bit packing / Frame of Reference.** Group gaps into blocks (Lucene uses 128), find the max
   bit width in the block, and pack every value at that width. A block of 128 gaps that all fit in
   5 bits takes 80 bytes (5 bits each) instead of 512 bytes (32 bits each).
3. **Variable-byte** encoding for tails, and roaring bitmaps for cached filters (dense sets become
   bitmaps, sparse sets become sorted arrays).

Typical result: postings for doc IDs cost a few bits per entry rather than 32, which is why an
inverted index over text is often smaller than the original text.

### The analysis pipeline

Analysis runs the same way at index time and query time; mismatches are the number-one cause of
"why doesn't my search match?".

```mermaid
flowchart LR
    T["Raw text<br/>Running the Kafka-Brokers!"] --> CF["Char filters<br/>strip HTML, map chars"]
    CF --> TK["Tokenizer<br/>split on boundaries"]
    TK --> LC["Lowercase"]
    LC --> SW["Stop words<br/>drop the, a, is"]
    SW --> ST["Stemmer<br/>running to run"]
    ST --> SY["Synonyms<br/>broker = server"]
    SY --> OUT["Terms<br/>run, kafka, broker"]
```

- **Tokenization** is language-dependent: whitespace and punctuation for English, dictionary or
  statistical segmentation for Chinese and Japanese, which have no spaces.
- **Stemming** (rule-based, e.g. Porter, Snowball) chops suffixes: *running*, *runs* to *run*. Fast
  but crude (*university* and *universe* may collide). **Lemmatization** uses a dictionary to find
  the real base form, slower and more accurate.
- **Stop words** shrink the index but break queries like "to be or not to be" or "The Who".
  Modern engines often keep stop words and rely on BM25's IDF to give them near-zero weight.
- **N-grams** index substrings. Edge n-grams (`k`, `ka`, `kaf`, ...) power prefix autocomplete;
  character trigrams power fuzzy and substring matching. Both multiply index size, often 3-10x for
  the field.
- **Synonyms** are best applied at query time so you can change them without reindexing.

### Scoring: from TF-IDF to BM25

Relevance intuition: a document is more relevant to a term if the term appears **often in it**
(term frequency), the term is **rare in the corpus** (inverse document frequency), and the match is
not diluted by a very **long document**.

**TF-IDF** multiplies raw term frequency by \( \log(N / n_t) \). Its weakness: TF grows linearly,
so a page that repeats "cheap flights" 200 times wins.

**BM25** (the default in Lucene, Elasticsearch and OpenSearch) fixes this with saturation and
length normalization:

$$
\text{score}(D, Q) = \sum_{t \in Q} \text{IDF}(t) \cdot
\frac{f(t, D)\,(k_1 + 1)}{f(t, D) + k_1 \left(1 - b + b \cdot \frac{|D|}{\text{avgdl}}\right)}
$$

$$
\text{IDF}(t) = \ln\left(1 + \frac{N - n_t + 0.5}{n_t + 0.5}\right)
$$

where \( f(t,D) \) is term frequency in the document, \( |D| \) its length, avgdl the average length,
\( N \) the number of documents and \( n_t \) the number containing \( t \).

- \( k_1 \) (default 1.2) controls **saturation**: as \( f \to \infty \) the term's contribution
  approaches \( \text{IDF} \cdot (k_1 + 1) \), so the 200th repetition adds almost nothing.
- \( b \) (default 0.75) controls **length normalization**: \( b = 0 \) ignores length, \( b = 1 \)
  fully normalizes.

Worked example: \( N = 10^6 \), the term appears in 1,000 documents, \( f = 3 \), and the document
is exactly average length. IDF \( = \ln(1 + 999{,}000.5/1{,}000.5) \approx \ln(999.5) \approx 6.9 \).
The TF part is \( 3 \times 2.2 / (3 + 1.2) \approx 1.57 \). Score contribution \( \approx 10.8 \).
With \( f = 30 \) it would only rise to \( 6.9 \times 66 / 31.2 \approx 14.6 \): saturation at work.

BM25 is a **lexical** first-stage scorer. It knows nothing about meaning ("car" vs "automobile"),
popularity, freshness or personalization; those come from synonyms, vectors and a learned re-ranker.

## How it works under the hood

### Immutable segments, refresh and merge (the Lucene model)

Updating a compressed, sorted postings list in place would be brutally expensive. Lucene instead
writes **immutable segments**, each a complete mini-index, and searches all of them.

```mermaid
flowchart TB
    W["Index request"] --> TL["Translog append<br/>durability"]
    W --> BUF["In-memory buffer"]
    BUF -->|"refresh every 1 s"| SEG["New small segment<br/>searchable, in page cache"]
    SEG -->|"flush or commit"| DISK["Segments fsynced<br/>translog trimmed"]
    DISK -->|"background merge"| BIG["Larger merged segment<br/>deletes purged"]
```

- **Refresh** (Elasticsearch default: every 1 s on indices that are being searched) turns the
  buffer into a new segment that searches can see (an index with no recent searches stops refreshing
  until the next query arrives). This is why search is **near-real-time**: a
  document indexed now is visible within about a second, not immediately. You can force a refresh
  per request (`refresh=wait_for`) at a throughput cost.
- **Durability** comes from the translog (a write-ahead log, fsynced per request by default), not
  from the refresh. A **flush** performs a Lucene commit (fsync segments) and trims the translog.
- **Deletes and updates.** A delete sets a bit in the segment's live-docs bitmap; an update is a
  delete plus an add. Deleted docs still cost disk and CPU until merged away.
- **Merging.** A tiered merge policy combines similar-sized small segments into larger ones in
  the background, purging deleted docs. Merging is heavy sequential I/O; on write-heavy clusters
  it competes with queries and is a common cause of latency spikes.

The trade-off is deliberate: immutability makes segments cache-friendly, lock-free to read,
easy to compress and easy to replicate (copy files), at the cost of write amplification from
merges and a visibility delay.

### Elasticsearch / OpenSearch cluster architecture

An **index** is split into **primary shards** (each a Lucene index); each primary has zero or more
**replica shards** on other nodes. Documents are routed by:

$$
\text{shard} = \text{hash}(\text{routing}) \bmod \text{number of primary shards}
$$

where routing defaults to the document ID. Because of the modulo, you cannot change the primary
shard count in place; you reindex, or use split/shrink operations that require multiples. Pick
shard counts with growth in mind.

A search is a two-phase **scatter-gather**:

```mermaid
sequenceDiagram
    participant C as Client
    participant CO as Coordinating node
    participant S1 as Shard 1 copy
    participant S2 as Shard 2 copy
    participant S3 as Shard 3 copy
    C->>CO: search top 10
    par Query phase
        CO->>S1: query, return top 10 ids and scores
        CO->>S2: query, return top 10 ids and scores
        CO->>S3: query, return top 10 ids and scores
    end
    S1-->>CO: 10 ids and scores
    S2-->>CO: 10 ids and scores
    S3-->>CO: 10 ids and scores
    Note over CO: merge 30 candidates, keep global top 10
    par Fetch phase
        CO->>S1: fetch docs 4 and 9
        CO->>S3: fetch docs 2 and 7
    end
    CO-->>C: 10 hits with source
```

Consequences you must know:

- **Tail latency is the max across shards.** With 50 shards, a query's latency is the slowest of
  50; a single GC pause on one node shows up in p99. Replicas plus adaptive replica selection
  help route around slow copies.
- **Deep pagination is quadratic-ish.** Page 1,000 with size 10 (`from = 9,990`) asks each shard
  for its top 10,000, so the coordinator merges `shards x 10,000` entries to return 10 hits.
  Elasticsearch caps `from + size` at 10,000 by default (`index.max_result_window`), so this is
  the deepest page you can reach; use `search_after` cursors for deep scrolling.
- **Scores are per-shard.** IDF is computed from each shard's local statistics, which skews ranking
  on small or uneven shards. `dfs_query_then_fetch` gathers global statistics first, at the cost of
  an extra round trip.
- **Custom routing** (route by `tenant_id`) lets a query hit one shard instead of all, which is a
  huge win for multi-tenant search, with a hot-tenant risk.

### Document partitioning versus term partitioning

| | Document-partitioned (local index) | Term-partitioned (global index) |
|---|---|---|
| What a shard holds | Full index for a subset of documents | Full postings for a subset of terms |
| Query fan-out | Every shard, every query | Only shards owning the query terms |
| Multi-term queries | Local intersection, small results returned | Must ship large postings lists across network to intersect |
| Indexing a doc | Writes to one shard | Writes to many shards (one per term) |
| Load balance | Even (random doc distribution) | Skewed (popular terms are hot) |
| Used by | Elasticsearch, Solr, most web search engines | Rare in practice; research systems, some secondary-index designs |

Document partitioning wins almost everywhere because intersecting locally is cheap and load is
even. Its cost, fan-out to all shards, is paid with replicas and with tiering (search a small
"high quality" tier first and only fall back to the full index when needed).

### The ranking pipeline

Large-scale search is a funnel: cheap scoring over many candidates, expensive scoring over few.

```mermaid
flowchart LR
    Q["Query<br/>parse, spell-fix, expand"] --> R["Retrieval<br/>BM25 plus ANN<br/>millions to 1,000"]
    R --> L1["Light ranker<br/>linear or GBDT features<br/>1,000 to 100"]
    L1 --> L2["Heavy re-ranker<br/>cross-encoder or LTR<br/>100 to 10"]
    L2 --> B["Business rules<br/>dedupe, diversity, ads"]
    B --> RES["Results"]
```

Each stage is a latency budget: if the whole query must finish in 200 ms, retrieval might get 50 ms,
re-ranking 80 ms, and fetching snippets 30 ms. Learning-to-rank models use features like BM25 per
field, click-through rate, freshness, document quality and personalization signals. A
cross-encoder (a transformer that reads query and document together) is the most accurate re-ranker
and the most expensive, so it only sees the top 50-100.

### Vector search

Embedding models map text (or images) to dense vectors, typically 384-3,072 dimensions, such that
similar meaning means nearby vectors (cosine or dot-product similarity). Exact k-nearest-neighbor
search is a full scan: 100M vectors x 768 dims is about 77 billion multiply-adds per query. So
production systems use **approximate nearest neighbor (ANN)** indexes, trading a little recall for
orders of magnitude less work.

**HNSW (Hierarchical Navigable Small World).** A multi-layer proximity graph: sparse long-range
links on top layers, dense local links at the bottom. Search greedily walks from an entry point
toward the query, descending layers. Parameters: `M` (links per node), `efConstruction` (build
quality), `efSearch` (candidate list at query time; higher means better recall, slower).

**IVF (inverted file).** Cluster vectors with k-means into `nlist` centroids; each vector lives in
its nearest cluster's list. A query compares against centroids, then scans only the `nprobe`
closest clusters. Usually combined with **product quantization (PQ)**, which compresses each vector
to a few dozen bytes.

| | HNSW | IVF-Flat | IVF-PQ |
|---|---|---|---|
| Recall at low latency | Excellent (0.95+ easily) | Good, tune `nprobe` | Lower; needs re-ranking with full vectors |
| Memory | Highest: full vectors + graph | Full vectors | Very low (compressed codes) |
| Build time | Slow, incremental inserts OK | Needs training (k-means), fast adds | Needs training |
| Deletes / updates | Awkward (tombstones, rebuild) | Easy | Easy |
| Best for | In-memory, up to hundreds of millions of vectors | Moderate scale with plenty of RAM | Billion scale, memory-bound, GPU |

Memory math for 100M vectors at 768 dimensions:

- float32 vectors: \( 10^8 \times 768 \times 4 \) B \( \approx 307 \) GB.
- HNSW graph with `M = 16` (about 32 links at the base layer, 4 B each): about 128 B per vector,
  roughly 13 GB on top of the vectors.
- PQ at 96 B per vector: \( 10^8 \times 96 \) B \( \approx 9.6 \) GB, small enough for one machine.
- Binary quantization at 1 bit per dimension: \( 768 / 8 = 96 \) B per vector, the same 9.6 GB and
  32x smaller than float32.

**Quantized HNSW is now a normal default**, not a special optimization. Elasticsearch, for example,
[quantizes new vector fields by default](https://www.elastic.co/docs/reference/elasticsearch/mapping-reference/dense-vector):
one bit per dimension (BBQ) at 384 dimensions and above, and one byte per dimension below that. Search
runs on the compressed vectors, then the top candidates are **rescored** with the full-precision ones,
which can stay on disk. So size RAM for the quantized vectors plus the graph, not for the 307 GB above.

**Recall versus latency** is the dial: raising `efSearch` or `nprobe` buys recall with latency. Always
measure recall against exact search on a sample of real queries; an ANN index silently at 80% recall
looks fine in demos and loses revenue in production. Filtering is the other trap: "nearest
neighbors *where* `in_stock = true`" can starve HNSW if the filter is very selective; engines use
pre-filtering, filtered graph traversal, or fall back to brute force over the filtered set. In pgvector
the fix is the **iterative scan**, which keeps walking the index until enough rows pass the filter; it
is [on by default for HNSW from version 1.0](https://github.com/pgvector/pgvector).

### Hybrid search and reciprocal rank fusion

Lexical and semantic retrieval fail differently. BM25 nails exact identifiers (`ORA-01555`,
`iPhone 15 Pro`), rare names and codes; vectors nail paraphrase ("how do I stop my card" vs
"block credit card"). Hybrid search runs both and fuses the results.

Raw scores are not comparable (BM25 is unbounded, cosine is in [-1, 1]), so the robust default is
**reciprocal rank fusion**, which uses only ranks:

$$
\text{RRF}(d) = \sum_{r \in \text{rankers}} \frac{1}{k + \text{rank}_r(d)}, \quad k \approx 60
$$

A document ranked 1st by BM25 and 10th by vectors scores \( 1/61 + 1/70 \approx 0.0307 \); one ranked
3rd by both scores \( 2/63 \approx 0.0317 \) and wins, because agreement between rankers is strong
evidence. The alternative is weighted score blending after normalization, which can be better when
tuned on labeled data but is brittle. In both cases, a cross-encoder re-ranker on the fused top 50
usually adds more quality than tuning the fusion.

### Keeping search in sync with the source of truth

The index should be rebuildable from the primary store. The robust pipeline:

```mermaid
flowchart LR
    APP["Service"] -->|"writes"| DB[("Primary DB")]
    DB -->|"WAL via CDC"| K["Change log<br/>topic per table"]
    K --> IDX["Indexer<br/>enrich, denormalize"]
    IDX -->|"bulk upsert with version"| ES["Search cluster"]
    K -.->|"replay from start"| RB["Rebuild job<br/>new index plus alias swap"]
```

- **Avoid dual writes** from the application (write DB, then write ES): one of them fails and
  they drift forever. Use change data capture (see [Queues, Pub/Sub & Logs](messaging.md)).
- **Version every document** (source row version or LSN) and use external versioning so an older
  event arriving late cannot overwrite a newer one.
- **Denormalize at index time.** Search engines are bad at joins; the indexer builds a flat
  document (product + brand + price + stock).
- **Reindex with aliases.** Build `products_v8` from a snapshot plus the change log, verify counts
  and sample queries, then atomically swap the `products` alias. This is how you change mappings,
  analyzers or shard counts with zero downtime.
- **Reconcile.** A periodic job compares counts and checksums between DB and index, because CDC
  pipelines do eventually drop something.

## Trade-offs

| Decision | Option A | Option B | Rule of thumb |
|---|---|---|---|
| Refresh interval | 1 s: fresh results | 30 s or off during bulk load: much higher indexing throughput | Relax refresh for logs; keep 1 s for user-facing catalogs |
| Shard size | Many small shards: parallelism, fast recovery | Few large shards: less overhead per query | Aim for roughly 10-50 GB per shard |
| Replicas | More: read throughput and availability | Fewer: cheaper, faster indexing | 1 replica minimum in prod; add for QPS |
| Stemming | Aggressive: high recall | Light or none: high precision | Index both a stemmed and an exact subfield |
| Retrieval | Lexical BM25 | Dense vectors | Hybrid for natural-language queries; lexical for IDs and codes |
| Search DB | Elasticsearch/OpenSearch cluster | Postgres full-text / pgvector | Postgres up to millions of docs with modest QPS; dedicated cluster beyond |

## Numbers to remember

- Elastic's guidance: shards of roughly **10-50 GB** and under about **200M documents** each.
- Default refresh interval: **1 s**; default max result window `from + size`: **10,000**.
- BM25 defaults: \( k_1 = 1.2 \), \( b = 0.75 \). RRF constant \( k = 60 \).
- 768-dim float32 vector = **3 KB**; 100M of them about **300 GB** before any index overhead.
- Typical search latency budget: p50 tens of ms, p99 under 200-300 ms for user-facing queries.

### Capacity planning example

Index 1B product reviews, average 2 KB of source each, 2,000 QPS peak.

1. Primary data: \( 10^9 \times 2 \) KB = 2 TB. Index structures plus stored source are often in the
   same ballpark as the raw text; assume about 2.5 TB.
2. Shards at about 40 GB: \( 2{,}500 / 40 \approx 63 \), round to **64 primaries**.
3. Query cost: each query hits 64 shards. If a shard-level query costs about 5 ms of CPU, a query
   costs about 320 core-ms, and 2,000 QPS needs \( 2{,}000 \times 0.32 = 640 \) cores busy. At 50%
   target utilization, about 1,280 cores, or about 40 nodes of 32 cores.
4. Replicas: with 1 replica (2 copies of 2.5 TB = 5 TB), 40 nodes hold about 125 GB each, which fits
   in a mix of page cache and SSD. Add replicas if QPS rises; reconsider shard count if per-query
   fan-out dominates (custom routing or fewer, larger shards can cut the CPU substantially).

The lesson: in search, **fan-out multiplies CPU**. Doubling shards doubles the number of
shard-level requests, and their fixed per-shard overhead, for every query (each shard holds less
data, but the overhead does not shrink); doubling replicas doubles QPS capacity.

## Failure modes and gotchas

- **Index drift** from dual writes or dropped CDC events; fix with CDC, versioning, reconciliation.
- **Mapping explosion.** Indexing arbitrary JSON keys as fields creates thousands of fields and
  bloats cluster state. Cap fields, use flattened types.
- **Split brain** in old Elasticsearch versions with misconfigured `minimum_master_nodes`; modern
  versions use a quorum-based cluster coordination layer, but still run 3 dedicated master-eligible
  nodes.
- **Hot shards** from custom routing by a giant tenant; split that tenant into its own index.
- **Merge storms and GC pauses** on large heaps causing p99 spikes; keep JVM heap below about 31 GB
  (compressed object pointers) and leave the rest for the OS page cache.
- **Relevance regressions** after analyzer or model changes; keep an offline judgment set (queries
  with graded results) and measure NDCG before shipping.
- **Treating search as the database.** Losing a cluster should mean "rebuild from source", not
  "data loss".

## In the real world

- **Lucene** is the engine inside Elasticsearch, OpenSearch and Solr; Elastic's docs explain
  [near real-time search](https://www.elastic.co/guide/en/elasticsearch/reference/current/near-real-time.html)
  and [shard sizing](https://www.elastic.co/guide/en/elasticsearch/reference/current/size-your-shards.html).
- **Elastic** walks through BM25's parameters in
  [Practical BM25, Part 2](https://www.elastic.co/blog/practical-bm25-part-2-the-bm25-algorithm-and-its-variables).
- **Meta's FAISS** library implements IVF, PQ and HNSW and is the reference for billion-scale vector
  search; see [the FAISS repository](https://github.com/facebookresearch/faiss) and the paper
  [Billion-scale similarity search with GPUs](https://arxiv.org/abs/1702.08734).
- **HNSW** comes from Malkov and Yashunin,
  [Efficient and robust approximate nearest neighbor search using HNSW graphs](https://arxiv.org/abs/1603.09320).

!!! tip "Principal's lens"
    Search quality is a product problem with an engineering cost curve, so the first thing to build
    is not the cluster but the **evaluation loop**: a labeled query set, offline metrics (NDCG,
    recall@k), and online A/B tests on click-through and conversion. Without it, every analyzer
    tweak and embedding-model upgrade is a guess. Second, own the **rebuild path**: you will change
    mappings, analyzers, shard counts and embedding models many times, so a one-command "build new
    index from snapshot plus CDC, verify, swap alias" pipeline is worth more than any tuning.
    Third, vectors change your cost model: re-embedding a billion documents after a model upgrade is
    a large GPU bill and a multi-day job, and query embeddings must come from the same model
    version as the index. Version embeddings explicitly and plan dual-index migrations.

## Interview angle

Search appears as "add search to X" or as a full problem. Strong answers:

- Separate the **source of truth** from the **search index** and explain the sync path (CDC, versioning).
- Explain the inverted index and analysis briefly and correctly; mention BM25.
- Shard by document, explain scatter-gather and its tail-latency cost, and size shards and replicas.
- For relevance, describe a retrieval then re-ranking funnel and how you measure quality.
- For semantic search, discuss ANN (HNSW vs IVF), recall measurement and hybrid with RRF.

Sample questions:

1. Design search for an e-commerce catalog of 100M products with faceted filters and typo tolerance.
2. How would you make a newly created post searchable within 2 seconds?
3. Why do search engines partition by document rather than by term?
4. Design a retrieval system for a RAG chatbot over 50M internal documents.
5. Design [search autocomplete](../case-studies/typeahead.md).

## Check yourself

??? question "Why can't a user always see their own just-indexed document in search results?"
    Indexing appends to the translog and an in-memory buffer; the document becomes searchable only
    after a refresh creates a new segment (default every 1 s). The write is durable but not yet
    visible. Options: `refresh=wait_for` on that write, or serve "my recent items" from the primary
    database and merge, which is cheaper than refreshing per request.

??? question "What do k1 and b do in BM25, and when would you lower b?"
    \( k_1 \) controls how quickly term frequency saturates; \( b \) controls how strongly document
    length normalizes the score. Lower \( b \) when long documents are genuinely more relevant
    rather than just more verbose, for example for fields like product titles where length varies
    little, or for long technical documents where more content means more coverage.

??? question "You have 200 shards and p99 latency is bad even though p50 is fine. Why?"
    Each query waits for the slowest of 200 shard responses, so any single slow node (GC, merge,
    noisy neighbor) dominates the tail. Fixes: fewer, larger shards; custom routing to hit fewer
    shards; more replicas with adaptive replica selection; hedged requests; isolating heavy
    indexing from search nodes.

??? question "When would you choose IVF-PQ over HNSW?"
    When the dataset is too large to keep full-precision vectors plus a graph in RAM (hundreds of
    millions to billions of vectors), or when you need frequent bulk updates and GPU-friendly
    batch search. You accept lower raw recall and compensate by re-ranking the top candidates with
    full vectors.

??? question "Why does reciprocal rank fusion work without tuning?"
    It ignores incomparable raw scores and rewards documents that rank highly in several lists. The
    constant \( k \) dampens the advantage of a single first-place rank, so agreement across rankers
    matters more than one ranker's strong opinion. It is a robust baseline; tuned weighted fusion or
    a learned re-ranker can beat it once you have labeled data.

??? question "How do you change the analyzer on a live 2 TB index?"
    You cannot change analysis of existing terms in place. Create a new index with the new mapping,
    backfill from a snapshot of the source of truth, replay the change log from the snapshot point
    until caught up, validate counts and relevance on a judgment set, then atomically switch the
    read alias (and then the write path). Keep the old index until you are confident, for rollback.

## Further reading

- [Introduction to Information Retrieval (Manning, Raghavan, Schutze), free online](https://nlp.stanford.edu/IR-book/)
- [Elasticsearch: near real-time search](https://www.elastic.co/guide/en/elasticsearch/reference/current/near-real-time.html)
- [Elasticsearch: size your shards](https://www.elastic.co/guide/en/elasticsearch/reference/current/size-your-shards.html)
- [Practical BM25, Part 2 (Elastic)](https://www.elastic.co/blog/practical-bm25-part-2-the-bm25-algorithm-and-its-variables)
- [HNSW paper (arXiv 1603.09320)](https://arxiv.org/abs/1603.09320)
- [Billion-scale similarity search with GPUs (FAISS)](https://arxiv.org/abs/1702.08734)
- Related: [Web Search Engine case study](../case-studies/search-engine.md),
  [Search Autocomplete case study](../case-studies/typeahead.md),
  [Data Pipelines](../patterns/data-pipelines.md)
