# Design a Metrics and Monitoring System

!!! abstract "The problem in one minute"
    Design a Prometheus- or Monarch-like platform that collects numeric time series from hundreds of
    thousands of hosts and containers, stores them cheaply, answers dashboard and ad hoc queries in
    seconds, and fires alerts within a minute of a problem starting. The data is unusual: append-only,
    arriving in timestamp order, highly compressible (a sample shrinks from 16 bytes to ~1.4 bytes with
    Gorilla encoding), queried mostly in aggregate and mostly for the last few hours. The hard parts are
    **cardinality** (the number of distinct series, which grows silently until it takes the system down),
    a write path that absorbs tens of millions of samples per second, and an alerting pipeline that keeps
    working when everything else is on fire. The core trade-off: monitoring chooses **availability and
    freshness over consistency and completeness**, because a late alert is worse than a slightly wrong graph.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
| --- | --- | --- |
| What is being monitored? | ~100K hosts and pods across 5 regions, plus application metrics | Drives series count |
| Metrics only, or logs and traces too? | Metrics only (numbers over time); logs and traces are separate systems | Data model and storage engine |
| Collection interval? | 15 s default, 60 s for some infra | Sample rate |
| Retention? | Raw 15 days, 5-minute rollups 13 months, 1-hour rollups 5 years | Storage tiers, downsampling |
| Query load? | Dashboards (thousands of users), ~100K alert rules, ad hoc exploration | Query engine, caching |
| Alert latency? | Under 1–2 minutes from problem to page | Ingestion freshness, rule evaluation interval |
| Multi-tenant? | Yes, hundreds of teams, with per-tenant limits | Cardinality limits and isolation |
| Global view? | Yes, queries across regions for global services | Federation and query fan-out |

## 2. Requirements

**Functional**

- Ingest samples `(series, timestamp, float64 value)` via pull (scraping) and push (agents, short-lived jobs).
- Store series identified by a metric name and a set of key-value labels.
- Query with a functional query language: selection by labels, range functions (`rate`), aggregation
  (`sum by`), arithmetic between series, quantiles from histograms.
- Evaluate alert rules continuously; deduplicate, group, route, silence and inhibit notifications.
- Downsample and expire data by tier.

**Non-functional**

- **Ingest:** tens of millions of samples per second; no single tenant can harm others.
- **Freshness:** a sample is queryable within ~10–30 s of being collected.
- **Query latency:** dashboards over the last 1 hour in under ~1 s at p95; 30-day queries in seconds.
- **Availability:** alerting path 99.99%, higher than almost everything it monitors; it must not depend
  on the systems it watches.
- **Cost:** storage per sample in the low single-digit bytes.

**Out of scope:** log search, distributed tracing, anomaly detection with ML (we will mention hooks),
and business analytics (that is a data warehouse problem).

## 3. Back-of-the-envelope estimates

**Active series.** 100K targets × ~5,000 series each (node metrics, container metrics, per-endpoint
HTTP histograms with buckets):

$$
10^5 \times 5 \times 10^3 = 5 \times 10^8 \text{ active series}
$$

**Ingest rate** with a 15 s interval:

$$
\frac{5 \times 10^8}{15 \text{ s}} \approx 3.3 \times 10^7 \text{ samples/s}
$$

**Bytes.** Uncompressed, a sample is 16 bytes (8-byte timestamp + 8-byte float): ~530 MB/s. With
Gorilla-style compression at ~1.37 bytes/sample (the figure reported in the Gorilla paper):

$$
3.3 \times 10^7 \times 1.37 \text{ B} \approx 45 \text{ MB/s} \approx 4.5 \text{ TB/day (one copy)}
$$

**Storage per tier.**

| Tier | Resolution | Retention | Size |
| --- | --- | --- | --- |
| Raw | 15 s | 15 days | 4.5 TB × 15 ≈ **68 TB** (plus index, ~10–20% more) |
| Rollup | 5 min (20x fewer points, ~5 aggregates each: min, max, sum, count, last) | 13 months | 4.5 TB / 20 × 5 ≈ 1.1 TB/day → **~430 TB** |
| Rollup | 1 hour (another 12x fewer) | 5 years | ~95 GB/day → **~170 TB** |

