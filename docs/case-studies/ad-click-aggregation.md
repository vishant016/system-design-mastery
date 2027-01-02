# Design an Ad Click Aggregation System

!!! abstract "The problem in one minute"
    Every click on an ad is money: advertisers pay per click, budgets are enforced from click counts,
    and dashboards show campaign performance minute by minute. You need to ingest around a billion
    clicks a day, remove duplicates and fraud, aggregate per ad per minute, and serve the results to
    pacing systems, dashboards and invoices. Unlike most "analytics" questions, **correctness is the
    number-one requirement**. Counting a click twice overbills a customer. Dropping one loses revenue.
    Both erode trust and invite audits. The standard architecture is a streaming pipeline (Kafka +
    Flink) with event-time windows, watermarks, deduplication and exactly-once state. Its output is
    preliminary. A batch recomputation over the immutable raw log reconciles it and produces the
    numbers you invoice from.

## 1. Clarify the problem

| Question you ask | Assumed answer |
|---|---|
| Volume? | ~1B clicks/day. Impressions (~100x more) are a separate pipeline with the same shape. |
| Who consumes the aggregates? | (1) Budget pacing, which needs fresh data within ~1 min. (2) Advertiser dashboards, refreshed within a few minutes. (3) Invoicing, which needs exact final numbers by T+1 day. |
| Aggregation granularity? | Per ad, per minute, with dimensions: campaign, advertiser, country, device type. Rolled up to hour and day. |
| Can a click arrive late? | Yes. Network retries, mobile SDK buffering and pipeline backlogs. Most clicks arrive within seconds, a few within hours. |
| Duplicates? | Yes. Client retries, tracker retries, producer retries. Each click carries a unique `click_id`. |
| Fraud and invalid traffic? | Must be filtered before billing. Invalid clicks are kept for audit, not deleted. |
| Query patterns? | "Clicks for ad X over the last 24 h by minute", "top 10 ads for advertiser Y this week", "spend by campaign today". |
| Retention? | Minute granularity for 90 days, hourly for 2 years, raw events for 1+ year (audits and disputes). |

## 2. Requirements

**Functional**

- Record every ad click and redirect the user to the landing page quickly.
- Deduplicate clicks by `click_id`. Classify invalid (fraudulent) clicks.
- Aggregate valid clicks per `(ad_id, minute)` with dimensions. Roll up to hour and day.
- Query aggregates with filters and group-bys. Return the top N ads per advertiser.
- Feed near-real-time spend to the budget pacing service.
- Produce exact, auditable daily totals per advertiser for invoicing.

**Non-functional**

- **Correctness:** final (T+1) counts are exact after dedup and fraud filtering. Real-time counts are
  labeled preliminary and expected within ~0.1–1% of final.
- **Freshness:** aggregates visible within ~1–2 minutes of the click.
- **Durability:** no accepted click is ever lost. The raw log is immutable and replayable.
- **Availability:** click recording at 99.99% (a failed redirect is lost revenue and a broken user
  experience). The aggregation pipeline may lag during incidents but must catch up without data loss.
- **Scalability:** survive 5–10x spikes (major sports events, holiday sales) and single "hot" ads.
- **Auditability:** be able to explain any invoiced number down to the raw clicks.

**Out of scope:** the ad auction and ad serving, attribution of conversions, and the fraud models
themselves (we design where they plug in).

## 3. Back-of-the-envelope estimates

**Ingest rate**

$$
\frac{10^9 \text{ clicks/day}}{10^5 \text{ s/day}} = 10^4 \text{ clicks/s average}, \quad \text{peak} \approx 5 \times = 5 \times 10^4/\text{s}
$$

**Bandwidth and Kafka.** At ~500 B per raw click event (ids, timestamps, IP, user agent, context):
\(5 \times 10^4 \times 500\ \text{B} = 25\) MB/s at peak, or 75 MB/s of broker writes with replication
factor 3. That is a modest Kafka cluster. Partition count is chosen for *consumer parallelism* rather
than bandwidth: 64–128 partitions. Seven days of retention: \(500\ \text{GB/day} \times 7 \times 3 \approx 10\) TB.

