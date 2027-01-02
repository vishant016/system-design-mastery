# Design a Data Lakehouse / Analytics Warehouse

!!! abstract "The problem in one minute"
    Build the analytics platform where a company keeps every table it wants to analyze: petabytes of
    events, CDC copies of production databases, and curated business tables, queried by thousands of
    analysts, dashboards, batch pipelines and ML jobs. Snowflake, BigQuery and Databricks all rest on the
    same three ideas. **Separate storage from compute**: data lives in cheap, durable object storage, and
    any number of independent compute clusters read it. **Store columnar files** (Parquet) with statistics
    so queries read only the columns and row groups they need. **Put a transactional table layer on top**:
    an open table format (Apache Iceberg, Delta Lake, Apache Hudi) turns a pile of immutable files into a
    table with ACID commits, snapshots, time travel, schema evolution and row-level updates, using nothing
    more than an atomic pointer swap in a catalog. The hard parts are the commit protocol under
    concurrency, keeping file layout healthy (small files, clustering, deletes), making scans fast with
    vectorized execution and data skipping, isolating workloads, governing access to files anyone with a
    bucket credential could read, and controlling cost.

## 1. Clarify the problem

| Question | Why it matters | Assumed answer |
|---|---|---|
| Who uses it? | Workload mix | ~3,000 analysts and data scientists, ~2,000 scheduled pipelines, BI dashboards, ML feature jobs |
| How much data? | Storage, metadata scale | ~20 PB compressed today, growing ~50 TB/day; ~5,000 tables; largest table ~4 PB |
| Sources? | Ingestion design | App events via Kafka, CDC from ~300 OLTP tables, partner files, SaaS exports |
| Freshness? | Streaming vs batch | CDC tables within 5 minutes; events within 15 minutes; curated tables hourly or daily |
| Query latency? | Engine, caching | Dashboards p50 < 2 s; interactive ad-hoc p50 < 10 s on recent data; batch jobs run for minutes to hours |
| Engines? | Openness | Spark for ETL and ML, an MPP SQL engine for interactive and BI, Flink for streaming; all on the same tables |
| Updates and deletes? | Table format features | Yes: CDC upserts, late corrections, GDPR deletion within 30 days |
| Governance? | Security model | PII columns masked by default, EU rows visible only to EU-cleared roles, every access audited |
| Cloud? | Storage semantics | One public cloud, object storage (S3-like), three availability zones |
| Cost accountability? | Isolation, metering | Showback per team; separate budgets for BI, ETL and ad-hoc |

## 2. Requirements

**Functional**

- Tables with SQL DDL and DML: create, alter (schema evolution), insert, `MERGE`, update, delete.
- ACID commits with snapshot isolation for readers; concurrent writers on the same table.
- Time travel to past snapshots and rollback of bad writes.
- Streaming ingestion (CDC and events) and batch loads into the same tables.
- Interactive SQL, batch processing and ML reads from multiple engines on one copy of the data.
- Catalog: namespaces, table discovery, lineage, ownership, classification tags.
- Access control at catalog, table, column and row level; audit of every query and grant.
- Automated table maintenance: compaction, snapshot expiry, orphan cleanup, clustering.

**Non-functional**

- **Durability:** inherited from object storage; no data loss on engine or catalog failure.
- **Consistency:** a reader never sees a partial commit; a committed write is visible to the next query.
- **Performance:** scans prune by partition, file statistics and columns; dashboard queries hit caches.
- **Isolation:** a runaway ad-hoc query cannot slow ETL or dashboards.
- **Scale:** tens of millions of files and thousands of commits per hour across tables.
- **Cost:** storage near object-storage list price; compute billed per use and attributable to teams.
- **Openness:** open file and table formats so engines can be swapped without migrating data.

**Out of scope:** the OLTP databases themselves, BI dashboard tooling, the ML training platform.

## 3. Back-of-the-envelope estimates

**Ingest.** 50 TB/day compressed:

$$
\frac{50 \times 10^{12} \text{ B}}{10^5 \text{ s}} = 500 \text{ MB/s average},\quad \approx 1.5 \text{ GB/s at 3x peak}
$$

Trivial for object storage in aggregate; the per-object and per-prefix behavior is what matters.

**Files and commits.** At a 512 MB target file size, 50 TB/day is ~10⁵ well-sized files per day. But
streaming writers commit on a timer, not on size. 300 CDC tables committing every minute:

$$
300 \times 1{,}440 = 432{,}000 \text{ commits/day} \approx 5 \text{ commits/s}
$$

If each commit writes ~4 files (one per active partition per writer task), that is ~1.7M small files a
day. Left alone for a year that becomes ~6 × 10⁸ files, each with a metadata entry and each costing an
object-store request to read. **Compaction is not optional.** Rewriting the streamed bytes once
(say 5 TB/day of CDC data) roughly doubles the write I/O for those tables.

**Metadata.** 20 PB / 512 MB ≈ 4 × 10⁷ data files across all tables. The 4 PB table has ~8 × 10⁶
files; at ~1 KB per manifest entry (path, partition, row count, per-column min, max and null counts for
~50 columns) that is ~8 GB of manifests. Planning must never read all of it: a query for one day touches
~20,000 files (10 TB / 512 MB), so the planner should read ~20 MB of manifest entries selected by
partition summaries.

**A typical ad-hoc query.** The events table receives 10 TB/day compressed across 100 columns. A query
reads 7 days, 4 columns, filtered on `country = 'BR'`. Illustrative assumptions: columns are similar in
size, and one core scans ~200 MB/s of compressed Parquet including decoding and filtering.

| Layout | Bytes read | Core-seconds | Time on 128 cores |
|---|---|---|---|
| Row-oriented files, no pruning | 70 TB | 350,000 | ~45 minutes |
| Parquet, column projection only | 70 TB × 4/100 = 2.8 TB | 14,000 | ~110 s |
| Plus files clustered by country, min/max skipping keeps ~5% | 140 GB | 700 | ~5.5 s |

