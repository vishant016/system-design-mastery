# Data Pipelines: Batch & Streaming

!!! abstract "In one minute"
    Production databases are built for many small transactions (OLTP); analytics needs huge scans over
    history (OLAP). Data pipelines move and reshape data between the two. **Batch** pipelines (Spark,
    orchestrated by Airflow) process bounded datasets on a schedule: simple, cheap, easy to rerun, but
    hours stale. **Streaming** pipelines (Flink, Kafka Streams) process unbounded event streams
    continuously: fresh to the second, but you must reason about event time, late data, state and
    exactly-once semantics. Change data capture gets data out of databases without dual writes; columnar
    formats (Parquet) and open table formats (Iceberg, Delta, Hudi) make the lake fast and transactional.
    Design every job to be idempotent and replayable, because you will rerun it.

## Why it matters

Every product of meaningful scale ends up with a data platform: dashboards, billing, fraud detection,
recommendations, ML training sets, ad attribution, compliance reports. These consume more engineering
time and infrastructure than many of the user-facing services, and data correctness bugs are uniquely
costly: a double-counted click is a billing error; a dropped late event is a wrong invoice.

In interviews, pipelines appear directly ("design ad click aggregation", "design a metrics system",
"top-K trending") and indirectly whenever you say "and then we send it to analytics". Knowing event
time from processing time, and how exactly-once actually works, is a strong senior signal.

## Core ideas

### OLTP vs OLAP

| Dimension | OLTP (operational) | OLAP (analytical) |
|---|---|---|
| Typical query | Fetch or update one order by ID | Revenue by country by week for 3 years |
| Rows touched per query | 1–100 | Millions to billions |
| Latency target | Milliseconds | Seconds to minutes |
| Concurrency | Thousands of small transactions | Tens of large queries |
| Storage layout | Row-oriented, B-tree indexes | Column-oriented, compressed, partitioned |
| Schema | Normalized (3NF) | Denormalized star or snowflake schema, wide tables |
| Examples | Postgres, MySQL, DynamoDB, Spanner | BigQuery, Snowflake, Redshift, ClickHouse, Trino over a lake |

Running analytics directly on the OLTP primary is the first anti-pattern every company hits: one
analyst's full-table scan evicts the buffer cache and production latency spikes. The fix is to copy data
out, which is what pipelines are. See [relational databases](../building-blocks/databases-relational.md).

### Batch processing: MapReduce to Spark

**MapReduce** (Google, 2004; see [GFS & MapReduce](../papers/gfs-mapreduce.md)) made large-scale batch
processing accessible: you write a `map` function (record to key-value pairs) and a `reduce` function
(key plus all values to output), and the framework handles partitioning, the shuffle (grouping by key
across machines), fault tolerance (re-run failed tasks; inputs are immutable) and data locality. Its
weakness was that every stage wrote to and read from the distributed file system, so multi-stage jobs
were disk-bound.