**Raw archive.** 500 GB/day uncompressed, roughly 100 GB/day as compressed columnar files (Parquet),
or about 36 TB/year in object storage. That is cheap, and it is the insurance policy for every
reprocessing and audit (see [Object & Blob Storage](../building-blocks/object-storage.md)).

**Dedup state.** Remember every `click_id` for 24 hours: \(10^9 \times \sim 50\) B (16-byte id + state
backend overhead) ≈ 50 GB. Spread across 64 parallel subtasks, that is under 1 GB each in RocksDB-backed
state. Feasible and exact. (Flink 2.x adds ForSt, a disaggregated backend that keeps state on object
storage for faster rescaling and recovery. Its documentation still marks it
[experimental](https://nightlies.apache.org/flink/flink-docs-stable/docs/ops/state/state_backends/) as
of Flink 2.4, December 2026, and state this small does not need it.) A Bloom filter would take ~1.2 GB at 1% false positives (~9.6 bits per
item), but **a false positive here silently drops a real click**, which is an undercount. Use Bloom
filters only as a fast "definitely new" pre-check in front of exact state, never as the final answer.
See [Probabilistic Data Structures](../building-blocks/probabilistic.md).

**Aggregate rows.** ~600K clicks per minute on average (3M at peak), so at most that many
`(ad, minute, dims)` rows per minute. Many clicks share a row, so assume ~300K distinct rows per minute
on average: \(300\text{K} \times 1{,}440 \approx 4.3 \times 10^8\) rows/day. At ~50 B per row in a
columnar store, about 20 GB/day at minute granularity, or ~2 TB for 90 days. Hourly rollups are
several times smaller (up to 60x for ads that get a click every minute; less for the long tail, whose
rows do not merge).

**Query load.** ~100K advertisers, dashboards auto-refreshing, plus internal reporting: ~1K QPS at peak
against the OLAP store, with p99 < 1 s.

## 4. API design

```http
# Click tracking: the ad's href points here (signed parameters prevent tampering)
GET /c?cid=8f1c...&ad=a_5521&sig=Hk2...
-> 302 Location: https://advertiser.example/landing?...

# Aggregates (internal and advertiser-facing)
GET /v1/advertisers/{adv_id}/metrics
      ?metric=clicks,spend&granularity=MINUTE&from=2026-12-26T00:00Z&to=2026-12-26T06:00Z
      &group_by=ad_id,country&filter=campaign_id:c_42
-> 200 {"status": "PRELIMINARY", "as_of_watermark": "2026-12-26T05:58:00Z",
        "rows": [{"ts": "2026-12-26T05:57:00Z", "ad_id": "a_5521", "country": "US", "clicks": 1834, "spend_micros": 917000000}, ...]}

GET /v1/advertisers/{adv_id}/top-ads?metric=clicks&window=7d&n=10
```

Two details carry the design. `click_id` is minted when the ad is **served** (tied to the impression)
and signed, so the tracker can reject forged ids and the pipeline can verify that the click matches a
real impression. Every query response says whether the numbers are `PRELIMINARY` (stream) or `FINAL`
(reconciled batch), along with the watermark it reflects. Advertisers see numbers change. Telling
them why prevents support tickets.

## 5. Data model

**Raw click event (Kafka topic `clicks.raw`, archived to object storage)**

```javascript
{
  "click_id": "8f1c2a...",            // unique, minted at serve time, signed
  "impression_id": "imp_77ab...",
  "ad_id": "a_5521", "campaign_id": "c_42", "advertiser_id": "adv_9",
  "event_time": "2026-12-26T05:57:12.481Z",   // tracker receipt time (server clock)
  "client_time": "2026-12-26T05:57:10.902Z",  // informational only
  "ip_hash": "...", "user_agent": "...", "country": "US", "device": "mobile",
  "price_micros": 500000
}
```

**Aggregates (OLAP table `ad_clicks_minute`)**

| Column | Notes |
|---|---|
| `window_start` | Minute, UTC. Time partition column. |
| `ad_id`, `campaign_id`, `advertiser_id`, `country`, `device` | Dimensions |
| `valid_clicks`, `invalid_clicks`, `spend_micros` | Metrics. Invalid clicks are counted, not dropped. |
| `pipeline_version`, `status` | `PRELIMINARY` from the stream, `FINAL` from the batch |
| Primary/upsert key | `(window_start, ad_id, country, device)` |

**Store choices.** Kafka is the durable, replayable intake log (see
[Queues, Pub/Sub & Logs](../building-blocks/messaging.md) and [Kafka](../papers/kafka.md)). Raw
events are archived as Parquet in object storage, partitioned by hour. Aggregates go into a
**real-time OLAP store** (Apache Pinot, Apache Druid or ClickHouse are the usual open-source choices):
columnar storage, time partitioning, fast group-by over billions of rows, and ingestion straight from
Kafka. Pinot supports upserts by primary key, which is useful for idempotent rewrites. Invoices live in
a relational database, written once per day from the final batch numbers (see
[Payment System](payment-system.md) for the money side).

Why not a key-value or relational store for aggregates? The query pattern is "filter by advertiser and
time, group by arbitrary dimensions, sum". That is an analytical scan pattern. Row stores make you
pre-build every group-by. Columnar OLAP engines make arbitrary group-bys cheap.

## 6. High-level design

```mermaid
flowchart LR
    User["User clicks ad"] --> Tracker["Click tracker<br/>302 redirect, local spool"]
    Tracker -->|"acks=all, idempotent"| Raw[["Kafka clicks.raw"]]
    Raw --> Flink["Flink streaming job<br/>dedup, fraud, windows"]
    Imp[["Kafka impressions"]] --> Flink
    Flink -->|"upsert per window"| Pinot[("Real-time OLAP<br/>Pinot or Druid")]
    Flink -->|"spend deltas"| Pacing["Budget pacing service"]
    Flink -->|"late and invalid side outputs"| Side[["Kafka late and invalid"]]
    Raw --> Archiver["Archiver"]
    Archiver --> Lake[("Object storage<br/>raw Parquet")]
    Lake --> Batch["Daily batch job<br/>Spark: dedup, fraud v2, aggregate"]
    Batch -->|"FINAL rows"| Pinot
    Batch --> Recon["Reconciliation<br/>stream vs batch diff"]
    Batch --> Invoice[("Billing DB<br/>invoices")]
    Pinot --> QAPI["Query API"]
    QAPI --> Adv["Advertiser dashboards"]
```

**Write path.**

1. The ad's link points to the tracker. The tracker validates the signature, appends the click to
   Kafka and immediately returns a 302. If Kafka is slow, the tracker writes to a local durable spool
   (append-only file on disk) and returns anyway. A sidecar drains the spool when Kafka recovers. The
   redirect latency must never depend on the analytics pipeline.
2. The Flink job reads `clicks.raw` and does the following, in order: parse and validate, dedup by
   `click_id`, join with impressions (a click without a matching impression is suspicious),
   classify fraud, then aggregate valid and invalid clicks into 1-minute **event-time** windows keyed by
   ad. Results are upserted into the OLAP store and spend deltas go to the pacing service.
3. An archiver writes raw events to object storage, independent of the Flink job. Even if the
   streaming job is broken for a day, the raw data is safe.
4. Nightly (and hourly for "today"), a batch job recomputes aggregates from the raw archive with the
   same logic plus slower, better fraud models. It writes `FINAL` rows, reconciles them against the
   stream, and feeds invoicing.

**Read path.** Dashboards query the OLAP store through the query API, which enforces tenant
isolation (an advertiser only sees their own rows), applies query cost limits, and caches popular
queries for ~30 s. When both `PRELIMINARY` and `FINAL` rows exist for a window, `FINAL` wins.

```mermaid
sequenceDiagram
    participant T as Click tracker
    participant K as Kafka clicks.raw
    participant F as Flink job
    participant C as Checkpoint storage
    participant P as OLAP store
    T->>K: produce click (idempotent producer)
    K-->>T: ack after replication
    F->>K: poll records from offset 18,442,001
    Note over F: dedup click_id, classify, add to window 05:57
    F->>C: checkpoint n (offsets + window state + dedup state)
    C-->>F: checkpoint n complete
    Note over F: event at 05:58:30 seen, watermark reaches 05:58:00, window 05:57 closes
    F->>P: upsert (05:57, a_5521, US) clicks=1834
    alt Flink task crashes
        F->>C: restore checkpoint n
        F->>K: rewind to offsets in checkpoint n
        F->>P: re-upsert same keys with same values (idempotent)
    end
```

## 7. Deep dives

### 7.1 Event time, watermarks and late clicks

A click that happened at 05:57:12 must be counted in the 05:57 minute, even if it reaches Flink at
06:03 because a consumer lagged. That is **event time** (when it happened) as opposed to **processing
time** (when we saw it). Billing and reporting must use event time, or a backlog would shift revenue
between minutes, hours and even invoice days. See [Time, Clocks & Ordering](../distributed/time-clocks.md).

**Which clock is "event time"?** Use the tracker's receipt timestamp, not the device clock. Phone
clocks can be off by hours, and attackers control them. Tracker clocks are NTP-disciplined servers,
and receipt time is when the advertiser's obligation was created. Keep the client time as a fraud
signal.

A **watermark** is the stream's assertion "I believe all events up to time *t* have arrived". In
Flink, a bounded-out-of-orderness strategy sets the watermark to (max event time seen − bound). When the
watermark passes a window's end, the window fires.

| Watermark bound | Freshness | Late-event rate | Notes |
|---|---|---|---|
| 5 s | best | higher during consumer lag spikes | fine if most lag is pipeline lag and partitions progress evenly |
| 30 s | ~1 min to results | low | a good default when event time = tracker time |
| 10 min | poor | near zero | pacing would react too slowly |

Late events are a policy decision, not an accident:

1. **Allowed lateness** (for example 10 minutes): the window state stays around after firing, and a
   late click triggers an updated result, which is upserted again. Because the sink upserts the full
   window value (not a delta), re-firing is safe.
2. **Beyond allowed lateness:** send the event to a side output (`clicks.late`). Don't drop it
   silently. The batch job counts it in the final numbers, and the late-event rate is a monitored SLI.
3. **Idle partitions:** if one Kafka partition receives no events, its watermark doesn't advance and
   holds back the whole job's watermark (an operator takes the minimum of its inputs). Configure
   source idleness detection so idle partitions are excluded.

This is the model from Google's Dataflow paper and Tyler Akidau's "Streaming 101" essay, and it is
worth understanding from those sources: *what* you compute, *where* in event time, *when* in
processing time you emit, and *how* refinements relate.

### 7.2 Exactly-once: what it really means here

"Exactly-once" in stream processing means **each input event affects the final state and output
exactly once, even with failures and replays**. Physically, events are processed more than once after
a failure. The system makes the replays invisible. There are three ingredients, and a weakness in any
one breaks the guarantee:

1. **Replayable source.** Kafka offsets are recorded in Flink's checkpoint, so after a failure the job
   rewinds to exactly where the checkpoint was taken.
2. **Consistent state snapshots.** Flink's checkpoints inject barriers into the stream and snapshot
   all operator state (window contents, dedup sets) consistently with the source offsets. On restore,
   state and offsets match, so nothing is double-counted in state.
3. **Idempotent or transactional sink.** Output written between the last checkpoint and the crash will
   be written again after the replay.

=== "Idempotent upsert sink"
    Write the window's *absolute value* keyed by `(window_start, ad_id, dims)`. A replay rewrites the
    same row with the same value. It is simple, low latency (results visible as soon as the window
    fires), and works with any store that supports upserts. **Requirement:** the computation must be
    deterministic. If an upsert can land between two versions, readers may briefly see an
    older value. Never emit deltas ("+3 clicks") to an upsert sink.

=== "Transactional (two-phase commit) sink"
    Flink pre-commits a sink transaction (for example a Kafka transaction) on each checkpoint and
    commits it when the checkpoint completes. Downstream consumers read with `read_committed`, so they
    never see uncommitted output from a failed attempt. It works for append-only outputs, such as a topic
    of aggregate records feeding several systems. **Cost:** output is visible only after the checkpoint
    commits, so end-to-end latency is at least the checkpoint interval. Uber's ad-event pipeline (2021)
    reports exactly this trade-off and ran with a 2-minute checkpoint interval instead of 10 minutes.

**Dedup is a separate problem from exactly-once processing.** Flink's guarantee covers duplicates
*created by failure recovery*. It does nothing about the same click arriving twice from the source
(a user double-tapping, a tracker retry, a producer retry). That is what the `click_id` dedup state
handles: `keyBy(click_id)`, a `ValueState<Boolean>` with a 24-hour TTL, emitting only the first
occurrence. Because this state is checkpointed, dedup is itself exactly-once across failures. Uber's
pipeline generates a UUID per aggregated record and uses it as the dedup key downstream as well, which
is the same idea applied at the next hop.

!!! warning "The duplicate that outlives the TTL"
    A dedup TTL of 24 hours means a click replayed 3 days later (for example, from a restored spool)
    is counted again. Choose the TTL from the maximum plausible redelivery delay, *and* reject events
    whose event time is older than the TTL at the stream layer. Send them to the late side output for
    the batch job. The batch job has its own edge: two copies received at 23:59:59 and 00:00:02 land
    in different days, so deduplicate each day against the previous days' click ids as well (the
    redelivery horizon), and let the earliest receipt win.