Long-term blocks live in object storage at roughly a few cents per GB-month, so even 600+ TB is
affordable. The expensive resource is **memory for the recent data**, not disk.

**Memory for the head (recent, mutable) data.** Each active series needs its label set (~300–500
bytes interned), an open compressed chunk, and index postings. A planning figure of ~4 KB per active
series (conservative; well-tuned engines do better) gives:

$$
5 \times 10^8 \times 4 \text{ KB} = 2 \text{ TB per replica} \Rightarrow 6 \text{ TB with replication factor 3}
$$

At ~150 GB usable per ingester (256 GB nodes, headroom for compaction and queries), that is
**~40 ingesters**. Note what drives this: **series count**, not sample rate. Doubling the scrape
frequency roughly doubles disk and CPU; adding a `user_id` label can multiply memory by 1,000x.

**Query cost.** `sum by (service) (rate(http_requests_total[5m]))` over 1 hour touching 1M series reads
\( 10^6 \times 240 = 2.4 \times 10^8 \) samples. Decoding at a rough \( 10^7 \)–\( 10^8 \) samples/s per
core, that is seconds to tens of seconds of CPU for a single panel refresh. This is why query sharding,
result caching and pre-computed **recording rules** exist.

## 4. API design

```http
# Push ingestion (remote-write style): snappy-compressed protobuf batch of series and samples
POST /api/v1/push
X-Tenant-ID: team-payments
Content-Type: application/x-protobuf
Content-Encoding: snappy
-> 200 OK | 400 (out-of-order or invalid labels) | 429 (tenant over limit, client should back off)
```

```http
# Instant and range queries
GET /api/v1/query?query=sum by (service)(rate(http_requests_total{env="prod"}[5m]))&time=1766700000
GET /api/v1/query_range?query=...&start=1766696400&end=1766700000&step=30
-> {"status":"success","data":{"resultType":"matrix",
     "result":[{"metric":{"service":"checkout"},"values":[[1766696400,"1532.4"], ...]}]}}

# Metadata
GET /api/v1/series?match[]=up{job="api"}       # which series match
GET /api/v1/label/service/values                # label value autocomplete
```

```yaml
# Alert rule (declarative, versioned in git, loaded by the rule evaluator)
- alert: CheckoutHighErrorRate
  expr: |
    sum(rate(http_requests_total{service="checkout",code=~"5.."}[5m]))
      / sum(rate(http_requests_total{service="checkout"}[5m])) > 0.02
  for: 5m
  labels: {severity: page, team: payments}
  annotations: {summary: "Checkout 5xx above 2% for 5m", runbook: "https://runbooks.internal/checkout-5xx"}
```

Alert notifications go to an alert manager API (`POST /api/v2/alerts`) with silences managed via
`/api/v2/silences`.

## 5. Data model

A **series** is identified by its metric name plus a sorted set of label pairs:

```text
http_requests_total{service="checkout", method="POST", code="500", pod="checkout-7d9f-x2k"}
  -> series_id = hash(sorted labels)   # stable 64-bit id
  -> samples: (t=1766700000000, v=18234), (t=1766700015000, v=18240), ...
```

Metric types: **counters** (monotonic; query with `rate`), **gauges** (current value), **histograms**
(bucket counters for latency; quantiles computed at query time, which is why they aggregate correctly
across pods while pre-computed percentiles do not), and **summaries** (client-side quantiles; cannot be
aggregated).

**Cardinality** is the product of the distinct values of every label. `http_requests_total` with 50
services × 20 endpoints × 5 methods × 10 status codes × 200 pods = 10 million series from one metric.
Add `user_id` and it is unbounded. Rules: labels must have **bounded** value sets; ids, emails, URLs with
parameters and timestamps never become labels; per-tenant and per-metric series limits are enforced at
ingestion.

**Storage layout (per ingester and in long-term blocks):**

