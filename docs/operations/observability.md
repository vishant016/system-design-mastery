# Observability

!!! abstract "In one minute"
    Observability is your ability to answer new questions about a running system from the outside,
    without shipping new code. You get it from four signals: **metrics** (cheap, aggregated numbers
    that tell you *that* something is wrong), **traces** (one request's path across services, which
    tell you *where*), **logs** (discrete events with detail, which tell you *why*), and
    **profiles** (where CPU and memory go inside a process). The central trade-off is detail versus
    cost: every label, log line and span you keep costs storage and query time, so a good design
    samples and aggregates deliberately. Page humans on user-visible symptoms (SLO burn), and use
    everything else for diagnosis.

## Why it matters

Monitoring answers questions you predicted ("is CPU above 80%?"). Observability answers the ones
you didn't ("why are only Android users in Brazil on app version 7.2 seeing slow checkouts since
14:05?"). In a monolith you could attach a debugger or read one log file. In a system of 300
services, a single user request may touch 40 processes on 40 machines, and the slow one is never
the one you are looking at.

The business case is simple arithmetic on incident time. If you have 20 significant incidents a
year and better telemetry cuts the median time to diagnose from 60 minutes to 15, you recover
15 hours of user-visible impact per year. For a service doing $10M/day in revenue, an hour of a
5% error rate is roughly $10M × 0.05 / 24 ≈ $21K, so the 15 hours are worth about $300K before
counting engineer time and customer trust. Observability is usually one of the larger line items in
an infrastructure budget (shares of 5–15% are often quoted, but measure your own), so it must earn its keep
by the same math.

## Core ideas

### The four signals and when each fits

| Signal | What it is | Answers | Cost shape | Weakness |
|---|---|---|---|---|
| Metrics | Numeric time series, pre-aggregated (counts, gauges, histograms) with labels | "Is it broken? How much? Since when?" | Fixed per series, independent of traffic | Loses individual request detail; cardinality limits |
| Logs | Timestamped event records, ideally structured | "What exactly happened in this process?" | Linear in traffic × verbosity | Expensive at volume; hard to correlate across services without IDs |
| Traces | Tree of timed spans for one request across services | "Where did the time go? Which dependency failed?" | Linear in traffic × fan-out, so you sample | Sampled; needs propagation everywhere to be useful |
| Profiles | Sampled stack traces of CPU, memory, locks | "Which function is burning CPU or allocating?" | Roughly constant per process | Process-local; no request context unless linked |

A practical rule: **alert on metrics, navigate with traces, explain with logs, optimize with
profiles.** The signals become powerful when they are linked: a metric spike carries an exemplar
trace ID, the trace's spans carry the same ID as the log lines, and the profile can be filtered to
the time window and the service the trace pointed at.

### Golden signals, RED and USE

Three overlapping checklists tell you what to measure.

- **The four golden signals** (Google SRE book): **latency**, **traffic**, **errors**,
  **saturation**. Apply them to every user-facing service. Measure latency separately for
  successful and failed requests, because a fast 500 drags your average down and hides the problem.
