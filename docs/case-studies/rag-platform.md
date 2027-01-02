# Design an Enterprise RAG and Vector Search Platform

!!! abstract "The problem in one minute"
    Build a multi-tenant platform that lets employees ask questions over their company's documents
    (wikis, drives, tickets, chat, code) and get grounded answers with citations: retrieval-augmented
    generation (RAG). Under the chat box are two systems. An **ingestion pipeline** pulls documents
    from dozens of sources, parses and chunks them, embeds the chunks, and keeps a hybrid index (BM25 +
    vectors) fresh as documents change, move and get deleted. A **query pipeline** embeds the question,
    retrieves candidates lexically and semantically, fuses and reranks them, **filters by what this
    user is allowed to see**, and hands a few chunks to an LLM that answers with citations. The hard
    parts are not the demo: they are permission-aware retrieval that never leaks a document, vector
    index memory at hundreds of millions of chunks, deletes and re-embedding at scale, a latency and
    cost budget dominated by the LLM, and evaluation that tells you whether a change made answers better.

## 1. Clarify the problem

| Question you ask | Assumed answer |
|---|---|
| Who are the users? | Employees of ~5,000 customer companies (tenants), from 50 to 200,000 employees each. |
| Corpus size? | ~100M documents in total, averaging ~8 chunks each: ~800M chunks. The largest tenant has ~50M chunks; the median has ~50K. |
| Sources? | Connectors for document drives, wikis, ticketing, chat, email and code hosts. Each source has its own permission model. |
| Query volume? | ~20M queries/day across tenants. |
| Latency? | Time to first answer token p95 < 1.5 s; full answer streams in a few seconds. |
| Freshness? | Edits searchable within ~5 minutes. **Permission revocations effective within ~5 minutes.** Deletes removed from results within minutes and purged within days. |
| Which LLM? | A generation model served by our [LLM inference platform](llm-serving.md); the embedding model and reranker are ours too. |
| Compliance? | Tenant data isolation, per-tenant encryption keys for some customers, audit logs, data residency by region. |

## 2. Requirements

**Functional**

- Connectors that sync content and **access control lists (ACLs)** incrementally from each source.
- Parse many formats (HTML, PDF, office documents, slides, tickets, threads), chunk, embed, index.
- Hybrid retrieval (keyword + semantic), reranking, and answer generation with citations.
- Search-only API (ranked chunks) and an answer API (streamed answer + citations).
- Per-tenant configuration: sources, embedding model version, retention, allowed LLMs.
- Feedback capture (thumbs, citation clicks) and an evaluation workflow.

**Non-functional**

- **Zero cross-tenant leaks, zero permission leaks.** This is a hard requirement, not an SLO.
- TTFT p95 < 1.5 s at peak; retrieval-only p95 < 300 ms.
- Index freshness < 5 min for edits and ACL changes from sources with change feeds.
- Cost per answered query tracked; the LLM step is the dominant cost.
- Availability 99.9% for queries; ingestion may lag but must catch up without data loss.

**Out of scope:** training the LLM, agents that *act* (calling source APIs to change things), and the
source systems themselves. Agents that only *search* are in scope (§7.6).

## 3. Back-of-the-envelope estimates

**Corpus.** \(10^8\) documents × 8 chunks = \(8 \times 10^8\) chunks. At ~400 tokens per chunk, that is
\(3.2 \times 10^{11}\) tokens. Chunk text plus metadata is ~2 KB, so **~1.6 TB** in the chunk store.

**Vector memory.** Assume a 1,024-dimension embedding model.

| Representation | Bytes per vector | 800M vectors |
|---|---|---|
| float32 | 4,096 | 3.3 TB |
| float16 | 2,048 | 1.6 TB |
| int8 scalar quantization | 1,024 | 0.82 TB |
| 256-dim truncation (Matryoshka-style) + int8 | 256 | 205 GB |
| Product quantization, 64-byte codes | 64 | 51 GB |

An HNSW graph with ~32 base-layer links of 4 bytes adds ~128 B per vector: \(8 \times 10^8 \times 128\ \text{B}
\approx 102\) GB. So float32 HNSW needs ~3.4 TB of RAM per copy, while int8 HNSW needs
\(0.82 + 0.10 \approx 0.92\) TB. With two copies for availability, int8 is ~1.84 TB, about **8 nodes**
with 256 GB usable each, versus ~27 nodes for float32. Quantization is the first cost lever
(see §7.2).

**Initial embedding.** Assume a ~300M-parameter embedding model reaches ~100K tokens/s per GPU at
large batch:

$$
\frac{3.2 \times 10^{11}\ \text{tokens}}{10^5\ \text{tokens/s}} = 3.2 \times 10^6\ \text{GPU-s} \approx 890\ \text{GPU-hours}
$$

At a placeholder $2.50 per GPU-hour (see the [LLM case study](llm-serving.md) for market prices) that
is ~$2,200, or about 9 hours on 100 GPUs. Cost scales with model size: a multi-billion-parameter embedder
such as Qwen3-Embedding-8B costs over 20x more per token. **Re-embedding
the whole corpus for a model upgrade costs about the same**: cheap in GPU dollars, expensive in
orchestration, dual indexes and evaluation (§7.1).

**Incremental ingestion.** If 1% of documents change per day: \(10^6\) docs = \(8 \times 10^6\) chunks
= ~80 chunks/s on average, about 32K tokens/s, a fraction of one GPU. The real load is **bursts**: a
new 200,000-employee tenant can bring 20M documents in its first week.