| Structure | Contents | Purpose |
| --- | --- | --- |
| Head block (memory + WAL) | Open chunks for the last ~2 hours | Absorb writes, serve fresh queries |
| Immutable blocks (e.g., 2 h, compacted to 1 day or longer) | Compressed chunks (≈120 samples each) per series | Long-term reads, cheap object storage |
| Inverted index per block | `label=value` → sorted list of series ids (postings) | Find series matching a selector |
| Symbol table | Deduplicated label strings | Shrink the index |
| Tombstones | Deletion ranges | Deletes without rewriting chunks |

A selector like `{service="checkout", code=~"5.."}` becomes: read postings for `service=checkout`, union
the postings of all `code` values matching `5..`, then **intersect** the sorted lists. It is the same idea
as a search engine's inverted index (see [search](../building-blocks/search.md)).

**Store choice.** A purpose-built TSDB, not a general database: the write pattern (append-only, in time
order, millions of tiny writes per second), the compression (per-series delta encoding) and the query
pattern (scan contiguous ranges of a few series) are a poor fit for B-trees and a natural fit for
in-memory heads plus immutable compressed blocks, a cousin of the [LSM tree](../building-blocks/databases-nosql.md).

## 6. High-level design

```mermaid
flowchart LR
    subgraph Region["Region (one of five)"]
        T["Targets<br/>apps, nodes, pods"]
        A["Collectors / agents<br/>scrape and push"]
        D["Distributors<br/>validate, limit, hash"]
        I["Ingesters x3 replicas<br/>WAL + head block"]
        OS[("Object storage<br/>immutable blocks")]
        C["Compactor<br/>merge, dedup, downsample"]
        SG["Store gateways<br/>block index cache"]
        R["Rule evaluator"]
    end
    QF["Query frontend<br/>split, cache, limit"]
    Q["Queriers"]
    AM["Alertmanager cluster<br/>dedup, group, route"]
    N["Pager, chat, email"]
    G["Dashboards"]
    T --> A
    A -->|"remote write"| D
    D -->|"hash(series) to ring"| I
    I -->|"flush 2h blocks"| OS
    OS --> C
    C --> OS
    SG --> OS
    G --> QF
    QF --> Q
    Q -->|"recent data"| I
    Q -->|"historical data"| SG
    R --> Q
    R -->|"firing alerts"| AM
    AM --> N
```

**Write path.**

1. Collectors scrape targets (pull) or receive pushes, attach target labels (`region`, `cluster`, `pod`),
   batch samples and send them to the distributors.
2. **Distributors** are stateless. They validate labels, enforce per-tenant rate and series limits
   (returning 429 rather than overloading ingesters), and hash each series to a position on a
   [consistent hash ring](../building-blocks/partitioning.md) of ingesters, writing to 3 of them.
   A write succeeds when 2 of 3 ingesters accept it (a [quorum](../labs/quorum.md)).
3. **Ingesters** append to a write-ahead log, then to the in-memory head chunk for that series.
   Every 2 hours, they cut an immutable block and upload it to object storage.
4. The **compactor** merges the three replicas' blocks into one (deduplicating identical samples),
   merges small blocks into larger ones, and produces downsampled blocks for older tiers.

**Read path.** The query frontend splits a 7-day query into day-sized subqueries, serves cached days
from a results cache, and enforces limits. Queriers fetch the last ~2–3 hours from ingesters and older
data from store gateways, which cache block indexes and fetch only the needed chunks from object storage.
Results from replicas are merged and deduplicated.

```mermaid
sequenceDiagram
    autonumber
    participant Ag as Collector
    participant Di as Distributor
    participant I1 as Ingester A
    participant I2 as Ingester B
    participant I3 as Ingester C
    participant OS as Object storage
    Ag->>Di: push batch (50K samples, tenant payments)
    Di->>Di: validate labels, check tenant series limit
    par replicate to 3 ingesters
        Di->>I1: write series replica 1
        Di->>I2: write series replica 2
        Di->>I3: write series replica 3
    end
    I1-->>Di: ok (WAL appended)
    I2-->>Di: ok
    Di-->>Ag: 200 after 2 of 3 acks
    I3-->>Di: ok (late)
    Note over I1,OS: Every 2 hours each ingester cuts a block
    I1->>OS: upload block (chunks, index, meta)
```

## 7. Deep dives

### 7.1 Push vs pull collection