### 7.3 Fraud and invalid traffic

Invalid clicks are inevitable: bots, click farms, competitors burning budgets, accidental
double-clicks. Design the plumbing, not the model:

- **Inline, cheap rules (milliseconds):** signature checks, known bot user agents, data-center IP
  ranges, per-IP/per-device click rate limits (sliding windows in keyed state), clicks without a
  matching impression, clicks faster than humanly possible after the impression.
- **Asynchronous ML scoring:** Flink's async I/O calls a scoring service with a timeout. On timeout,
  default to "valid but flagged", so that a slow model doesn't stall the pipeline.
- **Offline, heavier analysis:** the batch job can look at a whole day (coordinated patterns across
  thousands of IPs) and reclassify clicks. That is one more reason invoices come from batch.

Never delete invalid clicks. Count them in `invalid_clicks`, keep the raw events and the reason code.
Advertisers and auditors will ask why a click wasn't billed, and you need the answer.

Google's Photon paper describes a related production problem: joining ad clicks with the queries that
produced them, across datacenters, with each click joined at most once, because double processing
means double-charging. It used a Paxos-replicated registry of processed event ids. That is the same
"exactly-once via a durable dedup registry" idea at planetary scale.

### 7.4 Hot ads and skew

`keyBy(ad_id)` sends all clicks of one ad to one subtask. An ad during a major sports event may get
5–10% of all clicks, which is more than one subtask can handle. Mitigations:

1. **Two-phase (local-global) aggregation:** pre-aggregate per subtask for a few seconds keyed by
   `(ad_id, subtask)` or `(ad_id, random salt 0..15)`, then sum partials keyed by `ad_id`. The hot key's
   load on the final stage drops by roughly the pre-aggregation factor. Flink SQL can apply this
   optimization automatically for many aggregations.
2. **Key Kafka by `click_id`, not `ad_id`,** so the source partitions are uniform. The shuffle to `ad_id`
   happens inside Flink, after the expensive per-event work (dedup, fraud) has been spread evenly.
3. **Monitor per-subtask busy time and backpressure,** not just job-level lag. Skew shows up as one
   red subtask.

### 7.5 Reconciliation: lambda, kappa and the source of truth

| Architecture | How it works | Strengths | Weaknesses |
|---|---|---|---|
| **Lambda** | Stream layer for fresh, preliminary numbers. Batch layer recomputes from raw data and overwrites. | Batch is simple and auditable, and can use better fraud models. Bugs fixed by rerunning batch. | Two codebases to keep in sync. Discrepancies need explaining. |
| **Kappa** | One streaming codebase. Reprocessing = replaying the log through a new job version into a new output table, then switching readers. | One logic path. Fewer discrepancies. | Needs long log retention (tiered storage or replay from archive). A replay of weeks of data must be fast. |
| **Hybrid (recommended)** | Kappa-style shared logic (same library or SQL in Flink and Spark), plus a daily batch run over the archive as the billing record | Same code, independent execution, auditable invoice path | Still two runtimes to operate |