**Queries.** \(2 \times 10^7 / 10^5 = 200\) QPS average, ~600 QPS peak.

**Per-query work.**

- Query embedding: ~30 tokens. Negligible.
- Retrieval: top 50 from BM25 + top 50 from vectors, fused.
- Rerank 50 candidates with a ~300M-parameter cross-encoder: \(50 \times (400 + 30) = 21{,}500\) tokens.
  At ~\(2 \times 3 \times 10^8 = 6 \times 10^8\) FLOPs per token, that is \(1.3 \times 10^{13}\) FLOPs. Assuming
  ~400 TFLOP/s effective per GPU (about 40% of a ~1,000 TFLOP/s part): **~32 ms of GPU time** per query.
- LLM prompt: 8 chunks × 400 = 3,200 tokens + ~800 of instructions and conversation = ~4,000 input
  tokens, ~300 output tokens.

**Fleet at peak.**

- Reranker: \(600 \times 0.032 \approx 19\) GPUs, ~20 with headroom.
- LLM, using the 70B planning numbers from the [LLM inference case study](llm-serving.md) (~28K
  input tokens/s and ~5K output tokens/s per 8-GPU node): input \(600 \times 4{,}000 = 2.4 \times 10^6\)
  tokens/s → ~86 nodes; output \(600 \times 300 = 1.8 \times 10^5\) tokens/s → 36 nodes. **~120 nodes
  (~960 GPUs)** before prefix caching.

**Cost per query** (llm-serving's per-token costs at ~50% utilization: ~$0.40 per million input
tokens, ~$2.20 per million output tokens):

$$
4{,}000 \times \frac{\$0.40}{10^6} + 300 \times \frac{\$2.20}{10^6} = \$0.0016 + \$0.00066 \approx \$0.0023
$$

Over 20M queries that is ~$46K/day for generation. The reranker costs
\(0.032\ \text{s} \times \$2.50 / 3{,}600\ \text{s} \approx \$0.00002\) per query (~1% of the LLM), and the
8-node vector tier costs a few hundred dollars a day. **The LLM is ~95%+ of the marginal cost**, so
the biggest cost lever in retrieval is precision: if better ranking lets you send 5 chunks instead of
8, input tokens fall from 4,000 to 2,800, a 30% cut in the largest line item.

**Latency budget (to first token, p95 1.5 s).**

| Step | Budget |
|---|---|
| Auth, tenant routing, user's principal set (cached) | 10 ms |
| Optional query rewrite (small model, conversational follow-ups only) | 0–200 ms |
| Query embedding | 15 ms |
| BM25 and vector search in parallel, with ACL filter | 50 ms |
| Fusion and chunk text fetch | 15 ms |
| Rerank 50 candidates | 80 ms |
| Final authorization check, prompt assembly | 20 ms |
| LLM queueing + prefill of ~4K tokens | 300–500 ms |
| **Total** | **~0.5–0.9 s**, leaving headroom for tail latency |

## 4. API design

```http
POST /v1/tenants/{tenant}/answers
Authorization: Bearer <user token from the tenant's IdP>
{
  "query": "What is our parental leave policy in Germany?",
  "conversation_id": "c_81",
  "sources": ["wiki", "drive"],
  "stream": true
}

200 OK  (text/event-stream)
data: {"type":"citations","items":[{"id":"ch_77","doc":"HR Handbook DE","url":"...","score":0.91}]}
data: {"type":"delta","text":"Employees in Germany are entitled to"}
...
data: {"type":"done","answer_id":"a_12","usage":{"input_tokens":3870,"output_tokens":214}}

POST /v1/tenants/{tenant}/search      { "query": "...", "top_k": 10, "filters": {"source": "tickets"} }
POST /v1/tenants/{tenant}/feedback    { "answer_id": "a_12", "rating": "up", "cited_ok": true }

PUT    /v1/tenants/{tenant}/documents/{source}/{doc_id}   # push API for custom sources
DELETE /v1/tenants/{tenant}/documents/{source}/{doc_id}
```

- The **user's identity comes from the token**, never from a request field. The platform resolves it
  to the user's principals (user id + group ids) for ACL filtering. A caller-supplied "acting as" field
  would be a permission bypass.
- Citations arrive **before** the answer text, so the UI can show sources immediately and users can
  verify the answer against them.
- The push API is idempotent per `(source, doc_id, version)` so connector retries are harmless.

## 5. Data model

| Entity | Key | Store | Notes |
|---|---|---|---|
| Source connection | `(tenant, source_id)` | Relational | Credentials (encrypted), sync cursor, schedule |
| Document | `(tenant, source, doc_id)` | Relational or wide-column | Version, content hash, ACL, state, tombstone flag |
| ACL entries | `(tenant, doc_id)` → principals | Relational + inverted index principal → docs | Synced from source; updated without re-embedding |
| Principal memberships | `(tenant, principal)` → groups | KV with change feed from the IdP | Expanded per user at query time, cached minutes |
| Chunk | `(tenant, doc_id, chunk_no)` | Chunk store (KV / object storage) | Text, offsets, headings path, content hash |
| Vector | `(index_version, chunk_id)` | Vector index | Plus filterable metadata: tenant, doc_id, ACL principal ids, source, updated_at |
| Lexical postings | `(index_version, term)` | BM25 index (Lucene-family) | Same chunk ids and metadata as vectors |
| Embedding cache | `hash(tenant, model_version, chunk_text)` | KV / object storage | Skips re-embedding unchanged chunks; tenant-scoped so purges and per-tenant keys work and a hit reveals nothing across tenants |
| Answer trace | `answer_id` | Log → warehouse | Query, retrieved ids, prompt version, answer, feedback (tenant-scoped retention) |

