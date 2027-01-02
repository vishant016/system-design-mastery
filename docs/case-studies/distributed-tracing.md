# Design a Distributed Tracing System

!!! abstract "The problem in one minute"
    Build a Dapper-, Jaeger- or Tempo-like system that follows a single request through hundreds of services
    and shows where the time went and what failed. Every service creates **spans** (timed operations with a
    parent), passes a **trace context** to the next hop, and exports spans out of band to a collection
    pipeline that assembles them into **traces**. The hard parts are not storage, because sampled traces are
    cheap to keep, but everything before it: **propagating context through every hop** (one missing hop splits
    the trace), keeping **overhead** low enough that tracing is always on, and **sampling** well. Head sampling
    is cheap but blind; tail sampling keeps the interesting traces but needs every span of a trace on the same
    collector, which forces **trace-ID-aware load balancing** and a stateful tier. The rest is making traces
    useful: deriving RED metrics from 100% of spans before sampling, linking metrics to traces with
    **exemplars**, and correcting for **clock skew** between hosts.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
| --- | --- | --- |
| Scale? | ~3,000 services, ~200K edge requests/s on average, 3x at peak | Span volume |
| Trace shape? | ~40 spans per request on average (fan-out to caches, DBs, queues); some traces have thousands | Volume, assembly, UI |
| Languages and frameworks? | Java, Go, Python, Node.js, plus proxies (Envoy) and managed databases | Instrumentation coverage is the real work |
| Async work? | Yes: Kafka consumers, batch jobs, workflows | Span links, long traces |
| What do users need? | Find a trace by ID (from a log or an exemplar), search "slow checkout traces with errors in the last hour", service dependency graph, latency breakdowns | Indexing and query design |
| Freshness? | A trace is viewable within ~1 minute of completing | Pipeline latency, tail decision wait |
| Retention? | 14 days for sampled traces; RED metrics 13 months | Storage tiering |
| Overhead budget? | Under ~1% CPU and under ~1% added latency for instrumented services | Sampling and SDK design |
| Must we keep every error? | Every trace containing an error or extreme latency should be kept | Forces tail sampling |

## 2. Requirements

**Functional**

- Instrument services through OpenTelemetry (API, SDK, auto-instrumentation); propagate context over HTTP,
  gRPC and message headers using W3C Trace Context.
- Collect spans, apply sampling policies (head and tail), redact sensitive attributes, and store traces.
- Query: get trace by ID; search by service, operation, attributes, duration and status over a time range;
  compare traces.
- Derive RED metrics (rate, errors, duration) per service and operation, and a service dependency graph.
- Attach exemplars (trace IDs) to latency metrics and put trace IDs on log lines.
- Central, dynamic sampling configuration per service and endpoint.

**Non-functional**

- **Overhead:** span creation in the low microseconds or less; never block the request thread on export.
- **Availability:** tracing is best-effort. A tracing outage must not affect production traffic, and the
  pipeline degrades by sampling harder, not by failing.
- **Freshness:** p99 under ~60 s from trace completion to queryable (bounded below by the tail-sampling
  decision wait).
- **Completeness:** for kept traces, all spans present (no "half traces" caused by inconsistent sampling).
- **Cost:** storage cost per kept trace and pipeline cost per span both tracked.

**Out of scope:** continuous profiling, log storage ([logging platform](logging-platform.md)), metrics
storage ([metrics and monitoring](metrics-monitoring.md)), real-user monitoring in browsers.

## 3. Back-of-the-envelope estimates

**Unsampled span volume.**

$$
2 \times 10^5 \text{ req/s} \times 40 \text{ spans} = 8 \times 10^6 \text{ spans/s average},\ \ 2.4 \times 10^7 \text{ at peak}
$$