**Spark** ([Zaharia et al., NSDI 2012](https://www.usenix.org/conference/nsdi12/technical-sessions/presentation/zaharia))
generalized this to a **DAG of stages** over resilient distributed datasets (RDDs) and later DataFrames.
Intermediate data stays in memory where possible, a query optimizer plans the DAG, and lost partitions are
recomputed from lineage. Key mechanics to understand:

- **Narrow vs wide transformations.** `filter` and `map` work partition by partition (narrow). `groupBy`,
  `join` and `distinct` need a **shuffle** (wide): every task sends data to every other task over the
  network. Shuffles dominate cost; minimizing them is most of Spark tuning.
- **Skew.** If one key (say, a celebrity's user ID) has 1,000x more records than average, one task gets
  1,000x the work and the whole stage waits for it. Fixes: salting hot keys, broadcast joins for small
  tables, adaptive query execution.
- **Partition sizing.** Aim for tasks processing roughly 100 MB–1 GB each; too small and scheduling
  overhead dominates; too large and tasks spill to disk or run out of memory.

**Orchestration.** Real pipelines are DAGs of many jobs: ingest, clean, join, aggregate, export.
[Apache Airflow](https://airflow.apache.org/docs/apache-airflow/stable/index.html) (and alternatives such
as Dagster or Prefect) schedules these DAGs, tracks dependencies, retries failed tasks and supports
**backfills** (running the DAG for past dates). The single most important rule for orchestrated tasks:
**each task must be idempotent and parameterized by its logical date**, writing to a deterministic output
partition that it fully overwrites. Then retries and backfills are safe by construction.

Know exactly which date you get. In Airflow 2, a `@daily` run received the *previous* day, whose data was
complete. In Airflow 3, a plain cron schedule uses a
[trigger timetable](https://airflow.apache.org/docs/apache-airflow/stable/core-concepts/dag-run.html) by
default, so the midnight run receives the day that is *just starting*, and the task below would write an
empty partition. Use `CronDataIntervalTimetable` for "process the day that ended", or subtract a day
explicitly.

```python
# Airflow-style task: idempotent, writes exactly one partition
def build_daily_revenue(ds: str):          # ds = logical date, e.g. "2026-12-25"
    spark.sql(f"""
        INSERT OVERWRITE TABLE gold.daily_revenue PARTITION (dt = '{ds}')
        SELECT country, SUM(amount_usd) AS revenue
        FROM silver.orders
        WHERE dt = '{ds}' AND status = 'COMPLETED'
        GROUP BY country
    """)
```

### Stream processing

A stream processor runs continuously over an unbounded input, typically a Kafka topic (see
[messaging](../building-blocks/messaging.md)), maintaining state and emitting results as data arrives.

| Engine | Deployment model | State | Strengths |
|---|---|---|---|
| [Kafka Streams](https://kafka.apache.org/documentation/streams/) | A library inside your service; scales with Kafka partitions | Local RocksDB, backed up to Kafka changelog topics | No separate cluster; natural for Kafka-in, Kafka-out services |
| [Apache Flink](https://nightlies.apache.org/flink/flink-docs-stable/docs/concepts/time/) | A dedicated cluster (job manager plus task managers) | Large keyed state (local RocksDB; Flink 2 adds an experimental [remote-state backend](https://nightlies.apache.org/flink/flink-docs-stable/docs/ops/state/disaggregated_state/)) with distributed checkpoints | Rich event-time semantics, very large state, low latency |
| [Spark Structured Streaming](https://spark.apache.org/docs/latest/structured-streaming-programming-guide.html) | Micro-batches on a Spark cluster; [real-time mode](https://spark.apache.org/docs/latest/streaming/real-time-mode.html) since 4.1 for lower latency | Checkpointed state store | Same API as batch; good when latency of seconds is fine. Real-time mode supports only some stateful queries (from 4.3) |
| Managed (Google Dataflow, Amazon Managed Service for Apache Flink) | Fully managed | Managed | Less ops; vendor coupling |

#### Event time vs processing time

**Event time** is when something happened (the click). **Processing time** is when your pipeline sees
it. They differ, sometimes by a lot: a phone in airplane mode uploads clicks hours later; a consumer
restart delays a partition by minutes. If you aggregate "clicks per minute" by processing time, a
five-minute consumer outage produces a zero followed by a spike, and the numbers change every time you
reprocess. Aggregate by event time and the answer is deterministic regardless of when data arrives.
This is the central insight of Google's
[Dataflow Model paper (VLDB 2015)](https://www.vldb.org/pvldb/vol8/p1792-Akidau.pdf).

#### Windows

| Window | Definition | Example use |
|---|---|---|
| Tumbling | Fixed size, non-overlapping: [12:00, 12:01), [12:01, 12:02) | Clicks per ad per minute for billing |
| Sliding (hopping) | Fixed size, advancing by a smaller step; windows overlap | "Last 5 minutes, updated every 30 s" for alerting |
| Session | Per key, closed after a gap of inactivity | User sessions: events until 30 minutes of silence |
| Global | One window per key with custom triggers | Running totals, custom logic |

Each event belongs to exactly one tumbling window, to (size / step) sliding windows, and to one session
window whose boundaries depend on the data, which is why session windows must merge as events arrive.

#### Watermarks and late data

With event time, when is the 12:00–12:01 window *done*? You can never be sure no more 12:00 events are
coming. A **watermark** is the pipeline's assertion that "event time has progressed to T; I do not expect
earlier events". When the watermark passes the end of a window, the window fires.

Watermarks are usually heuristic: for example, "the maximum event time seen minus 30 seconds of allowed
out-of-orderness". The trade-off is explicit:

- **Aggressive watermark** (small delay): low latency, more events arrive late.
- **Conservative watermark** (large delay): more complete, results later.

For events that arrive after the watermark, choose a policy:

1. **Drop** them (count the drops as a metric; never drop silently).
2. **Allowed lateness**: keep window state for an extra period and emit **updated** results, so
   downstream consumers must handle corrections (upserts, not appends).
3. **Side output** them to a separate stream for a batch correction job.

```mermaid
sequenceDiagram
    participant S as Source partition
    participant W as Window 12:00-12:01
    participant O as Output
    S->>W: click at 12:00:10 (arrives 12:00:11)
    S->>W: click at 12:00:50 (arrives 12:01:05)
    Note over W: watermark = max event time - 30s
    S->>W: event at 12:01:35 moves watermark to 12:01:05
    W->>O: fire window 12:00-12:01 with count 2
    S->>W: click at 12:00:40 (arrives 12:02:30, late)
    alt within allowed lateness
        W->>O: emit corrected count 3 (upsert)
    else beyond allowed lateness
        W->>O: route to late-data side output
    end
```

A classic watermark bug: an **idle partition** produces no events, so its watermark never advances, and
because the operator's watermark is the minimum across inputs, every window stalls. Engines provide idle
source detection; configure it.

#### State and checkpoints

Aggregations, joins and deduplication require state: counts per key per window, the last seen value per
user, a set of seen event IDs. This state can reach terabytes, so it lives in a local embedded store
(RocksDB) partitioned by key, and is made fault tolerant by **checkpoints**: consistent snapshots of all
operator state plus the source offsets they correspond to.

Flink uses **asynchronous barrier snapshotting**
([Carbone et al., 2015](https://arxiv.org/abs/1506.08603)), a variant of the Chandy-Lamport algorithm:
the sources inject barrier markers into the stream; when an operator has received the barrier on all
inputs, it snapshots its state (asynchronously, to object storage) and forwards the barrier. When all
sinks acknowledge, the checkpoint is complete. On failure, every operator restores the last completed
checkpoint and the sources rewind to the recorded offsets, so the pipeline's internal state reflects
each event exactly once. See Flink's
[fault tolerance guide](https://nightlies.apache.org/flink/flink-docs-stable/docs/learn-flink/fault_tolerance/).

#### Exactly-once, precisely

"Exactly-once" in stream processing means **exactly-once effect on state and output**, not that each event
is physically processed once (after a failure, events since the last checkpoint are reprocessed). The
end-to-end guarantee needs three parts:

1. **Replayable source**: Kafka offsets that can be rewound.
2. **Consistent state snapshots**: checkpoints that capture state together with source offsets.
3. **A sink that cannot double-apply**, one of:
    - **Transactional sink**: output is written inside a transaction that commits only when the
      checkpoint completes (two-phase commit). Kafka transactions do this for Kafka-to-Kafka pipelines
      ([Confluent: exactly-once in Kafka](https://www.confluent.io/blog/exactly-once-semantics-are-possible-heres-how-apache-kafka-does-it/)).
      Downstream readers must use `read_committed` isolation.
    - **Idempotent sink**: writes are upserts keyed by a deterministic ID (window + key), so replays
      overwrite rather than add.

The costs: output becomes visible only at checkpoint boundaries (latency equals the checkpoint interval,
often 10 s to a minute), and transactions add overhead. Any side effect outside this loop (calling an
external API from inside the operator) is not covered; make it idempotent separately.

### Lambda vs Kappa

**Lambda architecture** runs two pipelines: a batch layer that periodically recomputes accurate results
from all history, and a speed layer (streaming) that provides approximate recent results; a serving layer
merges them. It was a response to early stream processors that could not be trusted for correctness.

**Kappa architecture** (Jay Kreps,
[Questioning the Lambda Architecture](https://www.oreilly.com/radar/questioning-the-lambda-architecture/),
2014) uses a single streaming pipeline; to reprocess, you replay the log from the beginning through new
code into a new output table, then switch readers over.

| | Lambda | Kappa |
|---|---|---|
| Codebases | Two (batch and streaming), must agree | One |
| Correctness | Batch layer repairs stream errors | Stream engine must be correct (modern engines are) |
| Reprocessing | Rerun batch | Replay the log; requires long retention or lake-backed replay |
| Operational cost | Two systems | One system, but replays need burst capacity |
| Fits | Heavy historical recomputation; ML feature backfills | Most new event pipelines |

In practice many platforms are a pragmatic hybrid: streaming for fresh results, plus batch jobs over the
lake for reconciliation, billing finalization and backfills. The
[ad click aggregation case study](../case-studies/ad-click-aggregation.md) shows this: streaming for
near-real-time dashboards, a batch reconciliation pass for billing-grade numbers.

### Change data capture and the dual-write problem

To get data out of an OLTP database into Kafka or the lake, the tempting approach is for the application
to write to the database and *also* publish an event. That is a **dual write**: two independent systems,
no shared transaction, so a crash or partial failure leaves them inconsistent (see the
[outbox pattern](event-driven.md)). **Change data capture (CDC)** avoids it by reading the database's own
commit log.

| CDC approach | How | Pros | Cons |
|---|---|---|---|
| Query-based (polling) | `SELECT ... WHERE updated_at > :last` every N seconds | Simple, no special access | Misses deletes and intermediate updates; adds load; needs reliable `updated_at` |
| Trigger-based | DB triggers write changes to a shadow table | Captures everything | Write amplification on the OLTP path; fragile |
| Log-based | Read the replication log (MySQL binlog, Postgres WAL via logical decoding) | Every committed change, in commit order, with low latency and negligible query load | Needs replication privileges; schema changes must be handled; log retention matters |

Log-based CDC with [Debezium](https://debezium.io/documentation/reference/stable/index.html) is the common
open-source choice: it takes an initial consistent snapshot of each table, then streams row-level change
events (before and after images) into Kafka topics, keyed by primary key so per-row ordering is preserved.

Two cautions. First, raw CDC exposes your internal table schema to every consumer; for cross-team
contracts, publish curated domain events (outbox) and reserve raw CDC for replication and analytics.
Second, if the CDC connector falls behind longer than the database retains its log (or a Postgres
replication slot pins WAL until the disk fills), you must re-snapshot. Monitor connector lag and slot size.

### Storage: lake, warehouse, lakehouse

| | Data lake | Data warehouse | Lakehouse |
|---|---|---|---|
| Storage | Files (Parquet, ORC, JSON) on object storage | Proprietary managed storage | Parquet files on object storage plus a table format |
| Compute | Any engine (Spark, Trino, Flink) | The warehouse's engine | Any engine that speaks the table format |
| Transactions | None; readers can see half-written data | Full ACID | ACID via table metadata |
| Schema | Schema-on-read; drift-prone | Enforced | Enforced, with evolution |
| Cost | Cheapest storage | Highest per TB, simplest to use | Lake-like storage cost |
| Who can read it | Anyone with file access | Mostly the warehouse, though major ones now also query Iceberg tables | Every engine that supports the format |
| Typical products | S3/GCS/ADLS + Hive layout | BigQuery, Snowflake, Redshift | [Iceberg](https://iceberg.apache.org/), [Delta Lake](https://delta.io/), [Hudi](https://hudi.apache.org/) |

**How open table formats work.** A table is a set of immutable data files plus a tree of metadata files
that list which data files belong to each **snapshot**. A write creates new data files and a new metadata
file, then atomically swaps a single pointer (in a catalog) from the old snapshot to the new one. That
pointer swap gives you atomic commits, snapshot isolation for readers, optimistic concurrency between
writers, **time travel** (query an older snapshot), schema evolution by column ID rather than by name,
and row-level deletes and updates (via copy-on-write rewrites or, in Iceberg format version 3, compact
deletion vectors that replace position delete files). Iceberg's
[table spec](https://iceberg.apache.org/spec/) is readable and worth skimming. Before you adopt a format
version, check that *every* engine reading the table supports it; the slowest engine sets your version.
The catalog holds that pointer, so it is a tier-0 dependency: prefer one that speaks the Iceberg REST
protocol, and decide who runs compaction and snapshot expiry (managed options such as
[Amazon S3 Tables](https://aws.amazon.com/s3/features/tables/) do both). The lakehouse idea is
argued in the CIDR 2021 paper
[Lakehouse: A New Generation of Open Platforms](https://www.cidrdb.org/cidr2021/papers/cidr2021_paper17.pdf).

### Columnar formats: why Parquet is fast

[Parquet](https://parquet.apache.org/docs/file-format/) stores a file as **row groups** (for example,
128 MB of rows), and within each row group, each **column** contiguously, divided into pages. Three
effects make analytical scans fast:

1. **Projection.** A query that touches 3 of 50 columns reads roughly 3/50 of the bytes.
2. **Compression.** Values in one column are similar (same type, often repeated), so encodings work
   extremely well: dictionary encoding for low-cardinality strings, run-length and bit-packing for
   repeated small integers, delta encoding for timestamps, then a general codec (Snappy, Zstd). 5–10x
   compression versus raw row data is common.
3. **Skipping.** Each row group and page stores min/max statistics (and optionally Bloom filters), so a
   predicate like `country = 'BR' AND ts > X` can skip whole row groups without reading them.

The idea traces back to Google's [Dremel](https://research.google/pubs/dremel-interactive-analysis-of-web-scale-datasets-2/)
paper, whose nested columnar encoding Parquet adopted.

Worked example: an events table with 1 billion rows per year, 50 columns, about 8 bytes per value on
average, is \( 10^9 \times 50 \times 8 = 400 \) GB in row form. A query for one day over 3 columns:

$$
\underbrace{\frac{10^9}{365}}_{\text{date partition}} \times \underbrace{3 \times 8}_{\text{projected columns}} \approx 66 \text{ MB raw} \;\to\; \approx 13 \text{ MB at 5x compression}
$$

That is a 30,000x reduction in bytes read compared with scanning the row-oriented table, before any
min/max skipping.

### Partitioning, file sizing and the small-files problem

Lake tables are laid out in partitions, almost always by **date** (and sometimes hour or a low-cardinality
dimension): `events/dt=2026-12-25/hour=13/part-0001.parquet`. Date partitioning matches the dominant
access pattern (recent data, time ranges), makes retention a cheap "drop partition", and makes backfills
natural ("rewrite dt=2026-12-25").

The path layout above is the Hive style, where queries must filter on the partition column itself. Iceberg
uses **hidden partitioning**: it derives the partition from a column (`day(event_time)`), so a filter on
`event_time` prunes automatically and the scheme can change later without rewriting old data.

Rules of thumb:

- **Target file sizes of roughly 128 MB to 1 GB.** Streaming writers that commit every minute produce
  thousands of tiny files; query planning and object-store requests then dominate. Run **compaction** jobs
  that rewrite small files into large ones.
- **Do not over-partition.** Partitioning by `user_id` creates millions of tiny partitions. Use
  clustering, sorting or bucketing inside partitions for high-cardinality columns instead.
- **Partition by event date, not ingestion date,** when queries filter on event time; keep an ingestion
  timestamp column for incremental processing of late data.

### Backfills and reprocessing

You will reprocess: a bug in yesterday's logic, a new metric that needs two years of history, a late
upstream dataset. Make it routine:

- **Idempotent, partition-scoped writes** (`INSERT OVERWRITE` one partition) so reruns replace, never
  append.
- **Deterministic logic**: no `now()` inside transformations; use the logical date parameter. Pin
  reference data to a snapshot.
- **Immutable raw layer**: keep raw input (the "bronze" layer) long enough to rebuild everything
  downstream.
- **Capacity planning**: a two-year backfill is 730 daily runs; run them in parallel with a concurrency
  cap so you do not starve production jobs.
- **Write-audit-publish**: write the backfill to a staging branch or table, validate, then atomically
  publish (table formats support branches or snapshot swaps).
- **Streaming reprocessing**: replay from Kafka if retention allows, or from the lake into a new output
  version, then cut readers over (Kappa style).

### Data quality and data contracts

Data bugs are silent: the pipeline succeeds and the numbers are wrong. Defenses:

- **Contracts at the source.** The producing team owns the schema and semantics of what it publishes
  (fields, types, units, nullability, meaning) and versions it like an API, enforced with a schema
  registry and CI checks. This is the same discipline as event schemas in
  [event-driven architecture](event-driven.md).
- **Checks at every layer**: row counts versus expectations, freshness (latest event time), null and
  duplicate rates, uniqueness of keys, referential integrity, distribution drift.
- **Fail closed for important outputs.** If quality checks fail, do not publish the partition; alert. A
  late dashboard is better than a wrong invoice.
- **Lineage**: know which downstream tables and dashboards depend on each source, so you can assess the
  blast radius of a bad partition.
- **Ownership**: the "data mesh" movement argues for domain teams owning their data products end to end
  ([Data Mesh, Dehghani](https://martinfowler.com/articles/data-monolith-to-mesh.html)); whatever the
  org model, every dataset needs a named owner.

## How it works under the hood: a reference analytics platform

```mermaid
flowchart LR
    subgraph Sources["Sources"]
        DB[("OLTP databases")]
        APP["Services and clients<br/>(event SDK)"]
    end
    DB -->|"log-based CDC (Debezium)"| K["Kafka<br/>+ schema registry"]
    APP -->|"events"| K
    K --> FL["Flink<br/>event-time windows"]
    FL --> RT[("Real-time OLAP store<br/>Pinot / Druid / ClickHouse")]
    RT --> DASH["Live dashboards<br/>and alerts"]
    K -->|"sink connector"| BR[("Bronze: raw Iceberg<br/>on object storage")]
    BR --> SP["Spark batch jobs<br/>(Airflow DAGs)"]
    SP --> SG[("Silver and gold<br/>Iceberg tables")]
    SG --> Q["Query engine<br/>Trino / warehouse"]
    Q --> BI["BI and ad hoc SQL"]
    SG --> ML["ML features and training"]
    DQ["Data quality checks<br/>and catalog"] -.-> SG
```

Walkthrough:

1. **Ingestion.** Databases stream changes through CDC; services emit events through a shared SDK that
   adds an event ID, event time and schema ID. Everything lands in Kafka with schemas enforced.
2. **Hot path.** Flink computes event-time windowed aggregates (per-minute counts, unique users via
   [HyperLogLog](../building-blocks/probabilistic.md)) and writes them idempotently to a real-time OLAP
   store for dashboards with seconds of freshness.
3. **Cold path.** A sink connector writes raw events into a bronze Iceberg table, partitioned by event
   date and hour. Airflow runs Spark jobs that clean, deduplicate by event ID and conform data into
   silver tables, then aggregate into gold tables (business metrics, billing).
4. **Serving.** Analysts query gold and silver tables through Trino or a warehouse; ML pipelines read the
   same tables.
5. **Reconciliation.** A daily batch recomputes yesterday's key metrics from bronze and compares them with
   the streaming results; discrepancies beyond a threshold page the owning team.

## Trade-offs

| Decision | Option A | Option B | Choose A when |
|---|---|---|---|
| Processing | Batch (hourly/daily) | Streaming | Freshness of hours is acceptable; simplicity and cost matter more |
| Engine | Kafka Streams | Flink | You want a library inside a Kafka-native service with moderate state |
| Lambda vs Kappa | Two pipelines | One streaming pipeline with replay | You need heavy historical recomputation the stream cannot replay cheaply |
| CDC vs app events | Log-based CDC | Domain events via outbox | Replicating tables for analytics rather than publishing a cross-team contract |
| Storage | Warehouse | Lakehouse | Small team, want managed simplicity; data volumes and engine diversity are modest |
| Late data | Drop after watermark | Allowed lateness with updates | Downstream cannot handle corrections and small loss is acceptable (never for billing) |
| Sink semantics | Transactional (2PC) | Idempotent upsert | Sink supports transactions and readers can use read-committed |

## Numbers to remember

- **Event volume to storage**: 1 million events/s × 500 bytes = 500 MB/s; × 10⁵ s/day ≈ **50 TB/day
  raw**, roughly 5–10 TB/day as compressed Parquet.
- **Kafka**: a single partition sustains on the order of 10 MB/s per consumer comfortably; size partition
  counts for peak with 2x headroom.
- **Parquet**: 5–10x compression versus raw rows is common; row groups ~128 MB; target files
  **128 MB–1 GB**.
- **Columnar win**: projection (columns read / total) × partition pruning × compression; often
  10³–10⁵ fewer bytes scanned.
- **Checkpoint interval**: 10 s to a few minutes; this bounds end-to-end exactly-once latency and the
  amount of work replayed after a failure.
- **Watermark delay**: seconds to minutes; set from the measured distribution of event-time lateness
  (for example, its p99).
- **Object storage**: per-request latency in the tens of milliseconds; storage on the order of
  $0.02/GB-month for standard tiers, so 1 PB is roughly $20K/month before replication or tiering.

## Failure modes and gotchas

- **Silent late-data loss.** Events after the watermark are dropped without a metric. Always count late
  events and alert on their rate.
- **Stalled watermarks.** One idle or stuck partition holds back the watermark for the whole job, so
  windows never fire. Configure idleness detection; alert on watermark lag.
- **Hot keys and skew.** One key dominates a partition or a shuffle task; the job runs at the speed of
  its slowest task. Salt, pre-aggregate, or split hot keys.
- **Double counting on replay.** A sink that appends instead of upserting doubles numbers whenever the
  job restarts from a checkpoint or a backfill reruns. Make sinks idempotent or transactional.
- **Checkpoint pressure.** Huge state or slow object storage makes checkpoints take longer than the
  interval; backpressure builds and latency climbs. Use incremental checkpoints, enable unaligned
  checkpoints when backpressure delays the barriers, prune state with TTLs.
- **Unbounded state.** Dedup sets or join buffers that never expire grow until the job dies. Every state
  needs a TTL tied to the business's lateness horizon.
- **Schema drift.** An upstream team renames a column; the pipeline either crashes or, worse, silently
  fills nulls. Contracts and registry checks catch it at publish time.
- **Small files.** A streaming sink commits every 30 seconds into hundreds of partitions; months later,
  queries spend most of their time listing and opening files. Schedule compaction.
- **Backfill overwrites good data.** A backfill with a bug overwrites correct partitions. Use
  write-audit-publish and keep snapshots for time travel rollback.
- **Deletion requests.** Erasing a user from an immutable lake requires row-level deletes and snapshot
  expiry (table formats support this), plus every derived copy.

## In the real world

- **Google** published the [MapReduce paper](https://research.google/pubs/mapreduce-simplified-data-processing-on-large-clusters/)
  (2004) and, later, the [Dataflow Model](https://www.vldb.org/pvldb/vol8/p1792-Akidau.pdf) (2015) that
  shaped modern streaming semantics (event time, windows, watermarks, triggers), now implemented by Apache
  Beam and Flink. See [GFS & MapReduce](../papers/gfs-mapreduce.md).
- **LinkedIn** built Kafka as the log connecting operational systems to analytics; see
  [Kafka](../papers/kafka.md). Jay Kreps' Kappa essay came from that experience.
- **Netflix** created Apache Iceberg to fix the correctness and performance problems of Hive-style tables
  on S3; the project is now an Apache top-level project ([iceberg.apache.org](https://iceberg.apache.org/)).
- **Databricks** introduced Delta Lake and the lakehouse argument
  ([CIDR 2021 paper](https://www.cidrdb.org/cidr2021/papers/cidr2021_paper17.pdf)).
- For an end-to-end design exercise, see the [ad click aggregation](../case-studies/ad-click-aggregation.md)
  and [metrics & monitoring](../case-studies/metrics-monitoring.md) case studies.

!!! tip "Principal's lens"
    Data platforms fail on correctness and ownership far more often than on throughput. A principal
    engineer insists that every pipeline is idempotent and replayable from an immutable raw layer, that
    every dataset has an owner and a contract, and that freshness, completeness and late-data rates are
    measured as SLIs just like latency. They choose batch unless the business can name the decision that
    needs minute-level freshness, because streaming roughly doubles the operational surface. They also
    think about cost structurally: storage is cheap, but repeated full scans, tiny files and always-on
    clusters are not, so partitioning, compaction and query governance are architecture, not housekeeping.
    And they plan reprocessing before the first bug: "how do we recompute last quarter's numbers, how long
    does it take, and who signs off before we overwrite?"

## Interview angle

Pipelines appear in "design ad click aggregation", "design a real-time leaderboard or top-K", "design a
metrics system", and as follow-ups ("how does the analytics team get this data?").

Strong answers:

- Separate the hot path (streaming, approximate, seconds) from the cold path (batch, exact, hours) and
  say which numbers come from which.
- Aggregate by event time with watermarks; state the late-data policy.
- Explain exactly-once as checkpoints plus replayable source plus transactional or idempotent sink.
- Use CDC instead of dual writes to get data out of databases.
- Choose storage formats and partitioning with a reason (Parquet, date partitions, compaction).
- Plan for backfills and data quality checks.

Sample questions:

1. Design a pipeline that bills advertisers per click with 1-minute dashboards and exact daily invoices.
2. How do you count unique users per day across 1 billion events?
3. Your streaming job's counts differ from the batch job's by 0.5%. How do you investigate?
4. How would you move analytics off the production Postgres without changing application code?
5. Explain how Flink achieves exactly-once and what it does *not* cover.

## Check yourself

??? question "Why aggregate by event time instead of processing time?"
    Processing time depends on when your pipeline happened to see the data, so outages, consumer lag and
    reprocessing all change the results. Event time reflects when things actually happened, so results are
    deterministic and correct regardless of delays, at the cost of needing watermarks and a late-data
    policy.

??? question "What three components are needed for end-to-end exactly-once in a stream processor?"
    A replayable source (rewindable offsets), consistent checkpoints of operator state together with source
    offsets, and a sink that cannot double-apply: either transactional (committed when the checkpoint
    completes) or idempotent (deterministic keys with upserts). Side effects outside this loop need their
    own idempotency.

??? question "A query reads 3 of 60 columns from one day of a year-long table. Estimate the reduction from Parquet plus date partitioning plus 5x compression."
    Partition pruning: 1/365. Projection: 3/60 = 1/20. Compression: 1/5. Combined:
    \( 365 \times 20 \times 5 = 36{,}500 \)x fewer bytes than scanning the raw row-oriented table, before
    any min/max row-group skipping.

??? question "Why is polling with `updated_at` a weak form of CDC?"
    It misses hard deletes, misses intermediate updates between polls, depends on every write path setting
    `updated_at` correctly (and on clock behavior), and adds query load to the primary. Log-based CDC
    reads every committed change, including deletes, in commit order, with negligible query load.

??? question "What makes an Airflow task safe to retry and backfill?"
    It is parameterized by its logical date, deterministic (no wall-clock reads in logic), and writes by
    fully overwriting a deterministic output partition. Then running it once or five times yields the same
    result, and backfilling a range of dates is just running it for each date.

??? question "What is the small-files problem and how do you fix it?"
    Frequent small commits (often from streaming sinks) create thousands of tiny files per partition. Query
    planning, file listing and per-file open costs then dominate scan time, and object-store request costs
    rise. Fix with periodic compaction into roughly 128 MB to 1 GB files, fewer partitions, and larger
    commit intervals where latency allows.

## Further reading

- Tyler Akidau et al., [The Dataflow Model](https://www.vldb.org/pvldb/vol8/p1792-Akidau.pdf) (VLDB 2015).
- Paris Carbone et al., [Lightweight Asynchronous Snapshots for Distributed Dataflows](https://arxiv.org/abs/1506.08603).
- Jay Kreps, [Questioning the Lambda Architecture](https://www.oreilly.com/radar/questioning-the-lambda-architecture/).
- Apache Flink, [Timely stream processing](https://nightlies.apache.org/flink/flink-docs-stable/docs/concepts/time/).
- [Debezium documentation](https://debezium.io/documentation/reference/stable/index.html).
- [Apache Iceberg table spec](https://iceberg.apache.org/spec/) and [Parquet file format](https://parquet.apache.org/docs/file-format/).
- Armbrust et al., [Lakehouse](https://www.cidrdb.org/cidr2021/papers/cidr2021_paper17.pdf) (CIDR 2021).
- Martin Kleppmann, [Designing Data-Intensive Applications](https://dataintensive.net/) (2nd edition, 2026), the
  batch and stream processing chapters.