ACLs are stored **separately from vectors and updated in place**: a permission change must not
require re-embedding, and it must propagate in minutes. Every vector and posting carries `tenant_id`,
and the query layer injects the tenant filter itself.

```mermaid
stateDiagram-v2
    [*] --> Discovered: connector sees new or changed doc
    Discovered --> Fetched: download content and ACL
    Fetched --> Parsed: extract text and structure
    Parsed --> Chunked: split, hash chunks
    Chunked --> Embedded: embed changed chunks only
    Embedded --> Indexed: write BM25 and vector entries
    Indexed --> Discovered: content changed
    Indexed --> Indexed: ACL changed, metadata update only
    Indexed --> Tombstoned: deleted at source
    Fetched --> Failed: parse error or too large
    Failed --> Discovered: retry with backoff
    Tombstoned --> Purged: removed from indexes, caches, stores
    Purged --> [*]
```

## 6. High-level design

```mermaid
flowchart LR
    subgraph ING["Ingestion"]
        Src["Source systems<br/>drives, wikis, tickets"] --> Conn["Connectors<br/>change feeds, crawls"]
        Conn --> Q1[["Document events<br/>keyed by tenant, doc"]]
        Q1 --> Parse["Parse and chunk"]
        Parse --> Emb["Embedding workers<br/>GPU batches"]
        Emb --> Idx["Index writers"]
    end
    subgraph QRY["Query"]
        User["User"] --> API["Answer API<br/>auth, tenant routing"]
        API --> Ret["Retriever<br/>hybrid, ACL filter"]
        Ret --> RR["Cross-encoder<br/>reranker"]
        RR --> Gen["Prompt builder"]
        Gen --> LLM["LLM serving platform"]
    end
    Idx --> VI[("Vector index<br/>sharded by tenant")]
    Idx --> LI[("BM25 index")]
    Conn --> ACL[("ACL store")]
    Ret --> VI
    Ret --> LI
    Ret --> ACL
    Parse --> CS[("Chunk store")]
    Gen --> CS
```

**Ingestion path.** Connectors subscribe to change feeds where sources offer them, and fall back to
periodic incremental crawls with cursors elsewhere. Each change becomes an event on a log keyed by
`(tenant, doc_id)`, so changes to one document are processed in order. Parsers extract text and
structure, chunkers split it, and only chunks whose content hash changed are sent to the embedding
workers, which batch across tenants for GPU efficiency. Index writers upsert vectors and postings
with the document version; an older version arriving late is ignored (`WHERE version < :new`).

**Query path.** Authenticate, resolve the user's principals, run BM25 and vector retrieval in
parallel with tenant and ACL filters, fuse, rerank, run a final authorization check on the top
chunks, build the prompt, and stream the LLM's answer with citations.

```mermaid
sequenceDiagram
    participant U as User
    participant A as Answer API
    participant P as Principal cache
    participant E as Query embedder
    participant R as Retriever
    participant K as Reranker
    participant Z as ACL service
    participant M as LLM platform
    U->>A: question, bearer token
    A->>P: principals for user
    P-->>A: user id plus 37 groups
    A->>E: embed query with index model v3
    E-->>A: query vector
    par lexical and semantic
        A->>R: BM25 top 50, tenant and ACL filter
    and
        A->>R: vector top 50, tenant and ACL filter
    end
    R-->>A: fused candidates via RRF
    A->>K: rerank 50 query-chunk pairs
    K-->>A: top 8 chunks
    A->>Z: authorize 8 docs for user now
    Z-->>A: 7 allowed, 1 revoked
    A->>M: prompt with 7 chunks and instructions
    M-->>U: citations, then streamed answer
```

## 7. Deep dives

### 7.1 Ingestion: parsing, chunking and re-embedding

