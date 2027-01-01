# Design a Vector Database

!!! abstract "The problem in one minute"
    Build a managed, multi-tenant vector database: customers store embeddings (hundreds to a few
    thousand floats each) with metadata, and ask for the *k* nearest vectors to a query vector, often
    with a filter ("nearest, where `lang = 'de'` and `price < 50`"). Exact nearest-neighbour search is a
    full scan, and a billion 768-dimension float32 vectors is ~3 TB, so the engine must answer
    *approximately*, from compressed or disk-resident indexes, and say how approximate it is. The hard
    parts: picking and tuning an index (HNSW, IVF-PQ, DiskANN) on the recall / latency / memory
    triangle; filtered queries that quietly return nothing; graph indexes that hate deletes; keeping
    writes fresh without rebuilding indexes on every insert; sharding when every query must visit every
    shard; tenants that range from ten thousand vectors to a billion; and migrating a whole corpus when
    the embedding model changes. The design that wins treats the index like an LSM tree of immutable,
    independently built segments, measures recall against brute force continuously, and lets a query
    planner choose between graph search and brute force per query.

This page designs the storage and query engine. The [RAG platform case study](rag-platform.md) is its
main consumer: it covers chunking, permissions and answer generation, and
[section 7.2 there](rag-platform.md#72-vector-index-hnsw-vs-ivf-pq-vs-disk-based-sharding-and-tenants)
picks an index from the outside. The basics of embeddings, HNSW and IVF are in
[Search & Inverted Indexes](../building-blocks/search.md#vector-search); this page assumes them and goes
one level down.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
|---|---|---|
| Who are the customers? | ~5,000 companies building search, RAG, recommendations and deduplication; ~200,000 namespaces (collections) | Tenant size distribution drives index choice |
| How many vectors? | ~20B in total. The largest namespace has 1B; the median has ~10K | Skew: one index design will not fit both ends |
| Dimensions and type? | 256 to 3,072; assume 768-dimension float32 as the planning case | 3 KB per raw vector |
| Distance? | Cosine, dot product and L2, fixed per namespace | Cosine is dot product on normalized vectors |
| Query volume? | 100K queries/s at peak across the fleet; the largest namespace takes 5K/s | Replicas and fan-out cost |
| Latency? | Server-side p99 under 50 ms for top-10, p50 under 10 ms | Memory or SSD, not object storage, on the hot path |
| Recall target? | recall@10 of at least 0.95 by default, configurable per namespace | The product is a recall/latency/cost dial |
| Filters? | Yes, on typed metadata fields declared in the schema; equality, ranges, set membership | The hardest query type to get right |
| Writes? | Upserts and deletes at up to 100K vectors/s fleet-wide; bulk loads of 100M+ | Index freshness and build cost |
| Freshness? | New vectors searchable within ~2 s by default; an opt-in strong mode reads your own writes | Growing segments, sequence numbers |
| Who embeds? | Customers bring vectors; an optional managed embedding step exists | Re-embedding on model change |
| Keyword search? | Yes, hybrid BM25 + vector is a first-class query type | Second index per namespace |

## 2. Requirements

**Functional**

- Create namespaces with a dimension, a distance metric, a metadata schema and an index policy.
- Upsert, fetch and delete vectors by ID; delete by filter.
- Query top-k by vector, with a metadata filter, optional hybrid text query, and tunable search
  parameters (or a target recall the service tunes for).
- Consistency level per query: bounded staleness (default), eventual, read-your-writes (session) or
  strong.
- Aliases and index versions, so a namespace can be rebuilt (new model, new index type) and switched
  atomically.
- Stats: vector count, memory, measured recall, latency percentiles.

**Non-functional**

- Latency: p99 under 50 ms server-side for top-10 on hot namespaces; cold namespaces may pay a
  load penalty on the first query.
- Quality: measured recall@10 of at least 0.95 by default, reported to the customer per namespace.
- Durability: an acknowledged write is never lost (replicated log before acknowledging).
- Availability: 99.95% for queries; writes may be briefly rejected during failover but never lost.
- Isolation: one tenant's bulk load, expensive filters or hot namespace must not raise others' latency.
- Cost: memory is the dominant cost, so the service must offer cheaper tiers (quantized, disk, cold).

**Out of scope**

- Chunking, permission models and answer generation (see the [RAG platform](rag-platform.md)).
- Training embedding models.
- Full relational queries and joins; metadata is for filtering, not analytics.

## 3. Back-of-the-envelope estimates

**Bytes per vector.** A 768-dimension float32 vector is \( 768 \times 4 = 3{,}072 \) bytes. For the largest
namespace of 10⁹ vectors:

| Representation | Bytes per vector | 10⁹ vectors |
|---|---|---|
| float32 | 3,072 | 3.07 TB |
| float16 | 1,536 | 1.54 TB |
| int8 scalar quantization | 768 | 768 GB |
| Product quantization, 96 sub-vectors × 8 bits | 96 | 96 GB |
| Binary quantization, 1 bit per dimension | 96 | 96 GB |
| HNSW links, \( M = 16 \): \( 2M \) neighbours × 4 B at the base layer | 128 | 128 GB |

The FAISS guidelines give HNSW memory as \( d \times 4 + M \times 2 \times 4 \) bytes per vector
([FAISS wiki](https://github.com/facebookresearch/faiss/wiki/Guidelines-to-choose-an-index)), which is the
first and last rows added. A float32 HNSW index over 1B vectors is ~3.2 TB of RAM per copy. That is
more than any reasonable single server, so the largest namespace needs compression, disk, sharding, or all
three.

**Brute force is impossible at the top and free at the bottom.** An exact scan reads every vector.
For 1B float32 vectors, at ~200 GB/s of memory bandwidth per server:

$$
\frac{3.07 \times 10^{12}\ \text{B}}{2 \times 10^{11}\ \text{B/s}} \approx 15\ \text{s per query on one server}
$$

For the median namespace of 10⁴ vectors, the same scan reads \( 10^{4} \times 3{,}072 \approx 31 \) MB:
about 0.15 ms at the whole server's bandwidth, or ~2 ms on one core that streams ~15 GB/s (~0.5 ms for
int8 vectors). **Half the namespaces need no index at all**; a SIMD scan is exact, has no build cost, and
handles deletes and filters trivially. An index starts paying for itself somewhere around
10⁵–10⁶ vectors.

**Fleet memory.** 20B vectors as float32 are \( 2 \times 10^{10} \times 3{,}072 \approx 61 \) TB, and as
int8 HNSW about \( 2 \times 10^{10} \times (768 + 128 + 50) \approx 19 \) TB per copy (the 50 B covers IDs and
per-vector overhead). Two copies in RAM would be ~38 TB, or ~150 servers with 256 GB usable each. But
access is skewed: assume 20% of vectors (4B) are in namespaces queried at least once a minute.

| Tier | Vectors | Where | Footprint |
|---|---|---|---|
| Hot | 4B | int8 HNSW in RAM, 2–3 replicas | \( 4 \times 10^{9} \times 946\ \text{B} \approx 3.8 \) TB per copy |
| Warm | 6B | Disk graph: PQ codes in RAM, graph and vectors on NVMe | \( 6 \times 10^{9} \times 96\ \text{B} \approx 0.6 \) TB RAM, ~24 TB SSD (section 7.4) |
| Cold | 10B | Segment files on object storage, loaded on demand | 0 RAM until queried |
| Source of truth | 20B | float32 vectors + metadata on object storage | ~61 TB + metadata |

Object storage at a placeholder $0.02 per GB-month makes the 61 TB source of truth about $1,200 a
month; the same bytes in server RAM would cost two orders of magnitude more. Tiering is the largest
cost lever in the design.

**Query CPU.** Assume an int8 HNSW search at `efSearch` ≈ 100 computes a few thousand distances and
costs about 1 ms of one core (an assumption to verify with a benchmark on your hardware and data). The
largest namespace, split into 20 shards of 50M vectors, at 5K QPS:

$$
5{,}000\ \text{QPS} \times 20\ \text{shards} \times 1\ \text{ms} = 100\ \text{core-seconds per second} \approx 100\ \text{busy cores}
$$

At 50% target utilization that is ~200 cores. Memory for three replicas is
\( 3 \times 20 \times 50 \times 10^{6} \times 946\ \text{B} \approx 2.8 \) TB, or ~11 servers of 256 GB, which come
with ~350–700 cores (32–64 cores each). **The hot tier is memory-bound, not CPU-bound**: you buy servers for RAM and get
spare CPU, which is why compression beats adding replicas as a cost lever.

**Writes.** 100K upserts/s × 3,072 B ≈ 307 MB/s into the log, ~1 GB/s with three-way replication.
Index building is the heavier cost: an HNSW insert runs a search with `efConstruction` (say 200) and then
prunes neighbour lists; assume roughly 2–4 ms of CPU for 768 dimensions in a large graph (like the query
figure, an assumption to benchmark). At 100K inserts/s × 3 ms, that is ~300 cores, and background merges that rebuild larger
segments multiply it by the number of merge levels (3–4), so plan ~1,000 cores of indexing, separate
from query serving.

**Re-embedding the largest namespace.** If each vector came from ~250 tokens of text and an embedding
model does ~10⁵ tokens/s per GPU (the planning number used in the [RAG case study](rag-platform.md)):

$$
\frac{10^{9} \times 250}{10^{5}\ \text{tokens/s}} = 2.5 \times 10^{6}\ \text{GPU-s} \approx 700\ \text{GPU-hours}
$$

Rebuilding the index is another ~10⁹ × 3 ms ≈ 830 core-hours, and the namespace needs double the
memory until the old version is dropped.

!!! info "What the numbers tell you"
    Memory is the bill. Bytes per vector decide the server count, and quantization (4–32x) is worth more
    than any CPU optimization. The tenant size distribution splits the design: small namespaces want
    brute force and dense packing, large ones want sharded, compressed graph indexes. Every shard of a
    large namespace is visited by every query, so shard count multiplies query CPU. And index building,
    not query serving, is where write throughput goes.

## 4. API design

```http
PUT /v1/namespaces/products-eu
{ "dimension": 768, "metric": "cosine",
  "embedding_model": "acme-embed-v3",                 # label only; checked on query
  "schema": { "category": "keyword", "price": "float", "in_stock": "bool",
              "tenant_doc_acl": "keyword[]", "body": "text" },   # text field enables BM25
  "index": { "type": "auto", "target_recall": 0.95, "quantization": "int8",
             "rescore": true } }

POST /v1/namespaces/products-eu/vectors:upsert
{ "vectors": [ { "id": "sku-8812", "values": [0.013, -0.094, ...],
                 "metadata": { "category": "shoes", "price": 79.0, "in_stock": true,
                               "body": "Trail running shoe, waterproof" } } ] }
200 OK { "upserted": 1, "sequence": 918273 }        # namespace-wide write timestamp, for read-your-writes

POST /v1/namespaces/products-eu/vectors:delete
{ "filter": { "category": { "$eq": "discontinued" } } }
202 Accepted { "operation_id": "op_41", "sequence": 918301 }

POST /v1/namespaces/products-eu/query
{ "vector": [ ... ], "top_k": 10,
  "filter": { "category": { "$in": ["shoes", "boots"] }, "price": { "$lt": 100 } },
  "text": "waterproof trail shoe", "fusion": { "method": "rrf", "k": 60 },
  "consistency": { "level": "bounded" },           # or "strong", or "session" with "min_sequence"
  "search": { "ef": 128 },                         # optional override of the auto-tuned value
  "include": ["metadata"] }
200 OK { "matches": [ { "id": "sku-8812", "score": 0.873, "metadata": { ... } }, ... ],
         "plan": "graph_filtered", "shards": 20, "est_recall": 0.96 }

POST /v1/namespaces/products-eu/aliases/live  { "target": "products-eu@v4" }
GET  /v1/namespaces/products-eu/stats
200 OK { "vectors": 48210331, "memory_bytes": 46100000000, "recall_at_10": 0.962,
         "p99_ms": 21, "index_versions": ["v3", "v4"] }
```

Design choices in the API:

- **Upserts return a sequence number.** It is a timestamp from a namespace-wide timestamp oracle, not
  a per-shard counter, so it can be compared across shards: every shard's log is ordered by it, and idle
  shards append periodic "time tick" entries so their applied position keeps advancing. A client that
  needs read-your-writes passes it back as `min_sequence`; the query waits until every shard has applied
  that position (with a timeout). The default is bounded staleness, which waits only when a shard has
  fallen further behind than the bound (normally never). Milvus exposes the same spectrum as Strong,
  Bounded, Session and Eventually, implemented with a guarantee timestamp that query nodes wait on
  ([Milvus consistency](https://milvus.io/docs/consistency.md)), and its coordinator issues the
  timestamps and time ticks ([Milvus architecture](https://milvus.io/docs/architecture_overview.md)).
- **`target_recall` instead of raw knobs.** Most customers cannot tune `efSearch` or `nprobe`; the
  service measures recall (section 7.10) and sets them. Experts can still override per query.
- **The response reports the plan.** `graph_filtered` versus `brute_force` and the estimated recall make
  a query's cost and quality explainable, the same way `EXPLAIN` does in a database.
- **The embedding model is part of the namespace.** Queries carry the model label (or the service embeds
  text itself); a mismatch is an error, not a silently wrong answer.

## 5. Data model

| Entity | Key | Main attributes | Where it lives |
|---|---|---|---|
| `namespace` | `namespace_id` | Dimension, metric, schema, index policy, embedding model, current alias target, tier | Metadata store (strongly consistent, etcd- or database-backed) |
| `shard_map` | `namespace_id`, `version` | List of shards, each with its replica set and key range or hash range | Metadata store; cached in every router (directory-based sharding) |
| `log_entry` | `shard_id`, `sequence` | Upsert, delete or time tick, vector, metadata; `sequence` is the namespace-wide timestamp | Replicated write-ahead log, retained until segments are durable |
| `vector_record` | `namespace_id`, `id` | Vector (float32 source), metadata, sequence of last write | Segment files in object storage; cached on query nodes |
| `segment` | `segment_id` | Shard, sequence range, state (growing, sealed, indexed), index type and params, row count, deleted count | Segment manifest in metadata store; files in object storage |
| `delete_bitmap` | `segment_id` | Bitmap of deleted row offsets, last applied sequence | Query nodes, persisted with the manifest |
| `metadata_index` | `segment_id`, field | Inverted index (value → row bitmap) for keyword fields, sorted structure for ranges | Inside each segment |
| `id_locator` | `namespace_id`, `id` | Segment and row offset of the live version | Per-shard key-value index, for upserts, fetches and deletes |

Three decisions shape this model:

- **Segments are immutable** once sealed. An upsert writes a new row in the growing segment and marks
  the old row deleted in its segment's bitmap. This is the LSM pattern (see the
  [LSM tree lab](../labs/lsm-tree.md)) applied to indexes that cannot be updated in place cheaply.
- **The source of truth is the float32 vectors in object storage**, not the index. Every index
  (quantized, graph, IVF) is a derived, rebuildable artifact, so changing index type or parameters is a
  rebuild, never a migration of primary data.
- **Routing is a directory**, not a hash function: `namespace → shard set → replicas` lives in the
  metadata store. That lets tiny namespaces be packed together and large ones be split or moved without
  rehashing everyone (see [directory-based partitioning](../building-blocks/partitioning.md#directory-based-lookup-partitioning)).

```mermaid
stateDiagram-v2
    [*] --> Growing: first write to shard
    Growing --> Sealed: size or age limit reached
    Sealed --> Indexing: builder picks it up
    Indexing --> Indexed: index files uploaded
    Indexed --> Serving: query nodes load, growing copy dropped
    Serving --> Compacting: small segments or many deletes
    Compacting --> Retired: merged segment serving
    Retired --> [*]: files garbage collected
    Indexing --> Sealed: builder failed, retry
```

## 6. High-level design

```mermaid
flowchart LR
    C["Client"] --> GW["API gateway<br/>auth, quotas"]
    GW --> RT["Router<br/>namespace directory"]
    RT -->|"writes"| LOG[("Replicated log<br/>per shard")]
    RT -->|"queries"| QC["Query coordinator<br/>plan, scatter, merge"]
    LOG --> ING["Ingest node<br/>growing segment"]
    ING -->|"seal"| OS[("Object storage<br/>segments, vectors")]
    OS --> BLD["Index builders<br/>HNSW, IVF-PQ, disk graph"]
    BLD --> OS
    QC --> QN1["Query node<br/>shard 1 replica"]
    QC --> QN2["Query node<br/>shard 2 replica"]
    QC --> ING
    OS -.->|"load indexed segments"| QN1
    OS -.->|"load indexed segments"| QN2
    META[("Metadata store<br/>namespaces, shard map,<br/>segment manifests")] -.-> RT
    META -.-> QC
    CMP["Compaction and<br/>recall monitor"] -.-> META
```

**Write path.** The router looks up the namespace's shard map and appends the upsert to the shard's
replicated log, stamped with a timestamp from the oracle; once a quorum has it, the client gets that
sequence number (the largest one, if a batch spans several shards). The ingest node for that
shard applies log entries to an in-memory **growing segment** and updates the `id_locator` and delete
bitmaps for overwritten IDs. When the growing segment reaches its size or age limit, it is sealed and
written to object storage. An **index builder** builds the segment's index (the right type for the
namespace's tier), uploads it, and the manifest switches the segment to `Indexed`. Query nodes load it,
and the growing copy is dropped. Milvus uses the same split: data nodes build indexes on sealed
segments and query nodes load them and replace the growing data, while streaming nodes search the
growing data ([Milvus architecture](https://milvus.io/docs/architecture_overview.md)).

**Query path.** The coordinator resolves the alias once, gets the shard set, estimates the filter's
selectivity, and chooses a plan. It sends the query to one replica of each shard. Each query node
searches its indexed segments and the ingest node searches the growing segment; each applies the delete
bitmaps and returns its local top-k' (a little more than k). The coordinator merges the lists, optionally
re-scores the top candidates with full-precision vectors, fetches metadata and returns.

**Control path.** The metadata store holds namespaces, shard maps and segment manifests. A compaction
scheduler merges small segments and rewrites segments with many deletes. A recall monitor runs sampled
queries against brute force and adjusts search parameters.

```mermaid
sequenceDiagram
    participant Cl as Client
    participant Co as Query coordinator
    participant M as Metadata cache
    participant S1 as Shard 1 replica
    participant S2 as Shard 20 replica
    participant G as Growing segments
    Cl->>Co: query vector, top_k 10, filter
    Co->>M: resolve alias, shard map, stats
    M-->>Co: v3, 20 shards, filter selectivity 4%
    Co->>Co: plan graph_filtered, ef 160, k' 20
    par scatter to all shards
        Co->>S1: search indexed segments
    and
        Co->>S2: search indexed segments
    and
        Co->>G: brute force growing segments
    end
    S1-->>Co: local top 20 after delete bitmap
    S2-->>Co: local top 20 after delete bitmap
    G-->>Co: local top 20
    Co->>Co: merge, rescore top 40 with float32
    Co-->>Cl: top 10, plan, est_recall
```

## 7. Deep dives

### 7.1 Exact versus approximate search, and what "recall" promises

**Exact k-NN** computes the distance from the query to every vector and keeps the best k in a heap:
\( O(N \cdot d) \) work and a full read of the data. It is the right answer more often than people
expect: for small namespaces, for queries whose filter leaves only a few thousand candidates, and as
the ground truth for measuring everything else. FAISS's own guidance is that the flat index is the only
one that guarantees exact results, and that for a small number of searches, building an index does not
pay back ([FAISS wiki](https://github.com/facebookresearch/faiss/wiki/Guidelines-to-choose-an-index)).
Implement it well: SIMD distance kernels, int8 or float16 scans where the namespace allows it, and
batched matrix multiplication when many queries arrive together.

**Approximate nearest neighbour (ANN)** gives up the guarantee to avoid reading most vectors. The
quality measure is **recall@k**: the fraction of the true top-k (from exact search) that the index
returned.

$$
\text{recall@}k = \frac{|\text{ANN}_k(q) \cap \text{Exact}_k(q)|}{k}
$$

Three things to be precise about:

- **Recall is per query, averaged.** A mean of 0.95 can hide a tail of queries at 0.5, usually queries
  far from the data (out-of-distribution) or with selective filters. Report percentiles of per-query
  recall, not just the mean.
- **Recall is relative to the embedding**, not to relevance. A perfect index returns the true nearest
  vectors, which may still be irrelevant if the model is weak. Index recall and retrieval quality
  (nDCG, the RAG page's golden sets) are different metrics owned by different people.
- **Every ANN parameter is a point on a curve.** Raising `efSearch` or `nprobe` buys recall with
  latency. [ANN-Benchmarks](https://ann-benchmarks.com/) plots exactly this, recall against queries per
  second, per algorithm and dataset; use it to shortlist algorithms, then measure on your own vectors,
  because curves differ widely between datasets.

Locality-sensitive hashing, the classic textbook answer (see
[MinHash and LSH](../building-blocks/probabilistic.md#minhash-and-locality-sensitive-hashing)), is rarely the
engine of a modern vector database: at high recall, graph and quantization indexes need far fewer
distance computations for dense embeddings. LSH remains useful for near-duplicate detection on sets.

### 7.2 HNSW: the graph, its parameters and its memory

HNSW ([Malkov and Yashunin](https://arxiv.org/abs/1603.09320)) is a layered proximity graph. Every vector
is a node at layer 0; each node is also placed on higher layers with exponentially decreasing
probability, so upper layers are sparse "express lanes". A search enters at the top layer, greedily
walks to the node closest to the query, drops a layer, and repeats. At layer 0 it runs a best-first
search that keeps a candidate list of size `efSearch` and returns the best k. The authors show this
layered structure gives logarithmic scaling of search complexity.

| Parameter | What it controls | Typical range | Effect of raising it |
|---|---|---|---|
| `M` | Links per node on upper layers; layer 0 allows \( 2M \) | 8–64 (FAISS suggests 4–64) | Better recall at a given `efSearch`, more memory, slower build |
| `efConstruction` | Candidate list size while inserting | 64–512 | Better graph quality, slower build; no query cost |
| `efSearch` | Candidate list size while querying (must be ≥ k) | k to several hundred | Higher recall, higher latency, roughly linearly |

**Memory.** hnswlib puts the link cost at roughly \( M \times 8\text{–}10 \) bytes per element
([hnswlib parameters](https://github.com/nmslib/hnswlib/blob/master/ALGO_PARAMS.md)); at \( M = 16 \)
that is 128–160 B, small next to a 3,072-byte float32 vector but comparable to a 96-byte quantized one.
Once vectors are compressed, the graph becomes a large share of the footprint, which is a reason to keep
`M` modest for quantized indexes.

**Why HNSW wins in RAM.** Few distance computations per query, no training step, good behaviour across
datasets, incremental inserts. On ANN-Benchmarks, graph-based indexes sit on or near the best
recall-versus-throughput frontier for most datasets.

**What HNSW costs.**

- **Random memory access.** Each hop touches a neighbour list and several vectors scattered in memory.
  HNSW is fast in RAM and slow on disk, which is why disk-resident indexes need a different graph
  (section 7.4).
- **Build time.** Every insert is a search. A graph of 50M vectors takes hours of CPU to build, which
  drives segment sizing (section 7.5).
- **Deletes.** Removing a node breaks paths through it. Libraries mark it deleted and keep it for
  navigation (it is still traversed, but never returned) or try to repair neighbours. As tombstones
  accumulate, search visits more dead nodes for the same recall, and recall drops. The robust answer is
  to rebuild, which is what segment compaction does.
- **Filters.** The graph is built for the whole dataset. A filter that removes most nodes removes most
  paths (section 7.6).

**Tuning rule.** Fix `M` and `efConstruction` per tier when the index is built (changing them means a
rebuild), and tune `efSearch` per namespace at query time against measured recall. It is the only knob
that is free to move.

### 7.3 IVF, product quantization and other compression

**IVF (inverted file).** Train k-means with `nlist` centroids; store each vector in the list of its
nearest centroid. A query finds its `nprobe` nearest centroids and scans only those lists. For datasets
under 1M vectors, FAISS suggests `nlist` between \( 4\sqrt{N} \) and \( 16\sqrt{N} \), trained on 30–256
vectors per centroid; above that it lists fixed sizes with an HNSW index over the centroids: 65,536 lists
for 1M–10M vectors, 262,144 (2¹⁸) for 10M–100M and 2²⁰ for 100M–1B
([FAISS wiki](https://github.com/facebookresearch/faiss/wiki/Guidelines-to-choose-an-index)). For a
50M-vector shard that is 262,144 lists of ~190 vectors; with `nprobe = 256`, a query scans
\( 256 / 262{,}144 \approx 0.1\% \) of the shard, about 49K vectors. IVF has sequential, cache-friendly
scans, cheap inserts (assign to a list) and cheap deletes, but it needs training, and when the data
drifts from the training sample, lists become unbalanced and recall drops until you retrain.

**Product quantization (PQ).** [Jégou, Douze and Schmid](https://doi.org/10.1109/TPAMI.2010.57) split a
d-dimensional vector into m sub-vectors and quantize each with its own 256-entry codebook, so a vector
becomes m bytes. For d = 768 and m = 96, each 8-dimension sub-vector becomes one byte: 96 bytes instead
of 3,072, a 32x reduction. At query time, **asymmetric distance computation** precomputes a table of
distances from each query sub-vector to all 256 codewords (\( 96 \times 256 \) entries), after which the
distance to any stored vector is 96 table lookups and adds. IVF-PQ combines the two and is the classic
billion-scale index ([FAISS library paper](https://arxiv.org/abs/2401.08281); on GPUs,
[Johnson, Douze and Jégou](https://arxiv.org/abs/1702.08734)).

**The recall cost of PQ.** Compressed distances are approximate, so the order of close candidates gets
shuffled. The standard fix is **re-scoring**: fetch the top \( r \times k \) candidates by PQ distance (say
\( r = 10 \)), compute exact distances with the full vectors (from RAM, SSD or a fast object cache), and
re-rank. This turns PQ from "low recall" into "high recall with one extra read per candidate", and it
is why the float32 source of truth must stay reachable. **OPQ** (optimized product quantization) learns
a rotation before splitting so the sub-vectors carry more balanced information, which reduces
quantization error; the FAISS guidelines describe it, applied in front of PQ, as "a linear
transformation of the vectors to make them easier to compress".

**Scalar and binary quantization.** Simpler and training-free:

| Scheme | Compression vs float32 | Reported quality retained | Notes |
|---|---|---|---|
| float16 | 2x | Nearly lossless for most embeddings | Cheapest first step |
| int8 scalar (per-dimension min/max to 256 levels) | 4x | ~97% without re-scoring, ~99% with (fetching 4–5x k) | Good default for HNSW in RAM |
| Binary (sign bit per dimension, Hamming distance) | 32x | ~92.5% without re-scoring, ~96% with | Only for models trained or tested for it |
| PQ, 96 × 8 bits | 32x | Dataset-dependent; re-scoring expected | Needs training |

The int8 and binary figures are from Hugging Face's
[embedding quantization study](https://huggingface.co/blog/embedding-quantization) with one 1,024-dimension
model on the MTEB retrieval tasks (nDCG@10 retained); they are a starting point, not a guarantee for
your model. Elasticsearch documents the same menu (4x, 8x or up to 32x memory reduction) and keeps the
full vectors on disk for re-scoring
([Elastic kNN tuning](https://www.elastic.co/docs/deploy-manage/production-guidance/optimize-performance/approximate-knn-search)).
Dimension truncation of models trained for it (Matryoshka-style, covered in the
[RAG case study](rag-platform.md#3-back-of-the-envelope-estimates)) stacks with all of these.

**Decision.** Hot tier: int8 HNSW in RAM with float32 re-scoring of the top candidates from a local SSD
copy. Warm tier: disk graph with PQ codes in RAM (next section). IVF-PQ for namespaces where build cost
matters more than latency (frequently rebuilt, batch-loaded catalogs) and for GPU batch search.

### 7.4 Disk-resident indexes: DiskANN and Vamana

HNSW on SSD is slow because every hop is a random read, and the path from the top layer down is long.
**DiskANN** ([Subramanya et al., NeurIPS 2019](https://papers.nips.cc/paper/2019/hash/09853c7fb1d3f8ee67a61b6bf4a7f8e6-Abstract.html))
designs the graph and layout for SSDs:

- **Vamana graph.** A single-layer graph with a bounded out-degree R, built with a pruning rule that
  keeps some long-range edges (controlled by a parameter α slightly above 1), so searches converge in
  few hops.
- **PQ codes in RAM, everything else on SSD.** The compressed vectors guide the search in memory; the
  full-precision vector and neighbour list of each node sit together in one SSD block, so one read gives
  both the exact distance for re-ranking and the next hops.
- **Beam search.** Each step issues a small batch of parallel reads for the most promising frontier
  nodes, keeping the SSD queue busy and cutting round trips.

The paper reports serving the billion-point SIFT1B dataset on one workstation with 64 GB of RAM and an
inexpensive SSD, at more than 5,000 queries per second with under 3 ms mean latency and 95%+ 1-recall@1
on 16 cores. SIFT vectors are 128 bytes each; our 768-dimension float32 vectors are 24 times larger per
node, so expect more SSD space and bandwidth per vector, but the shape of the result holds: RAM scales
with PQ code size, not vector size.

For our warm tier, a graph node holds a 3,072-byte vector and a neighbour list (say 64 neighbours × 4 B =
256 B), just under one 4 KB block: \( 6 \times 10^{9} \times 4\ \text{KB} \approx 24 \) TB of NVMe across the tier,
and 96-byte PQ codes in RAM (~0.6 TB). If a query needs ~100 block reads per shard, a drive doing a few
hundred thousand random 4 KB reads per second serves a few thousand shard-queries per second.

**Updates.** Plain DiskANN is built in batch. FreshDiskANN
([Singh et al., 2021](https://arxiv.org/abs/2105.09613)) adds an in-memory index for new points, a delete
list, and a periodic background merge into the SSD index, the same shape as our segment design. Filtered
variants exist too ([Filtered-DiskANN, WWW 2023](https://doi.org/10.1145/3543507.3583552)).

### 7.5 Writes, deletes and freshness: an LSM tree of indexes

Graph indexes are expensive to update in place and cheap to search when immutable. So borrow the LSM
tree's shape (see [Lucene's immutable segments](../building-blocks/search.md#immutable-segments-refresh-and-merge-the-lucene-model)):

1. **Log first.** Writes append to the shard's replicated log and are acknowledged after a quorum.
   Durability never depends on an index being built.
2. **Growing segment.** The ingest node applies the log to an in-memory segment searched by brute force
   (or a small incremental HNSW). Cap it at ~100K vectors: a brute-force scan of
   \( 10^{5} \times 768 \) int8 values is ~77 MB, ~5 ms on one core or about a millisecond split across a
   few cores. That cap is what makes new writes searchable within a second or two without building
   anything.
3. **Seal and build.** A full growing segment is sealed, written to object storage, and handed to an
   index builder. Building is done once; every replica downloads the same files. This removes the need
   for each replica to rebuild the graph and keeps replicas identical.
4. **Tiered compaction.** Many small segments make queries slow, because each segment is a separate
   graph to search. Elastic documents that kNN search "can be up to several times faster if there are
   fewer segments" ([Elastic kNN tuning](https://www.elastic.co/docs/deploy-manage/production-guidance/optimize-performance/approximate-knn-search)).
   Merge segments up a size ladder (100K → 1M → 10M → 50M) and stop at the shard's target size.

**Deletes and upserts.** A delete sets a bit in the owning segment's delete bitmap, found via the
`id_locator`. Searches skip deleted rows when collecting results but may still traverse them in a graph.
An upsert is a delete of the old row plus an insert into the growing segment. Compaction drops deleted
rows and rebuilds the graph. Trigger it on two thresholds:

- **Deleted fraction.** Above ~10–20% deleted in a segment, rewrite it (the [RAG case study](rag-platform.md#74-permission-aware-retrieval-freshness-and-deletes)
  uses the same threshold). Below that, the graph still navigates well; above it, recall at a fixed
  `efSearch` drifts down and latency up. The recall monitor (section 7.10) confirms the threshold per
  namespace rather than trusting a constant.
- **Segment count.** Keep the number of segments per shard bounded (say under 20).

**Hard deletes for compliance.** A bit in a bitmap is a *logical* delete; the bytes stay in segment files
until compaction rewrites them and old files are garbage collected, and they remain in the log until it
is truncated. For right-to-erasure requests, force compaction of the affected segments and track the
request until every copy (segments, replicas, caches, log) is gone.

**Freshness and consistency.** A query at sequence \( s \) is correct if every shard has applied the log
up to \( s \) in its growing segment; because \( s \) is a namespace-wide timestamp and idle shards advance
through time ticks, "every shard has reached \( s \)" is well defined. Bounded staleness (the default)
serves whatever is applied as long as every shard is within the bound (say 2 s, the freshness target);
a shard further behind makes the query wait or go to a fresher copy. Read-your-writes passes
`min_sequence` and waits. A subtle bug to avoid: a segment
sealed and handed off must not disappear from queries between "growing copy dropped" and "indexed copy
loaded". Swap them atomically through the manifest, with the manifest version part of the query plan.

### 7.6 Filtered search

Filters are where vector databases silently fail. Let \( s \) be the filter's selectivity, the fraction of
vectors that pass it.

| Strategy | How | Works when | Fails when |
|---|---|---|---|
| **Post-filter** | ANN top \( k' \), then drop non-matching | \( s \) is large (most vectors pass) | \( s \) is small: you need \( k' \approx k/s \) candidates; for \( s = 0.1\% \) and k = 10 that is 10,000 |
| **Pre-filter + brute force** | Compute the matching set from metadata indexes (a bitmap), scan only those vectors exactly | The matching set is small (up to some tens of thousands of vectors per shard) | The matching set is large: the scan becomes a full scan |
| **Filter-aware graph traversal** | Traverse the graph, but only admit matching nodes into the result set | \( s \) is moderate (a few % and up) | \( s \) is tiny or the filter is negatively correlated with the query: the search wanders through non-matching regions and either runs out of budget (low recall) or becomes exhaustive |
| **Filter-specific index structures** | Build graphs with filter labels in mind (Filtered-DiskANN) or denser neighbour lists (ACORN) | Known label sets (Filtered-DiskANN), arbitrary predicates (ACORN) | Cost: bigger graphs or restricted predicate types |
| **Partition by the filter** | Make the field a partition key: separate namespaces or segments per value | Every query filters on it with equality (tenant, language, region) | Ranges and arbitrary combinations |

**The failure to design for.** A real, common case: pgvector's HNSW index scans with `hnsw.ef_search = 40`
by default ([pgvector](https://github.com/pgvector/pgvector)). Without iterative scans, if a `WHERE` clause
matches 10% of rows and the filter is applied after the index scan, a top-10 query returns about 4 rows,
with no error. pgvector
0.8.0 (October 2024) added **iterative index scans**, which keep scanning the index until enough rows
pass the filter, and 1.0.0 (December 2026) turned them on by default for HNSW
([changelog](https://github.com/pgvector/pgvector/blob/master/CHANGELOG.md)). The lesson for any engine: a
filtered query must either return k results or say why not.

**Filter-aware traversal in the literature and in products.** Weaviate describes the same cliff: with a
restrictive filter "an HNSW traversal becomes exhaustive", so it switches to flat search when the filter
matches less than ~15% of the data (configurable), and since v1.34 defaults to ACORN, which it notes is
especially useful when the filter has low correlation with the query vector
([Weaviate filtering](https://docs.weaviate.io/weaviate/concepts/filtering)).
[ACORN](https://arxiv.org/abs/2403.04871) (Patel et al., SIGMOD 2024) builds a denser HNSW and, at query
time, expands through neighbours' neighbours so the subgraph of matching nodes stays connected; the
authors report 2–1,000x higher throughput than prior methods at a fixed recall.

**Our query planner** chooses per query and per shard:

```mermaid
flowchart TD
    Q["Query with filter"] --> E["Estimate matching rows per shard<br/>from metadata bitmaps"]
    E --> N{"Matching rows"}
    N -->|"under ~50K"| BF["Pre-filter, exact scan<br/>of matching vectors"]
    N -->|"over ~50K and selectivity under ~5%"| AC["Filter-aware traversal<br/>two-hop expansion, larger ef"]
    N -->|"over ~50K and selectivity over ~5%"| GF["Graph search, skip non-matching<br/>ef scaled by 1 / selectivity"]
    AC --> CHK{"Fewer than k results<br/>or budget exhausted?"}
    GF --> CHK
    CHK -->|"yes"| BF
    CHK -->|"no"| R["Return with est_recall"]
    BF --> R
```

The thresholds are illustrative; set them from measured cost per shard. The bitmap comes from
per-segment inverted indexes on metadata fields (the same structure as a search engine's postings,
usually compressed roaring bitmaps), so estimating the matching count is an intersection of bitmaps,
cheap compared with the vector search itself. Two more rules:

- **Metadata must be declared.** Filterable fields are in the schema so the engine builds indexes for
  them. An undeclared field can only be post-filtered, and the API says so.
- **Measure filtered recall separately**, bucketed by selectivity. An index at 0.97 overall can be at
  0.6 for the 0.1% bucket.

### 7.7 Sharding, replication and the query path

**Random (hash) sharding with scatter-gather.** Assign each vector to a shard by `hash(id)`. Every shard
holds a random sample of the namespace, so every shard must be searched, and the coordinator merges
per-shard top-k lists. This is document partitioning, the same choice web search makes (see
[partitioning the index](search-engine.md#71-partitioning-the-index-by-document-or-by-term)).

- **Correctness of the merge.** The global top-k is contained in the union of the per-shard top-k lists,
  so exact merging is easy, provided every shard returns a full k (not k divided by the shard count):
  all ten global winners may sit on one shard. With ANN, each shard's list is itself approximate, and
  with int8 or PQ scores a true top-k vector can rank just below k on its shard; ask each shard for k' a
  bit larger than k (say 2k) and re-score the merged candidates with full-precision vectors, so those
  near-misses at the cut-off are recovered. A vector the shard's graph search never visited is not
  recovered this way; only a larger `ef` fixes that.
- **Cost.** Query CPU scales with the shard count. Twenty shards of 50M cost more CPU per query than one
  graph of 1B would (graph search cost grows slowly with N, so most of the work is repeated per
  shard). Shards exist because one graph of 1B does not fit in one server's RAM or build in reasonable
  time, not because they make queries cheaper.
- **Tail latency.** The query waits for the slowest shard: with 20 shards each at a 1% chance of a slow
  response, \( 1 - 0.99^{20} \approx 18\% \) of queries hit one. Hedge requests to a second replica after the
  shard's p95, and return partial results with a flag rather than time out entirely. See
  [query serving and the tail](search-engine.md#74-query-serving-and-the-tail) and the
  [tail latency lab](../labs/tail-latency.md).

**Partitioning by cluster.** Alternatively, run k-means over the namespace and place each cluster on a
shard; the coordinator sends each query only to the shards whose centroids are nearest (an IVF at
the shard level).

| | Hash sharding, scatter-gather | Cluster partitioning, routed |
|---|---|---|
| Shards touched per query | All | A few (like `nprobe`) |
| CPU per query | High, grows with shard count | Low |
| Recall | As good as each shard's index | Lower near cluster boundaries unless you probe more shards |
| Balance | Even data and load by construction | Skewed: popular regions of the space become hot shards |
| Rebalancing | Split or move shards by hash range | Re-cluster when the data drifts, move many vectors |
| Writes | Each write goes to one shard by ID | Each write goes to the shard of its nearest centroid; upserts may move shards |

**Decision:** hash sharding for the hot tier, because balanced load and predictable recall matter more
than CPU, which is spare (section 3). Cluster routing is worth it for very large, read-heavy, batch
namespaces where the CPU per query dominates cost. See
[hot partitions](../building-blocks/partitioning.md#hot-partitions-and-the-celebrity-problem) for why the
skew in the second column is hard.

**Shard sizing.** Pick shard size from build time and recovery time, not only from memory: a 50M-vector
int8 HNSW shard is ~47 GB, which a replacement node can download from object storage in a few minutes at
several Gbps, and its graph can be rebuilt in hours. Bigger shards make both worse.

**Replicas for QPS and availability.** Replicas of a shard are identical copies of the same immutable
segment files; the shard's growing segment is served by its ingest nodes, which tail the shard's log
(run two per shard so it survives a node loss). Replicas add read
throughput linearly and cost RAM linearly. Keep at least two replicas in different zones for
availability, and add more for QPS. Because segments are built once and shipped, adding a replica is a
download, not a rebuild. Replication mechanics are in [Replication](../building-blocks/replication.md).

### 7.8 Hybrid search: BM25 and vectors together

Dense vectors capture meaning; lexical search captures exact tokens (product codes, names, error
strings) that embeddings blur. A namespace with a `text` field gets a per-segment inverted index next to
the vector index, built in the same segment lifecycle, so deletes, compaction and consistency apply to
both at once.

A hybrid query runs both retrievers per shard, each returning its top \( k' \), and fuses them with
**reciprocal rank fusion**, which only uses ranks and needs no score calibration. The formula and a
worked example are in [hybrid search and RRF](../building-blocks/search.md#hybrid-search-and-reciprocal-rank-fusion).
Two engine-level details matter:

- **Fuse globally, not per shard.** BM25 statistics (document frequency) differ per shard; merge the
  lexical lists across shards first, then fuse with the merged vector list. Use global term statistics
  or accept small per-shard differences in BM25 scores.
- **Filters apply to both retrievers.** The same metadata bitmap restricts the postings intersection and
  the vector search; otherwise fusion mixes allowed and disallowed results.

Sparse learned vectors (term weights produced by a model) fit the same inverted-index machinery and are
a third retriever some customers use; the engine treats them as postings with float weights.

### 7.9 Multi-tenancy: namespaces, packing and whales

Two ways to host many customers:

| | Namespace per tenant (silo or packed) | One shared index with a `tenant_id` filter |
|---|---|---|
| Query cost | Only the tenant's vectors are touched | Every query is a filtered query with tiny selectivity |
| Recall | Independent per tenant | A small tenant in a large shared graph is the worst case of section 7.6 |
| Isolation | Per-namespace quotas, easy to move | One hot tenant slows the shared index |
| Deletion of a tenant | Drop its segments | Delete by filter, then compaction of every shard |
| Overhead | Fixed cost per namespace (metadata, open segments) | Lowest per tenant |

**Decision: namespace per tenant, packed.** A shared index with a tenant filter looks cheap and fails on
recall: a tenant with 10⁴ vectors in a 10⁹-vector graph is a filter of selectivity 10⁻⁵. Instead:

- **Small namespaces** (under ~10⁵ vectors) have no graph at all. They are brute-force segments packed
  many-to-a-node by the directory; a query for a median namespace (10⁴ vectors) scans ~8 MB as int8 or
  ~31 MB as float32, a few milliseconds at most on one core. This is the common case, and it is exact.
- **Medium namespaces** get their own HNSW segments on shared nodes.
- **Whales** (10⁷ and up) get dedicated shards and replicas, sized individually, possibly their own
  node pools. See [large-tenant handling](../patterns/multi-tenancy.md#whales-large-tenant-handling) and the
  [silo, pool and bridge](../patterns/multi-tenancy.md#silo-pool-and-bridge) models.
- **Cold namespaces** are evicted from RAM to object storage and reloaded on the next query. The first
  query after eviction pays seconds of load; state that in the tier's SLO, and keep the segment files
  small enough to load quickly.

Moving a namespace between these classes is a directory change plus a background copy: build the new
layout, catch up from the log, switch the shard map version, drop the old layout. The same mechanics
are in [moving tenants between shards](../patterns/multi-tenancy.md#moving-tenants-between-shards).

**Noisy neighbours.** Per-namespace quotas on query rate, write rate and filter cost; bulk loads go
through a separate, low-priority indexing queue; index builders are a shared pool with fair scheduling
across tenants, so one 100M-vector import does not delay everyone's segment builds.

### 7.10 Evaluation and recall monitoring in production

You cannot tune or promise recall you do not measure. The ground truth is brute force on a sample.

- **Sample queries.** Log a small fraction of real queries per namespace (vectors and filters), with
  the customer's consent in the data terms. For new namespaces, use held-out stored vectors as queries.
- **Compute exact answers offline.** For 1,000 sampled queries against the 1B-vector namespace:
  \( 10^{3} \times 10^{9} \times 768 \times 2 \approx 1.5 \times 10^{15} \) floating-point operations, about 15 s of
  compute on a GPU sustaining ~100 TFLOP/s, though streaming 1.5 TB of float16 vectors through it will
  take longer than the arithmetic. Either way it is a nightly batch job, not a production cost.
- **Compare.** Run the same queries through the production path and compute recall@k per query. Report
  mean and p10 of per-query recall, overall and per filter-selectivity bucket.
- **Close the loop.** If recall falls below target, raise `efSearch` or `nprobe` for that namespace (the
  planner's defaults), schedule compaction if deletes are high, or flag the index for a rebuild with
  higher `M`. If recall is far above target, lower them and save CPU. This is how `target_recall` in the
  API is honoured.

Recall drifts for reasons nobody deploys: accumulating deletes, data drift away from IVF centroids or
PQ codebooks trained on old data, a new customer query pattern (out-of-distribution queries), and filter
distributions changing. Continuous measurement is the only defence.

### 7.11 Re-embedding when the model changes

Vectors from different embedding models live in different spaces; they must never be compared, and a
query must be embedded with the same model as the index. A model upgrade is therefore an **index
version migration**, which the engine supports directly:

1. Create `products-eu@v4` with the new dimension and model label, alongside `@v3`.
2. Dual-write: new and changed items go to both versions (the client, or the managed embedding step,
   embeds with both models).
3. Backfill `@v4` from the source text, in a low-priority queue. This is the expensive step: ~700
   GPU-hours for the 1B-vector namespace (section 3), plus ~830 core-hours of index builds. The engine
   cannot re-embed vectors on its own; it needs the source text, which the customer (or the
   [RAG platform's chunk store](rag-platform.md#71-ingestion-parsing-chunking-and-re-embedding)) keeps.
4. Evaluate: the recall monitor checks index recall; the customer's relevance evaluation decides
   whether the new model is better.
5. Switch the alias `live → @v4` atomically. Queries resolve the alias once and carry the version, so no
   query embeds with `v3` and searches `v4`.
6. Keep `@v3` for a rollback window, then drop it.

**Cost.** During the migration the namespace uses twice the memory. For a whale, schedule capacity in
advance or build `@v4` on the warm tier first and promote it. Cheaper alternatives that avoid a full
re-embed (linear adapters that map old vectors into the new space) exist but lose quality; treat them as
an evaluation candidate, not a default.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks next |
|---|---|---|---|
| v1: an extension | Up to ~10M vectors, hundreds of QPS | pgvector or a library (FAISS, hnswlib) inside an existing database or service; HNSW in RAM; filters in SQL | Memory of one server, filtered queries returning too few rows, index rebuilds blocking writes |
| v2: a single-tenant cluster | ~500M vectors, thousands of QPS | Hash-sharded HNSW, replicas, scatter-gather, log plus growing segment, int8 quantization | Deletes degrade graphs, re-embedding needs double capacity, filters still fail at low selectivity |
| v3: multi-tenant service | 20B vectors, 100K QPS, 200K namespaces | Segment lifecycle with separate index builders and object storage, packed namespaces with brute force, query planner for filters, hybrid BM25, tiering hot/warm/cold, recall monitor | Memory cost of the hot tier, whales dominating capacity planning |
| v4: object-storage first | 100B+ vectors, many cold namespaces | Every segment lives in object storage; nodes are caches (RAM and NVMe) over it; disk graphs by default; GPU builders for bulk loads | Cold-start latency, cache placement, cross-region replication for residency |

The shift from v2 to v3 is the important one: the index stops being a data structure on a server and
becomes a set of immutable files built by a separate fleet, which is what makes replicas cheap,
recovery fast, and tiering possible.

## 9. Failure modes and mitigations

| Failure | Symptom | Detection | Mitigation |
|---|---|---|---|
| Selective filter starves the graph search | Fewer than k results, or low recall with no error | Results-returned vs k, filtered recall by selectivity bucket | Planner falls back to pre-filter brute force; ACORN-style traversal; iterative scan until k results |
| Tombstones accumulate | Recall drifts down, latency up | Deleted fraction per segment, recall monitor | Compaction on deleted-fraction threshold; force rewrite for compliance deletes |
| Data drift from training sample (IVF, PQ) | Unbalanced lists, falling recall | List size skew, recall monitor | Retrain centroids and codebooks, rebuild segments in the background |
| Query embedded with a different model | Plausible but wrong results | Model label check on every query, quality canaries | Model label in the namespace; alias resolved once per query |
| Slow shard or replica | p99 spikes for the whole namespace | Per-shard latency percentiles | Hedged requests, partial results flag, replace the node |
| Node loss | Shard replica or ingest node unavailable | Heartbeats | Other replicas serve; a new query replica downloads segments from object storage; a new ingest node replays the log from the last sealed segment |
| Log or ingest lag | New writes not visible; strong reads time out | Applied sequence vs log head per shard | Back-pressure writes, scale ingest, alert on lag SLO |
| Index builder backlog | Growing segments pile up; brute-force cost rises | Queue age, growing-segment count | Priority queues per tenant, autoscale builders, cap growing segments and throttle writes |
| Too many small segments | Latency up proportional to segment count | Segments per shard | Tiered compaction, larger initial segments for bulk loads |
| Whale bulk load | Other tenants' builds and queries slow | Per-tenant indexing share, queue age | Separate low-priority bulk queue, dedicated builder pool |
| Cold namespace first query | Seconds of latency | Cold-load counter | Tier SLOs published, prefetch on schedule or on first request, smaller segment files |
| Metadata store unavailable | No new namespaces, shard moves or alias switches | Control-plane health | Routers and query nodes keep serving from cached shard maps and manifests (static stability) |
| Memory pressure during re-embedding | OOM or evictions on hot nodes | Memory headroom per pool | Capacity reservation before migration; build new version on warm tier first |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | When to switch |
|---|---|---|---|
| Hot-tier index | int8 HNSW in RAM, float32 re-score from SSD | float32 HNSW | Tiny namespaces where memory is irrelevant, or models that lose quality under int8 |
| Large, cheap tier | Disk graph (DiskANN-style) with PQ in RAM | IVF-PQ in RAM | Batch or GPU search, frequent full rebuilds |
| Small namespaces | Brute force, packed | HNSW for everything | Never; brute force is exact and cheaper below ~10⁵ vectors |
| Write path | Log + growing segment + immutable indexed segments | Insert into one live HNSW | Single-node, low write rate, no need for cheap replicas |
| Sharding | Hash by ID, scatter-gather | Cluster-routed partitions | Read-heavy, batch, CPU-bound namespaces where balanced load matters less |
| Filtering | Planner: brute force, filtered traversal, fallback | Post-filter only | Only when filters are never selective (rare) |
| Tenancy | Namespace per tenant, packed | Shared index + tenant filter | Many tiny tenants with identical schemas and cross-tenant queries (unusual) |
| Consistency | Bounded staleness by default, read-your-writes opt-in | Strong by default | Workloads that read immediately after writing, at a latency cost |
| Product shape | Dedicated vector database | Vector index inside Postgres or a search engine | Under ~10⁷ vectors, when joins and transactions with other data matter more than scale |

!!! tip "Principal's lens"
    - **Memory is the product's cost structure.** Every design choice (quantization, tiering, brute
      force for small tenants, disk graphs) is ultimately about bytes per vector in RAM. Model the
      bill per tier before debating algorithms.
    - **Recall is a promise you must measure.** An ANN index is a lossy cache of exact search. Build the
      brute-force ground truth pipeline on day one, report recall per namespace, and tune from it;
      otherwise the first customer to notice missing results is your monitoring.
    - **The filter path is the real product.** Almost every production query has a filter. A design
      reviewed only on unfiltered benchmarks will fail on the first selective filter, silently.
    - **Make indexes disposable.** Keep the float32 vectors in object storage, build indexes as
      immutable artifacts, and switch versions by alias. Then model changes, index changes and
      recovery are all the same, boring operation.
    - **The tenant distribution decides the architecture.** Most namespaces are tiny and a few are
      huge; a design that handles only the median or only the whale wastes money on the other.

## 11. Interview follow-ups

??? question "How much memory does a 1B × 768 float32 HNSW index need, and how would you cut it?"
    Vectors: 10⁹ × 3,072 B ≈ 3.07 TB. Graph links at M = 16: ~128 B per vector, ~128 GB. So ~3.2 TB
    per copy. int8 scalar quantization cuts vectors to 768 GB (4x), PQ or binary codes to ~96 GB (32x),
    with re-scoring of the top candidates from full vectors on SSD to recover recall. A disk graph
    (DiskANN) keeps only PQ codes in RAM and the graph plus full vectors on NVMe. Sharding across
    servers handles what remains.

??? question "Why do deletes hurt HNSW, and what do you do about them?"
    Nodes are waypoints: removing one breaks paths that went through it. Libraries keep deleted nodes
    as tombstones, still traversed but never returned, so as deletes accumulate, searches do more work
    for the same recall and recall drifts down. Treat indexes as immutable segments with delete bitmaps,
    and compact (rebuild) a segment when its deleted fraction passes ~10–20%, confirmed by measured
    recall.

??? question "A customer's filtered queries return 3 results when they asked for 10. What happened?"
    The filter was applied after a fixed-size ANN search (post-filtering): with ef = 40 and a filter
    that matches 10% of vectors, about 4 candidates survive. Fix it in the planner: estimate
    selectivity from metadata bitmaps; if the matching set is small, brute-force it; otherwise use
    filter-aware traversal with a budget scaled by 1/selectivity, and iterate until k results are
    found. Report filtered recall per selectivity bucket so this shows up in monitoring.

??? question "Why not just put all tenants in one big index with a tenant_id filter?"
    Because each tenant's queries become filters with tiny selectivity (10⁴ of 10⁹ is 10⁻⁵), which is
    exactly where graph search fails or becomes exhaustive. Per-tenant namespaces touch only the
    tenant's data, make tenant deletion a file drop, and allow per-tenant quotas. Small namespaces need
    no graph at all: a brute-force scan of a median namespace (10⁴ vectors, tens of MB at most) is exact
    and takes a few milliseconds at most on one core.

??? question "How do you make a newly inserted vector searchable within a second?"
    Writes go to a replicated log, then into an in-memory growing segment per shard that is searched
    by brute force alongside the indexed segments. Cap the growing segment (~100K vectors, ~77 MB as
    int8) so the scan stays at a few milliseconds; seal it and build the real index in the background.
    Read-your-writes is a namespace-wide sequence number (timestamp) returned on upsert that the query
    waits for on every shard.

??? question "Hash sharding means every query hits every shard. Why accept that?"
    Because it gives balanced data and load and predictable recall. Routing by cluster (sending a
    query to the shards with the nearest centroids) saves CPU but concentrates popular regions on hot
    shards and loses recall at cluster boundaries. In the hot tier, memory, not CPU, is the binding
    constraint, so spare CPU pays for the fan-out. Hedged requests handle the tail.

??? question "The embedding model is being upgraded. What does the vector database need to offer?"
    Index versions and aliases: build v4 alongside v3, dual-write new items, backfill from source text
    (the database cannot convert vectors between models), evaluate, then switch the alias atomically,
    with the model label enforced on queries. Plan for double memory during the migration and for the
    re-embedding GPU cost, which for 1B items is hundreds of GPU-hours.

??? question "How do you know your index is at 95% recall in production?"
    Sample real queries, compute exact top-k by brute force offline (a GPU batch job, minutes even at
    1B vectors), and compare with what production returned. Track mean and low percentiles per
    namespace and per filter-selectivity bucket, and adjust efSearch or nprobe automatically. Recall
    drifts with deletes, data drift and new query patterns, so this runs continuously.

## References

- Malkov and Yashunin. [Efficient and robust approximate nearest neighbor search using Hierarchical Navigable Small World graphs](https://arxiv.org/abs/1603.09320), IEEE TPAMI 42(4), 2020 ([doi:10.1109/TPAMI.2018.2889473](https://doi.org/10.1109/TPAMI.2018.2889473)).
- Subramanya et al. [DiskANN: Fast Accurate Billion-point Nearest Neighbor Search on a Single Node](https://papers.nips.cc/paper/2019/hash/09853c7fb1d3f8ee67a61b6bf4a7f8e6-Abstract.html), NeurIPS 2019.
- Singh et al. [FreshDiskANN: A Fast and Accurate Graph-Based ANN Index for Streaming Similarity Search](https://arxiv.org/abs/2105.09613), 2021.
- Gollapudi et al. [Filtered-DiskANN: Graph Algorithms for Approximate Nearest Neighbor Search with Filters](https://doi.org/10.1145/3543507.3583552), WWW 2023.
- Patel, Kraft, Guestrin and Zaharia. [ACORN: Performant and Predicate-Agnostic Search Over Vector Embeddings and Structured Data](https://arxiv.org/abs/2403.04871), SIGMOD 2024.
- Jégou, Douze and Schmid. [Product Quantization for Nearest Neighbor Search](https://doi.org/10.1109/TPAMI.2010.57), IEEE TPAMI 2011.
- Douze et al. [The Faiss library](https://arxiv.org/abs/2401.08281), 2024; Johnson, Douze and Jégou, [Billion-scale similarity search with GPUs](https://arxiv.org/abs/1702.08734), 2017.
- FAISS wiki: [Guidelines to choose an index](https://github.com/facebookresearch/faiss/wiki/Guidelines-to-choose-an-index).
- hnswlib: [Algorithm parameters](https://github.com/nmslib/hnswlib/blob/master/ALGO_PARAMS.md).
- Aumüller, Bernhardsson and Faithfull. [ANN-Benchmarks](https://ann-benchmarks.com/) ([paper](https://arxiv.org/abs/1807.05614)).
- Hugging Face. [Binary and Scalar Embedding Quantization](https://huggingface.co/blog/embedding-quantization), 2024.
- [pgvector](https://github.com/pgvector/pgvector) and its [changelog](https://github.com/pgvector/pgvector/blob/master/CHANGELOG.md) (iterative index scans).
- Milvus: [Architecture overview](https://milvus.io/docs/architecture_overview.md) and [Consistency levels](https://milvus.io/docs/consistency.md).
- Weaviate: [Filtering](https://docs.weaviate.io/weaviate/concepts/filtering) (flat-search cutoff, ACORN).
- Elastic: [Tune approximate kNN search](https://www.elastic.co/docs/deploy-manage/production-guidance/optimize-performance/approximate-knn-search).
- Cormack, Clarke and Büttcher. [Reciprocal rank fusion outperforms Condorcet and individual rank learning methods](https://doi.org/10.1145/1571941.1572114), SIGIR 2009.
- Related on this site: [RAG platform](rag-platform.md), [Search & Inverted Indexes](../building-blocks/search.md),
  [Web search engine](search-engine.md), [Partitioning & Consistent Hashing](../building-blocks/partitioning.md),
  [Probabilistic data structures](../building-blocks/probabilistic.md), [Multi-tenancy](../patterns/multi-tenancy.md),
  [Replication](../building-blocks/replication.md), [LSM tree lab](../labs/lsm-tree.md),
  [tail latency lab](../labs/tail-latency.md).