**Decision:** for billing, keep a batch "close the books" step. Reasons a principal gives: the money
number must be reproducible from immutable inputs; fraud classification improves with hindsight; and
an independent computation is your best detector of stream bugs. Concretely:

1. The hourly and daily batch job recomputes from raw Parquet: exact dedup over the whole day plus a
   lookback across midnight, fraud v2, aggregation.
2. A reconciliation job compares stream and batch per `(advertiser, ad, hour)`. Differences above a
   threshold (for example 0.1% or 10 clicks) open an alert with a breakdown: late events, dedup
   differences, fraud reclassification, or a bug.
3. Batch results are written as `FINAL` with a `pipeline_version` and override preliminary rows. The
   day's invoice is generated from `FINAL` only, after a closing delay (for example T+6 hours), so
   that late data is included.
4. Corrections after an invoice are issued as credits or adjustments, never by silently rewriting
   history. Google's Mesa paper describes this as atomic, versioned updates to an ads warehouse.

Jay Kreps' "Questioning the Lambda Architecture" is the canonical argument for kappa. Read it and be
ready to explain why billing often keeps a batch step anyway. See also
[Data Pipelines](../patterns/data-pipelines.md) and [Event-Driven, CQRS & Event Sourcing](../patterns/event-driven.md).

### 7.6 Privacy: what the click log is allowed to hold