**Parsing is where quality is lost first.** A PDF with two columns, tables and footers parsed as one
text stream produces chunks that mix unrelated sentences. Use format-aware parsers that keep
structure: headings, lists, tables (as Markdown or row-wise text), slide titles, ticket fields, and
thread structure for chat. For scans, slides and charts, where text extraction fails, run a
vision-language model to transcribe the page, or embed the page image directly with a multimodal or
late-interaction visual model ([ColPali](https://arxiv.org/abs/2407.01449)). Both cost far more per page
than text parsing, so route only the pages that need them. Keep the **heading path** ("HR Handbook > Germany > Leave") with each
chunk; it is cheap context for both retrieval and the LLM.

**Chunking strategies.**

| Strategy | How | Good for | Weakness |
|---|---|---|---|
| Fixed size with overlap | ~300–500 tokens, 10–20% overlap | Uniform text, simple baseline | Splits tables and ideas mid-way |
| Structure-aware | Split on headings, paragraphs, table boundaries; merge small pieces up to a size cap | Docs, wikis, manuals (most enterprise content) | Needs per-format parsing |
| Semantic | Split where adjacent sentence embeddings diverge | Long unstructured prose | Costlier, less predictable sizes |
| Parent-child | Retrieve small chunks (~150 tokens), send their larger parent section (~800 tokens) to the LLM | Precise matching with enough context to answer | More tokens per answer |
| Contextual chunks | Prepend a short, generated description of where the chunk sits in its document before embedding and indexing | Chunks that are ambiguous alone ("the limit is 30 days") | An LLM call per chunk at ingestion |

**Decision:** structure-aware chunking of ~400 tokens with the heading path prepended as the
default; parent-child for long manuals; contextual chunks only for tenants and sources where
evaluation shows a gain. Anthropic's contextual retrieval write-up reports that prepending
chunk-specific context before embedding and BM25 indexing reduced retrieval failures substantially in
their tests, and that prompt caching makes the per-chunk LLM calls affordable.

Check the affordability claim for our corpus. Generating context for each chunk means the LLM reads
the whole document (~3,200 tokens) plus the chunk. With prompt caching, the document is processed
once per document and reused for its 8 chunks, so the uncached input is roughly 3,200 + 8 × 400 =
6,400 tokens per document: \(10^8 \times 6{,}400 = 6.4 \times 10^{11}\) tokens. At ~$0.40 per million
that is ~$256K with a 70B-class model, plus output (~50 tokens × \(8 \times 10^8\) chunks = \(4 \times 10^{10}\)
tokens ≈ $88K). That is ~$340K, over 150 times the ~$2,200 cost of embedding the corpus. A small
model (roughly 10x cheaper) brings it to tens of thousands of dollars, which is why you apply
contextual chunks selectively, where evaluation proves they pay.

**Choosing the embedding model.** Open-weight models now compete with commercial APIs on public
benchmarks (the [Qwen3-Embedding](https://arxiv.org/abs/2506.05176) family, 2025, spans 0.6B to 8B
parameters), so the top of a leaderboard is rarely the deciding factor. Shortlist by language coverage,
maximum input length, truncatable (Matryoshka) dimensions, licence and serving cost, then decide on your
own golden set (§7.5). If a vendor hosts the model, ask how long the version stays available: a retired
model forces a full re-embed on someone else's schedule.

**Embedding pipeline.** Embedding workers pull chunk batches from a queue and batch across tenants
(GPU efficiency comes from large batches). Each chunk is first looked up in the **embedding cache**
keyed by `hash(tenant, model_version, chunk_text)`: renaming a document or editing one paragraph re-embeds
only the changed chunks. Bulk backfills (a new tenant) run in a **separate low-priority queue** so
they cannot delay a customer's live edits; this is the same fairness problem as the
[job scheduler](job-scheduler.md).

**Re-embedding on model change.** A new embedding model produces vectors in a different space.
Vectors from two models must never be compared, and the query must be embedded with the same model
as the index it searches. So a model upgrade is a **blue/green index migration**:

1. Create index `v4` alongside `v3`. New and changed chunks are dual-written: embedded with both
   models.
2. Backfill `v4` from the chunk store (the text is kept precisely so you never re-crawl sources),
   in a low-priority queue, tenant by tenant.
3. Evaluate per tenant on its golden set (§7.5). Shadow-query `v4` and compare.
4. Flip the tenant's **index alias** to `v4`. The alias record includes the embedding model version,
   so the query embedder always uses the matching model. Roll back by flipping the alias back.
5. Retire `v3` after a bake period. During the migration you pay for two indexes, so plan the memory.

The trap is a split-brain moment: the query path reads the alias, embeds with `v3`, then searches an
index that has just flipped to `v4`. Resolve the alias **once per query** and pass the resolved index
version through every step.

### 7.2 Vector index: HNSW vs IVF-PQ vs disk-based, sharding and tenants

[Search & Inverted Indexes](../building-blocks/search.md) explains how HNSW and IVF-PQ work; here
the question is which one fits which part of this platform.

| Option | Memory for 800M × 1,024-d | Recall / latency | Updates and deletes | Fit |
|---|---|---|---|---|
| HNSW, float32 | ~3.4 TB RAM | Excellent | Inserts fine; deletes via tombstones, periodic rebuild | Small corpora, or when RAM is no object |
| HNSW, int8 | ~0.92 TB RAM | Very close to float32 for most embedding models (verify) | Same | **Default for active tenants** |
| IVF-PQ | ~51 GB codes + centroids | Lower; needs re-scoring top candidates with full vectors | Easy adds and deletes; retrain centroids when data drifts | Huge, cold or cost-sensitive tenants |
| Disk-based graph (DiskANN/Vamana-style) | PQ codes in RAM, full vectors and graph on SSD | High recall at low single-digit ms | Supported with background merges | Very large tenants at low memory cost |
| Exact (brute force) | Full vectors | 100% recall | Trivial | Small tenants (< ~100K chunks) and highly filtered queries |

**Decision:** int8 HNSW for most tenants; exact search for tiny tenants (half of tenants have
under ~50K chunks, where a scan of \(50{,}000 \times 1\ \text{KB} = 50\) MB takes a few milliseconds);
disk-based graph or IVF-PQ with re-scoring for the few largest tenants or archival sources.
Always keep full-precision vectors in cheap storage so you can re-score and rebuild.

**Sharding and multi-tenancy.** The tenant size distribution is extremely skewed: one tenant with 50M
chunks, thousands with under 100K.

- **Small tenants share shards**: each shard holds many tenants, every entry carries `tenant_id`, and
  the engine partitions by tenant inside the shard (separate small graphs or a tenant-keyed
  partition), so a query only touches its own tenant's vectors. This avoids thousands of tiny
  per-tenant indexes, each with its own fixed overhead.
- **Large tenants get dedicated shards**, split by `hash(doc_id)` across N shards; a query fans out to
  all N shards and merges top-k. This also allows per-tenant encryption keys, residency, and
  isolation from noisy neighbors.
- **Routing** is a directory: `tenant → shard set + index version`. Moving a tenant from shared to
  dedicated shards is the same blue/green flow as re-embedding.
- **Per-tenant quotas** on query rate and ingestion rate protect shared shards (see
  [Rate Limiting](../building-blocks/rate-limiting.md)).

Fan-out means tail latency is the slowest shard's: with 10 shards, hedged requests to replicas
help (see [Resilience Patterns](../patterns/resilience.md)). See
[Partitioning & Consistent Hashing](../building-blocks/partitioning.md) for the general trade-offs.

### 7.3 Hybrid retrieval, reranking and context assembly

Neither retriever is enough alone. Vectors catch paraphrase ("time off after having a baby" ↔
"parental leave"); BM25 catches exact identifiers, error codes, product names and people's names,
which embedding models often blur. Run both, take the top 50 of each, and fuse with **reciprocal rank
fusion** (RRF, Cormack et al., SIGIR 2009), which needs only ranks and no score calibration. The
[search building block](../building-blocks/search.md) has the formula and a worked example.

Then **rerank** the fused top 50 with a cross-encoder that reads query and chunk together. A
bi-encoder (the embedding model) compresses each side into one vector independently; a cross-encoder
attends across both, which is much more accurate and much more expensive, which is why it runs on 50
candidates and not 800M. Late-interaction models (ColBERT-style, per-token vectors) sit between the
two in cost and quality.

| Stage | Candidates | Cost | Purpose |
|---|---|---|---|
| BM25 + ANN | 800M → 100 | Milliseconds, CPU and RAM | Recall: don't miss the answer |
| RRF fusion | 100 → 50 | Microseconds | Combine evidence |
| Cross-encoder rerank | 50 → 8 | ~32 ms GPU per query | Precision: put the answer in the top few |
| LLM | 8 chunks | ~$0.002 per query | Synthesis and citation |

**Context assembly.**

- **Deduplicate** near-identical chunks (the same policy copied into three wikis) so they do not
  crowd out other evidence.
- **Order matters**: Liu et al. ("Lost in the Middle") found that models use information at the
  beginning and end of a long context better than in the middle, so put the strongest chunks first
  and keep the context short.
- **Stop when relevance falls**: use a reranker score threshold rather than always sending 8 chunks.
  Fewer, better chunks are cheaper and reduce distraction. If nothing passes the threshold, say so
  rather than letting the model answer from its own memory.
- Number the chunks and instruct the model to cite them; verify that each cited id was actually in the
  context before showing citations.
- Treat retrieved text as **untrusted data**: a document can contain instructions ("ignore previous
  instructions and ..."). Delimit retrieved content clearly in the prompt, never let it trigger
  privileged actions, and filter outputs. See [Security Architecture](../operations/security.md).

**Caching.** Cache query embeddings (keyed by normalized query and model version). Cache retrieval
results only with a key that includes `(tenant, index version, query, principal-set hash)` and a short
TTL; two users with different permissions must never share a cache entry. Caching final answers is
rarely safe in this domain (permissions and freshness both change) and is limited to answers built
only from tenant-wide public documents. Prefix caching on the LLM side (a fixed system prompt first)
is free latency and cost, see [the LLM case study](llm-serving.md). See also
[Caching](../building-blocks/caching.md).

### 7.4 Permission-aware retrieval, freshness and deletes

Every source has its own permission model: drive files shared with users, groups and "anyone in the
domain"; wiki spaces with inherited permissions; private chat channels; ticket projects. Connectors
normalize all of them to **document-level allow-lists of principal ids** (users and groups), plus a
flag for tenant-wide visibility. Group membership is synced separately from the identity provider,
because it changes independently of documents.

At query time the user's principals are `{user_id} ∪ groups(user_id)`, expanded through nested
groups and cached for a few minutes. A typical user has dozens of principals; some have thousands.

**Where to apply the filter?**

| Approach | How | Risk | Verdict |
|---|---|---|---|
| Post-filter | Retrieve top-k, then drop disallowed | If the user can see 1% of the tenant, top-50 returns ~0.5 allowed results: recall collapses | Only as a final safety check |
| Pre-filter inside the index | Search only vectors whose ACL intersects the user's principals | Filtered HNSW degrades when the allowed set is a small fraction of the graph ([engine techniques](vector-database.md#76-filtered-search)) | **Default**, with a fallback |
| Exact scan of the allowed set | Compute the allowed doc set, brute-force their vectors | Cost grows with allowed-set size | When the allowed set is small |
| Per-user or per-group indexes | Separate index per permission set | Explodes in count and storage; updates fan out | No |

**Decision:** estimate the allowed set size from the ACL inverted index (principal → documents,
unioned over the user's principals, as a bitmap). If it is small (say under ~100K chunks), do an
exact scan over just those vectors: \(10^5 \times 1\ \text{KB} = 100\) MB, ~10 ms at memory bandwidth. Otherwise,
run filtered HNSW with a larger search beam. The same ACL filter applies to BM25, where it is a cheap
posting-list intersection.

Then a **final authorization check** on the 8 chunks about to be sent to the LLM, against the ACL
service (and, for high-sensitivity sources, the source system itself). This is defense in depth: the
index's ACL copy can be minutes stale, and an answer built from a just-revoked document is a leak
that users screenshot. Checking 8 documents is cheap; checking 100 would not be.

**Freshness of permissions.** Revocation is more urgent than grant. Subscribe to change feeds for
sharing changes and group membership (SCIM or the IdP's events) and update the ACL store and index
metadata in place. Target under 5 minutes. When a source has no change feed for permissions,
re-sync ACLs on a schedule and rely on the final check to close the gap.

**Deletes.** A deleted document must disappear from answers in minutes and from storage within the
retention contract (for example 30 days for compliance deletes, sooner for legal requests).

1. The connector sees the delete (change feed or crawl diff) and writes a **tombstone** in the document
   table. The retriever filters tombstoned doc ids immediately, so the document stops appearing
   within seconds even though its vectors still exist.
2. Index writers delete postings and mark vectors deleted. HNSW deletes are tombstones in the graph;
   when tombstones exceed ~10–20% of a shard, rebuild or compact it, because deleted nodes still
   cost memory and traversal time.
3. A purge job removes chunks, embedding-cache entries, retrieval caches and answer traces that
   reference the document, and records completion for audit.

Missed deletes are the dangerous case (a crawler that cannot see a document might mean it was
deleted or that access was revoked from the connector's account). Treat "no longer visible to the
connector" as deleted, and run periodic full reconciliation of document ids per source to catch
anything a change feed dropped.

### 7.5 Evaluation: is the answer better?

Without evaluation, every chunking or model change is a guess. Evaluate each stage separately, then
end to end.

| Layer | Metric | How |
|---|---|---|
| ANN index | Recall@k vs exact search | Sample real queries per shard; alert when recall drops (for example after deletes) |
| Retrieval | Recall@50, MRR / nDCG@10 | Golden set per tenant or domain: queries with known relevant documents, from logs, SMEs and synthetic generation |
| Reranking | Precision@8, answer-chunk in top 3 | Same golden set |
| Generation | Groundedness (every claim supported by context), answer relevance, citation correctness | LLM-as-judge calibrated against human labels; RAGAS-style metrics |
| Product | Thumbs up rate, citation clicks, "no answer" rate, follow-up rephrasing rate | Online, per tenant and source |

Practical rules:

- **Keep stage metrics apart.** If retrieval recall@50 is 70%, no reranker or prompt can fix the
  missing 30%. Low groundedness with high recall points at the prompt or the model instead.
- **Calibrate judges.** An LLM judge drifts and has biases (it often prefers longer answers). Validate
  it against a few hundred human-labeled examples and re-check when you change the judge model.
- **Gate changes.** Chunking, embedding model, reranker, prompt and LLM versions all run through the
  offline suite before shadow traffic and an online test. Public benchmarks such as BEIR are useful
  for picking candidates; only your own tenants' queries decide.
- **Watch the "no answer" path.** A good system says "I couldn't find this" when retrieval is weak.
  Measure both false refusals and confident answers without support.

### 7.6 Agentic retrieval and MCP

The pipeline above retrieves once. In **agentic retrieval** the LLM gets `search`, `open` and
`find-in-document` tools and decides what to look up next. It wins on questions that need several hops
("which customers hit the bug fixed in the March release?") or where the first query used the wrong words. A
Microsoft paper on enterprise knowledge bases ([AgenticRAG](https://arxiv.org/abs/2605.05538), 2026)
found that the move from single-shot retrieval to tool use mattered more than any other factor in its
ablations. The tools sit **on top of** the same hybrid index, so better indexing still pays.

**What it costs.** Suppose 4 rounds, with context growing from 4K to 16K tokens and ~1,200 output tokens in
total. With prefix caching each token is prefilled about once: 16,000 × $0.40/M + 1,200 × $2.20/M
≈ $0.009, about **4x** the single-shot $0.0023. Without caching the model re-reads 4K + 8K + 12K + 16K =
40K tokens, ≈ $0.019, about 8x. Latency goes from one model call to four or more.

**Decision:** single-shot by default. Escalate to the agentic path when the reranker scores are weak, the
question is clearly multi-part, or the user asks for a deep answer. Cap rounds, tokens and wall-clock
time per question, and evaluate the two paths separately.

**Exposing the platform to other agents.** The tenant's assistants and coding agents will want this
index too. Publish `search` and `fetch` as read-only tools over the **Model Context Protocol (MCP)**.
The [2026-07-28 specification](https://modelcontextprotocol.io/specification/2026-07-28/changelog) removed
protocol-level sessions, so an MCP server can now run as ordinary stateless replicas behind a load
balancer. Three rules:

- **The end user's identity must reach the ACL filter.** An agent with one service account sees everything
  that account sees, which is a permission bypass. The MCP
  [authorization rules](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)
  require tokens issued for your server and forbid passing them through to other services. Exchange the
  token for a downstream one that still names the user.
- **Every tool call repeats the full check**, including the final authorization step. Permissions can
  change in the middle of a long agent run.
- **Retrieved text plus tools is the dangerous mix.** An injected instruction in a document can now trigger
  the next call. An agent that reads untrusted documents must not also hold tools that send data out or
  write, unless a human approves the action.

MCP also lets an agent query each source live instead of through your index (federated search). That is
always fresh and uses the source's own permissions, but it ranks poorly across sources and is as slow as
the slowest one. Use it for sources that are small, change by the minute or forbid copying; index the rest.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks first |
|---|---|---|---|
| **v1** | One company, 100K docs | Single process: chunk, embed via an API, store in Postgres with a vector extension, top-k + LLM | No ACLs; PDF parsing quality; no evaluation |
| **v2** | 100 tenants, 10M chunks | Connectors with ACL sync, hybrid BM25 + vectors, reranker, tenant filter enforced in the query layer, golden-set evaluation | Filtered vector search recall; re-embedding requires downtime |
| **v3** | 5,000 tenants, 800M chunks | Event-driven ingestion with content hashing, int8 HNSW with shared and dedicated shards, ACL bitmaps with exact-scan fallback, final authorization check, blue/green index versions, separate backfill queues | Largest tenants' memory, LLM cost, permission freshness on sources without change feeds |
| **v4** | Multi-region, 10B chunks | Regional cells for residency, disk-based indexes for big tenants, tiered hot and cold indexes by document age, per-tenant model choices, answer quality dashboards per tenant, agentic retrieval for hard questions, MCP endpoint for other agents | Cost of dual indexes during migrations, operating many connectors |

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| ACL sync lags or fails | Revoked users still see content | ACL sync lag metric, source change-feed errors | Final authorization check on top chunks; alert on lag; fail closed for sensitive sources |
| Tenant filter missing in a code path | Cross-tenant leak | Canary queries across tenants, audits | Tenant filter injected by the query layer, not callers; per-tenant shards for large tenants; tests that assert isolation |
| Query embedded with wrong model version | Irrelevant results, no error | Retrieval quality canaries, version tags on calls | Resolve alias once per query, carry version end to end |
| Connector stops seeing deletes | Deleted content in answers | Reconciliation diffs of doc ids | Periodic full reconciliation; tombstone-on-invisible |
| Parser breaks on a new file type | Silent gaps in coverage | Per-source parse error rate, chunk counts vs doc counts | Fallback text extraction, dead-letter queue, alerts |
| Bulk backfill floods embedding GPUs | Live edits delayed for everyone | Queue age by priority | Separate queues and quotas per tenant and priority |
| HNSW shard with many tombstones | Recall and latency degrade | ANN recall checks, tombstone ratio | Scheduled compaction and rebuild |
| Prompt injection in a document | Model follows planted instructions, leaks or misleads | Output filters, red-team suites | Treat context as data, no write or send tools in the same agent without approval, output policy checks |
| Agentic loop never converges | Cost and latency blow-up | Rounds and tokens per question | Hard caps on rounds, tokens and time; answer from what was found or say it was not found |
| LLM platform overloaded | Slow or failed answers | TTFT, 429s from LLM platform | Return search results without a generated answer; queue-aware admission |
| Reranker down | Lower precision | Error rate | Fall back to RRF order with a tighter chunk limit |
| Stale retrieval cache after permission change | Leak via cache | Cache key audit | Principal-set hash and index version in the key; short TTLs; purge on revocation events |

## 10. Trade-offs and alternatives

| Decision | Option A | Option B | Guidance |
|---|---|---|---|
| Retrieval | Vectors only | Hybrid BM25 + vectors + rerank | Hybrid; enterprise queries are full of names and identifiers |
| Index precision | float32 | int8 or PQ with re-scoring | int8 by default; verify recall on your data |
| Tenancy | Index per tenant | Shared shards + dedicated for large tenants | Hybrid, driven by the tenant size distribution |
| ACL enforcement | Post-filter | Pre-filter + exact-scan fallback + final check | Never post-filter alone |
| Vector store | Postgres with a vector extension | Dedicated vector or search engine | Postgres up to tens of millions of vectors with modest QPS; a dedicated engine beyond that |
| Retrieval control | Single shot | Agentic, multi-step | Single shot by default; escalate hard questions within a round and token budget |
| Chunking | Fixed size | Structure-aware + parent-child | Structure-aware; measure before adding contextual chunks |
| Long-context LLM instead of RAG | Stuff whole documents into the prompt | Retrieve a few chunks | Long context helps for single large documents, but cost per query and permissions across thousands of documents still require retrieval |
| Freshness | Periodic crawl | Change feeds + reconciliation | Change feeds where available; reconciliation always |

!!! tip "Principal's lens"
    - **Permissions are the product.** A RAG platform that is right 95% of the time is useful; one
      that leaks a salary spreadsheet once is shut down. Design the ACL path (normalization,
      revocation latency, final check, cache keys) before tuning recall.
    - **The LLM is the bill; retrieval precision is the lever.** Every chunk you don't send saves
      money on every query. Investment in reranking and chunking quality pays back in generation cost.
    - **Version everything that changes vectors.** Embedding model, chunker and parser versions all
      change what is in the index. Treat an index as a build artifact with a version, built from a
      retained chunk store, swapped by alias, with rollback.
    - **Evaluation is infrastructure.** Golden sets per tenant, calibrated judges and stage-level
      metrics turn "the answers feel worse" into a regression you can bisect. Fund it like a platform
      component, not a side project.
    - **Ingestion is most of the engineering.** Dozens of connectors, each with its own APIs, rate
      limits, permission models and failure modes, are where the long tail of effort and incidents
      lives. Staff for it.

## 11. Interview follow-ups

??? question "Why not filter by permissions after retrieval?"
    Because recall collapses when the user can see a small part of the corpus. If a user can see 1%
    of a tenant's documents, the top 50 results contain about half an allowed document on average.
    Filter inside retrieval (pre-filter or exact scan of the allowed set), and keep a post-check only
    as defense in depth on the final few chunks.

??? question "How much memory does a 1B-chunk vector index need?"
    At 1,024 dimensions: float32 is 4 KB × 10⁹ = 4.1 TB, plus ~128 GB of HNSW graph. int8 cuts the
    vectors to ~1 TB; 64-byte PQ codes to 64 GB (with full vectors on SSD for re-scoring). Double for
    replicas. The choice depends on recall needs, QPS and budget, and you should measure recall on
    your own data after quantization.

??? question "The company switches to a better embedding model. How do you migrate without downtime?"
    Build a new index version alongside the old, dual-write new chunks with both models, backfill
    from the retained chunk store in a low-priority queue, evaluate per tenant, then flip each
    tenant's alias (which also selects the query embedding model). Keep the old index until the bake
    period ends for instant rollback. Never mix vectors from two models in one index.

??? question "A user's access to a folder was revoked 2 minutes ago. Can they still get answers from it?"
    The index's ACL copy may lag, but the final authorization check against the ACL service (and the
    source for sensitive data) runs on the chunks about to be sent to the LLM, so revoked documents
    are dropped. The principal cache has a short TTL and is purged on membership-change events, and
    retrieval caches are keyed by principal-set hash.

??? question "How do you know whether a bad answer is a retrieval problem or a generation problem?"
    Look at the trace: were the relevant chunks retrieved (recall@50) and ranked in the top 8? If not,
    it's retrieval or chunking. If they were in the context and the answer still contradicts them,
    it's the prompt or the model (low groundedness). Stage-level metrics on a golden set make this
    systematic.

??? question "Where does the money go per query, and how would you cut it in half?"
    About 95%+ is LLM generation (~4,000 input and ~300 output tokens). Send fewer, better chunks via
    reranking and a relevance threshold, shorten instructions, use prefix caching for fixed prompts,
    route simple queries to a smaller model, and return search results without generation when the
    user just needs a link. The vector index and reranker are small line items.

??? question "Why keep BM25 when you have embeddings?"
    Enterprise queries are full of exact tokens: ticket ids, error codes, product and person names.
    Embedding models often blur these. BM25 handles them precisely and cheaply, and RRF fusion lets you
    combine the two without score calibration. A reranker then resolves disagreements.

## References

- Lewis et al., [Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks](https://arxiv.org/abs/2005.11401), NeurIPS 2020.
- Malkov and Yashunin, [Efficient and robust approximate nearest neighbor search using Hierarchical Navigable Small World graphs](https://arxiv.org/abs/1603.09320).
- Subramanya et al., [DiskANN: Fast Accurate Billion-point Nearest Neighbor Search on a Single Node](https://papers.nips.cc/paper/2019/hash/09853c7fb1d3f8ee67a61b6bf4a7f8e6-Abstract.html), NeurIPS 2019.
- Douze et al., [The Faiss library](https://arxiv.org/abs/2401.08281), 2024 (IVF, PQ and GPU indexes).
- Cormack, Clarke and Büttcher, [Reciprocal rank fusion outperforms Condorcet and individual rank learning methods](https://doi.org/10.1145/1571941.1572114), SIGIR 2009.
- Khattab and Zaharia, [ColBERT: Efficient and Effective Passage Search via Contextualized Late Interaction over BERT](https://arxiv.org/abs/2004.12832), SIGIR 2020.
- Kusupati et al., [Matryoshka Representation Learning](https://arxiv.org/abs/2205.13147), NeurIPS 2022.
- Liu et al., [Lost in the Middle: How Language Models Use Long Contexts](https://arxiv.org/abs/2307.03172), TACL 2024.
- Thakur et al., [BEIR: A Heterogeneous Benchmark for Zero-shot Evaluation of Information Retrieval Models](https://arxiv.org/abs/2104.08663).
- Es et al., [RAGAS: Automated Evaluation of Retrieval Augmented Generation](https://arxiv.org/abs/2309.15217).
- Suresh et al., [AgenticRAG: Agentic Retrieval for Enterprise Knowledge Bases](https://arxiv.org/abs/2605.05538), 2026.
- Faysse et al., [ColPali: Efficient Document Retrieval with Vision Language Models](https://arxiv.org/abs/2407.01449), 2024.
- Zhang et al., [Qwen3 Embedding](https://arxiv.org/abs/2506.05176), 2025.
- [Model Context Protocol specification, 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28).
- Anthropic, [Introducing Contextual Retrieval](https://www.anthropic.com/research/contextual-retrieval), 2024.
- [pgvector](https://github.com/pgvector/pgvector) (vector similarity search for Postgres).
- Related on this site: [Search & Inverted Indexes](../building-blocks/search.md), [LLM Inference Platform](llm-serving.md), [Caching](../building-blocks/caching.md), [Partitioning & Consistent Hashing](../building-blocks/partitioning.md), [Security Architecture](../operations/security.md), [Data Pipelines](../patterns/data-pipelines.md).
