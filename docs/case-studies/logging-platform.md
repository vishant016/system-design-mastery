# Design a Distributed Logging Platform

!!! abstract "The problem in one minute"
    Build the company-wide log platform behind something like ELK, Grafana Loki or Splunk: agents on every
    node collect log lines from tens of thousands of services, a pipeline parses, redacts and buffers them,
    a storage tier keeps them for days to months, and engineers search them during incidents. At large scale
    this is a **cost problem disguised as a search problem**. Ingest runs to hundreds of terabytes a day, and
    almost all of it is never read. The central decision is how much to **index**: a full-text inverted index
    makes every search fast and costs about as much disk as the raw data plus a lot of CPU; a small
    **label index plus brute-force scanning of compressed chunks** in object storage (the Loki approach) costs
    an order of magnitude less but makes unscoped searches expensive. Around that decision sit the problems
    that actually page you: **backpressure** when the pipeline falls behind (drop or block?), **multi-tenant
    quotas** so one noisy service cannot sink everyone, **query cost guards** so one bad query cannot read a
    petabyte, and **PII redaction** before anything lands on disk.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
| --- | --- | --- |
| Who produces logs? | ~20K services on Kubernetes plus VMs, ~50K nodes, 6 regions | Collection model, agent footprint |
| Volume? | ~10M log lines/s on average, ~500 bytes each, 3x at peak, 10x for some services during incidents | Everything: Kafka, storage, index choice |
| Structured or free text? | Mostly JSON from standard libraries; a long tail of legacy text and third-party software | Parsing cost, schema conflicts |
| What queries? | Incident debugging: "errors from service X in the last hour containing Y"; trace-ID lookups; occasional wide searches | Index design, cost guards |
| Freshness? | A line is searchable within ~30 s of being written | Ingest path latency |
| Retention? | 7 days fast, 30 days default, 90 days by tenant choice; audit and security logs 1+ year in a separate pipeline | Tiering, per-tenant policy |
| Tenancy? | ~2,000 teams as tenants, with quotas and chargeback | Isolation and fairness |
| Compliance? | GDPR-style deletion, no secrets or raw personal data in logs, legal hold | Redaction, deletion in immutable stores |
| Is loss acceptable? | Debug and application logs: a small, measured loss under overload is acceptable; audit logs: no | Drop-vs-block policy per class |

The last question is the one candidates skip, and it decides half the design. Application logs are
**best-effort telemetry**; audit logs are **records**. They should not share a pipeline or a loss policy.

## 2. Requirements

**Functional**

- Collect stdout/stderr and files from containers and hosts; accept pushes (OTLP, HTTP) from apps and
  serverless functions.
- Parse, enrich (Kubernetes metadata, region, version), redact, and route logs per tenant.
- Search by labels and time range with substring, regex and structured-field filters; tail live logs;
  aggregate (count of errors by service over time); alert on log-derived metrics.
- Per-tenant retention, ingest quotas, query limits and usage reporting.
- Jump from a trace or a metric exemplar to the matching logs (see [distributed tracing](distributed-tracing.md)).
- Delete data on request (tenant offboarding, personal-data requests) and support legal hold.

**Non-functional**

- **Ingest:** sustain 30M lines/s peak; absorb a multi-hour downstream outage without losing data that
  reached the pipeline.
- **Freshness:** p99 under 30 s from write to searchable.
- **Query latency:** a scoped query (one service, one hour) in a few seconds at p95; wider queries may take
  longer but must be bounded and cancelable.
- **Availability:** ingest 99.9% with buffering so that the effective loss is far lower; query 99.9%.
  The platform must stay usable *during* other teams' incidents, when volume spikes.
- **Isolation:** no tenant can consume more than its quota of ingest, storage or query capacity.
- **Cost:** a budget measured per GB ingested and per GB-month retained, not per server.
- **Overhead on producers:** the agent uses well under 1 core and a few hundred MB of memory per node, and
  **never blocks the application**.

**Out of scope:** metrics storage ([metrics and monitoring](metrics-monitoring.md)), trace storage
([distributed tracing](distributed-tracing.md)), SIEM correlation rules, and business analytics on logs.

## 3. Back-of-the-envelope estimates

**Ingest volume.**

$$
10^7 \text{ lines/s} \times 500 \text{ B} = 5 \text{ GB/s} \;\Rightarrow\; 5 \text{ GB/s} \times 10^5 \text{ s/day} = 500 \text{ TB/day raw}
$$

That is \( 10^{12} \) lines a day. Peak is 3x: **30M lines/s, 15 GB/s**. Per node, the average is only
\( 10^7 / 5 \times 10^4 = 200 \) lines/s, about 100 KB/s; the agent problem is the hot nodes running chatty
services at 50x the average, not the mean.