Dapper reported an average of 426 bytes per stored span
([Dapper, 2010](https://research.google/pubs/dapper-a-large-scale-distributed-systems-tracing-infrastructure/));
modern spans carry more attributes, so assume ~500 B on the wire:

$$
8 \times 10^6 \times 500 \text{ B} = 4 \text{ GB/s} \;\Rightarrow\; 4 \text{ GB/s} \times 10^5 \text{ s} = 400 \text{ TB/day if you kept everything}
$$

**After sampling.** Assume the tail policy keeps all traces with errors (~0.5% of traffic), all traces slower
than their endpoint's latency threshold (~1%), and a 1% random baseline: about 2.5% of traces.

$$
400 \text{ TB/day} \times 0.025 = 10 \text{ TB/day raw} \;\Rightarrow\; \text{14 days} = 140 \text{ TB raw}
$$

With columnar compression (assume ~5x), that is roughly 30 TB in object storage: cheap. For comparison,
Dapper's production clusters generated more than 1 TB of *sampled* trace data per day in 2010, with users
wanting two weeks of retention.

**The expensive part is the pipeline, not the disk.**

- **Tail-sampling memory.** Spans must wait for the decision window (the OpenTelemetry tail-sampling
  processor defaults to `decision_wait: 30s`). At peak, if every span goes through the tail tier:
  \( 12 \text{ GB/s} \times 30 \text{ s} = 360 \text{ GB} \) of raw span bytes in flight; in-memory
  representations are larger than the wire format, so plan for ~1 TB of RAM across the tier.
- **Collector CPU.** At an assumed 20K–50K spans/s per core for receive, route and decide, peak
  \( 2.4 \times 10^7 \) spans/s needs roughly 500–1,200 cores across the agent and tail tiers.
- **Network.** 12 GB/s at peak from services to collectors, which must stay inside each region (cross-region
  transfer is billed and adds failure modes).

Those numbers are why the design pre-samples obviously low-value traffic (health checks, the top few
highest-volume endpoints) consistently by trace ID **before** the tail tier, and only sends the remainder
through the stateful decision. Assume that halves the tail tier's input.

**Query side.** Trace-by-ID checks the (cached) bloom filter of every block in the searched time range, then
reads one row group from each block that may hold the trace, usually one or a few: tens of milliseconds of
object-storage reads. Without a time range it must check every block in retention, so pass one when you have
it. A one-hour search over 10 TB/day of kept spans scans about
\( 10 / 24 \approx 0.42 \) TB raw, roughly 80 GB compressed, and far less if it reads only the columns it
filters on.

## 4. API design

**Export (OTLP).** SDKs and collectors speak OTLP over gRPC or HTTP/protobuf.

```http
POST /v1/traces                      (OTLP/HTTP, protobuf body: ResourceSpans → ScopeSpans → Spans)
Content-Type: application/x-protobuf
Content-Encoding: gzip

200 OK                               (partial_success may report rejected spans)
429 / 503  Retry-After               collector overloaded: SDK retries with backoff, then drops
```

**Propagation (on every hop).**

```http
GET /api/cart HTTP/1.1
traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
tracestate: ot=th:fd70a4,vendor1=opaque
```

**Query.**

```text
GET /api/traces/4bf92f3577b34da6a3ce929d0e0e4736              → full trace (all spans)

GET /api/search?q={ resource.service.name = "checkout" && status = error }
                 | duration > 2s &start=...&end=...&limit=20   → trace summaries (TraceQL-style)

GET /api/services/checkout/operations                          → operation names, RED summary
GET /api/dependencies?start=...&end=...                        → service graph edges with call counts
```

**Sampling configuration.** A control plane serves per-service strategies that SDKs and agents poll
(Jaeger's remote sampling protocol does this; Uber moved sampling decisions to the backend for exactly this
reason, see [Uber, 2017](https://www.uber.com/blog/distributed-tracing/)).

```json
GET /api/sampling?service=checkout
{ "default_ratio": 1.0,
  "per_operation": [ {"operation": "GET /healthz", "ratio": 0.0},
                     {"operation": "GET /api/cart", "ratio": 0.2} ],
  "version": 41 }
```

## 5. Data model

A **span** carries: trace ID (16 bytes), span ID (8 bytes), parent span ID, name, kind (client, server,
producer, consumer, internal), start time and end time, status (unset, ok, error), attributes, events
(timestamped annotations) and links to other spans ([OpenTelemetry traces](https://opentelemetry.io/docs/concepts/signals/traces/)).
Resource attributes (`service.name`, version, host, pod, region) describe the process that produced it.

```mermaid
erDiagram
    TRACE ||--|{ SPAN : "contains"
    SPAN ||--o{ SPAN_EVENT : "has"
    SPAN ||--o{ SPAN_LINK : "links to"
    RESOURCE ||--o{ SPAN : "emits"
    TRACE {
        string trace_id PK
        timestamp start_time
        bigint duration_ns
        string root_service
        string root_operation
    }
    SPAN {
        string span_id PK
        string trace_id FK
        string parent_span_id
        string name
        string kind
        timestamp start_time
        bigint duration_ns
        string status
        string attributes
    }
    SPAN_EVENT {
        string span_id FK
        timestamp ts
        string name
        string attributes
    }
    SPAN_LINK {
        string span_id FK
        string linked_trace_id
        string linked_span_id
    }
    RESOURCE {
        string resource_hash PK
        string service_name
        string version
        string region
    }
```

**Storage layout (decision).** Store traces in **columnar blocks on object storage**, one row per trace with
spans as nested repeated groups, rows sorted by trace ID. This is the layout Grafana Tempo uses with Apache
Parquet: each block holds `meta.json`, `data.parquet`, **bloom filters for trace-ID lookups**, and an index
from trace ID to Parquet row group; frequently used fields such as `service.name` and `status.code` get their
own columns, and you can promote hot attributes to dedicated columns
([Tempo block format](https://grafana.com/docs/tempo/latest/reference-tempo-architecture/block-format/)).

| Access pattern | How it is served |
| --- | --- |
| Get trace by ID | For each candidate block in the time range: bloom check (cached), then index → row group → read one row |
| Search by attributes and duration | Scan only the needed columns of blocks in the time range, in parallel |
| RED metrics, service graph | Not from storage: computed in the pipeline from 100% of spans and stored as metrics |
| Recent traces (last minutes) | From the in-memory/WAL tier before blocks are built |

## 6. High-level design

```mermaid
flowchart LR
    subgraph SVC["Service process"]
        APP["App and libraries<br/>OTel API"]
        SDK["OTel SDK<br/>parent-based sampler, batch export"]
        APP --> SDK
    end
    SDK -->|"OTLP, localhost"| AGENT["Agent collector per node<br/>k8s metadata, span metrics,<br/>consistent pre-sampling"]
    AGENT -->|"RED metrics"| METRICS[("Metrics store<br/>with exemplars")]
    AGENT -->|"load balance by trace ID"| TAIL["Tail-sampling tier<br/>buffer, decide, redact"]
    TAIL -->|"kept traces"| QUEUE["Kafka<br/>write-ahead log"]
    QUEUE --> BUILD["Block builders<br/>Parquet blocks"]
    QUEUE --> LIVE["Live store<br/>recent traces"]
    BUILD --> OBJ[("Object storage<br/>blocks, blooms, indexes")]
    QF["Query frontend<br/>shard by block and time"] --> QR["Queriers"]
    QR --> LIVE
    QR --> OBJ
    UI["Trace UI, dashboards"] --> QF
    UI --> METRICS
    CTRL["Sampling config service"] -.->|"strategies"| SDK
    CTRL -.-> AGENT
    CTRL -.-> TAIL
```

**Write path.**

1. A request enters at the edge. The edge proxy starts a trace (or continues a trusted one) and makes the
   **head decision** for the root: sampled for nearly all traffic, consistently dropped for configured
   low-value routes.
2. Each service's SDK creates spans, propagates `traceparent` on outbound calls and message headers, and
   hands finished spans to a **batch span processor** that exports asynchronously to the node-local agent.
3. The **agent collector** enriches spans with Kubernetes metadata, computes **span metrics** (calls, errors,
   duration histograms with exemplars) from everything it sees, and forwards spans with a **load-balancing
   exporter keyed by trace ID**, so every span of a trace reaches the same tail-sampling instance.
4. The **tail-sampling tier** buffers spans per trace for the decision window, applies policies, drops the
   rest, applies attribute redaction, and writes kept traces to Kafka.
5. **Block builders** consume Kafka, group spans by trace, write Parquet blocks with blooms and indexes to
   object storage, and a compactor later merges small blocks and enforces retention. A **live store**
   serves traces from the last minutes before their blocks exist.

**Read path.** The UI calls the query frontend, which shards a trace-by-ID lookup across candidate blocks
(using cached bloom filters) and the live store, or shards a search across blocks in the time range;
queriers return partial results that the frontend merges.

The pipeline above is the OpenTelemetry Collector's documented two-tier **gateway** pattern: a first tier
with the load-balancing exporter and a second tier running tail sampling, "so all spans for a given trace
reach the same Collector instance where the tail sampling policy is applied"
([OTel gateway deployment](https://opentelemetry.io/docs/collector/deploy/gateway/)). The collector
basics are in [observability](../operations/observability.md); this page focuses on what changes at scale.

## 7. Deep dives

### 7.1 Context propagation and instrumentation

**The trace context.** [W3C Trace Context](https://www.w3.org/TR/trace-context/) (a W3C Recommendation)
defines two headers. `traceparent` is `version-traceid-parentid-traceflags`: a 16-byte trace ID, the 8-byte
ID of the calling span, and 8 bits of flags of which only one is defined in version `00`, **sampled**
(the least significant bit). All-zero IDs are invalid. `tracestate` carries up to 32 vendor-specific
key-value entries, for example OpenTelemetry's sampling threshold. The
[Level 2 draft](https://www.w3.org/TR/trace-context-2/) (a Candidate Recommendation Draft) adds a
**random-trace-id** flag: when set, at least the rightmost 7 bytes of the trace ID are random, so downstream
systems can sample or shard on them consistently.

```mermaid
sequenceDiagram
    participant E as Edge proxy
    participant A as Checkout API
    participant P as Pricing service
    participant K as Kafka
    participant W as Fulfillment worker
    E->>E: no trusted context, start trace T, root span S1
    E->>A: traceparent 00-T-S1-01
    A->>A: server span S2 (parent S1)
    A->>P: client span S3, traceparent 00-T-S3-01
    P-->>A: 200 (server span S4, parent S3)
    A->>K: producer span S5, message header traceparent 00-T-S5-01
    A-->>E: 200
    K->>W: batch of 100 messages from many traces
    W->>W: new trace U for the batch, consumer span with links to S5 and 99 others
```

**Rules that keep traces whole:**

- **Every hop propagates.** HTTP and gRPC clients, message producers and consumers, thread pools,
  executors, async callbacks, and scheduled jobs. One un-instrumented proxy or a thread-pool hop that loses
  the context splits the trace into two unrelated fragments. Coverage, not storage, is where tracing
  projects stall: Uber's history of its tracing systems is mostly about client libraries across four
  languages and many RPC frameworks, which it solved with its own libraries, integration-tested for wire
  interoperability ([Uber, 2017](https://www.uber.com/blog/distributed-tracing/)). Make the same tests part
  of every service template's CI.
- **Instrument the common libraries, not the application.** Dapper reached near-universal coverage by
  instrumenting a small set of shared threading, control-flow and RPC libraries, which is its
  "application-level transparency" goal. OpenTelemetry's equivalent is instrumentation libraries and
  auto-instrumentation agents (bytecode agents on the JVM, monkey-patching in Python and Node.js, eBPF for
  network-level spans), with the API/SDK split so libraries can depend on a no-op API.
- **Fan-in uses links, not parents.** A consumer that processes a batch drawn from 100 traces cannot have
  100 parents. It starts its own span (or trace) and adds **span links** to the producer spans, which
  OpenTelemetry defines for exactly this case.
- **Treat inbound context from the internet as untrusted.** If the edge honors a client's `sampled=1`, an
  attacker can force 100% tracing of their requests (a cost attack) or inject oversized `tracestate`.
  Start a new trace at the edge for untrusted callers and keep the external context as a link or an
  attribute; honor it only for trusted partners and internal callers.
- **Baggage is not free.** Key-value baggage propagated to every downstream hop (tenant ID, experiment
  arm) is convenient, but it adds bytes to every request and leaks to third parties if you forget to strip it
  at egress.

### 7.2 Sampling: head, tail, and the load-balancing problem

| Strategy | Decision point | Keeps rare errors? | Cost | Main failure mode |
| --- | --- | --- | --- | --- |
| Head, fixed ratio | Root span, before work starts | Only at the base rate | Lowest: unsampled spans are never exported | Misses the one failing request |
| Head, adaptive (rate per service) | Root, ratio tuned to hit N traces/s | Better for low-traffic services | Low | Still blind to outcome |
| Tail | After the trace completes, in collectors | Yes, by policy | All spans go to the tail tier; stateful | Collector overload, split traces during scaling, late spans |
| Hybrid (decision) | Consistent pre-sampling of low-value traffic, then tail | Yes for everything not pre-dropped | Medium | Complexity; two places to configure |

**Head sampling.** The root decides; children follow the parent's `sampled` flag (OpenTelemetry's default
sampler is `ParentBased(root=AlwaysOn)`, per the [SDK spec](https://opentelemetry.io/docs/specs/otel/trace/sdk/)).
The decision must be **consistent**: if each service flipped its own coin you would store fragments. The
older `TraceIdRatioBased` sampler is now deprecated in favor of a composable `ProbabilitySampler`, because how
it hashed trace IDs was left as a TODO in the 1.0 specification and SDKs did not agree; OpenTelemetry's [consistent probability sampling](https://opentelemetry.io/docs/specs/otel/trace/tracestate-probability-sampling/)
(still in development) compares 56 random bits of the trace ID, or an explicit `rv` value, against a
threshold recorded in `tracestate` as `ot=th:...`, so every participant reaches the same decision and each
kept span carries its **adjusted count** (1/p) for re-weighting. Dapper used a uniform 1/1024 ratio in its
first production version and, at the time of the paper, was deploying **adaptive sampling** parameterized by a
target rate of sampled traces per unit time, recording the probability with each trace.

**Tail sampling.** Policies run after the trace is (probably) complete: keep all traces with an error status,
all over a latency threshold, all with an attribute such as `customer.tier = enterprise`, plus a
probabilistic or rate-limited baseline. The OpenTelemetry
[tail-sampling processor](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/main/processor/tailsamplingprocessor/README.md)
supports latency, status code, probabilistic, rate-limiting, string-attribute, composite and boolean
combinations; it holds `num_traces` (default 50,000) traces in memory for `decision_wait` (default 30 s).
OpenTelemetry's own [sampling guide](https://opentelemetry.io/docs/concepts/sampling/) warns that tail
samplers are stateful and can need dozens or hundreds of nodes at scale.

**Why every span of a trace must reach one collector.** A tail decision needs the whole trace: "has any span
an error?" is unanswerable if the error span went to collector 7 and the root went to collector 3. Each
would see a partial trace, decide independently, and you would store fragments or miss errors. So the
first tier routes by **hash of trace ID** to the second tier.

```mermaid
flowchart LR
    subgraph T1["Tier 1: agent collectors"]
        A1["Agent node 1"]
        A2["Agent node 2"]
        A3["Agent node 3"]
    end
    subgraph RING["Consistent hash ring on trace ID"]
        T2A["Tail sampler A"]
        T2B["Tail sampler B"]
        T2C["Tail sampler C"]
    end
    A1 -->|"trace 4bf9..."| T2B
    A2 -->|"trace 4bf9..."| T2B
    A3 -->|"trace 4bf9..."| T2B
    A1 -->|"trace 77ac..."| T2A
    A3 -->|"trace c01d..."| T2C
    T2A --> OUT["Kept traces to storage"]
    T2B --> OUT
    T2C --> OUT
```

Consequences you must design for (all from the
[load-balancing exporter docs](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/main/exporter/loadbalancingexporter/README.md)):

- **Scaling moves traces.** When tail samplers are added or removed, about R/N of routes move to a different
  backend, and for a short time spans of the same trace can go to different instances. Autoscale the tail
  tier slowly, with hysteresis, and prefer adding capacity before traffic peaks; see
  [consistent hashing](../building-blocks/partitioning.md) and the [consistent hashing lab](../labs/consistent-hashing.md).
- **Load is ignored.** Routing depends only on the hash, so one enormous trace (a batch job with 100,000
  spans) lands on one instance. Cap spans per trace and drop or summarize beyond the cap.
- **Late spans.** A span arriving after the decision is treated as a new trace unless you enable the tail
  sampler's **decision cache** of recent trace IDs (`sampled_cache_size`, off by default); size it well above
  `num_traces` so late spans of kept traces still land. When `num_traces` is reached, the processor evicts
  the oldest traces by default, which is another silent loss to alert on.
  Async consumers that run minutes later are better modeled as separate traces with links.
- **Overload behavior.** When the tier is saturated, fall back to cheaper behavior deliberately: lower the
  baseline ratio, then shorten the decision wait, then drop at tier 1 by consistent trace-ID hash. Never let
  queues grow until collectors OOM and drop everything at random.

**Decision: hybrid.** SDKs record everything that is head-sampled (nearly all traffic). Agents drop health
checks and **consistently** pre-sample the handful of highest-volume, lowest-value endpoints by trace-ID
hash (so all agents agree and kept traces stay whole). The tail tier keeps errors, slow traces, VIP tenants,
and a per-service rate-limited baseline so low-traffic services are always represented. RED metrics are
computed **before** any sampling (section 7.4), so sampling never distorts dashboards.

### 7.3 Storage and query: lookup by ID versus indexed search

| Design | Example | Trace by ID | Attribute search | Cost and operations |
| --- | --- | --- | --- | --- |
| Wide-column store keyed by trace ID + secondary index tables | Early Jaeger on Cassandra | Fast single-partition read | Only on indexed tags, via extra tables | Many writes per span; index tables grow; cluster to operate |
| Search engine (inverted index on tags) | Jaeger on Elasticsearch or OpenSearch | Fast | Flexible | Indexing cost per span, as with logs; hot-cluster operations |
| Object storage, ID lookup only | Early Tempo, a "trace id lookup store" that found traces through logs and exemplars ([Grafana, 2020](https://grafana.com/blog/announcing-grafana-tempo-a-massively-scalable-distributed-tracing-system/)) | Bloom filter per block, then read | None in storage: find IDs via logs or exemplars | Cheapest; requires good links from other signals |
| Columnar blocks on object storage | Tempo with Parquet, TraceQL | Bloom + index to row group | Column scans over time range, parallel | Cheap storage, query cost proportional to columns scanned |

**Decision: columnar blocks on object storage.** Traces are written once, read rarely, and almost always
within days; the dominant reads are "this exact trace" (from a log line or an exemplar) and "examples of
slow or failing requests for this service in this hour," both scoped by time. A columnar scan of a few
columns over one hour is affordable; a per-span inverted index paid on every span is not. Dapper made a
similar choice: one Bigtable row per trace, one column per span, accessed by trace ID through an API, with
analysis done by scanning ([Dapper](https://research.google/pubs/dapper-a-large-scale-distributed-systems-tracing-infrastructure/)).

**Assembly.** Spans of one trace arrive out of order from many hosts over seconds (or minutes for async
work). Kafka partitioned by trace ID lets a block builder see all spans of a trace together within its
window; spans that arrive after a block is cut land in a later block, and the trace-by-ID query merges rows
for the same trace ID across blocks. Compaction later combines them.

**Retention and tiering.** Recent traces (last ~30–60 minutes) come from the live store; older ones from
blocks. Retention is enforced by deleting whole blocks after 14 days. Traces lose value quickly; keep the
**metrics derived from them** for months instead.

**Dapper's pipeline numbers are a good sanity check.** Spans were written to local log files, pulled by
daemons, and written to regional Bigtable repositories; the median latency from application to repository
was under 15 seconds, but the 98th percentile was bimodal: under two minutes about 75% of the time and up to
many hours the rest. Collection pipelines lag; design the UI to say "this trace may be incomplete" rather than
pretending otherwise.

### 7.4 Span metrics, exemplars and linking signals

Traces are sampled; dashboards must not be. Compute **RED metrics from 100% of spans** in the agent tier,
before tail sampling. The OpenTelemetry
[span metrics connector](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/main/connector/spanmetricsconnector/README.md)
emits a calls counter and a duration histogram per `service.name`, `span.name`, `span.kind` and
`status.code`, plus any extra dimensions you configure. Two cautions from its documentation:

- **Cardinality.** Span names with IDs in them (`GET /users/8812`) explode the series count. Fix
  instrumentation to use route templates (`GET /users/{id}`), and set the connector's cardinality limit as
  a circuit breaker, which folds overflow into a single `otel.metric.overflow="true"` series. See
  [metrics and monitoring](metrics-monitoring.md) for why series count drives cost.
- **Single writer.** Each collector instance produces its own series (the connector adds
  `collector.instance.id`); aggregate across instances at query time.

**Service graph.** The same pipeline pairs client and server spans (by parent-child relationship across
services) to emit edges with request counts, error counts and latency: the dependency map that on-call
engineers use to see blast radius.

**Exemplars.** When the agent increments a duration histogram bucket, it can attach the current span's trace
ID as an **exemplar**. The latency panel then shows dots that link to real traces in that bucket and minute.
Exemplars are cheap: Prometheus stores them in a fixed-size in-memory circular buffer, and estimates roughly
100 bytes per exemplar with just a trace ID
([Prometheus feature flags](https://prometheus.io/docs/prometheus/latest/feature_flags/)). The subtle bug:
an exemplar pointing to a trace that **tail sampling then dropped** is a dead link. Fixes: bias exemplar
selection toward spans likely to be kept (errors and slow spans, which the tail policy always keeps), or let
the tail tier report kept trace IDs back so exemplars are chosen from those.

**Logs.** Put `trace_id` and `span_id` on every log line (as structured metadata, not as a label; see the
[logging platform](logging-platform.md)). The trace view then links to "logs for this span," which is a cheap,
tightly scoped log query.

### 7.5 Clock skew

A span's start and end timestamps are read from the clock of the host that produced it. Across hosts, NTP
keeps clocks within milliseconds in good conditions, and worse during incidents, while a same-datacenter
round trip is ~0.5 ms. So a server span can appear to start **before** its client span sent the request, or
to end after it received the response. See [time, clocks and ordering](../distributed/time-clocks.md).

Mitigations, in order of importance:

1. **Measure durations with a monotonic clock** within a process, and derive the end time as start plus
   duration. Durations are then correct even if wall clocks are off; only the offset between hosts is wrong.
2. **Use causality to bound the offset.** Dapper's analysis tools use the fact that a client sends before the
   server receives and the server responds before the client receives, which gives lower and upper bounds for
   the server-side timestamps. Jaeger's query service applies a similar bounded adjustment when assembling a
   trace, configurable in Jaeger v2 with `max_clock_skew_adjust` under the `jaeger_query` extension
   ([example config](https://github.com/jaegertracing/jaeger/blob/main/cmd/jaeger/config.yaml); zero disables it).
   Jaeger v1, with its `--query.max-clock-skew-adjustment` flag, reached
   [end of life](https://www.jaegertracing.io/download/) on 31 December 2025.
3. **Show, do not hide.** Mark adjusted spans in the UI with the delta applied, as Jaeger's UI does, so nobody
   debugs a "negative network latency" that is really a skewed clock.

The [logical clocks lab](../labs/logical-clocks.md) is a useful reminder that causality (happened-before),
not wall-clock time, is what a trace really records.

### 7.6 Overhead budget

Tracing only works if it is always on, and it is only always on if nobody can blame it for a regression.

**What Dapper measured** (2.2 GHz x86, 2010): root span creation and destruction 204 ns, non-root 176 ns;
annotating an unsampled span ~9 ns, a sampled one ~40 ns; the collection daemon never used more than 0.3% of
one core; and trace collection was under 0.01% of production network traffic. In a web search cluster, tracing
**every** request raised average latency by 16.3% and cut throughput by 1.48%; at 1/16 the latency impact was
2.12%, and at 1/1024 the effects were within experimental error. The dominant cost was not span creation but
writing spans out, which is why sampling exists at all
([Dapper](https://research.google/pubs/dapper-a-large-scale-distributed-systems-tracing-infrastructure/)).

**A modern budget** (illustrative assumptions, measure your own): a request touches ~4 spans per service;
with rich attributes, say ~2 µs of CPU per recorded span including export serialization, so ~8 µs per request
per service. Against a service that spends 5 ms of CPU per request, that is 0.16%. The budget breaks when
someone records a span per loop iteration, attaches request bodies as attributes, or exports synchronously.

**Guardrails in the SDK:**

- **Never block on export.** The batch span processor exports on a background thread with a bounded queue;
  the OpenTelemetry spec defaults are `maxQueueSize` 2048, `scheduledDelayMillis` 5000 and
  `maxExportBatchSize` 512, and when the queue is full **spans are dropped**
  ([SDK spec](https://opentelemetry.io/docs/specs/otel/trace/sdk/)). That is the right behavior; export the
  dropped-span count as a metric.
- **Attribute and event limits** per span (count and value length) so one bad call site cannot create
  megabyte spans.
- **Unsampled spans are nearly free.** Keep the "not sampled" path to a context check, which is what makes
  head sampling cheap.
- **Kill switch.** The sampling config service can set any service's ratio to zero in seconds, using the
  same safety model as [feature flags](feature-flags.md).

## 8. Scaling and evolution

| Stage | Scale | Architecture | What breaks first |
| --- | --- | --- | --- |
| v1 | 20 services | Jaeger or Zipkin with Elasticsearch, head sampling at 10–100%, SDKs export directly | Gaps in propagation (async, proxies); no RED metrics; index cost grows with traffic |
| v2 | 300 services | OpenTelemetry SDKs and agents, Kafka buffer, remote per-service sampling, span metrics, exemplars | Head sampling misses rare errors; ES index cost; users cannot find interesting traces |
| v3 | 3,000 services, millions of spans/s | Two-tier collectors with trace-ID load balancing and tail sampling, columnar blocks on object storage, per-region pipelines, consistent probability sampling with adjusted counts | Tail-tier memory and rebalancing, giant traces, instrumentation consistency across languages, cost attribution |

Keep pipelines regional: spans are produced, sampled and stored in the region where the request ran, and the
query frontend fans out to regions for a trace that crossed them. Shipping raw spans to a central region
costs more than storing them.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
| --- | --- | --- | --- |
| Context lost at a hop (thread pool, proxy, queue) | Trace split into fragments; root cause hidden | Ratio of orphan spans (parent never seen) per service | Library instrumentation, propagation tests in CI, orphan-span dashboard per team |
| Tail tier overloaded | Random drops, OOM, lost error traces | Queue length, memory, dropped spans per policy | Autoscale ahead of peaks, cap spans per trace, degrade ratio deliberately, pre-sample at tier 1 |
| Tail tier rescaled | Spans of one trace split across instances | Incomplete-trace rate after scaling events | Slow, hysteretic scaling; decision cache; group-by-trace before routing |
| Inconsistent sampling across SDKs | Half traces | Traces with missing children | Parent-based sampling everywhere; consistent probability sampling; one sampler spec |
| Clock skew | Child spans outside parent, negative gaps | Skew-adjustment counts | Monotonic durations, bounded adjustment, UI warnings |
| SDK export queue full | Spans dropped in the app | SDK dropped-span metric | Larger batch, faster exporter, local agent; never block |
| Giant traces (batch jobs) | One collector overwhelmed, UI unusable | Spans-per-trace histogram | Per-trace span cap, links instead of one huge trace, summary spans |
| High-cardinality span names | Span-metric series explosion | Series count per service | Route templates, cardinality limit with overflow series |
| Sensitive data in attributes (tokens, emails, SQL literals) | Privacy and security incident | Attribute scanners | Redaction processor allowlist in the tail tier, SQL sanitization in instrumentation |
| Untrusted inbound `traceparent` with sampled flag | Forced tracing, cost attack | Sampled ratio per client | Restart traces at the edge for untrusted callers |
| Object storage slow | Block flush lag; recent traces only in live store | Kafka lag, flush latency | Kafka absorbs; live store retention covers the gap |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | When to switch |
| --- | --- | --- | --- |
| Sampling | Hybrid: consistent pre-sampling + tail | Head-only adaptive | Small or cost-constrained installs; uniform traffic where errors are common enough to catch at the base rate |
| RED metrics | From 100% of spans in the agent | From stored traces | Never at scale; sampling distorts the numbers |
| Storage | Columnar blocks on object storage | Search engine with per-tag index | Heavy, frequent ad hoc tag search on modest volume |
| Pipeline durability | Kafka between tail tier and storage | Direct write to storage | Small installs; accept loss during storage incidents |
| Instrumentation | OpenTelemetry API, SDK, auto-instrumentation | Vendor agents | When a vendor feature you need is not in OTel yet; OTel keeps the backend swappable |
| Async boundaries | New trace with links for batch consumers | One giant trace | Single-message consumers can stay in the parent trace |
| Mesh-only tracing | Not sufficient alone | Sidecar proxies emit spans without app changes | Useful for coverage, but proxies cannot propagate context through application code; apps must still forward headers |

!!! tip "Principal's lens"
    - **Coverage is the product.** A tracing backend with 60% propagation coverage produces confident,
      wrong pictures. Track orphan-span rates per team and make propagation part of the service template and
      CI, not a wiki page.
    - **Separate the counting from the examples.** Metrics (from 100% of spans) answer "how many and how
      slow"; sampled traces answer "show me one." Mixing them, by computing rates from sampled traces without
      adjusted counts, produces dashboards that lie.
    - **The tail tier is a stateful distributed system.** It needs capacity planning, rebalancing
      strategy, overload policy and its own SLOs. Teams that treat it as "just a collector config" discover
      this during their biggest incident.
    - **Spend where the questions are.** Most investigations start from an alert or a log line, which already
      has a time window and a trace ID. Invest in exemplars and trace IDs in logs before investing in
      arbitrary search over every attribute.
    - **Tracing data is production data.** Attributes leak tokens, emails and SQL literals. Apply the same
      redaction, access control and retention discipline as logs.

## 11. Interview follow-ups

??? question "Why can't tail sampling just run on any collector behind a round-robin load balancer?"
    Because the decision depends on the whole trace (any error, total latency), and round-robin scatters a
    trace's spans across instances. Each instance would see fragments and decide independently, producing
    partial traces or missing errors. Route by trace-ID hash so one instance owns each trace, and accept the
    consequences: rebalancing on scaling, hot instances for giant traces, and a stateful tier.

??? question "Head sampling at 1% misses the rare error you need. What do you do without paying for tail sampling everywhere?"
    Several cheaper options: adaptive head sampling per service and endpoint so low-traffic paths are traced at
    high rates; RED metrics from 100% of spans so error rates are exact even when traces are not; and logs with
    trace IDs for every error. If you still need the error traces themselves, run tail sampling but only for
    the services that matter, after consistently pre-sampling high-volume, low-value traffic.

??? question "Your RED dashboard and your trace search disagree on the error rate. Why?"
    The dashboard is probably computed from 100% of spans while the search counts stored traces, which tail
    sampling biases toward errors (it keeps every error but only 1% of successes). Stored-trace counts must be
    re-weighted by adjusted count, or, better, rates should come only from metrics.

??? question "A child span starts 3 ms before its parent. Bug or clock skew?"
    Almost certainly skew between the two hosts' wall clocks; same-datacenter round trips are well under a
    millisecond, so even small NTP offsets show up. Within a host, durations come from a monotonic clock and
    are correct. Bound the offset with causality (the client sends before the server receives), show the
    adjustment in the UI, and alert on hosts with large skew because it also breaks logs and leases.

??? question "How do you trace through Kafka when a consumer processes batches?"
    Propagate `traceparent` in message headers. For one-message-at-a-time consumers, the consumer span can be
    a child of the producer span. For batches drawn from many traces, start a new span (often a new trace) for
    the batch and add span links to each message's producer span. This keeps traces bounded and still lets you
    navigate from a request to the batch that processed it.

??? question "How much overhead does tracing add, and how do you prove it is acceptable?"
    Dapper measured ~200 ns per span and, in web search, a 16% latency hit when tracing every request versus
    noise at 1/1024; the cost came mostly from writing spans out. Today, measure with A/B: run a canary with
    tracing disabled and compare CPU and latency. Keep the unsampled path to a flag check, export
    asynchronously with a bounded queue that drops, cap attributes, and publish the dropped-span metric.

??? question "Why store traces in object storage instead of Elasticsearch?"
    Most traces are never read, and reads are dominated by lookups by ID and time-scoped searches. A columnar
    layout in object storage with per-block bloom filters makes ID lookups cheap and scans of a few columns
    affordable, without paying index CPU and replicated SSD for every span. Elasticsearch wins when you need
    fast, frequent arbitrary tag search on modest volume.

??? question "What happens to production if the tracing pipeline is completely down?"
    Nothing, if designed correctly: SDK queues fill and drop spans, exporters back off, and requests continue.
    You lose traces for the outage window. RED metrics should come from a path that survives (agent-computed
    span metrics or SDK metrics sent to the metrics system), so alerting keeps working.

## References

- B. H. Sigelman et al., [Dapper, a Large-Scale Distributed Systems Tracing Infrastructure](https://research.google/pubs/dapper-a-large-scale-distributed-systems-tracing-infrastructure/), Google Technical Report, 2010.
- W3C, [Trace Context](https://www.w3.org/TR/trace-context/) (Recommendation) and [Trace Context Level 2](https://www.w3.org/TR/trace-context-2/) (Candidate Recommendation Draft).
- OpenTelemetry — [Traces concepts](https://opentelemetry.io/docs/concepts/signals/traces/), [Sampling](https://opentelemetry.io/docs/concepts/sampling/), [Trace SDK specification](https://opentelemetry.io/docs/specs/otel/trace/sdk/), [TraceState probability sampling](https://opentelemetry.io/docs/specs/otel/trace/tracestate-probability-sampling/), [Gateway deployment](https://opentelemetry.io/docs/collector/deploy/gateway/).
- OpenTelemetry Collector contrib — [Tail sampling processor](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/main/processor/tailsamplingprocessor/README.md), [Load-balancing exporter](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/main/exporter/loadbalancingexporter/README.md), [Span metrics connector](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/main/connector/spanmetricsconnector/README.md).
- Grafana Tempo — [Architecture](https://grafana.com/docs/tempo/latest/introduction/architecture/) and [Block format](https://grafana.com/docs/tempo/latest/reference-tempo-architecture/block-format/).
- Jaeger — [Architecture](https://www.jaegertracing.io/docs/latest/architecture/) and [Deployment](https://www.jaegertracing.io/docs/latest/deployment/).
- Yuri Shkuro, Uber Engineering — [Evolving Distributed Tracing at Uber Engineering](https://www.uber.com/blog/distributed-tracing/) (2017).
- Joe Elliott, Grafana Labs — [Announcing Grafana Tempo](https://grafana.com/blog/announcing-grafana-tempo-a-massively-scalable-distributed-tracing-system/) (2020).
- Prometheus — [Feature flags: exemplar storage](https://prometheus.io/docs/prometheus/latest/feature_flags/).

**Related pages on this site:** [Observability](../operations/observability.md) ·
[Metrics and monitoring](metrics-monitoring.md) · [Logging platform](logging-platform.md) ·
[Time, clocks and ordering](../distributed/time-clocks.md) · [Partitioning and consistent hashing](../building-blocks/partitioning.md) ·
[Queues, pub/sub and logs](../building-blocks/messaging.md) · [API gateway, discovery and mesh](../building-blocks/gateway-discovery.md) ·
[Dremel (columnar storage)](../papers/dremel.md) · [Logical clocks lab](../labs/logical-clocks.md) · [Consistent hashing lab](../labs/consistent-hashing.md)