| | Pull (scrape) | Push |
| --- | --- | --- |
| Who initiates | Monitoring system scrapes `/metrics` on each target | Targets or agents send to an ingestion endpoint |
| Liveness signal | Free: a failed scrape sets `up=0` | Must infer absence from missing data (harder) |
| Control of load | Server controls rate and can back off | Clients can flood the system; needs rate limits |
| Short-lived jobs | Poor (job may end before a scrape) | Natural |
| Network topology | Monitoring must reach every target (service discovery, firewalls) | Targets only need to reach one endpoint (works across NAT, edge devices) |
| Debuggability | You can curl the target and see what it exposes | Need to inspect the pipeline |
| Examples | Prometheus, Google's original Borgmon | Monarch, StatsD, OpenTelemetry push, cloud agents |

**Decision:** a hybrid that most large platforms converge on. A **local agent per node or cluster
scrapes** nearby targets (keeping the pull benefits: liveness, `curl`-ability, server-side pacing) and
**pushes** batches upstream to the central, horizontally scaled backend (keeping the push benefits:
simple network topology, central scaling, buffering during outages). Short-lived batch jobs push to the
agent. The distinction that really matters is not push vs pull but **who owns flow control**: the
backend must be able to say "slow down" (429) and the agent must buffer and retry.

### 7.2 Compression: Gorilla encoding

The Gorilla paper (Facebook, VLDB 2015) observed that monitoring data has two properties you can exploit:
timestamps arrive at nearly fixed intervals, and consecutive values of a series are often identical or
close. It compresses each within a block aligned to a 2-hour window.

**Timestamps: delta-of-delta.** For timestamps 1000, 1015, 1030, 1045, 1061 the deltas are 15, 15, 15,
16 and the deltas of deltas are 0, 0, 1. Encode each delta-of-delta \( D \) with a variable-length
prefix code:

| \( D \) range | Encoding | Bits |
| --- | --- | --- |
| 0 | `0` | 1 |
| [-63, 64] | `10` + 7-bit value | 9 |
| [-255, 256] | `110` + 9-bit value | 12 |
| [-2047, 2048] | `1110` + 12-bit value | 16 |
| anything else | `1111` + 32-bit value | 36 |

The paper reports that about 96% of timestamps compress to a single bit.

**Values: XOR with the previous value.** Two close float64 values share sign, exponent and leading
mantissa bits, so their XOR has many leading and trailing zeros.

- XOR = 0 (value unchanged): write a single `0` bit. Roughly half of values in the paper's data.
- Otherwise write `1`, then either `0` + the meaningful bits if they fit within the previous value's
  leading/trailing-zero window, or `1` + 5 bits of leading-zero count + 6 bits of meaningful-bit length +
  the meaningful bits.

```python
def encode_value(prev_bits, cur_bits, w, state):
    x = prev_bits ^ cur_bits
    if x == 0:
        w.write_bit(0); return
    w.write_bit(1)
    lead, trail = clz64(x), ctz64(x)
    if state.lead is not None and lead >= state.lead and trail >= state.trail:
        w.write_bit(0)                                  # reuse previous window
        w.write_bits(x >> state.trail, 64 - state.lead - state.trail)
    else:
        w.write_bit(1)                                  # new window
        w.write_bits(lead, 5)
        sig = 64 - lead - trail
        w.write_bits(sig, 6)                            # (64 is stored as 0 in practice)
        w.write_bits(x >> trail, sig)
        state.lead, state.trail = lead, trail
```

Result in the paper: an average of **1.37 bytes per data point, about 12x smaller** than the raw 16
bytes, which let Facebook keep 26 hours of data in memory and serve queries far faster than from their
previous disk-backed store. Prometheus's TSDB uses the same family of techniques per chunk.

Two consequences shape the design: chunks must be **decoded sequentially** (no random access inside a
chunk, so chunks are kept small, around 120 samples), and **out-of-order samples** break the encoding
(modern engines accept a bounded out-of-order window in a separate buffer, at extra cost).

### 7.3 Sharding the write path by series

Options for distributing series across ingesters:

| Strategy | Pros | Cons |
| --- | --- | --- |
| Hash of full label set | Even spread, no hot shards | A query for one metric touches every ingester |
| Hash of metric name only | Query for one metric hits one shard | Huge metrics (`container_cpu`) create hot shards |
| Lexicographic ranges by target (Monarch's approach) | Data of one target colocated, enabling aggregation pushdown | Needs range splitting and rebalancing machinery |
| Per-tenant shuffle sharding | Blast radius of a bad tenant limited to a subset of ingesters | More complex placement |

**Decision:** hash the full label set onto a ring with virtual nodes, replication factor 3, and
**shuffle sharding per tenant** (each tenant's series land on a random subset of, say, 6 of 40
ingesters). A tenant that suddenly sends 50 million new series overloads only its subset, and
per-tenant series limits reject the excess before it gets there. Queries fan out to that tenant's
subset only.

Ingester lifecycle matters as much as placement: a crashed ingester **replays its WAL** on restart
(minutes for a large head); a scaled-down ingester must **hand off or flush** its head before leaving.
During either, the other 2 replicas serve queries.

### 7.4 Downsampling and retention tiers

Raw 15-second data for a year is wasteful: nobody graphs a 12-month window at 15 s resolution (a 1,000
pixel-wide chart shows ~1,000 points). The compactor produces rollups:

- For each series and each 5-minute window: `min`, `max`, `sum`, `count` and `last` (for counters, the
  rollup must handle **counter resets** so `rate()` over rollups stays correct).
- Queries pick the coarsest resolution that still gives at least one point per pixel/step.
- Averages of averages are wrong; store `sum` and `count` and divide at query time. Percentiles cannot be
  rolled up from percentiles; keep **histogram buckets** (or mergeable sketches) in the rollup.

### 7.5 Query engine

A query like `sum by (service) (rate(http_requests_total{env="prod"}[5m]))` executes as:

1. **Select:** resolve the label matchers via the inverted index to a set of series ids.
2. **Fetch:** load chunks for the time range (plus 5 minutes of lookback for `rate`).
3. **Per-series function:** compute `rate` at each step from consecutive samples, handling counter resets.
4. **Aggregate:** group by `service`, summing.

Scaling techniques:

- **Pushdown:** compute partial aggregates (`sum`, `count`, `min`, `max`) next to the data (on ingesters or
  store shards) and merge at the root. Monarch pushes query operations down to zones and leaves; this is
  the difference between shipping 1M series and shipping 50 partial sums.
- **Splitting by time** in the frontend plus a **results cache** keyed by (query, step-aligned time range):
  dashboards that refresh every 30 s recompute only the newest slice.
- **Recording rules:** precompute expensive aggregations every minute into new, low-cardinality series.
  Alerts and dashboards query those.
- **Limits:** max series per query, max samples, max time range, per-tenant concurrency. A single
  `{__name__=~".+"}` query must fail fast, not take down queriers.

### 7.6 Alerting pipeline

```mermaid
stateDiagram-v2
    [*] --> Inactive
    Inactive --> Pending: expression true
    Pending --> Inactive: expression false before for-duration
    Pending --> Firing: true for the full for-duration
    Firing --> Firing: still true, re-notify on repeat interval
    Firing --> Resolved: expression false
    Resolved --> Inactive: resolve notification sent
```

**Rule evaluation.** Rule evaluators run each rule group every 30–60 s against the query layer,
**pinned to a consistent evaluation timestamp**. A rule enters `pending` when its expression returns
series and `firing` after the `for:` duration (filters out blips). Rule evaluators are sharded by rule
group, and each group should be evaluated by exactly one evaluator at a time (or by two, with
downstream deduplication; duplicates are cheaper than gaps).

**Alertmanager responsibilities:**

| Step | What it does | Why |
| --- | --- | --- |
| Deduplicate | Identical alerts from replicated evaluators collapse into one | HA evaluation without double pages |
| Group | Alerts with the same `alertname`/`cluster` batch into one notification | 200 pods failing is one page, not 200 |
| Inhibit | Suppress dependent alerts while a root-cause alert fires (e.g., "region down" mutes "service X slow" in that region) | Reduces noise during big incidents |
| Silence | Time-bounded, matcher-based mutes created by humans | Planned maintenance, known issues |
| Route | A tree of matchers sends alerts to team receivers with severity-based channels | Ownership |
| Throttle | Group wait, group interval, repeat interval | Avoids flapping notifications |

The Alertmanager cluster replicates its state (silences, notification log) between peers with gossip.
Every peer receives every alert; peers wait a position-dependent delay and check the shared
notification log before sending, so normally only one notification goes out. This is an
**availability-first** design: during a network partition you may get a duplicate page, but you will
not miss one.

```mermaid
sequenceDiagram
    autonumber
    participant RE as Rule evaluator
    participant Q as Query layer
    participant AM1 as Alertmanager 1
    participant AM2 as Alertmanager 2
    participant PG as Pager
    loop every 30 s
        RE->>Q: evaluate CheckoutHighErrorRate at t
        Q-->>RE: 1 series, value 0.034
    end
    Note over RE: pending for 5 min, then firing
    RE->>AM1: POST alert (labels, startsAt)
    RE->>AM2: POST alert (same)
    AM1->>AM1: group wait 30 s, check notification log
    AM1->>PG: page payments on-call
    AM1-->>AM2: gossip notification log entry
    AM2->>AM2: wait, sees entry, suppresses duplicate
```

### 7.7 Meta-monitoring: who monitors the monitor?

If the monitoring system shares failure modes with what it monitors, the worst outages are the
silent ones. Principles:

- **Independent failure domain.** A small, separate monitoring stack (different cluster, ideally
  different region and dependencies) watches the main one. Monarch, per its paper, keeps data in memory
  and avoids depending on Google's storage systems on the alerting path, because those systems rely on
  Monarch for their own monitoring.
- **Dead man's switch.** An always-firing "watchdog" alert flows through the whole pipeline to an
  **external** service that pages when the heartbeat *stops*. This catches a broken evaluator, a broken
  Alertmanager, or a broken notification integration.
- **Black-box probes.** Synthetic requests from outside (other regions, third-party probers) catch
  failures that internal metrics cannot see, including "the monitoring system thinks everything is fine
  because it receives no data".
- **Absence alerts.** `absent(up{job="checkout"})` and staleness checks: missing data is a signal, not
  silence.
- **Pipeline SLIs:** ingestion delay (now − newest sample timestamp), rule evaluation lag, notification
  delivery latency, and samples dropped by limits.

## 8. Scaling and evolution

| Stage | Scale | Architecture | What breaks first |
| --- | --- | --- | --- |
| v1 | 1 cluster, ~1M series | One Prometheus server pair (both scrape the same targets), local disk, one Alertmanager pair | Memory on the single server as series grow; retention limited by local disk |
| v2 | ~10–50M series, many clusters | Prometheus per cluster, a global query layer that fans out (federation or a sidecar-based system such as Thanos), blocks uploaded to object storage | Global queries slow; cardinality incidents in one team affect a shared server |
| v3 | ~500M series, multi-tenant | Horizontally scaled push backend (distributors, ingesters, store gateways as in this design; e.g., Cortex or classic Mimir architecture), tenant limits, shuffle sharding | Query cost, compaction lag, rule evaluation scale |
| v4 | Planet scale | Regional zones that work autonomously, global query and config planes, query pushdown, collection-time aggregation (Monarch-like) | Organizational: schema governance, cost attribution per team |

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
| --- | --- | --- | --- |
| Cardinality explosion (new high-cardinality label) | Ingester OOM, cascading restarts, gaps for everyone | Active series per tenant/metric, head memory | Per-tenant and per-metric series limits at distributors; reject with clear errors; shuffle sharding |
| Ingester crash | Its series lose one replica; WAL replay on restart | Ring health | RF=3 with 2-of-3 writes; WAL; avoid restarting multiple ingesters at once |
| Object storage slow or down | Historical queries fail; uploads back up | Upload latency, block lag | Ingesters keep data locally until uploaded; recent queries unaffected |
| Compactor falls behind | Too many small blocks; slow queries; no downsampling | Compaction lag metric | Horizontal compaction sharding; alert on lag |
| Expensive query | Querier OOM, slow dashboards | Query duration, samples loaded | Per-query limits, query frontend queueing per tenant, kill long queries |
| Network partition between region and global layer | Global dashboards show partial data | Partial-response flags | Regional evaluation of alerts (alert where the data is); mark partial results instead of failing |
| Alertmanager partition | Possible duplicate notifications | Peer count | Accept duplicates (availability over consistency) |
| Notification provider outage | Pages not delivered | Delivery failure metrics, dead man's switch | Multiple receivers (pager + chat + SMS fallback) |
| Clock skew on targets | Out-of-order or future samples rejected | Rejected-sample counters | Prefer scrape-time timestamps; NTP monitoring; bounded out-of-order window |
| Monitoring down during a real incident | Flying blind | External watchdog | Independent meta-monitoring stack; runbooks that work without dashboards |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | When to choose the alternative |
| --- | --- | --- | --- |
| Consistency | Availability first: drop late writes, return partial results with a flag | Strongly consistent TSDB | Billing or quota systems built on metrics (better: use a ledger) |
| Storage | Custom TSDB: memory head + immutable compressed blocks in object storage | Wide-column store (Cassandra/Bigtable-backed TSDBs) | You already run that store at scale and need very long raw retention |
| Write durability | Each sample goes to 3 ingesters, quorum write | Kafka as the write-ahead log; ingesters only consume it, so a push succeeds once the brokers have replicated it | You already run Kafka well, or heavy queries on ingesters hurt ingestion. It decouples reads from writes and is the preferred architecture since [Mimir 3.0](https://grafana.com/docs/mimir/latest/get-started/about-grafana-mimir-architecture/about-ingest-storage-architecture/) |
| Collection | Agent scrapes locally, pushes upstream | Pure pull from a central server | Small or single-cluster deployments |
| Data model | Labels (dimensional) | Hierarchical dotted names (Graphite) | Never for new systems; labels enable flexible aggregation |
| Percentiles | Histograms aggregated at query time | Client-computed summaries | Single-instance precision matters more than aggregation |
| Histogram format | Classic fixed buckets, one series per bucket | Native histograms: exponential buckets stored in one series, stable since [Prometheus 3.8](https://groups.google.com/g/prometheus-announce/c/NqC1FhcgA-s) but still opt-in per scrape | New latency metrics, when every client, agent and dashboard in the path supports them: fewer series and no bucket boundaries to guess |
| Aggregation timing | Query time plus recording rules | Collection-time aggregation (drop the pod label at ingestion) | Very high cardinality where per-pod detail is not needed; it loses detail permanently |
| Build vs buy | Open source stack (Prometheus, Mimir/Thanos) | SaaS (per-series pricing) | Small teams; but watch cost: per-series pricing makes cardinality a budget problem |

!!! tip "Principal's lens"
    - **Cardinality is a budget, and someone must own it.** Treat series count per team like CPU quota:
      visible, attributed, limited, and reviewed. Most monitoring outages are self-inflicted by a single
      label change.
    - **The monitoring system must be the most boring, most independent system you run.** Minimize its
      dependencies (no shared auth service, no shared database on the alert path), and test what happens
      when the network it monitors is down.
    - **Alert on symptoms, not causes.** Page on user-facing SLO burn rates ([availability and SLOs](../foundations/availability-slos.md));
      route cause-based alerts to tickets. A system with 10,000 alert rules and no SLOs pages people for
      noise and misses real outages.
    - **Freshness beats completeness.** Design every component to degrade to partial data with a visible
      flag rather than block. An alert based on 95% of hosts that fires on time is worth more than a
      perfect one that fires 10 minutes late.
    - **Metrics, logs and traces share labels.** Standardize resource labels (`service`, `region`,
      `version`) across all three so an engineer can jump from a graph spike to the traces and logs behind
      it (see [observability](../operations/observability.md)).

## 11. Interview follow-ups

??? question "Someone added a request_id label and memory on the ingesters doubled. What happens and how do you prevent it?"
    Every request creates a new series, each costing kilobytes of memory and index space, and the head
    block grows until ingesters OOM, which pushes their load to other replicas and can cascade. Prevent it
    with per-tenant and per-metric active series limits at the distributor (reject new series beyond the
    limit with a clear error), linting of instrumentation in CI, and dashboards of the top metrics by
    cardinality per team. Fix it by dropping the label with relabeling at the agent.

??? question "Why does Gorilla compression work so well, and when does it work badly?"
    Timestamps arrive at regular intervals, so most delta-of-deltas are zero (one bit), and consecutive
    values are often equal or close, so XORs are zero or have long runs of zero bits. It works badly for
    irregular timestamps (events, jittery pushes) and noisy high-entropy values (random floats), where
    samples can cost close to their raw size.

??? question "How do you compute p99 latency across 500 pods correctly?"
    Each pod exports a histogram (bucket counters). Sum the bucket rates across pods, then compute the
    quantile from the merged buckets. Averaging per-pod p99s is mathematically meaningless. Accuracy is
    limited by bucket boundaries; choose buckets around your SLO thresholds, or use native/exponential
    histograms or mergeable sketches.

??? question "How does an alert fire within a minute if ingestion has a 30-second delay?"
    Budget it: ~15 s scrape interval + up to ~15 s ingestion delay + 30 s evaluation interval = about a
    minute in the worst case (well under it on average) before the expression first turns true, then the `for:` duration (chosen
    deliberately), then group wait (~30 s). If that is too slow, shorten the evaluation interval for
    critical rules, or evaluate those rules close to the data (in the region, even in the agent).

??? question "How do you avoid paging twice when you run two rule evaluators for redundancy?"
    Both send identical alerts (same label set) to Alertmanager, which deduplicates by fingerprint;
    Alertmanager peers share a notification log via gossip so only one sends. During a partition you
    may get a duplicate page, which is the accepted cost of not missing one.

??? question "A dashboard querying 90 days is slow. What do you do?"
    Make the query use downsampled data at the right step (5-minute or 1-hour rollups), split the range
    into cached day-sized subqueries, and replace the expensive expression with a recording rule. Check
    whether it is selecting far more series than displayed (aggregate early, filter by labels).

??? question "Would you store metrics in Cassandra or Bigtable instead of a custom TSDB?"
    You can (several large TSDBs did), with row keys like `series_id + time_bucket` and compressed blocks
    as cells. You gain durability, replication and operations from a mature store; you lose the tight
    integration of the in-memory head, the inverted index and compression, and you add a hard dependency
    on the alert path. For a new system, the memory-head plus object-storage-blocks design is cheaper and
    simpler to operate.

## References

- Pelkonen et al. — [Gorilla: A Fast, Scalable, In-Memory Time Series Database (VLDB 2015)](https://www.vldb.org/pvldb/vol8/p1816-teller.pdf)
- Adams et al. — [Monarch: Google's Planet-Scale In-Memory Time Series Database (VLDB 2020)](https://www.vldb.org/pvldb/vol13/p3181-adams.pdf)
- Prometheus docs — [Storage](https://prometheus.io/docs/prometheus/latest/storage/), [Alertmanager](https://prometheus.io/docs/alerting/latest/alertmanager/), [Metric and label naming](https://prometheus.io/docs/practices/naming/), [Instrumentation practices](https://prometheus.io/docs/practices/instrumentation/)
- Google SRE book — [Monitoring Distributed Systems](https://sre.google/sre-book/monitoring-distributed-systems/)
- [Thanos](https://thanos.io/) and [Grafana Mimir](https://grafana.com/oss/mimir/) — open-source horizontally scalable Prometheus backends

**Related pages on this site:** [Observability](../operations/observability.md) ·
[SRE practices](../operations/sre.md) · [Availability, SLIs, SLOs and SLAs](../foundations/availability-slos.md) ·
[Partitioning and consistent hashing](../building-blocks/partitioning.md) · [Replication](../building-blocks/replication.md) ·
[CAP and PACELC](../distributed/cap-pacelc.md) · [Object storage](../building-blocks/object-storage.md) ·
[Probabilistic data structures](../building-blocks/probabilistic.md) · [Ad click aggregation](ad-click-aggregation.md) ·
[Quorum lab](../labs/quorum.md)