**Compression.** Log text compresses well because lines from one stream repeat structure. Grafana's Loki
documentation says a 1 MB compressed chunk holds roughly 5 MB of raw logs, up to about 10 MB depending on the
data ([label best practices](https://grafana.com/docs/loki/latest/get-started/labels/bp-labels/)). Using 5x:

$$
500 \text{ TB/day} / 5 = 100 \text{ TB/day compressed} \;\Rightarrow\; 30 \text{ days} \approx 3 \text{ PB}
$$

**The index decision in numbers.** Two designs, same data:

| | Full-text inverted index (Elasticsearch/OpenSearch style) | Label index + compressed chunks (Loki style) |
| --- | --- | --- |
| What is indexed | Every token of every field | Only a stream's label set (service, namespace, env, level...) mapped to chunk references |
| Index size vs raw | Elastic measured **0.43 to 1.39** times the raw size depending on mappings and codec, in 2015 tests on Elasticsearch 2.0 ([Elastic, storage requirements 2.0](https://www.elastic.co/blog/elasticsearch-storage-the-true-story-2.0)); the newer `logsdb` index mode claims up to 65% less storage than recent versions without it ([Elastic](https://www.elastic.co/search-labs/blog/elasticsearch-logsdb-index-mode)) | ~\( 10^8 \) chunk references/day at an assumed ~100 B each ≈ 10 GB/day, about 0.002% of raw |
| Bytes stored per day (one copy) | Assume ~0.5x raw with modern compression → **250 TB/day**, plus 1 replica on block storage → **500 TB/day** | **100 TB/day** in object storage, which provides durability without app-level replicas |
| 30-day footprint | ~15 PB of replicated SSD/HDD if kept searchable on nodes; less with searchable snapshots | ~3 PB of object storage |
| Ingest CPU | High: tokenizing, building postings, merging segments | Low: compress and append |
| "Errors in service X, last hour" | Milliseconds of index lookups | Fetch and scan ~1 hour of X's chunks: seconds |
| "Find this request ID anywhere in the last day" | Milliseconds | Scan everything: ~100 TB compressed, ~500 TB decompressed. Not feasible without help |

The full-text column is not a strawman: Uber ran 20+ Elasticsearch clusters per region and reported that only
about 5% of indexed fields were ever queried before it moved to a columnar store
([Uber, 2021](https://www.uber.com/blog/logging/)). Indexing everything means paying, at ingest time, for
queries nobody runs.

**Kafka buffer.** Agents batch and compress (assume 4x with zstd on batches): peak produce
\( 15 / 4 \approx 3.75 \) GB/s; with replication factor 3, about 11 GB/s of broker disk writes. To ride out a
~10-hour storage outage plus the 2-hour maximum chunk age (section 7.2 explains why both count), keep 12 hours
at average rate:

$$
\frac{5 \text{ GB/s}}{4} \times 43{,}200 \text{ s} \approx 54 \text{ TB} \times 3 \text{ replicas} \approx 160 \text{ TB of broker disk}
$$

Kafka keeps data for its retention period whether or not it has been consumed, so this is the steady-state
footprint, not just an outage reserve. Spread across 6 regional clusters, that is ~27 TB of disk and ~2 GB/s of
replicated writes per region: on the order of ten brokers each. Partitions: at an assumed 5–10 MB/s per
partition, peak needs roughly 400–800 partitions globally, which also bounds consumer parallelism.

**Ingest workers.** At an assumed ~150 MB/s of raw logs per worker (parse, compress, flush), peak
15 GB/s needs about **100 workers**. If Kafka is the durable write-ahead log, the workers do not need their own
3x replication (section 7.2).

**Query scan math.** A busy service writing 20 MB/s raw produces 72 GB per hour. At an assumed 0.5–1 GB/s of
decompress-and-filter per core, one hour of its logs costs 72–144 core-seconds; split across 100 querier
cores it returns in 1–2 s. The same scan over **all** services for a day is \( 5 \times 10^{14} \) B at
1 GB/s per core = 500,000 core-seconds, about 140 core-hours. That gap is why section 7.4 exists.

## 4. API design

**Ingest.** Agents and apps push batches; the gateway authenticates the tenant and returns retryable
errors on overload.

```http
POST /v1/logs                         (OTLP/HTTP logs, protobuf, zstd-compressed)
Authorization: Bearer <workload token>       → tenant derived from identity, never from a header the client sets
Content-Encoding: zstd

200 OK                                 accepted into the durable buffer
429 Too Many Requests  Retry-After: 2  tenant over ingest rate: retry with backoff
400 Bad Request                        invalid payload: do not retry
413 Payload Too Large                  batch too large: split and retry
```

The 429-versus-400 split matters: Loki documents rate-limit rejections as retryable and validation errors as
not retryable, and counts both in discarded-bytes metrics
([request validation and rate limits](https://grafana.com/docs/loki/latest/operations/request-validation-rate-limits/)).
Clients that retry 400s forever are a classic self-inflicted outage.

**Query.** A LogQL-like language: select streams by labels, then filter and parse.

```text
GET /v1/query_range?query=
  {service="checkout", env="prod", level=~"error|warn"} |= "timeout" | json | latency_ms > 1000
  &start=2026-12-30T10:00:00Z&end=2026-12-30T11:00:00Z&limit=1000

GET /v1/query_range?query=
  sum by (provider) (count_over_time({service="checkout"} | json | event="payment_declined" [1m]))

GET /v1/tail?query={service="checkout"}           (WebSocket live tail)
GET /v1/query/estimate?query=...                   → {"bytes_to_scan": 2.1e11, "chunks": 41000, "allowed": false}
```

**Admin.**

```http
PUT /v1/tenants/payments/limits
{ "ingest_rate_mb": 200, "ingest_burst_mb": 400, "max_active_streams": 50000,
  "per_stream_rate_mb": 5, "max_query_bytes": "2TB", "max_query_range": "721h",
  "retention": [{"selector": "{level=\"debug\"}", "period": "72h"}, {"selector": "{}", "period": "30d"}] }

POST /v1/tenants/payments/deletes   { "selector": "{service=\"kyc\"} |= \"user-8812\"", "start": "...", "end": "..." }
POST /v1/legal-holds                { "tenant": "payments", "selector": "{service=\"ledger\"}", "until": "2028-01-01" }
```

## 5. Data model

A **log record** follows the [OpenTelemetry log data model](https://opentelemetry.io/docs/specs/otel/logs/data-model/):
timestamp, observed timestamp, trace ID, span ID, trace flags, severity text and number, body, resource
(service, pod, node, region), instrumentation scope, attributes and event name. The storage model
groups records into **streams**: a tenant plus a unique, small label set.

```mermaid
erDiagram
    TENANT ||--o{ STREAM : "owns"
    STREAM ||--o{ CHUNK : "split into"
    CHUNK ||--|{ LOG_LINE : "contains"
    TENANT ||--o{ LIMITS : "configured by"
    TENANT {
        string tenant_id PK
        string cost_center
        string default_retention
    }
    STREAM {
        string stream_hash PK
        string tenant_id FK
        string label_set
        timestamp last_seen
    }
    CHUNK {
        string chunk_key PK
        string stream_hash FK
        timestamp min_ts
        timestamp max_ts
        bigint compressed_bytes
        string bloom_ref
    }
    LOG_LINE {
        timestamp ts
        string severity
        string body
        string structured_metadata
    }
    LIMITS {
        string tenant_id PK
        int ingest_rate_mb
        int max_streams
        string max_query_bytes
    }
```

| Data | Key | Store | Access pattern |
| --- | --- | --- | --- |
| Chunks | `tenant/stream_hash/min_ts-max_ts-checksum` | Object storage | Write once, read by key; deleted by retention |
| Label index | (tenant, day, label name, value) → stream hashes → chunk refs | Per-period index files (TSDB-style) in object storage, cached on query nodes | Look up streams matching a selector, then chunks overlapping a time range |
| Per-chunk blooms (optional) | chunk → bloom over structured-metadata values such as `trace_id` | Object storage beside the chunks | Skip chunks that cannot contain a needle |
| Head data | stream → open chunk being filled | Ingest worker memory, rebuilt from Kafka on crash | Recent queries (last ~1–2 h) |
| Limits, retention, holds | tenant | Small strongly consistent config store, pushed to all components | Read on every request from local cache |
| Usage | (tenant, day) → bytes in, bytes stored, bytes scanned | Metrics store + billing table | Chargeback, quota planning |

**What becomes a label is the most important schema decision.** Labels define streams, and every stream
holds its own open chunk, its own index entries and its own small objects. Loki's guidance is to keep
dynamic labels to single digits or tens of values, never to use request or trace IDs as labels, and, for very
large tenants (above 10 TB/day), to stay under about 100,000 active streams
([label best practices](https://grafana.com/docs/loki/latest/get-started/labels/bp-labels/)). High-cardinality
fields go into **structured metadata** (stored beside the line, not in the index) or stay in the body.
This is the same cardinality discipline as for metrics labels ([observability](../operations/observability.md)).

## 6. High-level design

```mermaid
flowchart LR
    subgraph NODE["Every node"]
        APP["Containers<br/>stdout, stderr"]
        AG["Node agent (DaemonSet)<br/>tail, parse, redact, disk buffer"]
        APP -->|"log files"| AG
    end
    AG -->|"OTLP batches"| GW["Ingest gateway<br/>authn, tenant, quotas"]
    PUSH["Serverless and SDK push"] --> GW
    GW --> KAFKA["Kafka<br/>per-region, partitioned by tenant and stream"]
    KAFKA --> IW["Ingest workers<br/>build chunks, head data"]
    IW --> OBJ[("Object storage<br/>chunks, index, blooms")]
    KAFKA --> DERIVE["Log-to-metrics<br/>and alert rules"]
    QF["Query frontend<br/>split, shard, cost guard"] --> Q["Queriers"]
    Q --> IW
    Q --> CACHE["Chunk and index cache"]
    CACHE --> OBJ
    COMP["Compactor<br/>index merge, retention, deletes"] --> OBJ
    UI["UI, CLI, alerts"] --> QF
    KAFKA --> AUDIT["Audit pipeline<br/>separate topics, WORM store"]
```

**Write path.**

1. The application writes structured lines to stdout. The container runtime writes them to files on the node;
   the kubelet rotates them (defaults: 10 MiB per file, 5 files per container, per the
   [Kubernetes logging docs](https://kubernetes.io/docs/concepts/cluster-administration/logging/)).
2. The **node agent** tails those files, records its read offset per file in a checkpoint, joins multiline
   stack traces, parses JSON, adds Kubernetes metadata, applies redaction rules, and batches lines into
   compressed OTLP requests. If the gateway is slow it buffers to local disk (section 7.2).
3. The **ingest gateway** authenticates the workload, maps it to a tenant, enforces the tenant's ingest rate
   with a token bucket ([rate limiting](../building-blocks/rate-limiting.md)), validates sizes and timestamps,
   and produces to **Kafka**. It acknowledges the agent only after Kafka acknowledges with `acks=all`
   (with `min.insync.replicas=2`; `acks=all` alone still accepts a write held by a single replica).
4. **Ingest workers** consume partitions, append each line to its stream's open chunk in memory, and flush a
   chunk to object storage when it reaches its target size (~1 MB compressed) or maximum age. A partition
   carries many streams whose chunks fill at different rates, so the worker may commit only the
   **low-water mark**: the offset of the oldest line still sitting in any unflushed chunk (section 7.2). Index
   entries are written per period and merged by the compactor.
5. Separately, **log-to-metric** consumers count events (errors by service, declines by provider) so dashboards
   and alerts never need to scan raw logs.

**Read path.**

1. The **query frontend** parses the query, estimates its cost from index statistics (streams, chunks, bytes),
   rejects or queues it if it exceeds the tenant's limits, then splits it by time (for example 15-minute
   slices) and by stream shards.
2. **Queriers** resolve the label selector against the index, fetch matching chunks through a cache from
   object storage, decompress, apply line filters and parsers, and stream partial results back. Recent data
   (not yet flushed) comes from the ingest workers.
3. The frontend merges, sorts by time, applies the limit, and caches results for completed time ranges.

```mermaid
sequenceDiagram
    participant A as Node agent
    participant G as Ingest gateway
    participant K as Kafka
    participant W as Ingest worker
    participant O as Object storage
    participant F as Query frontend
    participant Q as Querier
    A->>G: OTLP batch (tenant from workload identity)
    G->>G: token bucket for tenant, validate
    G->>K: produce with acks=all
    K-->>G: acked
    G-->>A: 200 (agent advances checkpoint)
    K->>W: consume partition
    W->>W: append to open chunk of each stream
    W->>O: flush full chunk, then index entry
    W->>K: commit low-water offset of unflushed lines
    F->>F: estimate bytes from index stats, check limits
    F->>Q: sub-queries by time slice and shard
    Q->>O: fetch chunks (through cache)
    Q->>W: query head data for the last minutes
    Q-->>F: partial results
```

## 7. Deep dives

### 7.1 Collection: node agent, sidecar or direct push

| Option | How | Pros | Cons | Use when |
| --- | --- | --- | --- | --- |
| Node agent (DaemonSet) | One agent per node tails all container log files | One agent per node, no app changes, `kubectl logs` still works | Shared fate: one noisy pod competes with others in the same agent; per-tenant config is centralized | The default for almost everything |
| Streaming sidecar | A sidecar tails an app's log file and prints to its own stdout | Fixes apps that only write to files | Kubernetes notes it can **double node storage** (file plus stdout copy) | Legacy apps that cannot log to stdout |
| Sidecar with its own agent | A full agent per pod | Per-app parsing and routing | Kubernetes warns of **significant resource consumption**, and logs are invisible to `kubectl logs` | Strong isolation or unusual formats for a few critical apps |
| Direct push from the app | The SDK sends OTLP to a gateway | No files, rich structure, works for serverless | Couples the app to the pipeline: if the push blocks, the app blocks; logs lost on crash | Serverless, short-lived jobs, and only with a non-blocking, bounded in-memory queue |

The trade-offs in the table are from the [Kubernetes logging architecture page](https://kubernetes.io/docs/concepts/cluster-administration/logging/),
which recommends the node agent as a DaemonSet. **Decision: node agent by default**, with sidecars as an
exception, and direct push only through an SDK whose exporter drops rather than blocks.

Agent details that separate a working design from a broken one:

- **Files are the buffer of last resort.** Writing to stdout and letting the runtime write to disk decouples
  the app from the pipeline. But kubelet rotation (10 MiB × 5 files by default) means a pod logging 5 MB/s has
  only ~10 s of history on disk. If the agent falls behind by more than that, lines are gone. Size rotation for
  the chattiest services, and alert on agent lag in seconds.
- **Checkpoints and rotation.** The agent tracks (inode, offset) per file so it survives restarts and renames
  without re-sending or skipping data. Expect occasional duplicates after a crash between "sent" and
  "checkpointed": the pipeline is at-least-once, and that is fine for logs.
- **Multiline and parsing at the edge.** Joining stack traces needs per-container state, so it belongs on the
  node. Heavier parsing (regex extraction for legacy formats) can move to the gateway, which scales
  independently.
- **Resource limits on the agent itself.** The agent is a DaemonSet with CPU and memory limits. An unbounded
  agent that eats the node during an error storm turns a service incident into a node incident.

### 7.2 Buffering and backpressure: drop or block?

When the storage tier slows down, pressure propagates backward: workers lag, Kafka fills, the gateway
throttles, the agent buffers, and eventually something must give. **Decide in advance where data is
dropped, and make sure it is never in the application's request path.**

```mermaid
flowchart LR
    APP["Application"] -->|"never blocks"| FILE["Node log files<br/>seconds to minutes"]
    FILE --> AG["Agent<br/>memory then disk buffer"]
    AG -->|"429 means back off"| GW["Gateway<br/>tenant token bucket"]
    GW --> K["Kafka<br/>hours of retention"]
    K -->|"consumer lag grows"| W["Ingest workers"]
    W --> S["Storage"]
```

Each stage has a different buffer and a different policy:

| Stage | Buffer | Policy when full | Why |
| --- | --- | --- | --- |
| Application | None (writes to stdout) or a bounded SDK queue | Drop and count; never block a request thread | An observability outage must not become a product outage |
| Agent memory | Bounded per input | **Pause the input** (stop reading files) | Fluent Bit does exactly this when an input reaches `mem_buf_limit` ([backpressure docs](https://docs.fluentbit.io/manual/administration/backpressure)); the files keep accumulating |
| Agent disk | Bounded total size | **Drop the oldest** chunks and count them | Fluent Bit's `storage.total_limit_size` discards the oldest chunk in an output's queue; the docs warn this loses data, so size it deliberately |
| Gateway | Per-tenant token bucket | Return **429 with Retry-After** | Pushes the cost of a noisy tenant back to that tenant's agents only |
| Kafka | Hours of retention (160 TB above) | Producers block briefly, then gateway sheds | The deliberate shock absorber for storage outages |
| Ingest workers | Consumer lag | Scale out; alert on lag in seconds | Lag is freshness loss, not data loss, while within Kafka retention |

**Block inside the pipeline, drop at the edge, and account for every drop.** Blocking between Kafka and
storage is safe because Kafka holds hours. Blocking between the app and the agent is not, because the next
buffer is the application's memory. Every drop increments a counter labeled by tenant, stage and reason, and
the per-tenant "log loss" figure is a platform SLI shown to the tenant.

**Shed by priority, not at random.** Under sustained overload, drop in this order: DEBUG, then sampled INFO,
then WARN, and never ERROR or audit. Priority must be decided at the agent (which knows the level) or by
routing levels to separate Kafka topics so storage lag on debug logs never delays errors.

**Kafka as the write-ahead log.** Because every line is durable in Kafka (replication factor 3) before the
agent is acknowledged, ingest workers can hold head data in memory with **no replication of their own**: on a
crash, a replacement consumes from the last committed offset. This removes the 3x ingester replication of the
classic Loki design. Grafana Tempo's current architecture uses the same idea, with a Kafka-compatible queue as
the write-ahead log and a replication factor of 1 on the write path
([Tempo architecture](https://grafana.com/docs/tempo/latest/introduction/architecture/)). The costs are
real and must be designed for:

- **The commit offset lags by up to the maximum chunk age.** A quiet stream's chunk can stay open for its
  maximum age (Loki's default `max_chunk_age` is 2 hours), and the committed offset cannot pass its oldest line.
  A crash therefore replays up to that much of the partition, re-creating chunks that were already flushed.
  Either make replays idempotent (deterministic chunk boundaries and keys, so a re-flush overwrites the same
  object) or cut every open chunk of a partition on a fixed cycle and commit after the whole cycle is flushed,
  which is how Tempo's block-builders work, at the price of smaller chunks for quiet streams.
- **Kafka retention must cover the longest outage plus the maximum chunk age**, or a crash during a long
  storage outage replays from an offset Kafka has already deleted.
- **Recent lines are not queryable while a replacement replays.** If that gap matters, run a second consumer
  per partition that only serves recent queries (Tempo's live-stores play this role).
See [queues, pub/sub and logs](../building-blocks/messaging.md) and the [Kafka paper notes](../papers/kafka.md)
for why a partitioned log fits this role.

**Partitioning Kafka.** Partition by (tenant, stream hash) so all lines of a stream land in one partition and
the worker that owns it can build that stream's chunks without coordination. A single huge stream becomes a
hot partition; the per-stream rate limit (Loki's default is 3 MB/s with a 15 MB burst) plus splitting very
large streams by an extra shard label keeps partitions balanced. See
[partitioning and hot keys](../building-blocks/partitioning.md).

### 7.3 Indexing: full-text, labels plus scan, or columnar

This is the decision that sets the bill. Three designs exist in production at scale:

=== "Full-text inverted index"
    Elasticsearch and OpenSearch tokenize every field into an inverted index (term → postings list), so any
    term query is a few lookups. See [search and inverted indexes](../building-blocks/search.md).

    - **Cost:** index plus stored source was 0.43–1.39x the raw size in Elastic's own measurements, kept on
      replicated block storage. Indexing is CPU-heavy, and segment merges add write amplification.
    - **Operational traps:** dynamic mappings explode (every new JSON key becomes a field), the same field
      arrives as a number from one service and a string from another and the document is rejected (Uber's
      main pain), and a heavy aggregation can freeze a cluster.
    - **Shard sizing:** Elastic recommends shards of 10–50 GB and fewer than 200M documents
      ([size your shards](https://www.elastic.co/docs/deploy-manage/production-guidance/optimize-performance/size-shards)).
      At 250 TB/day that is ~5,000–25,000 new primary shards a day: cluster-state size becomes its own problem,
      so you end up running many clusters.

=== "Label index + chunk scan"
    Loki indexes only a small label set per stream and stores compressed chunks of lines in object storage.
    A query selects streams by label, then scans their chunks in parallel. The original design goal was "logs
    should be cheap" and "just support grep"
    ([Grafana, 2018](https://grafana.com/blog/loki-prometheus-inspired-open-source-logging-for-cloud-natives/)).

    - **Cost:** about the compressed size of the data in object storage, plus a tiny index.
    - **Speed:** proportional to bytes scanned. Scoped queries are fast; needle-in-haystack queries are not.
    - **Traps:** label cardinality (too many streams means tiny chunks and a huge index) and unscoped queries.

=== "Columnar (ClickHouse-style)"
    Store logs in a columnar database with common fields as columns and the rest as key and value arrays;
    queries read only the columns they touch, and aggregations are fast. Uber moved from ELK to ClickHouse,
    reporting 300K logs/s per ClickHouse node in its tests, about 10x a single Elasticsearch node, and more than
    halving hardware cost
    ([Uber, 2021](https://www.uber.com/blog/logging/)).

    - **Cost:** between the other two; sparse indexes and compression per column.
    - **Speed:** excellent for aggregations ("count errors by endpoint"), good for filtered searches, weaker for
      arbitrary substring search across the body.
    - **Traps:** schema management (Uber tracked every observed type per field and resolved conflicts at query
      time) and operating a stateful database fleet.

**Decision: label index + chunks as the default tier, with two targeted accelerators.**

1. **Structured metadata plus per-chunk bloom filters** for high-cardinality needles such as `trace_id`,
   `request_id` and `user_id`. A bloom filter per chunk answers "definitely not here" for most chunks, so a
   trace-ID lookup reads a small fraction of the data. Loki ships this as an experimental feature aimed at
   tenants above ~75 TB/month ([query acceleration with blooms](https://grafana.com/docs/loki/latest/operations/bloom-filters/)).
   See [probabilistic data structures](../building-blocks/probabilistic.md) and the
   [Bloom filter lab](../labs/bloom-filter.md).
2. **A columnar or full-text tier for a few high-value streams** that need fast ad hoc search: security and
   audit events, edge access logs. These are a small fraction of volume, so paying the index cost on them is
   affordable.

The reasoning: most log bytes are written once and never read; most reads are scoped by service and time
during an incident; and the fastest way to answer "which request?" is usually to start from a trace or an
exemplar, which already carries the service, time window and trace ID.

### 7.4 Query fan-out and cost guards

The query path is the easiest place for one user to hurt everyone. A single regex over 30 days of every
service is 15 PB of raw logs to scan; one such query can saturate the querier pool and the object-storage
request budget.

**Fan-out.** The frontend splits a query by time (so each sub-query covers a short range and completed ranges
are cacheable) and by stream shards, then runs sub-queries in parallel with a per-tenant parallelism cap. Loki's
default `max_query_parallelism` is 32, with extra sub-queries queued
([limits](https://grafana.com/docs/loki/latest/configure/loki-limits/)). Results stream back incrementally, so
the UI shows the newest matches first and the user can cancel.

**Cost guards**, in the order they apply:

1. **Require a scoping selector.** Reject queries without at least one label matcher that narrows streams
   (for example `service` or `namespace`), or force them into a slow, low-priority lane.
2. **Estimate before executing.** The index knows how many chunks and bytes match the selector and time range.
   Loki's `max_query_bytes_read` rejects a query whose estimated bytes exceed a per-tenant limit, and
   `max_querier_bytes_read` caps each sub-query after splitting and sharding. Both rely on TSDB index
   statistics, the first is off by default, and Loki does not apply them to log queries without line filters
   ([configuration reference](https://grafana.com/docs/loki/latest/configure/)), so a home-grown guard must
   decide what to do with those too. Expose the estimate in
   the UI ("this will scan 2.1 TB, about 40 s") before the user presses run.
3. **Bound range and output.** Maximum time range (Loki's default `max_query_length` is 721 hours), maximum
   returned lines (default 5,000), maximum series for metric queries (default 500).
4. **Fair scheduling.** A per-tenant queue in the frontend with round-robin dispatch, so a tenant with 1,000
   queued sub-queries does not starve a tenant with one. See
   [multi-tenancy](../patterns/multi-tenancy.md).
5. **Timeouts and cancellation** that propagate to every querier, so abandoned browser tabs stop costing money.
6. **Charge for bytes scanned.** Showback of "TB scanned per team" changes behavior faster than limits do.

**Caching.** Cache three things separately: index lookups (small, hot), chunks (large; recent chunks are read
repeatedly during an incident), and query results for completed time ranges (dashboards re-run the same query
every 30 s). The chunk cache is what makes the "hot" tier hot.

### 7.5 Tiers, retention and deletion

| Tier | Data age | Where | Query latency | Cost driver |
| --- | --- | --- | --- | --- |
| Head | Last ~1–2 h | Ingest worker memory (Kafka for durability) | Sub-second | Memory per active stream |
| Hot | ~1–7 days | Object storage + SSD/memory chunk cache on queriers | Seconds | Cache size |
| Warm | 7–30/90 days | Object storage, standard class | Seconds to tens of seconds (cold cache) | GB-month + GET requests |
| Cold/archive | Months to years | Archive storage class, or export to a data lake | Hours (rehydration) | Lowest GB-month, high retrieval cost |

Elasticsearch formalizes the same idea as hot, warm, cold and frozen tiers; the cold and frozen tiers use
searchable snapshots in an object store, and the frozen tier can hold far more data per node by fetching it on
demand ([data tiers](https://www.elastic.co/docs/manage-data/lifecycle/data-tiers)).
In the chunk design, tiering is mostly free: everything is already in object storage, so "hot" simply means
"recently read and cached." See [object storage](../building-blocks/object-storage.md).

**Retention per tenant and per stream.** Retention is a policy evaluated by the compactor: debug logs for
3 days, everything else for 30, a regulated tenant for 1 year. Loki's compactor marks chunks for deletion in the
index first and deletes them after a delay, which gives a window to undo a bad retention change; note that
Loki keeps logs forever unless retention is explicitly enabled
([retention](https://grafana.com/docs/loki/latest/operations/storage/retention/)). Two traps from the same
page: object-store lifecycle rules must be **longer** than the retention period, and must be scoped carefully,
because a blanket age-based rule also deletes objects Loki must keep, such as index and cluster-state files.

**Deletion requests in immutable chunks.** A request to delete one user's lines cannot edit a compressed
chunk in place. Options: (1) mark matching lines as deleted in a tombstone list applied at query time, then
rewrite affected chunks during compaction; (2) prevent the problem: keep personal data out of logs (section
7.6), and use per-tenant encryption keys so whole-tenant deletion is a key deletion
([crypto-shredding](../operations/security.md)). Legal hold is the inverse: a hold flag on a selector that the
compactor must honor before deleting anything.

### 7.6 Multi-tenancy, sampling and PII

**Tenant isolation and quotas.** The tenant is derived from the workload's authenticated identity at the
gateway, never from a client-supplied header alone. Each tenant has:

- **Ingest rate and burst** (Loki's defaults, 4 MB/s and 6 MB burst, are for small installations; large
  tenants get hundreds of MB/s), enforced at the gateway with a distributed token bucket.
- **Active stream limit** (default 5,000 in Loki) and **per-stream rate limit**, which stop label-cardinality
  accidents before they reach the index.
- **Storage and retention budget**, and **query limits** from section 7.4.
- **Shuffle sharding** of Kafka partitions and ingest workers so a tenant that triggers a pathological case
  affects only its own small subset of workers ([multi-tenancy](../patterns/multi-tenancy.md),
  [cells](../patterns/multi-region-cells.md)).

**Reduce volume at the source.** The cheapest byte is the one never shipped. Policies the platform should
make easy, not just recommend (the basics are in [observability](../operations/observability.md)):

- **Dynamic log levels** per service, per pod or per request (a header that turns on DEBUG for one trace), with
  automatic expiry so nobody forgets DEBUG on in production.
- **Sampling with rules:** keep 100% of ERROR and WARN, keep all lines of requests whose trace was sampled
  (so logs and traces line up), and sample routine INFO at 1–10%. Record the sample rate on the line so
  counts can be re-weighted.
- **Deduplication** of identical repeated lines at the agent ("last message repeated 12,000 times").
- **Convert to metrics** at ingest: counts and latency histograms from log events, then drop the raw lines.
- **Show the bill.** Per-team ingest and storage cost in the same dashboard as their service health.

**PII and secret redaction.** Treat it as defense in depth, because no single layer catches everything:

1. **Logging libraries** with typed fields and redaction annotations (`@Sensitive email`) so personal data is
   masked before it is serialized. This is the only layer that knows field semantics.
2. **Agent or gateway processors** with an allowlist of attribute keys and regex masks for known patterns
   (card numbers with a Luhn check, bearer tokens, API key formats, email addresses). The OpenTelemetry
   Collector's redaction processor removes attributes not on an allowlist (it "fails closed") and masks or
   HMAC-hashes values matching blocked patterns
   ([redaction processor](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/main/processor/redactionprocessor/README.md)).
3. **Detection after the fact:** a scanner samples stored chunks for secrets and personal data, and opens an
   incident with the owning team when it finds some, because a leaked token in logs must be rotated, not just
   deleted.

Keep audit logs on their own pipeline: separate topics, no sampling, no dropping (block and page instead),
write-once storage, and their own access controls. See
[audit logging and privacy](../operations/security.md).

## 8. Scaling and evolution

| Stage | Scale | Architecture | What breaks first |
| --- | --- | --- | --- |
| v1 | 50 services, ~1 TB/day | One Elasticsearch cluster, agents ship directly, Kibana | Mapping explosions and type conflicts; heap pressure from aggregations; no buffer, so an ES outage loses logs |
| v2 | 1,000 services, ~30 TB/day | Kafka buffer, several ES clusters by team, index lifecycle (hot to warm to delete), per-team indices | Cost grows linearly with ingest; shard counts and cluster state; one team's query storm affects a shared cluster |
| v3 | 20K services, ~500 TB/day | Label index + chunks on object storage, Kafka as WAL, per-tenant quotas and cost guards, blooms for IDs, a small full-text or columnar tier for security logs, regional cells | Label cardinality discipline, needle queries, organizational: getting teams to log less and structure more |

Data stays in its region: queries fan out from a global frontend to regional query tiers and merge results,
rather than shipping raw logs across regions (cost and data residency). The thing that breaks first at every
stage is **cost**, not throughput; the platform team's main lever is making cost visible to the teams that
generate it.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
| --- | --- | --- | --- |
| Object storage slow or unavailable | Chunks cannot flush; head data grows | Flush latency, worker memory, Kafka lag | Workers stop consuming (Kafka absorbs hours); alert on lag; never drop at this stage |
| Kafka cluster down | Gateway cannot accept | Produce errors | Gateway returns 429/503; agents buffer to disk; second cluster for failover in large regions |
| Error storm (one service logs 100x) | Tenant over quota; neighbors slowed | Per-tenant ingest rate, per-stream limit hits | Token bucket per tenant, per-stream limits, shuffle sharding, drop DEBUG first |
| Agent falls behind rotation | Silent loss on the node | Agent lag in seconds versus rotation window | Larger rotation for chatty pods, agent CPU limits sized for peak, loss counter per pod |
| Label cardinality explosion (request ID as label) | Millions of streams, tiny chunks, index blowup, worker OOM | Active stream count per tenant | Stream limit rejects new streams with a clear error; lint labels in CI; structured metadata instead |
| Unbounded query | Queriers saturated; everyone's queries slow | Bytes scanned per query, queue depth per tenant | Estimate-and-reject, per-tenant fair queues, timeouts, cancellation |
| Ingest worker crash | Head data lost from memory; recent lines unqueryable during replay | Consumer group rebalance | Replay from the low-water offset; idempotent chunk keys or tolerated duplicates |
| Clock skew or bad timestamps from clients | Lines rejected as too old or too far in the future, or misordered | Validation reject counts | Store both event and observed timestamps; accept within a window; see [time and clocks](../distributed/time-clocks.md) |
| Secret or PII written to logs | Compliance incident, credential exposure | Scanners, customer reports | Library redaction, gateway allowlist, rotate the secret, targeted delete |
| Logging platform down during a production incident | Engineers blind when they need it most | Synthetic writes and reads per region | Regional cells, Kafka buffer, a minimal out-of-band path (node-local logs, `kubectl logs`) |
| Retention misconfiguration deletes data | Lost logs, possibly regulated | Diff on retention config, deletion counts | Delete delay window, review for retention changes, legal hold checked before every delete |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | When to switch |
| --- | --- | --- | --- |
| Index | Labels + chunk scan, blooms for IDs | Full-text index for everything | Small volume (single-digit TB/day) or search-heavy use such as security investigations |
| Analytics | Log-to-metrics at ingest | Columnar store for all logs | When most queries are aggregations over fields (Uber found more than 80% were) |
| Collection | Node agent | Sidecars or direct push | Sidecar for legacy file-only apps; push for serverless |
| Durability | Kafka as WAL, unreplicated workers | 3x replicated ingesters, no Kafka | Smaller installs that do not want to run Kafka |
| Overload policy | Block inside the pipeline, drop at the edge by priority | Block everywhere (never lose) | Audit logs only, on a separate pipeline |
| Retention | Per-tenant, per-stream policies | One global retention | Never at scale; debug logs and audit logs have different value |
| Build vs buy | Build at ~500 TB/day | SaaS (Splunk, Datadog, Elastic Cloud, Grafana Cloud) | Below the volume where a platform team costs less than the vendor bill, or when you need features faster than you can build them |

!!! tip "Principal's lens"
    - **The bill is the design.** At this scale the platform's main output is a cost curve. Measure cost per
      GB ingested and per GB-month, attribute it to teams, and make the default choices (levels, sampling,
      retention) cheap. A 20% reduction in ingest pays for a lot of engineering.
    - **Index for the questions people ask, not the ones they might.** Uber found that only ~5% of indexed
      fields were queried. Start cheap (labels and scan), observe query patterns, then add targeted indexes
      (blooms, columns) for the queries that are both frequent and slow.
    - **Loss policy is a product decision.** Write down which classes of logs may be dropped, where, and how
      the tenant will know. Silent loss destroys trust in the platform faster than any outage.
    - **Logs are the wrong tool for counting.** If a dashboard scans logs every 30 s, convert it to a metric.
      If an investigation always starts with "find the request," start from a trace and its exemplars.
    - **Your platform is most loaded when everyone else is having a bad day.** Capacity-plan for incident
      volume, test the pipeline under a 10x error storm, and keep a node-local fallback for when the central
      system is down.

## 11. Interview follow-ups

??? question "Why not just use Elasticsearch for everything?"
    Because cost scales with indexing. A full-text index stores roughly 0.4–1.4x the raw data on replicated
    nodes and burns CPU on every token, for data that is mostly never read. At 500 TB/day that is petabytes of
    SSD and thousands of indexing nodes. A label index plus compressed chunks in object storage costs an
    order of magnitude less. Keep full-text indexing for the small, high-value slice where ad hoc search speed
    is worth paying for, such as security logs.

??? question "The storage tier is down for 3 hours. What happens to logs?"
    Ingest workers stop flushing and stop consuming, so Kafka consumer lag grows; nothing is dropped as long
    as Kafka retention (12 hours here) exceeds the outage plus the maximum chunk age, because a worker that
    crashes mid-outage replays from its oldest unflushed line. The gateway and agents are unaffected
    because Kafka still accepts writes. When storage returns, workers catch up with extra consumers. Freshness
    suffers; data does not. If the outage outlasts retention, you lose the oldest buffered data, which is why
    retention is sized from the longest outage you are willing to absorb.

??? question "A team added request_id as a label. What happens and how do you prevent it?"
    Every request creates a new stream: millions of streams, each with its own tiny chunk and index entries,
    so worker memory and index size explode and queries slow down. The per-tenant active-stream limit rejects
    new streams with a clear error before it hurts others. Prevention: lint label sets in the agent config,
    document that IDs go into structured metadata, and accelerate ID lookups with bloom filters instead.

??? question "How do you find all logs for one trace ID across 200 services in the last day?"
    Avoid an unscoped scan. Start from the trace: it gives the services involved and a time window of seconds,
    so the query becomes "these services, this minute, line contains the ID," which scans megabytes. If you
    only have the ID, per-chunk bloom filters on the `trace_id` structured-metadata field skip almost every
    chunk. Without either, the estimate-and-reject guard blocks the query, which is the correct outcome.

??? question "Should the logging SDK block the application if the pipeline is slow?"
    No. The application writes to stdout or to a bounded in-memory queue and drops (with a counter) when the
    queue is full. Blocking turns an observability outage into a product outage. Blocking is acceptable deeper
    in the pipeline, where Kafka provides hours of buffer. The exception is audit logging, which should go
    through a separate, durable path where the business has decided that failing the operation is better
    than losing the record.

??? question "How do you delete one user's data from immutable compressed chunks?"
    Avoid needing to: redact personal data at the library and gateway so it never lands. When you must, record a
    delete request (selector and time range), filter matching lines at query time immediately, and rewrite the
    affected chunks during compaction. For whole-tenant deletion use per-tenant encryption keys and delete the
    key. Track deletion completion as an auditable job.

??? question "How do you stop one team's queries from slowing everyone else?"
    Estimate bytes from the index before running and reject over the tenant's limit; cap per-tenant
    parallelism; queue sub-queries per tenant with fair dispatch; enforce timeouts and propagate cancellation;
    cache results for completed time ranges; and show each team its bytes scanned. Optionally run a separate
    query pool for scheduled jobs and alerts so interactive debugging always has capacity.

??? question "How would you size Kafka for this pipeline?"
    From the longest downstream outage you want to absorb, plus the maximum chunk age (the committed offset
    lags by that much): average compressed ingest times that duration times the replication factor. Here
    1.25 GB/s for 12 hours is about 54 TB, or 160 TB with three replicas,
    split by region. Then check peak produce throughput (about 3.75 GB/s, or 11 GB/s of replicated writes)
    against broker disk and network, and choose partition counts for consumer parallelism and per-partition
    throughput.

## References

- Grafana Loki docs — [Architecture](https://grafana.com/docs/loki/latest/get-started/architecture/), [Label best practices](https://grafana.com/docs/loki/latest/get-started/labels/bp-labels/), [Retention](https://grafana.com/docs/loki/latest/operations/storage/retention/), [Request validation and rate limits](https://grafana.com/docs/loki/latest/operations/request-validation-rate-limits/), [Limits](https://grafana.com/docs/loki/latest/configure/loki-limits/), [Query acceleration with blooms](https://grafana.com/docs/loki/latest/operations/bloom-filters/)
- Goutham Veeramachaneni, Grafana Labs — [Loki: Prometheus-inspired, open source logging for cloud natives](https://grafana.com/blog/loki-prometheus-inspired-open-source-logging-for-cloud-natives/) (2018)
- Elastic — [Part 2.0: The true story behind Elasticsearch storage requirements](https://www.elastic.co/blog/elasticsearch-storage-the-true-story-2.0), [logsdb index mode](https://www.elastic.co/search-labs/blog/elasticsearch-logsdb-index-mode), [Data tiers](https://www.elastic.co/docs/manage-data/lifecycle/data-tiers), [Size your shards](https://www.elastic.co/docs/deploy-manage/production-guidance/optimize-performance/size-shards)
- Uber Engineering — [Fast and Reliable Schema-Agnostic Log Analytics Platform](https://www.uber.com/blog/logging/) (2021)
- Kubernetes docs — [Logging architecture](https://kubernetes.io/docs/concepts/cluster-administration/logging/)
- Fluent Bit docs — [Backpressure](https://docs.fluentbit.io/manual/administration/backpressure)
- OpenTelemetry Collector — [Redaction processor](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/main/processor/redactionprocessor/README.md)
- Grafana Tempo docs — [Architecture](https://grafana.com/docs/tempo/latest/introduction/architecture/) (Kafka-compatible queue as write-ahead log)

**Related pages on this site:** [Observability](../operations/observability.md) ·
[Metrics and monitoring](metrics-monitoring.md) · [Distributed tracing](distributed-tracing.md) ·
[Search and inverted indexes](../building-blocks/search.md) · [Object storage](../building-blocks/object-storage.md) ·
[Queues, pub/sub and logs](../building-blocks/messaging.md) · [Rate limiting](../building-blocks/rate-limiting.md) ·
[Multi-tenancy](../patterns/multi-tenancy.md) · [Data pipelines](../patterns/data-pipelines.md) ·
[Security architecture](../operations/security.md) · [Queueing lab](../labs/queueing.md) · [Bloom filter lab](../labs/bloom-filter.md)