Click logs are personal data in most jurisdictions: an IP address, even hashed, plus a user agent and a
timestamp can single out a person. Three design consequences:

- **Retention per field, not per table.** Billing needs `click_id`, ad, time and price for a year or
  more. Fraud models need IP and user agent for weeks. Keep the identifying fields in a separate
  column group or table with a shorter TTL, and use a keyed, rotated hash, because a plain hash of an
  IPv4 address is reversible by brute force.
- **Erasure must not break invoices.** Delete or null the identifying fields and keep the billing fact.
  In an immutable archive that means rewriting files or crypto-shredding; see
  [the lakehouse deletion path](data-lakehouse.md#73-row-level-changes-merge-deletes-and-cdc).
- **Click counting is first-party, conversion attribution is not.** This design needs no third-party
  cookies: the signed `click_id` travels in the URL. Attribution (out of scope here) is where browsers
  matter. Chrome kept third-party cookies as a user choice, and Google retired most of the Privacy
  Sandbox: its [status page](https://privacysandbox.google.com/overview/status) (December 2026) lists
  Attribution Reporting, Topics and Protected Audience as removed from Chrome. Safari and Firefox
  restrict cross-site cookies by default. So attribution systems rely on first-party click ids and
  server-to-server conversion uploads, with consent, rather than on one browser API.

## 8. Scaling and evolution

| Stage | Volume | Design | What breaks first |
|---|---|---|---|
| **v1** | 1M clicks/day | Tracker writes clicks to a relational table. Hourly SQL `GROUP BY` into a summary table. Dashboards query the summary. | The write table grows. Dedup via a unique index works until write throughput saturates the primary. |
| **v2** | 100M clicks/day | Kafka intake, stream job with minute windows, OLAP store, daily batch recompute from archive | Late data and duplicates become visible in invoices, which forces the dedup and reconciliation discipline |
| **v3** | 1B+ clicks/day | Everything in this page: event time and watermarks, checkpointed dedup state, two-phase aggregation, hybrid reconciliation, multi-AZ trackers with spools | Hot ads, state size during replays, OLAP query cost from heavy advertisers |
| **v4** | Multi-region | Trackers in every region write to regional Kafka. Regional stream jobs. Global aggregation from regional outputs. Dedup is regional because `click_id` is routed to its serving region. | Cross-region consistency of totals and failover without double counting (fence by region and window) |

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Kafka unavailable for the tracker | Clicks could be lost (lost revenue) | Producer error rate, spool size | Local durable spool on trackers, multi-AZ Kafka, alert on spool growth |
| Flink job crash | Results stall, then replay | Job restarts, checkpoint age | Restore from checkpoint, idempotent or transactional sink, alerts on checkpoint failures |
| Checkpoints failing repeatedly (state too large, slow storage) | Restart replays hours of data | Checkpoint duration and size metrics | Incremental RocksDB checkpoints, state TTL, scaling parallelism |
| Consumer lag during a spike | Stale pacing leads to budget overspend | Lag in seconds of event time | Autoscale Flink. Pacing applies a safety margin when data is stale. |
| Hot ad saturates one subtask | Backpressure for the whole job | Per-subtask busy time | Two-phase aggregation, key salting |
| Watermark stalls (idle partition, one slow source) | No windows fire. Dashboards freeze. | Watermark lag metric | Source idleness, alert on watermark age |
| Late-event flood (an upstream backlog released) | Many events past allowed lateness | Late side-output rate | Batch counts them. Temporary increase in allowed lateness. |
| Duplicate clicks (retries, spool replays) | Overbilling | Dedup hit rate, batch-vs-stream diff | `click_id` dedup state with TTL ≥ max redelivery delay. Batch whole-day dedup. |
| Logic bug in aggregation | Wrong numbers everywhere | Reconciliation diff spikes | Fix, then reprocess from raw archive into a new version and swap. Invoices only from `FINAL`. |
| OLAP node loss | Queries degraded | Query error rate | Replicated segments. Rebuild from Kafka or the archive. |
| Clock skew on tracker hosts | Clicks in the wrong minute or day | NTP offset monitoring | Alert and quarantine hosts with skew. Batch can re-window from Kafka append time if needed. |
| Advertiser floods the query API | Dashboards slow for others | Per-tenant query cost | Query cost limits, caching, pre-aggregated rollups |

Observability for this system centers on data-quality SLIs as well as service SLIs: end-to-end
freshness (now − watermark), late-event rate, dedup hit rate, invalid-click rate by reason,
stream-vs-batch discrepancy, and per-advertiser totals compared with the previous day. See
[Observability](../operations/observability.md) and [Metrics & Monitoring](metrics-monitoring.md).

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why / when to switch |
|---|---|---|---|
| Event time source | Tracker receipt time | Device time | Device clocks are unreliable and attacker-controlled. Device time is useful as a fraud signal. |
| Window | 1-minute tumbling | Sliding or session windows | Tumbling windows are additive (roll up to hour and day by summing). Sliding windows are for alerting, not billing. |
| Dedup | Exact keyed state with TTL | Bloom filter | A Bloom false positive drops a real click. Use a Bloom filter only as a pre-check. |
| Sink semantics | Idempotent upsert of absolute values | Transactional 2PC | Upsert has lower latency. Choose 2PC for append-only outputs with several consumers. |
| Source of billing truth | Batch over the raw archive | Stream only (kappa) | Kappa when the stream is trusted, retention is long, and fraud logic doesn't need hindsight |
| Aggregate store | Real-time OLAP (Pinot/Druid/ClickHouse) | Wide-column KV with pre-computed group-bys | KV when query shapes are fixed and QPS is very high |
| Hot keys | Local-global aggregation | Dedicated partitions for known hot ads | Dedicated routing when hot ads are known in advance (scheduled big events) |

!!! tip "Principal's lens"
    - **Separate "fast" from "final" in the product, not just in the architecture.** Pacing needs
      fresh approximate numbers. Invoices need final exact ones. Labeling every number with its
      status and watermark is cheaper than any amount of pipeline engineering spent on making the
      stream perfect.
    - **The raw log is the asset.** Immutable, replayable raw events in cheap storage turn every bug
      into "reprocess and compare" instead of "we lost the data". Protect the archiver as carefully as
      the billing database.
    - **Exactly-once is a property of the whole pipeline, including its edges.** Most real double
      counting comes from the edges: client retries, spool replays, non-idempotent sinks, backfills
      written on top of live data. Draw every hop and name its dedup key.
    - **Reconciliation is a product feature for finance and sales.** Someone will ask why yesterday's
      number changed. Automate the explanation (late events, fraud reclassification) before the
      first escalation.
    - **Cost lives in state and queries.** Dedup state and minute-level OLAP storage dominate.
      Retention tiers (minute data for 90 days, hourly after) and TTLs pay for themselves. See
      [Capacity, Performance & Cost](../operations/capacity-cost.md).

## 11. Interview follow-ups

??? question "Why not simply increment a counter in Redis per (ad, minute) on every click?"
    It's fast but not correct under failure: a retry after a timeout increments twice, a crash loses
    in-flight increments, and there is no way to replay or audit. You also can't deduplicate without
    storing click ids, can't apply fraud classification after the fact, and can't fix a bug by
    recomputing. Counters are fine as a cache for pacing, but not as a billing record.

??? question "How does Flink achieve exactly-once if events are reprocessed after a crash?"
    Checkpoints snapshot operator state and Kafka offsets consistently (using barriers). On failure,
    state is restored and the source rewinds to the matching offsets, so state reflects each event
    once. Output to external systems is made exactly-once either by idempotent upserts of
    deterministic values or by two-phase commit tied to checkpoint completion. Duplicates in the
    *input* are a separate problem, solved by deduplicating on `click_id`.

??? question "A partner sends us a batch of clicks from 3 days ago. What happens?"
    They are past the stream's allowed lateness and possibly past the dedup TTL, so the stream routes
    them to the late side output without counting them. The batch job for those days reprocesses with
    whole-day dedup, produces new `FINAL` versions, and the reconciliation shows the change. If those
    days were already invoiced, the difference becomes an adjustment on the next invoice.

??? question "How do you choose the watermark delay?"
    Measure the distribution of (arrival time − event time). With tracker time as event time, the
    delay is mostly pipeline lag, so 30 s typically covers p99.9 in steady state. Trade freshness for
    lateness: pacing wants fast results, and allowed lateness plus batch reconciliation cover the tail.
    Monitor the late-event rate. If it rises, the bound or the infrastructure needs attention.

??? question "How would you let advertisers query arbitrary dimensions quickly?"
    Use a columnar OLAP store partitioned by time, with pre-aggregated rollups (minute → hour → day)
    and indexes on common filters (advertiser, campaign). Push tenant filters into every query. Cache
    repeated dashboard queries. For very large advertisers, materialize their common views. Avoid
    computing aggregates on the fly from raw events in the query path.

??? question "How do you handle a bug that over-counted clicks for 6 hours yesterday?"
    Fix the code, then reprocess the affected hours from the raw archive (or replay Kafka if retained)
    into a new `pipeline_version`. Diff it against the old version, swap readers atomically, and
    generate adjustments for any invoiced amounts. Afterwards, add a reconciliation check that would
    have caught it within an hour. The ability to do this is why the raw log and versioned outputs
    exist.

??? question "Lambda or kappa? Defend your choice."
    For billing, use shared logic with a batch "close the books" step: invoice numbers must be
    reproducible from immutable inputs, fraud detection improves with a whole day's data, and an
    independent computation detects stream bugs. For pure analytics without money at stake, kappa
    (one streaming path with replay-based reprocessing) is simpler and avoids two codebases.

## References

- Akidau et al., [The Dataflow Model](https://www.vldb.org/pvldb/vol8/p1792-Akidau.pdf), VLDB 2015: event time, windows, watermarks and triggers.
- Tyler Akidau, [Streaming 101: The world beyond batch](https://www.oreilly.com/radar/the-world-beyond-batch-streaming-101/).
- [Apache Flink: Timely Stream Processing](https://nightlies.apache.org/flink/flink-docs-stable/docs/concepts/time/): event time, watermarks and lateness.
- [An Overview of End-to-End Exactly-Once Processing in Apache Flink (with Apache Kafka, too!)](https://flink.apache.org/2018/02/28/an-overview-of-end-to-end-exactly-once-processing-in-apache-flink-with-apache-kafka-too/): the two-phase commit sink.
- Uber Engineering, [Real-Time Exactly-Once Ad Event Processing with Apache Flink, Kafka, and Pinot](https://www.uber.com/blog/real-time-exactly-once-ad-event-processing/).
- Ananthanarayanan et al., [Photon: Fault-tolerant and Scalable Joining of Continuous Data Streams](https://research.google/pubs/pub41318/), SIGMOD 2013.
- Gupta et al., [Mesa: Geo-Replicated, Near Real-Time, Scalable Data Warehousing](https://research.google/pubs/pub42851/), VLDB 2014.
- Jay Kreps, [Questioning the Lambda Architecture](https://www.oreilly.com/radar/questioning-the-lambda-architecture/).
- Related on this site: [Data Pipelines](../patterns/data-pipelines.md), [Queues, Pub/Sub & Logs](../building-blocks/messaging.md), [Distributed Transactions](../distributed/distributed-transactions.md), [Leaderboard & Top-K](leaderboard-top-k.md), [Kafka](../papers/kafka.md).