Layout is worth about 500x here (70 TB down to 140 GB); the engine is worth a constant factor on top. The same
arithmetic appears in [Data Pipelines](../patterns/data-pipelines.md) for a smaller table, and Dremel
measured 0.5 TB versus 87 TB read for one query ([Dremel](../papers/dremel.md)).

**Object-store requests.** Reading 140 GB as 8 MB ranged reads is ~17,500 GETs; at S3 Standard's
$0.0004 per 1,000 GETs that costs under a cent ([S3 pricing](https://aws.amazon.com/s3/pricing/)). Small
files hurt through latency instead: AWS documents first-byte latencies of roughly 100–200 ms and request
rates of at least 3,500 writes or 11,000 reads per second per partitioned prefix
([S3 performance](https://docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance.html)).
Reading 100,000 1 MB files with 64 concurrent streams at ~100 ms each takes
\( 10^5 \times 0.1 / 64 \approx 160 \) s of pure request latency. The same 100 GB as 200 files of
512 MB is bandwidth-bound instead: ~16 s at ~100 MB/s per stream, and less with parallel ranged reads.

**Cost.** S3 Standard in us-east-1 lists $0.023/GB-month for the first 50 TB, $0.022 for the next
450 TB and $0.021 above 500 TB. For 20 PB, nearly all of it in the top tier:

$$
2 \times 10^7 \text{ GB} \times \$0.021 \approx \$420{,}000 \text{ per month}
$$

Compute usually costs more than storage. A scan-priced engine at BigQuery's on-demand list price of
$6.25 per TiB ([BigQuery pricing](https://cloud.google.com/bigquery/pricing)) would charge about $0.80
for the clustered query above and about $16 for the unclustered one (scan-priced engines meter their own
notion of bytes read, which can exceed compressed file sizes). Layout is a cost lever, not just a speed
lever.

## 4. API design

The primary interface is SQL; underneath it, a **catalog API** that every engine speaks.

```sql
CREATE TABLE analytics.events (
  event_id   STRING,
  user_id    BIGINT,
  country    STRING,
  event_type STRING,
  event_time TIMESTAMP,
  payload    VARIANT                              -- semi-structured; needs Iceberg format v3
) USING iceberg
PARTITIONED BY (days(event_time))                 -- hidden partitioning: no event_date column
TBLPROPERTIES ('format-version' = '3', 'write.target-file-size-bytes' = '536870912');

ALTER TABLE analytics.events WRITE ORDERED BY country, user_id;     -- clustering for data skipping
ALTER TABLE analytics.events ADD COLUMN app_version STRING;         -- metadata-only change

MERGE INTO silver.customers t
USING (SELECT * FROM bronze.customers_cdc WHERE batch_id = 8812) s
ON t.customer_id = s.customer_id
WHEN MATCHED AND s.op = 'd' THEN DELETE
WHEN MATCHED THEN UPDATE SET *
WHEN NOT MATCHED AND s.op <> 'd' THEN INSERT *;

SELECT count(*) FROM analytics.events TIMESTAMP AS OF '2026-12-28 00:00:00';   -- time travel
SELECT count(*) FROM analytics.events VERSION AS OF 4183921037465581;           -- by snapshot id
```

**Catalog API (Iceberg REST catalog style).** A commit sends the table's new metadata as a list of
updates plus **requirements** that must still hold, which is how optimistic concurrency reaches the
catalog. The Iceberg REST catalog specification defines requirements such as `assert-ref-snapshot-id`
and lets the server vend short-lived storage credentials or sign requests on the client's behalf
([REST catalog spec](https://iceberg.apache.org/rest-catalog-spec/)).

```http
GET  /v1/namespaces/analytics/tables/events
X-Iceberg-Access-Delegation: vended-credentials
-> 200 { "metadata-location": "s3://lake/analytics/events/metadata/00412-....metadata.json",
         "metadata": { ... }, "config": { "s3.access-key-id": "...", "expires-at": "..." } }

POST /v1/namespaces/analytics/tables/events
{ "requirements": [ { "type": "assert-ref-snapshot-id", "ref": "main", "snapshot-id": 4183921037465581 } ],
  "updates": [ { "action": "add-snapshot", "snapshot": { ... } },
               { "action": "set-snapshot-ref", "ref-name": "main", "snapshot-id": 5521... } ] }
-> 200 new metadata  | 409 CommitFailedException (another writer won; reload and retry)
```

Governance APIs sit beside it: grants on catalogs, schemas, tables and columns; row-filter and
column-mask policies; tags; audit queries.

## 5. Data model

**Physical layout of one table (Iceberg).** Everything below the catalog pointer is an immutable file in
object storage.

```mermaid
flowchart TB
    CAT["Catalog entry<br/>analytics.events to metadata v413"]
    MD["Table metadata v413 JSON<br/>schemas, partition specs, sort orders,<br/>snapshot list, current snapshot"]
    S1["Snapshot 5521<br/>current"]
    S0["Snapshot 4183<br/>previous, for time travel"]
    ML["Manifest list<br/>one row per manifest,<br/>partition range summaries"]
    M1["Manifest A<br/>data files for Dec 28"]
    M2["Manifest B<br/>data files for Dec 29"]
    M3["Delete manifest<br/>deletion vectors"]
    D1["Parquet data files<br/>column stats per file"]
    D2["Deletion vector files"]

    CAT --> MD
    MD --> S1
    MD --> S0
    S1 --> ML
    ML --> M1
    ML --> M2
    ML --> M3
    M1 --> D1
    M2 --> D1
    M3 --> D2
```

The [Iceberg table spec](https://iceberg.apache.org/spec/) defines these layers:

- **Table metadata file** (JSON): schema history, partition specs, sort orders, properties and the list
  of valid snapshots with a pointer to the current one. Every change writes a new metadata file.
- **Snapshot**: the complete state of the table at one commit.
- **Manifest list**: the manifests that make up a snapshot, with partition summaries so planners skip
  whole manifests. (Format v4, under active development and not yet adopted as of December 2026,
  replaces it with a root manifest per snapshot.)
- **Manifest**: one row per data or delete file, with partition values, record counts, and per-column
  value counts, null counts, and lower and upper bounds. Manifests are reused across snapshots, so a
  small append rewrites only a new manifest plus the small files above it.
- **Data files**: Parquet (also ORC or Avro), never modified after being written.
- **Delete files**: row-level deletes. Format v3 uses **deletion vectors** (a bitmap of deleted positions
  per data file) in place of v2's position delete files. Equality delete files ("delete rows where
  id = 5") may be written in v2 and v3; draft v4 forbids new ones.

**Which format version?** Versions 1 to 3 are complete and adopted. v3 adds deletion vectors, row lineage
and the `VARIANT` type, and became generally available on major platforms during 2026 (for example
[Snowflake in May](https://docs.snowflake.com/en/release-notes/2026/other/2026-05-07-iceberg-v3-ga)). A
table upgrade is one-way, so before you run it confirm that **every** engine that reads the table
supports v3. The oldest reader sets your version.

**Catalog.** A transactional database mapping `(namespace, table) → current metadata location`, plus
grants, tags, lineage and audit. It must support **compare-and-swap** on that pointer. It is small (one
row per table plus history) and its availability matters more than its throughput.

| Data | Access pattern | Store | Why |
|---|---|---|---|
| Data and delete files | Large sequential and ranged reads; write once | Object storage | Cheapest durable bytes; unlimited aggregate throughput |
| Table metadata, manifests | Read at planning, write per commit | Object storage, cached by engines | Immutable, versioned with the table |
| Catalog pointers | CAS per commit, read per query | Replicated relational DB behind the catalog service | Needs atomic conditional update and high availability |
| Grants, policies, tags | Read per query, rare writes | Same, cached in engines | Policy decisions must be consistent across engines |
| Query history and audit | Append-only, scanned later | The lakehouse itself | Cheap, queryable with the same tools |

## 6. High-level design

```mermaid
flowchart LR
    subgraph SRC["Sources"]
        OLTP[("OLTP databases")]
        APPS["Apps and services"]
    end
    CDC["Log-based CDC<br/>Debezium"]
    KAFKA["Kafka topics"]
    STREAM["Streaming writers<br/>Flink or Spark"]
    BATCH["Batch ETL<br/>Spark, scheduled"]
    OBJ[("Object storage<br/>Parquet data, metadata, deletes")]
    CATS["Catalog service<br/>CAS commits, grants, credentials"]
    MAINT["Table maintenance<br/>compact, expire, clean, cluster"]
    WH["SQL warehouses<br/>MPP, vectorized, SSD cache"]
    ML["ML and notebooks"]
    BI["Dashboards"]

    OLTP --> CDC
    CDC --> KAFKA
    APPS --> KAFKA
    KAFKA --> STREAM
    STREAM --> OBJ
    BATCH --> OBJ
    STREAM --> CATS
    BATCH --> CATS
    MAINT --> OBJ
    MAINT --> CATS
    WH --> CATS
    WH --> OBJ
    ML --> CATS
    ML --> OBJ
    BI --> WH
```

**Write path.** A writer loads the table's current metadata from the catalog, writes new Parquet files to
object storage, writes a manifest describing them, a manifest list for the new snapshot, and a new
metadata file, then asks the catalog to swap the table's pointer from the version it started from to the
new one. If another writer committed first, the swap fails and the writer retries (section 7.1). Readers
are never blocked and never see the new files until the swap succeeds.

**Read path.** An engine resolves the table name through the catalog, which checks the caller's grants
and returns the metadata location (and, for untrusted engines, short-lived credentials scoped to the
table's path). The planner reads the metadata file and manifest list, prunes manifests by partition
summaries, prunes files by column bounds, and hands **splits** (file ranges) to workers. Workers read
only the needed column chunks, skip row groups using Parquet statistics, apply deletion vectors, and run
vectorized operators. Results may be served from a result cache keyed by snapshot.

**Bronze, silver, gold.** Raw CDC and events land append-only (bronze, replayable), are cleaned and
merged into current-state tables (silver), and are aggregated into business tables (gold). Each layer is
a set of tables in the same catalog; see [Data Pipelines](../patterns/data-pipelines.md) for the medallion
pattern, CDC and backfills.

## 7. Deep dives

### 7.1 The commit protocol: atomic pointer swap and optimistic concurrency

The table format's central trick is that **all mutable state is one pointer**. The Iceberg spec states
it directly: every change creates a new metadata file, and "an atomic swap of one table metadata file for
another provides the basis for serializable isolation"; readers use the snapshot current when they
loaded the metadata, and writers commit optimistically, retrying if their base snapshot is no longer
current ([Iceberg spec](https://iceberg.apache.org/spec/)).

```mermaid
sequenceDiagram
    participant W1 as Streaming writer
    participant W2 as Compaction job
    participant C as Catalog
    participant O as Object storage
    W1->>C: load table, current is v412 (snapshot 4183)
    W2->>C: load table, current is v412
    W1->>O: write data files, manifest, manifest list, v413a.metadata.json
    W2->>O: write merged files, manifests, v413b.metadata.json
    W1->>C: swap pointer if current is v412
    C-->>W1: ok, current is v413a
    W2->>C: swap pointer if current is v412
    C-->>W2: conflict, current is v413a
    W2->>C: reload v413a
    W2->>W2: validate - sources still live, no new deletes against them?
    alt sources untouched by W1
        W2->>O: write new manifest list and v414.metadata.json, reuse manifests
        W2->>C: swap pointer if current is v413a
        C-->>W2: ok
    else W1 removed a source file or added deletes to one
        W2->>W2: abort this file group, retry later
    end
```

**Retry is cheap by design.** Commits are expressed as assumptions plus actions; after a conflict, the
writer re-checks its assumptions against the new state and re-applies its actions. Iceberg's reliability
notes use compaction as the example: rewriting `file_a` and `file_b` into `merged` is safe to retry as
long as both sources are still in the table
([Iceberg reliability](https://iceberg.apache.org/docs/latest/reliability/)). On a merge-on-read table
the compaction must also check that no concurrent commit added deletion vectors or position deletes
against its sources; otherwise `merged` would bring back rows that W1 had just deleted. Appends write
their manifest once and reuse it on every attempt, so a retry rewrites only the manifest list and
metadata file ([Iceberg spec](https://iceberg.apache.org/spec/), sequence numbers).

**What provides the atomic swap.** The spec leaves it to the catalog: atomic rename on HDFS, or a
check-and-put on a pointer in a metastore or database. Delta Lake instead commits by creating the next
numbered log file (`_delta_log/000…0413.json`), which requires "put if absent". When the Delta Lake paper
was written, Google Cloud Storage and Azure supported that natively and HDFS used atomic rename, but
Amazon S3 had neither, so Databricks ran a lightweight coordination service for log writes
([Armbrust et al., VLDB 2020](https://www.vldb.org/pvldb/vol13/p3411-armbrust.pdf)). S3 added
conditional writes with `If-None-Match` in August 2024
([AWS announcement](https://aws.amazon.com/about-aws/whats-new/2024/08/amazon-s3-conditional-writes/)),
removing that gap, and open-source Delta Lake can use them natively since
[4.5.0](https://github.com/delta-io/delta/releases) (December 2026), so multi-cluster writes no longer
need a DynamoDB lock table. Delta is also moving toward catalog-managed commits, the same model as
Iceberg.

**Decision: a catalog service with CAS in a replicated database**, not filesystem tricks. A service can
enforce grants on every load and commit, vend credentials, record an audit trail, support multi-table
features, and give every engine the same view. Don't build it: the Iceberg REST API is the common
interface, implemented by open-source catalogs such as
[Apache Polaris](https://polaris.apache.org/blog/2026/02/19/apache-polaris-graduates-to-top-level-project/)
(a top-level Apache project since February 2026) and by the major vendors' managed catalogs. Managed table
storage such as [Amazon S3 Tables](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-tables.html)
also runs compaction and snapshot expiry for you.

**Commit throughput is per table.** Commits to one table are serialized through one pointer. Each commit
writes a manifest list and a metadata file (which grows with the snapshot log), and every losing writer
pays a reload and retry. As a rule of thumb, not a spec limit, plan on at most a few commits per second
per table, fewer when writers contend. Consequences:

- Streaming writers **batch commits** (every 1–5 minutes, not per micro-batch of seconds).
- Compaction targets **cold partitions** (older than the streaming writers' window) to avoid validation
  conflicts with live writers, or uses partial-progress commits per file group.
- Many small tables commit independently; contention is a single-hot-table problem.

**Isolation.** Readers get snapshot isolation without locks. Commits are totally ordered by the
pointer, but the isolation a *write* gets depends on what it validates before committing: the Iceberg
spec lets writers choose, and engines expose serializable or snapshot isolation for `MERGE`, `UPDATE`
and `DELETE`. The Delta paper notes that a client wanting a serializable read can run a read-write
transaction with a dummy write.
Multi-table transactions are not part of the core table formats; catalogs that offer them coordinate
several pointers at once.

**Comparing the three open formats.**

| | Apache Iceberg | Delta Lake | Apache Hudi |
|---|---|---|---|
| Source of truth | Metadata tree (metadata file → manifest list → manifests) | Ordered JSON log with periodic Parquet checkpoints | Timeline of instants plus file groups |
| Commit | Atomic pointer swap in a catalog | Create next log entry atomically (put-if-absent), or commit through the catalog | Timeline action with concurrency control |
| Row-level changes | Copy-on-write, deletion vectors (v3) or position deletes (v2), and equality deletes (v2, v3) | Copy-on-write or deletion vectors | Copy-on-write or merge-on-read table types |
| Partitioning | Hidden partitioning with transforms; partition evolution | Explicit partition columns, or liquid clustering instead of partitions | Explicit partition paths |
| Typical strength | Engine-neutral spec, huge tables, schema and partition evolution | Deep Spark and Databricks integration | Upsert-heavy, incremental pipelines |

**A different bet: metadata in a database.** [DuckLake](https://ducklake.select/2026/04/13/ducklake-10/)
(1.0 in April 2026) keeps Parquet in object storage but puts *all* table metadata in a SQL database instead
of a tree of files. Commits become ordinary database transactions and tiny writes can sit in the
database until they are worth a Parquet file, which attacks the small-files problem at its source. The
price is that the database must hold and serve all file metadata, and far fewer engines can read it. It
suits small and mid-size lakehouses; for 20 PB and many engines, Iceberg's reach wins.

### 7.2 Physical layout: partitioning, clustering, file size and data skipping

**Hidden partitioning.** In Hive-style tables, partitions are explicit columns (`event_date`) that writers
must fill and readers must filter on in addition to `event_time`. Using the wrong format or source column
produces silently wrong results, and queries are tied to the layout. Iceberg derives partition values
from a column with a **transform** (`identity`, `bucket[N]`, `truncate[W]`, `year`, `month`, `day`,
`hour`) and keeps track of the relationship, so `WHERE event_time BETWEEN ...` prunes partitions without
the user knowing the layout ([Iceberg partitioning](https://iceberg.apache.org/docs/latest/partitioning/)).

**Partition evolution.** Because queries never reference partition values, the spec can change: data
written under the old spec stays as it was, new data uses the new spec, and the planner does **split
planning**, applying the filter separately to each layout. Changing from monthly to daily partitions
is a metadata operation, not a rewrite
([Iceberg evolution](https://iceberg.apache.org/docs/latest/evolution/)).

**Schema evolution by ID.** Iceberg tracks every column by a unique ID, so add, drop, rename, reorder and
type widening are metadata-only and free of side effects. Formats that track columns by name can
"un-delete" an old column when a name is reused; formats that track by position cannot drop columns
safely (same source).

**Clustering inside partitions.** Partition by time (coarse, low cardinality), then **sort or cluster**
within partitions by the columns people filter on (`country`, `user_id`). Min/max statistics only help if
each file covers a narrow range of the column:

| Layout of `user_id` | Per-file min/max | Files read for `user_id = 42` |
|---|---|---|
| Random (append order) | Every file spans nearly the full range | Almost all |
| Sorted by `user_id` within the day | Each file covers a narrow, disjoint range | One or two |
| Z-order on (`country`, `user_id`) | Moderate ranges on both columns | A fraction for either filter alone |

Sorting is cheap at compaction time and expensive at streaming time, so streaming writers append
unsorted and the maintenance service sorts during compaction. Delta Lake's paper describes Z-order
clustering for multi-dimensional locality, and Snowflake prunes on per-file min/max metadata for both
simple predicates and expressions such as `WEEKDAY(orderdate) IN (6, 7)`
([Dageville et al., SIGMOD 2016](https://doi.org/10.1145/2882903.2903741)).

**Three levels of skipping**, from coarse to fine:

1. **Manifest list**: partition summaries skip whole manifests (and so whole days or buckets).
2. **Manifest entries**: per-file column bounds skip files.
3. **Parquet footers**: row-group and page statistics, optionally Bloom filters, skip chunks inside a
   file ([Bloom filters](../building-blocks/probabilistic.md), [lab](../labs/bloom-filter.md)).

**File sizing and compaction.** Target 128 MB to 1 GB files; [Data
Pipelines](../patterns/data-pipelines.md) covers the small-files problem. The maintenance service runs
per table on a schedule tuned to its write pattern:

| Task | Why | Iceberg operation |
|---|---|---|
| Bin-pack or sort compaction | Fix small files from streaming; apply clustering | Rewrite data files |
| Rewrite manifests | Many tiny manifests from frequent commits slow planning | Rewrite manifests |
| Expire snapshots | Snapshots pin old data files; metadata grows | Expire snapshots |
| Remove old metadata files | One JSON file per commit accumulates on streaming tables | Metadata retention properties |
| Delete orphan files | Failed jobs leave unreferenced files | Delete orphan files, with a retention interval longer than any running write (default 3 days) |

The orphan-file caveat is a real incident pattern: an interval shorter than the longest-running write
deletes files a job is about to commit and corrupts the table
([Iceberg maintenance](https://iceberg.apache.org/docs/latest/maintenance/)).

### 7.3 Row-level changes: MERGE, deletes and CDC

Files are immutable, so an update is either a rewrite or a note to readers.

| Strategy | Write | Read | Write amplification | Fits |
|---|---|---|---|---|
| Copy-on-write (COW) | Rewrite every data file containing a changed row | Plain scan | High: changing 1 row rewrites a 512 MB file | Rare, bulk updates; read-heavy tables |
| Merge-on-read (MOR) with deletion vectors | Write a bitmap of deleted positions plus new rows | Scan and drop deleted positions | Low | Frequent updates and deletes, CDC |
| MOR with equality deletes | Write "delete where key = k" records without reading old data | Join every scan against delete keys | Lowest at write time | High-rate streaming upserts; costly for readers |

Hudi's documentation frames the same trade-off with its two table types: copy-on-write has the highest
write amplification and no read amplification, while merge-on-read writes changes to log files and pays
at read time until compaction folds them into base files
([Hudi table types](https://hudi.apache.org/docs/table_types)).

**Worked example.** A daily `MERGE` updates 1M customer rows scattered across a 5 TB table of 10,000
files. With copy-on-write, almost every file contains at least one changed row, so the job rewrites ~5 TB
to change perhaps 1 GB of data. With deletion vectors it writes 10,000 small bitmaps plus ~1 GB of new
rows, and compaction later rewrites only files whose deleted fraction passes a threshold (say 20%).
Both strategies still have to *find* the matching rows, which is a join against the target; clustering
the table by `customer_id` lets that join prune files. Equality deletes skip the lookup entirely, which
is why they are cheapest to write.

**CDC into tables.** Log-based CDC (see [Data Pipelines](../patterns/data-pipelines.md)) produces
ordered insert, update and delete events per primary key.

- **Decision:** land the raw change stream append-only in a bronze table (cheap, replayable, auditable),
  then `MERGE` into the silver current-state table every few minutes using merge-on-read with deletion
  vectors, and compact silver hourly. Deduplicate within each batch by key, keeping the change with the
  highest source log position, so out-of-order or replayed events cannot resurrect old values.
- **Alternative:** stream upserts directly with equality deletes. Freshness is better and writers are
  simpler, but every reader pays to apply the deletes until compaction runs, and Iceberg's in-development
  v4 spec no longer allows writing new equality deletes.

**Deletion is not deletion until snapshots expire.** A `DELETE` for a GDPR request creates a new snapshot
that no longer shows the rows, but the bytes survive in two places. With deletion vectors, the current
data files still contain the rows, merely masked. And every older snapshot still references files
holding them, readable through time travel. Physical erasure takes three steps in order:

1. **Compact** every file that holds an erased row. The 20% deleted-fraction trigger above will never
   fire for a handful of rows, so erasure needs its own trigger.
2. **Expire** all snapshots older than that compaction.
3. **Remove** the files no longer referenced; expiry does this for files it un-references.

The 30-day promise is a budget across these steps plus the time to apply the delete: for example,
delete within 7 days, compact within 7, retain snapshots for 7, with slack for failures. The same
promise must reach the append-only bronze change log, which holds the old values too (delete from it
as well, or keep its retention shorter than the deadline), Kafka topics, and every downstream copy that
lineage finds.

### 7.4 Query engine: MPP, vectorization, pushdown and caching

**Massively parallel processing.** A coordinator parses and plans the query, splits the scan into tasks
over file ranges, and schedules them on workers. Stages exchange data through a **shuffle** for joins
and aggregations; the final stage returns results. Two lessons from [Dremel](../papers/dremel.md) carry
over: many small tasks make stragglers cheap to re-dispatch, and a disaggregated shuffle beats a fixed
aggregation tree for joins.

**Vectorized execution.** Operators process batches of a few thousand values per column instead of one
row at a time, so tight loops stay in CPU caches and can use SIMD. MonetDB/X100 showed one to two orders
of magnitude better raw execution than earlier designs on TPC-H
([Boncz, Zukowski and Nes, CIDR 2005](https://www.cidrdb.org/cidr2005/papers/P19.pdf)). Snowflake's
engine is columnar, vectorized and push-based, processing batches of a few thousand rows
([SIGMOD 2016](https://doi.org/10.1145/2882903.2903741)); Databricks' Photon, a vectorized C++ engine for
lakehouse data, reported average speedups of 3x over its previous runtime and over 10x for some workloads
([Behm et al., SIGMOD 2022](https://people.eecs.berkeley.edu/~matei/papers/2022/sigmod_photon.pdf)).

**Pushdown.** Push **projections** (columns) and **predicates** into the scan so the Parquet reader skips
column chunks, row groups and pages; evaluate filters on encoded data where possible (dictionary codes,
run-length runs). **Dynamic filtering** goes further: during a hash join, collect the build side's join
keys and push them to the probe-side scan to skip files and rows. Snowflake describes collecting
statistics on build-side join keys and using them to skip entire files on the probe side.

**Stragglers.** Object-store latency varies and nodes are uneven. Snowflake's **file stealing** lets a
worker that finished its files take unprocessed files from a slower peer, reading them directly from
storage so the straggler is not loaded further.

**Caching, in four places.**

| Cache | Contents | Key | Invalidation |
|---|---|---|---|
| Metadata cache | Table metadata, manifest lists, manifests | File path (immutable) | None needed; new commits are new files |
| Worker local SSD | Column chunks and file footers read recently | File path + column | LRU only; files never change |
| Result cache | Query results of deterministic queries (no `now()`, `rand()`) | Normalized query + snapshot IDs of every table read + caller's policy context and policy version | None needed; new snapshots or policies produce new keys |
| BI extracts / materialized views | Pre-aggregated tables | Refresh schedule | Incremental refresh from snapshot diffs |

Immutability is what makes these caches simple: a file path or a snapshot ID never changes meaning, so
there is no invalidation protocol, only eviction ([caching](../building-blocks/caching.md),
[cache eviction lab](../labs/cache-eviction.md)). Snowflake assigns files to workers by consistent hashing
over file names so repeated scans hit the same node's cache, and it rebalances lazily when a warehouse is
resized rather than shuffling cached data ([consistent hashing lab](../labs/consistent-hashing.md)). Note
the policy context in the result-cache key: two users with different row filters must never share a
cached result.

### 7.5 Workload isolation and the cost model

**Virtual warehouses.** Separating storage from compute makes isolation a matter of provisioning: give
each workload its own compute cluster over the same data. In Snowflake, each query runs on exactly one
virtual warehouse, warehouses do not share worker nodes, and users are encouraged to shut warehouses down
when idle. The paper's example: a load that takes 15 hours on 4 nodes might take 2 hours on 32, at
similar cost, because you pay for node-hours ([SIGMOD 2016](https://doi.org/10.1145/2882903.2903741)).

**Decision.** Separate pools per workload class with different policies:

| Pool | Sizing | Scaling | Admission |
|---|---|---|---|
| ETL | Large, scheduled windows | Scale out for backfills, then down | Job priority queues; backfills capped so they cannot starve daily runs |
| BI and dashboards | Medium, always on in business hours | Scale out by adding clusters for concurrency | Short timeouts, result cache first |
| Ad-hoc | Per team, auto-suspend after minutes idle | Auto-resume on demand | Per-query byte and time limits, queueing beyond concurrency limits |
| ML | Spark clusters or GPU pools reading tables directly | Per job | Quotas per team |

Admission control and queueing protect latency better than overprovisioning
([queueing lab](../labs/queueing.md)); per-team quotas and showback prevent the tragedy of the commons
([multi-tenancy](../patterns/multi-tenancy.md), [capacity and cost](../operations/capacity-cost.md)).

**Cost model.**

| Cost | Driver | Lever |
|---|---|---|
| Storage | Bytes × months, including snapshots kept for time travel | Compression, snapshot expiry, lifecycle tiers for cold partitions |
| Compute | Core-hours (or bytes scanned in scan-priced engines) | Layout and clustering, pruning, caching, right-sized and auto-suspending clusters |
| Requests | Object-store GETs and PUTs | Fewer, larger files; larger ranged reads |
| Network | Cross-region and egress | Keep compute in the data's region; replicate only gold tables |
| Maintenance | Compaction and clustering compute | Schedule by write pattern; skip cold, healthy partitions |

**Capacity-priced versus scan-priced.** Paying per byte scanned is ideal for spiky, small usage and
punishes heavy users with bad layouts; paying for reserved compute is cheaper for steady ETL and BI.
Most large platforms run reserved capacity for predictable workloads and on-demand for the rest.

### 7.6 Governance: catalog, access control and audit

Open formats create a governance problem warehouses never had: **anyone with read access to the bucket
can read the Parquet files directly**, bypassing every grant, row filter and column mask in the catalog.

**Decision: the catalog is the only door.**

- Storage buckets grant access only to the catalog's service identity. Engines receive **short-lived,
  table-scoped credentials** (or signed requests) from the catalog after it checks grants; the Iceberg
  REST catalog spec defines exactly this delegation via vended credentials or remote signing.
- Engines are **trusted** or **untrusted**. Trusted engines (the platform's SQL warehouses and managed
  Spark) receive row-filter and column-mask policies from the catalog and enforce them inside the scan.
  Untrusted engines (a user's own Spark on a laptop) receive data only through pre-filtered views or
  a serving layer, never raw credentials for tables with row or column policies.
- **Policies are attached to tags**, not to individual columns: tag `pii.email` once and every
  table with that tag inherits the mask. Classification scanners propose tags; owners confirm them.
- **Audit** every catalog load, credential vend, query (text, caller, tables, snapshot IDs, bytes read)
  and grant change into a lakehouse table. Because every query records the snapshot IDs it read,
  "who saw this data before we deleted it?" is answerable.
- **Lineage** from query logs and pipeline metadata shows the blast radius of a bad table and the
  downstream copies a deletion request must reach.

Policy evaluation for row filters and column masks is an authorization problem: decisions must be
consistent across engines and explainable. See [Authorization Service](authorization-service.md) and
[Security Architecture](../operations/security.md).

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks first |
|---|---|---|---|
| v1 | Tens of TB, one team | Managed cloud warehouse, nightly loads from OLTP replicas | Cost of storing raw events in the warehouse; ML teams want files |
| v2 | Hundreds of TB | Hive-style Parquet on object storage plus a warehouse for curated data | Partial writes visible to readers, slow directory listing, no updates, two copies drifting |
| v3 | ~20 PB, many engines | Open table format, catalog service with CAS, streaming CDC, maintenance service, separate compute pools, catalog-enforced governance | Hot tables with commit contention, metadata bloat, governance across engines |
| v4 | Multi-region, many business units | Regional catalogs and storage, replicated gold tables, data sharing between accounts, data products with contracts | Organizational: ownership, data contracts and cost allocation across business units |

The v2 → v3 transition is where Iceberg came from: its documentation says it was designed to fix
correctness problems of Hive tables on S3, where tracking partitions in a metastore and files through
listing made atomic changes impossible and planning O(number of partitions)
([Iceberg reliability](https://iceberg.apache.org/docs/latest/reliability/)). S3 itself became strongly
consistent for reads after writes and for listing ([S3 consistency](https://aws.amazon.com/s3/consistency/)),
but listing is still slow and still not atomic across many files, so the table-format design remains the
right one.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Catalog unavailable | No commits; new queries cannot resolve tables | Health checks, commit error rate | Replicated catalog DB across zones; engines cache metadata for in-flight queries; writers buffer in Kafka and catch up |
| Commit conflict storm on a hot table | Writers retry repeatedly, freshness slips | Retry counts, commit latency | Batch commits, compaction on cold partitions only, partial-progress compaction |
| Small-files explosion | Planning and scans slow, request costs rise | Files per partition, average file size | Compaction SLOs per table; alert on file-count growth |
| Bad job writes wrong data | Downstream tables and dashboards wrong | Data quality checks, anomaly detection | Write-audit-publish (stage on a branch, validate, then publish); roll back to the previous snapshot |
| Orphan cleanup too aggressive | In-flight files deleted, table corrupted | Missing-file read errors | Retention longer than the longest write; run cleanup with a dry-run report |
| Snapshot expiry too aggressive | Long queries and time travel fail | "File not found" in long-running reads | Expiry windows longer than the longest query and the time-travel SLA |
| Snapshot expiry too lax | Storage cost grows, GDPR deletes incomplete | Bytes referenced only by old snapshots | Per-table retention policy enforced by maintenance |
| Object-store 503 Slow Down | Scan or write throttling | Error rates per prefix | Spread file paths across prefixes (hash component in paths), retries with backoff and jitter |
| Schema change breaks consumers | Downstream jobs fail or misread | Contract tests in CI | Additive changes only for shared tables; data contracts ([data pipelines](../patterns/data-pipelines.md)) |
| CDC connector lag or slot bloat | Stale silver tables, OLTP disk filling | Connector lag, replication slot size | Alerts, re-snapshot runbook, slot size limits |
| Runaway ad-hoc query | Cluster saturated, cost spike | Bytes scanned, queue time | Per-query limits, isolated pools, auto-kill above thresholds |
| Direct bucket access | Governance bypass | Storage access logs | Bucket policy allows only the catalog identity; credentials vended per table |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why / when to switch |
|---|---|---|---|
| Storage | Open table format on object storage | Proprietary managed warehouse storage | Managed storage is simpler and well optimized; choose it when one engine is enough and lock-in is acceptable |
| Table format | Iceberg (engine-neutral) | Delta Lake, Hudi, DuckLake | Delta if the platform is Databricks-centered; Hudi for upsert-heavy incremental pipelines; DuckLake for smaller, DuckDB-centered stacks |
| Commit mechanism | Catalog service with CAS | File-system rename or put-if-absent on storage | A service adds governance, credential vending and audit at the commit point |
| Row-level updates | Merge-on-read with deletion vectors, compaction | Copy-on-write | COW for rarely updated, read-heavy tables |
| CDC ingestion | Append bronze + periodic MERGE | Direct streaming upserts | Direct upserts when seconds of freshness matter more than read cost |
| Compute | Separate pools per workload | One shared cluster | One cluster is cheaper at small scale; isolation wins once workloads interfere |
| Governance | Catalog-enforced, credential vending | Bucket-level IAM per team | IAM cannot express row filters or column masks |
| Pricing model | Reserved for steady work, on-demand for spiky | All on-demand | On-demand is simplest for small teams; reserved wins for predictable heavy use |

!!! tip "Principal's lens"
    - **Layout is the biggest cost and speed lever.** Partitioning, clustering and file sizing decide
      whether a query reads 140 GB or 3 TB. Fund the maintenance service like a product with SLOs per
      table, not as cron jobs someone wrote once.
    - **Immutability is the architecture.** Immutable files plus one atomic pointer give you ACID,
      time travel, cache coherence and safe retries almost for free. Every feature that weakens
      immutability (in-place updates, shared mutable caches) must justify itself.
    - **Openness moves the security boundary.** With open files, the bucket is the database. Put the
      catalog in front of every read, vend narrow credentials, and treat direct bucket access as an
      incident.
    - **Retention is a legal promise, not a storage setting.** Time travel and snapshots keep deleted
      data alive. Tie snapshot expiry and compaction to your deletion SLAs and audit that they hold.
    - **Optimize for the organization's cost curve.** Showback per team, auto-suspend, and query limits
      change behavior more than any engine optimization.

## 11. Interview follow-ups

??? question "How can a table format give ACID transactions on an object store that has no transactions?"
    All table state lives in immutable files plus one pointer to the current metadata file. A writer
    writes new data and metadata files, then atomically swaps the pointer with a compare-and-swap in
    the catalog. Readers read whichever metadata the pointer named when they started, so they see a
    complete snapshot. A failed swap means another writer won; the loser re-validates and retries.

??? question "Two jobs write to the same table at the same time. What happens?"
    Both build new snapshots from the same base. The first swap succeeds. The second fails, reloads the
    new metadata and checks its assumptions: an append can simply be re-applied by writing a new
    manifest list; a compaction checks that all files it rewrote still exist and gained no new
    deletes; an overwrite checks that no conflicting files were added to its partitions. If the checks pass it commits, otherwise it
    fails.

??? question "Your streaming job commits every 10 seconds. What goes wrong and how do you fix it?"
    Each commit creates small files, a new manifest and a new metadata file, so file counts, metadata
    size and planning time grow quickly, and frequent commits contend with compaction. Commit every
    one to five minutes, compact cold partitions on a schedule, rewrite manifests, expire snapshots and
    clean old metadata files.

??? question "How does a query for one country over a week avoid reading the whole table?"
    The time filter prunes manifests by partition summaries. Per-file min/max on country prunes files,
    but only if data is clustered by country within each partition, which compaction does. The Parquet
    reader reads just the projected columns and skips row groups by statistics. Together these cut
    bytes read by orders of magnitude.

??? question "Copy-on-write or merge-on-read for a CDC-fed customer table?"
    Merge-on-read with deletion vectors: frequent scattered updates would make copy-on-write rewrite
    most files on every batch. Readers pay a small cost to apply deletion vectors, and compaction
    rewrites files whose deleted fraction crosses a threshold. Copy-on-write fits tables updated
    rarely in bulk and read heavily.

??? question "A user requests deletion of their data. When is it really gone?"
    After the delete commits, the rows are invisible to current queries, but old snapshots still
    reference the files, and with deletion vectors the current files still contain the rows. The
    data is gone only after compaction rewrites the files holding the rows, snapshots older than that
    compaction are expired, and the unreferenced files are removed. The whole chain, plus copies in
    bronze, Kafka and downstream tables, must fit inside the deletion SLA.

??? question "How do you stop someone from bypassing column masks by reading Parquet files directly?"
    Do not give users storage credentials. Only the catalog's identity can read the bucket; the
    catalog checks grants and vends short-lived credentials scoped to one table to trusted engines that
    enforce row filters and masks. Users of untrusted engines get pre-filtered views or a query
    service, never raw file access.

??? question "Why separate storage and compute at all, given local disks are faster?"
    Independent scaling and isolation: many clusters read one copy, sized and billed by workload, and
    shut down when idle. Storage durability comes from the object store instead of replicating data
    across compute nodes. Local SSD caches recover most of the speed for hot data, as Snowflake's
    design shows.

## References

- Apache Iceberg, [Table specification](https://iceberg.apache.org/spec/), [Reliability](https://iceberg.apache.org/docs/latest/reliability/), [Partitioning](https://iceberg.apache.org/docs/latest/partitioning/), [Evolution](https://iceberg.apache.org/docs/latest/evolution/), [Maintenance](https://iceberg.apache.org/docs/latest/maintenance/), and the [REST catalog spec](https://iceberg.apache.org/rest-catalog-spec/).
- M. Armbrust et al., [Delta Lake: High-Performance ACID Table Storage over Cloud Object Stores](https://www.vldb.org/pvldb/vol13/p3411-armbrust.pdf), VLDB 2020; [Delta transaction log protocol](https://github.com/delta-io/delta/blob/master/PROTOCOL.md).
- DuckLake, [DuckLake 1.0](https://ducklake.select/2026/04/13/ducklake-10/), 2026.
- Apache Hudi, [Table and query types](https://hudi.apache.org/docs/table_types).
- M. Armbrust, A. Ghodsi, R. Xin, M. Zaharia, [Lakehouse: A New Generation of Open Platforms](https://www.cidrdb.org/cidr2021/papers/cidr2021_paper17.pdf), CIDR 2021.
- B. Dageville et al., [The Snowflake Elastic Data Warehouse](https://doi.org/10.1145/2882903.2903741), SIGMOD 2016.
- P. Boncz, M. Zukowski, N. Nes, [MonetDB/X100: Hyper-Pipelining Query Execution](https://www.cidrdb.org/cidr2005/papers/P19.pdf), CIDR 2005.
- A. Behm et al., [Photon: A Fast Query Engine for Lakehouse Systems](https://people.eecs.berkeley.edu/~matei/papers/2022/sigmod_photon.pdf), SIGMOD 2022.
- AWS, [Optimizing Amazon S3 performance](https://docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance.html), [S3 strong consistency](https://aws.amazon.com/s3/consistency/), [S3 conditional writes (2024)](https://aws.amazon.com/about-aws/whats-new/2024/08/amazon-s3-conditional-writes/), [S3 pricing](https://aws.amazon.com/s3/pricing/).
- Google Cloud, [BigQuery pricing](https://cloud.google.com/bigquery/pricing).
- Related on this site: [Dremel](../papers/dremel.md), [Data pipelines](../patterns/data-pipelines.md), [Object storage](../building-blocks/object-storage.md), [Object store (S3-like)](object-store.md), [GFS & MapReduce](../papers/gfs-mapreduce.md), [Partitioning](../building-blocks/partitioning.md), [Caching](../building-blocks/caching.md), [Multi-tenancy](../patterns/multi-tenancy.md), [Capacity & cost](../operations/capacity-cost.md), [Ad click aggregation](ad-click-aggregation.md), [Experimentation platform](experimentation-platform.md), [Authorization service](authorization-service.md).