- **RED** (Tom Wilkie's formulation for request-driven services): **Rate**, **Errors**,
  **Duration**. It is the golden signals minus saturation, which makes it easy to standardize: every
  RPC handler gets the same three metrics from a shared library.
- **USE** (Brendan Gregg's method for resources): for every resource (CPU, memory, disk, NIC,
  connection pool, thread pool, queue), check **Utilization**, **Saturation** (queued work), and
  **Errors**. USE finds bottlenecks; RED tells you whether users care.

| Method | Applies to | Example metrics | Typical use |
|---|---|---|---|
| Golden signals | Services | p99 latency, RPS, 5xx ratio, queue depth | SLOs and service dashboards |
| RED | Request handlers | `requests_total`, `errors_total`, `duration_seconds` histogram | Uniform per-endpoint instrumentation |
| USE | Resources | CPU %, run-queue length, pool wait time, disk await | Finding the saturated component |

Saturation is the signal most teams get wrong. CPU at 60% says little; **work waiting** says a lot:
connection-pool wait time, thread-pool queue length, Kafka consumer lag, the run queue. Queueing
theory (see [Concurrency & Queueing Theory](../foundations/concurrency-queueing.md)) tells you why:
latency climbs non-linearly as utilization approaches 100%, so the queue is the early warning.

### Metric types

| Type | Semantics | Example | Aggregate across instances? |
|---|---|---|---|
| Counter | Monotonically increasing; resets on restart | `http_requests_total` | Yes: sum of rates |
| Gauge | Value that goes up and down | `queue_depth`, `memory_bytes` | Yes, with care (sum, max, avg depending on meaning) |
| Histogram | Counts of observations in fixed buckets, plus sum and count | `request_duration_seconds_bucket{le="0.25"}` | Yes: sum bucket counts, then compute quantiles |
| Summary | Quantiles computed in the client over a sliding window | `rpc_duration{quantile="0.99"}` | **No**: quantiles do not aggregate |

You always query **rates of counters**, never raw counter values, because counters reset on
restart and the backend handles resets when it computes the rate.

#### Why you can't average percentiles

Suppose two instances serve one endpoint over a minute:

- Instance A: 9,900 requests, all between 10 and 30 ms. Its p99 is about 25 ms.
- Instance B: 100 requests, half of them stuck at about 2,000 ms because of a bad disk. Its p99 is
  about 2,000 ms.

The average of the two p99s is (25 + 2,000) / 2 ≈ 1,010 ms. The true fleet p99 is the latency of
the 100th-slowest of 10,000 requests. The 50 slow requests from B are the slowest 50; the next
50 come from A at roughly 25–30 ms. So the real p99 is about 30 ms. Averaging overstated it by 30×.
Flip the traffic weights and averaging understates it just as badly.

The fix is to store **distributions that merge**: histogram buckets (sum the per-bucket counts
across instances, then estimate the quantile), or mergeable sketches such as HDR Histogram, DDSketch
or t-digest. Prometheus-style `histogram_quantile` interpolates linearly within a bucket, so your
bucket boundaries bound the error. Put boundaries near your SLO threshold: if the SLO is "99% under
300 ms", have buckets at 250 and 300 ms (or 300 and 350), so "fraction under 300 ms" is exact
rather than interpolated. Newer native/exponential histograms (Prometheus native histograms,
OpenTelemetry exponential histograms) pick boundaries automatically with bounded relative error.
Prometheus has treated them as stable since
[version 3.8](https://prometheus.io/docs/specs/native_histograms/), but you still have to enable
scraping them.

### Cardinality: the silent budget killer

A metric's cost is driven by its number of **time series**: one per unique combination of label
values. Cardinality multiplies:

$$
\text{series} = \prod_{\text{labels}} |\text{values}| \times (\text{buckets} + 2 \text{ for histograms})
$$

Take one latency histogram with 12 buckets (14 series per label combination counting `_sum` and
`_count`), labeled by 40 endpoints, 4 methods actually in use, 8 status codes, and 300 pods:
40 × 4 × 8 × 300 × 14 ≈ **5.4 million series** for a single metric. In practice not every
combination occurs, but the order of magnitude is right. Add a `customer_id` label with 100,000
values and you have built a database nobody can afford.

Rules that keep cardinality sane:

- **Never** use unbounded values as labels: user IDs, request IDs, raw URLs (`/users/12345`), email
  addresses, error message strings. Normalize routes to templates (`/users/{id}`).
- Drop the `pod` label at aggregation time for fleet-level dashboards; keep it only on a few
  metrics with short retention.
- Put high-cardinality context into **traces and logs** (which are sampled and indexed differently)
  and connect them to metrics with exemplars.
- Give each team a series budget and alert when a deploy increases series count by more than, say,
  20%. Cardinality explosions usually ship in an innocent-looking PR.

### Structured logging, levels and sampling

Log as **structured events** (JSON or a similar key-value format), not prose. A query like "all
`payment_declined` events for merchant 42 with `latency_ms > 1000` in region `eu-west`" is trivial
on structured logs and nearly impossible on free text.

```json
{
  "ts": "2026-03-14T14:05:12.481Z",
  "level": "WARN",
  "service": "checkout",
  "version": "2026.03.14-3",
  "trace_id": "4bf92f3577b34da6a3ce929d0e0e4736",
  "span_id": "00f067aa0ba902b7",
  "event": "payment_declined",
  "merchant_id": 42,
  "provider": "acquirer-b",
  "latency_ms": 1240,
  "retry": 2
}
```

Every line carries `trace_id`, `service` and `version`. Those three fields alone turn logs from a
haystack into an index.

**Log levels** are a contract:

| Level | Meaning | Production policy |
|---|---|---|
| ERROR | A request failed or data may be wrong; someone may need to act | Always on; should be rare enough to read |
| WARN | Degraded but handled (retry succeeded, fallback used) | Always on; rate-limit repetitive warnings |
| INFO | Significant business or lifecycle events (start, deploy, config loaded) | On, but not per-request on hot paths |
| DEBUG | Developer detail | Off by default; enable dynamically per service or per request |

**Volume math.** A service at 50,000 RPS writing 5 log lines of 500 bytes per request produces
50,000 × 5 × 500 B = 125 MB/s, or about 125 MB/s × 10⁵ s ≈ **12.5 TB/day**. At an illustrative
$0.50/GB to ingest and index, that is roughly $6,000/day, over $2M/year, for one service. Options,
in order of preference:

1. **Don't log success at INFO per request.** Metrics already count successes.
2. **Sample routine logs** (keep 1%) but **keep 100% of errors**, and keep everything for requests
   whose trace was sampled, so logs and traces line up.
3. **Tier storage:** hot index for 7 days, cheap object storage for 90 days, delete after that
   unless compliance requires retention.
4. **Derive metrics from logs at ingest** (count of `payment_declined` by provider) and drop the raw
   lines.

Never log secrets, tokens, full card numbers or raw personal data. Redact at the logging library,
not by convention; see [Security Architecture](security.md#audit-logging-and-privacy).

### Distributed tracing

A **trace** is a tree of **spans**. Each span records an operation (an RPC, a DB query, a cache
lookup) with a start time, duration, status, attributes, and a parent span ID. Google's Dapper paper
(2010) established the model that Zipkin, Jaeger and OpenTelemetry follow.

**Context propagation** is the hard part: every hop must pass the trace ID and current span ID to
the next. Over HTTP this is the W3C Trace Context header:

```http
traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
tracestate: vendorname=opaque-value
```

The four fields are version (`00`), a 16-byte trace ID (32 hex characters), the 8-byte parent span
ID (16 hex characters), and trace flags (`01` means "sampled"). `tracestate` carries
vendor-specific data. Propagation has to survive every boundary: HTTP clients, gRPC metadata,
message headers in Kafka or SQS, thread pools, async callbacks, and batch jobs. One un-instrumented
hop breaks the tree into two disconnected traces.

```mermaid
sequenceDiagram
    participant C as Client
    participant G as API gateway
    participant O as Order service
    participant K as Kafka
    participant P as Payment worker
    C->>G: POST /orders (no trace header)
    Note over G: start trace T1, span S1
    G->>O: traceparent 00-T1-S1-01
    Note over O: child span S2 of S1
    O->>K: produce message with traceparent 00-T1-S2-01
    O-->>G: 202 Accepted
    G-->>C: 202 Accepted
    K->>P: consume, read traceparent from headers
    Note over P: span S3 linked to S2
```

For asynchronous work, a consumer span can be a child of the producer span or connected by a
**span link**. Links are the better choice when one consumer batch processes messages from many
traces.

### OpenTelemetry architecture

OpenTelemetry (OTel) is the vendor-neutral standard for generating and shipping telemetry. It
formed in 2019 from the merger of OpenTracing and OpenCensus. Its value is decoupling: you instrument
once, and switching backends becomes a collector configuration change rather than a code change.

```mermaid
flowchart LR
    subgraph APP["Service process"]
        API["OTel API<br/>(used by app code and libraries)"]
        SDK["OTel SDK<br/>sampler, processors, batching"]
        API --> SDK
    end
    subgraph HOST["Same host or pod"]
        AGENT["Collector (agent)<br/>receive, enrich with k8s metadata"]
    end
    subgraph GW["Gateway tier"]
        GWC["Collector (gateway)<br/>tail sampling, redaction, routing"]
    end
    SDK -->|"OTLP"| AGENT
    AGENT -->|"OTLP, load balanced by trace ID"| GWC
    GWC -->|"metrics"| M["Metrics store<br/>(Prometheus-compatible)"]
    GWC -->|"traces"| T["Trace store<br/>(Jaeger, Tempo, vendor)"]
    GWC -->|"logs"| L["Log store<br/>(Loki, Elasticsearch, vendor)"]
    M --> UI["Dashboards and alerting"]
    T --> UI
    L --> UI
```

- **API**: what instrumentation calls. Libraries depend only on the API, which is a no-op without an
  SDK, so library authors can instrument without forcing a backend on users.
- **SDK**: implements sampling, span processors, batching, and exporters. Configured by the
  application owner.
- **OTLP**: the wire protocol (gRPC or HTTP/protobuf) between SDKs, collectors and backends.
- **Collector**: a pipeline of **receivers → processors → exporters**. Run it as an **agent** next
  to each workload (cheap hop, host metadata enrichment, buffering) and as a **gateway** tier
  (central policy: tail sampling, PII redaction, routing, rate limiting, credentials for vendors).

**Maturity as of the end of 2026.** Traces, metrics and logs are stable in OTLP
([status page](https://opentelemetry.io/docs/specs/status/)), so standardizing on them is safe; check your
language's SDK for gaps. **Profiles** entered
[public alpha in 2026](https://opentelemetry.io/blog/2026/profiles-alpha/), so keep a dedicated profiler
in production for now. The API for recording **span events** is
[being deprecated](https://opentelemetry.io/blog/2026/deprecating-span-events/): in new code, record
point-in-time events through the Logs API, where they still carry the trace and span IDs.

### Head versus tail sampling

| | Head sampling | Tail sampling |
|---|---|---|
| Decision point | At the root span, before anything is known | After the trace completes (in the collector) |
| How | Hash of trace ID against a ratio; decision propagated in the `sampled` flag | Buffer all spans of a trace for a decision window (often 10–60 s), then apply policies |
| Keeps errors and slow traces? | Only at the base rate | Yes: "keep 100% of errors, 100% over 1 s, 1% of the rest" |
| Cost | Cheapest: unsampled spans are never created or sent | All spans are sent to the collector; memory for buffering; trace-ID-aware routing |
| Failure mode | You miss the rare request you needed | Collector overload drops data; late spans miss the decision |

The common production design combines both: a modest head-sampling rate (or 100% for low-traffic
services) to control egress from applications, plus tail sampling at the gateway to keep the
interesting traces. Tail sampling requires every span of a trace to reach the **same** collector
instance, which is why the agent tier load-balances by trace ID.

Sampling math: a service at 20,000 RPS with 30 spans per trace at about 500 bytes per span generates
20,000 × 30 × 500 B = 300 MB/s. Keeping 1% of normal traces plus all errors and slow traces (say
another 0.5% of traffic) stores about 1.5% of that, roughly 4.5 MB/s, or 450 GB/day: manageable.
Keeping everything would be 30 TB/day.

### Exemplars: from a spike to a trace

An **exemplar** is a sample trace ID attached to a metric observation, such as a histogram bucket
increment. When the p99 panel spikes, you click a dot on the latency chart and land on an actual
slow trace from that bucket in that minute. Exemplars are the cheapest high-leverage link between
signals: one trace ID per bucket per scrape, not one per request. They are supported in the
OpenMetrics format, Prometheus, and OpenTelemetry metrics.

### Continuous profiling

Profilers sample stack traces at a fixed frequency (for example 100 Hz per CPU) and aggregate them
into flame graphs, where width shows how much of the sampled time a function and its callees
account for. **Continuous** profiling runs this always-on across the fleet at low overhead (a small
fraction of a percent to around 1–2% of CPU depending on frequency and language runtime), so when a
regression appears you already have before-and-after profiles. Google described fleet-wide
continuous profiling in its 2010 Google-Wide Profiling paper; today eBPF-based agents (Parca,
Grafana Pyroscope) and cloud profilers bring it to everyone. Profiles answer questions no other
signal can: "this release spends 18% more CPU in JSON encoding" or "allocation rate doubled in the
cache client, so GC pauses grew."

### SLO-based alerting versus cause-based alerting

A **cause-based alert** fires on something that might hurt users: CPU above 90%, a pod restarting,
disk 80% full, a replica lagging. A **symptom-based (SLO) alert** fires when users are being hurt
fast enough to threaten the objective. Page on symptoms; route causes to tickets or dashboards.

Why: cause-based pages are both noisy (CPU at 95% on a batch node is fine) and incomplete (a bad
config can fail every request at 10% CPU). Pages that are not actionable train on-call engineers to
ignore pages, which is how real incidents get missed.

**Burn-rate alerting** (from the Google SRE workbook) makes SLO alerts precise. The **burn rate**
is how fast you are consuming error budget relative to the rate that would exactly exhaust it at
the end of the SLO window:

$$
\text{burn rate} = \frac{\text{observed error ratio}}{1 - \text{SLO}}
$$

With a 99.9% SLO over 30 days (720 hours), the budget is a 0.1% error ratio. An observed error ratio
of 1.44% is a burn rate of 14.4. At that rate, one hour consumes 14.4 / 720 = **2% of the month's
budget**, and the whole budget is gone in about 50 hours.

| Severity | Long window | Short window | Burn rate | Budget consumed when it fires | Action |
|---|---|---|---|---|---|
| Fast burn | 1 h | 5 min | 14.4 | 2% | Page |
| Medium burn | 6 h | 30 min | 6 | 5% | Page |
| Slow burn | 3 days | 6 h | 1 | 10% | Ticket |

Both windows must exceed the threshold. The long window gives significance (a blip does not page);
the short window makes the alert stop firing soon after the problem is fixed. You can play with SLO
and error-budget arithmetic in the [Availability Calculator lab](../labs/availability.md).

Keep a small set of cause-based **pages** only for things that will cause an SLO breach with no
symptom warning: a certificate past its renewal time with less than a third of its lifetime left (a fixed
"7 days" fails for 6-day certificates), disk-full projected within 4 hours on a database
primary, a backup that hasn't succeeded in 26 hours.

### Dashboard design

A good dashboard answers, in order and in under a minute: **Is it broken? Where? Since when? What
changed?**

1. **Top row: SLIs against SLOs** for the service, with remaining error budget. Green/red at a
   glance.
2. **Second row: RED per endpoint**, with a deploy and config-change annotation overlay. Most
   incidents start at a vertical line on this chart.
3. **Third row: dependencies**: latency and error rate of each downstream call, as seen by the
   client (not the dependency's own dashboard, which shows what it thinks it served).
4. **Fourth row: saturation (USE)**: CPU throttling, memory, GC pauses, pool wait, queue depth.
5. **Breakdowns** by zone, region, version and client type, so "only zone B" or "only the canary"
   jumps out.

Anti-patterns: 80 panels of CPU graphs for each pod, averages without percentiles, y-axes that
auto-scale to make noise look like a cliff, and dashboards that nobody but the author can read.
Treat dashboards as code (versioned, reviewed), and standardize the layout across services so an
on-call engineer from another team can read yours during an incident.

## How it works under the hood

### Metric pipelines: pull versus push

Prometheus **pulls** (scrapes `/metrics` every 15–60 s), which gives you free liveness detection
(a failed scrape is itself a signal) and keeps clients simple. **Push** (OTLP, StatsD) suits
short-lived jobs, serverless functions, and clients behind NAT. The line has blurred: Prometheus can
also [receive OTLP directly](https://prometheus.io/docs/guides/opentelemetry/) when you enable it. At scale, both end in a
**time-series database** that stores each series as compressed (timestamp, value) pairs. Facebook's
Gorilla paper popularized delta-of-delta timestamps and XOR-encoded floats, which compress a typical
sample from 16 bytes to around 1–2 bytes. Planet-scale systems such as Google's Monarch shard
series by target, keep recent data in memory in each region, and push aggregation toward the leaves
so that a global query fans out and merges partial results. The [Metrics & Monitoring case
study](../case-studies/metrics-monitoring.md) designs such a system end to end.

### Trace storage

Spans arrive out of order, from many services, over seconds. The backend groups them by trace ID,
stores them (often columnar files on object storage keyed by trace ID, as in Grafana Tempo, or a
wide-column store as in early Jaeger deployments on Cassandra), and indexes a few attributes for
search. Query patterns are "fetch trace by ID" (cheap) and "find traces where service=X and
duration>2 s" (needs an index or a scan). Retention is usually days to a few weeks, because the
value of an individual trace decays fast.

### Log pipelines

Agents tail files or receive events, parse, redact, and ship to a buffer (often Kafka) to absorb
spikes, then to an indexer. Full-text indexing (Elasticsearch/OpenSearch) is powerful but costs
roughly as much to index as the raw data size; label-only indexing (Loki style) indexes a few
labels and brute-force scans compressed chunks, trading query speed for 5–10× lower cost. Pick
based on how often you search versus how much you ingest.

## Trade-offs

| Decision | Option A | Option B | Choose A when | Choose B when |
|---|---|---|---|---|
| Latency metrics | Histogram | Summary | You aggregate across instances (almost always) | Single instance, exact quantile needed, no aggregation |
| Trace sampling | Head | Tail | Cost is the constraint, traffic is uniform | You must catch rare errors and slow outliers |
| Log indexing | Full-text index | Label index + scan | Frequent ad hoc search, smaller volume | Huge volume, searches are rare and scoped |
| Telemetry SDK | OpenTelemetry | Vendor agent | You want portability and one standard | You need a vendor feature OTel lacks today |
| Collection | Pull (scrape) | Push (OTLP) | Long-lived services, simple clients | Short-lived jobs, serverless, NAT'd clients |
| Alerting | SLO burn rate | Static thresholds on causes | User-facing paging | Leading indicators with no symptom (cert expiry, disk full) |

## Numbers to remember

- Burn rate 14.4 over 1 hour consumes 2% of a 30-day budget; 6 over 6 hours consumes 5%.
- A histogram with 12 buckets costs about 14 series per label combination.
- 50K RPS × 5 log lines × 500 B ≈ 125 MB/s ≈ 12.5 TB/day.
- Head-sampling rates of 0.1–10% are typical for high-traffic services; the Dapper paper described
  sampling as low as 1 in 1,024 requests.
- Scrape intervals: 15–60 s. Alert evaluation: every 30–60 s.
- Continuous profiling overhead: typically well under 1–2% of CPU.
- Trace retention: days to a few weeks. Metric retention: 13 months at reduced resolution to
  compare year over year.

## Failure modes and gotchas

- **Observability shares fate with the system.** If your metrics pipeline runs in the same cluster
  and region as production, the outage that takes down production blinds you at the same time.
  Run at least a minimal out-of-band monitor (external probes, a separate region) that can page when
  everything else is dark.
- **Telemetry overload during incidents.** Error storms produce 100× normal logs exactly when you
  need the pipeline most. Rate-limit per-source, drop DEBUG first, and size buffers for incident
  volume, not steady state.
- **Clock skew** makes child spans appear to start before their parents. Use durations measured on
  one host and treat cross-host ordering with suspicion (see [Time, Clocks &
  Ordering](../distributed/time-clocks.md)).
- **Survivorship bias in latency.** Requests that time out at the client never reach the server's
  histogram. Measure latency at the client or load balancer too.
- **Averaging percentiles** across instances, regions or time windows. Merge distributions instead.
- **Broken context propagation** through a thread pool or message queue silently splits traces.
  Add a test that asserts a trace spans the full path.
- **Alert fatigue.** More than a couple of pages per shift and the team starts ignoring them. Prune
  any alert that did not lead to action in the last month.
- **Cost surprise.** A single label added in a deploy can double the metrics bill. Monitor series
  count and log ingest per service as first-class metrics.

## A walkthrough: debugging a latency regression

At 14:10 the `checkout` service fires a fast-burn page: p99 latency SLO (99% of requests under
400 ms) is burning at 16×. Here is how the signals chain together.

```mermaid
flowchart TB
    A["SLO burn alert fires<br/>checkout p99 latency"] --> B["Service dashboard<br/>which endpoint, zone, version?"]
    B --> C["Deploy annotation at 14:02<br/>only pods on v2026.03.14-3 are slow"]
    C --> D["Mitigate first<br/>roll back or halt rollout"]
    C --> E["Exemplar on p99 bucket<br/>open a slow trace"]
    E --> F["Trace shows 40 sequential<br/>inventory DB spans"]
    F --> G["Logs for that trace ID<br/>new code path for bundles"]
    F --> H["Profile diff old vs new<br/>CPU in ORM lazy loading"]
    G --> I["Root cause: N+1 queries<br/>on bundle items"]
    H --> I
    I --> J["Fix, add a test and a<br/>query-count SLI, postmortem"]
```

1. **Scope.** The dashboard's breakdown shows the regression only on `POST /checkout`, in all zones,
   only on pods running the new version. The deploy annotation at 14:02 lines up.
2. **Mitigate before you diagnose.** The rollout is at 25%; halt it and roll back. The burn rate
   drops within minutes. Users are now safe, and the rest of the investigation can be calm.
3. **Pick a representative trace.** Click an exemplar on the 1–2.5 s bucket. The trace shows 40
   sequential `SELECT` spans to the inventory database, each about 15 ms, where the old version
   made one batched query.
4. **Explain.** Filter logs by that trace ID: the new version handles product bundles, and the
   per-item lookup runs in a loop. The continuous profile diff between versions shows time moving
   into the ORM's lazy-loading path, confirming it.
5. **Prevent recurrence.** Fix the query, add a load test with large bundles, add a
   "queries per request" histogram, and make the canary analysis compare p99 latency (not only error
   rate), which would have caught this at 1% of traffic.

The order matters: **mitigate, then diagnose.** The signals above make both fast, but the first
action is always to stop the user impact.

## Cost control

Telemetry cost grows with traffic, services, and enthusiasm. Levers, roughly from highest to lowest
impact:

| Lever | Typical saving | Trade-off |
|---|---|---|
| Stop per-request INFO logs on hot paths | Often 50–90% of log volume | Lose detail you rarely used; traces cover it |
| Tail sampling traces (keep errors/slow + 1%) | 90–99% of trace volume | Need gateway collectors and trace-ID routing |
| Drop or aggregate high-cardinality labels at the collector | 30–80% of series | Lose per-pod or per-route breakdowns on some metrics |
| Retention tiers (hot 7 days, cold 90 days) | Large storage savings | Slower queries on old data |
| Logs-to-metrics at ingest | Most of a noisy log stream | Can't go back to the raw event |
| Per-team budgets and showback | Behavioral, often large | Requires attribution by service label |

The principle: **spend on telemetry in proportion to the decisions it supports.** A metric nobody
has queried in 90 days and that drives no alert is a candidate for deletion.

## In the real world

- **Google Dapper** introduced low-overhead, always-on distributed tracing with sampling and
  context propagation through shared RPC libraries:
  [Dapper paper](https://research.google/pubs/dapper-a-large-scale-distributed-systems-tracing-infrastructure/).
- **Google Monarch** is Google's planet-scale, in-memory time-series database for monitoring,
  designed with regional autonomy so monitoring survives regional failures:
  [Monarch paper (VLDB 2020)](https://research.google/pubs/monarch-googles-planet-scale-in-memory-time-series-database/).
- **Google-Wide Profiling** showed that fleet-wide continuous profiling is cheap enough to run
  always-on and pays for itself in efficiency wins:
  [GWP paper](https://research.google/pubs/google-wide-profiling-a-continuous-profiling-infrastructure-for-data-centers/).
- **Google SRE book** defines the four golden signals and the case for symptom-based alerting:
  [Monitoring Distributed Systems](https://sre.google/sre-book/monitoring-distributed-systems/).
- **Netflix** published a widely used first-60-seconds checklist for diagnosing a Linux host,
  essentially USE in practice:
  [Linux Performance Analysis in 60,000 Milliseconds](https://netflixtechblog.com/linux-performance-analysis-in-60-000-milliseconds-accc10403c55).

!!! tip "Principal's lens"
    Mid-level engineers add dashboards. Principal engineers design the **telemetry contract** for
    the whole organization: a shared library or OTel configuration so every service emits the
    same RED metrics with the same names and labels, propagates the same context, and logs the same
    core fields. That uniformity is what makes cross-team incidents debuggable and what lets you
    build fleet-wide SLO tooling and canary analysis once. They also own the economics: telemetry
    is often the fastest-growing infrastructure cost, and the right answer is rarely "keep
    everything" or "cut everything" but "sample by value." Finally, they insist that the monitoring
    path fails independently of the serving path, because the worst incidents are the ones you
    cannot see.

## Interview angle

Observability shows up in almost every design interview's last ten minutes ("how would you know
it's working?") and as the core of the [Metrics & Monitoring](../case-studies/metrics-monitoring.md)
case study. Strong answers:

- Name concrete SLIs for the system you designed (for a URL shortener: redirect success ratio and
  p99 redirect latency at the edge), not "we'd monitor it."
- Say how alerts are structured (burn-rate pages, cause-based tickets).
- Mention trace propagation through the async parts of the design (queues, workers).
- Show awareness of cost: sampling, cardinality, retention.

Sample questions:

1. Design the monitoring for a payment service. What are the SLIs, and what pages?
2. Your p99 doubled after a deploy, but the average didn't move. How do you investigate?
3. Why do teams use histograms instead of summaries for latency?
4. How would you trace a request that goes through Kafka and three async workers?
5. Your observability bill grew 3× in a year while traffic grew 30%. What do you do?

## Check yourself

??? question "Why is averaging p99 latency across ten instances wrong, and what should you do instead?"
    Percentiles are not linear: the fleet p99 depends on how many requests each instance served and
    on the full shape of each distribution, not just each instance's 99th value. A low-traffic
    instance with a terrible p99 dominates an average but contributes few requests to the real
    fleet tail (or the reverse). Store mergeable distributions (histogram buckets or sketches),
    sum them across instances, and compute the quantile from the merged distribution.

??? question "A 99.9% SLO over 30 days. The error ratio is 0.6% for the last 6 hours. Should you page?"
    Burn rate = 0.006 / 0.001 = 6. Six hours at burn rate 6 consumes 6 × 6 / 720 = 5% of the monthly
    budget, which matches the standard medium-burn paging threshold (6× over 6 hours, confirmed by
    the 30-minute short window still being above 6×). Yes, page, provided the short window confirms
    the problem is still ongoing.

??? question "When would you choose tail sampling over head sampling, and what does it cost you?"
    When the traces you need are rare (errors, slow outliers, a specific customer) and a uniform
    1% head sample would almost never catch them. Tail sampling costs network and collector
    capacity because every span must be sent and buffered until the trace completes, and it needs
    trace-ID-aware routing so all spans of a trace land on the same collector. Collector overload
    or late-arriving spans cause incomplete or dropped traces.

??? question "A teammate wants to add `user_id` as a label on the request latency histogram so support can debug individual users. What do you say?"
    No: with a million users that multiplies series count by up to a million and would bankrupt or
    crash the metrics backend. Put `user_id` as a span attribute and a structured log field instead,
    which are sampled and indexed per event, and connect them to metrics via exemplars. If support
    needs per-user latency for a few VIP tenants, add a bounded `tier` label or a dedicated metric
    for a small allowlist.

??? question "Why should paging alerts be symptom-based rather than cause-based?"
    Causes are neither necessary nor sufficient for user impact: high CPU often harms nobody, and
    many failures (bad config, a wrong response) happen with every cause metric green. Symptom
    alerts tied to SLO burn fire exactly when users are hurt badly enough to matter, which keeps
    pages actionable and rare. Causes still belong on dashboards and in tickets to guide diagnosis.

??? question "Your entire production region is down, and so is your monitoring. What design mistake was made?"
    The monitoring shared fate with what it monitors: same region, same cluster, possibly the same
    network or auth dependencies. Run a minimal independent monitoring path (external synthetic
    probes from other regions or a third party, a separate alerting pipeline) so you can still
    detect and page during a full regional failure.

## Further reading

- [Google SRE book: Monitoring Distributed Systems](https://sre.google/sre-book/monitoring-distributed-systems/)
- [Google SRE workbook: Alerting on SLOs](https://sre.google/workbook/alerting-on-slos/) — the
  derivation of multi-window, multi-burn-rate alerts.
- [OpenTelemetry Collector documentation](https://opentelemetry.io/docs/collector/) and
  [sampling concepts](https://opentelemetry.io/docs/concepts/sampling/)
- [W3C Trace Context specification](https://www.w3.org/TR/trace-context/)
- [Prometheus: Histograms and summaries](https://prometheus.io/docs/practices/histograms/)
- [Brendan Gregg: The USE Method](https://www.brendangregg.com/usemethod.html) and
  [Flame Graphs](https://www.brendangregg.com/flamegraphs.html)
- [Dapper paper](https://research.google/pubs/dapper-a-large-scale-distributed-systems-tracing-infrastructure/)
