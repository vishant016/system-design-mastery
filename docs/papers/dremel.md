# Dremel

!!! abstract "Why read this"
    Dremel ("Dremel: Interactive Analysis of Web-Scale Datasets", Melnik, Gubarev, Long, Romer,
    Shivakumar, Tolton and Vassilakis, VLDB 2010) showed that SQL-style aggregation queries over
    **trillion-row, nested, read-only datasets** can finish in **seconds** on shared clusters. Two
    ideas carry it: a **columnar format for nested records** using **repetition and definition
    levels**, and a **multi-level serving tree** borrowed from web search that pushes the query down
    and aggregates partial results on the way up. Dremel became the engine behind **BigQuery**, and its
    encoding is what **Apache Parquet** uses for nested data. The 2020 retrospective ("Dremel: A Decade
    of Interactive SQL Analysis at Web Scale", VLDB 2020, written for the Test of Time Award) is just
    as valuable: it explains how Dremel moved to **disaggregated storage**, an **in-memory shuffle
    tier** and **serverless** scheduling, and lists what the original design got wrong.

## Context — the problem they faced

By the mid-2000s Google stored almost everything as **Protocol Buffers**: logs, crawl output, crash
reports, monitoring data. Records were deeply nested and repeated, often with schemas of thousands
of fields of which any given record used a small fraction. Analysis meant writing a MapReduce (often
in Sawzall), waiting minutes to hours, and repeating. The original paper's opening examples are
mundane on purpose: crash reporting, Android Market install data, spam analysis, disk I/O
statistics for hundreds of thousands of disks, build test results.

Three constraints shaped the design:

- **Scale demands parallelism.** The paper points out that reading 1 TB of compressed data in one
  second would take tens of thousands of commodity disks. Interactive queries over that much data
  must run on thousands of machines at once.
- **Shared clusters mean stragglers.** Machines are shared with other jobs, preempted and
  heterogeneous; some tasks will always run slow or fail.
- **Normalizing nested data is prohibitive.** Flattening protobufs into relational tables would
  multiply storage and require joins at query time. The data should be queried **in situ**, where
  it already lives (GFS, Bigtable), without a load step.

The 2020 paper adds the cultural context: Google's conventional wisdom then was that "SQL doesn't
scale", and Dremel was one of the first systems to bring SQL back for big data analysis. Dremel had
been in production since 2006, four years before the paper.

## Key ideas / architecture

### Columnar storage for nested records

Column stores for flat relational tables were well known. The problem is nesting: if you store all
values of `Name.Language.Code` contiguously, how do you know which `Name` and which record each
value belongs to, and which parents were present when a value is missing? Dremel attaches two small
integers to every value (including NULL placeholders):

- **Repetition level (r):** at which repeated field in the path this value repeated. 0 means "a new
  record starts here".
- **Definition level (d):** how many of the optional or repeated fields in the path are actually
  present. If d is less than the maximum, the value is NULL and d tells you how deep the record is
  defined.

Using the paper's schema (a `Document` with a repeated `Name`, each holding repeated `Language`
groups with a required `Code` and optional `Country`, plus an optional `Url`), the first sample
record has three Names: the first with two Languages, the second with none, the third with one. The
`Name.Language.Code` column becomes:

| value | r | d | meaning |
|---|---|---|---|
| en-us | 0 | 2 | new record, first Name, first Language |
| en | 2 | 2 | Language repeated inside the same Name |
| NULL | 1 | 1 | Name repeated, but this Name has no Language |
| en-gb | 1 | 2 | Name repeated again, with a Language |
| NULL | 0 | 1 | next record: one Name, no Language |

Three details make this efficient. NULLs are not stored as values; a definition level below the
maximum implies them. Levels are omitted when they carry no information (a required top-level field
like `DocId` stores none). And levels are bit-packed using only as many bits as the maximum needs.
Because every column carries its own structure, a query can read **just the columns it needs**
without touching ancestor or sibling fields.

Going the other way, Dremel builds a small **finite-state machine** per query from the selected
fields: it reads a value from one column, looks at the next repetition level to decide which column
to read next, and rebuilds records containing only the selected fields. For aggregation queries
Dremel avoids reassembly entirely, scanning columns in lockstep and emitting results already
annotated with levels.

The measured payoff on a single machine: reading a few columns from columnar storage was about **an
order of magnitude** faster than reading records, with time growing linearly in the number of fields;
the crossover where record storage wins was often at **dozens of fields**. On a 3,000-node test, a
query that read one text field used about **0.5 TB** of columnar data versus **87 TB** for a
MapReduce over records. Switching MapReduce to columnar input took it from hours to minutes, and
Dremel took it from minutes to seconds.

### The serving tree

```mermaid
flowchart TB
    CL["Client"] --> R["Root server<br/>parses query, reads metadata,<br/>rewrites into partial queries"]
    R --> I1["Intermediate server"]
    R --> I2["Intermediate server"]
    I1 --> L1["Leaf server<br/>scans tablets"]
    I1 --> L2["Leaf server"]
    I2 --> L3["Leaf server"]
    I2 --> L4["Leaf server"]
    L1 --> ST[("Storage layer<br/>GFS or local disk,<br/>columnar tablets, 3x replicated")]
    L2 --> ST
    L3 --> ST
    L4 --> ST
```

A query like `SELECT A, COUNT(B) FROM T GROUP BY A` arrives at the root, which finds all
**tablets** (horizontal partitions) of T and rewrites the query: each child computes
`COUNT(B) AS c ... GROUP BY A` over its share, and the parent computes `SUM(c) GROUP BY A` over the
children's results. Every level repeats the rewrite until the leaves scan tablets in parallel;
partial aggregates flow back up. This is the scatter-gather pattern of web search applied to SQL.

Tree depth matters for results with many groups. With 2,900 leaf servers, a GROUP BY returning a few
hundred groups ran in about 3 seconds with a three-level tree and gained little from a fourth level,
while a GROUP BY producing about 1.1 million groups was "off the chart" with two levels (the root
merged thousands of inputs nearly serially) and was **halved** by going from three to four levels.

### Fighting stragglers

A **query dispatcher** schedules tablets onto **slots** (threads on leaf servers; the paper's example
is 3,000 leaves with 8 threads each, 24,000 slots, so a 100,000-tablet table gets about 5 tablets per
slot). It keeps a histogram of tablet processing times and reschedules slow tablets elsewhere,
sometimes repeatedly. Leaves fail over to another replica when one is unreachable, and read-ahead
caching hit about 95%. Users can also ask for a result once a **minimum percentage of tablets** has
been scanned (say 98%), trading exactness for latency; on a two-way replicated table the paper shows
the last few tablets stretching a query from under a minute to several minutes. Top-k and
count-distinct use one-pass approximate algorithms.

Headline results: in a monthly workload most queries finished **under 10 seconds**; some reached
scan rates close to **100 billion records per second**; a top-k query over a trillion-row table
scaled near-linearly from 1,000 to 4,000 nodes with total CPU nearly constant (about 300,000
seconds). The codebase was under 100,000 lines.

## What was clever

- **Structure lives with each column.** Repetition and definition levels make every column
  self-sufficient, so projection pushdown works on nested data with no joins and no reassembly.
- **Treating analytics like search serving.** A fixed fan-out tree with query rewriting at each
  level gave low-latency aggregation without a general-purpose distributed query engine.
- **Designing for unreliable, shared machines.** Small tablets, rescheduling, replica failover and
  "good enough" partial results made latency a function of total capacity rather than the slowest
  node.
- **Complementing MapReduce instead of replacing it.** The same columnar files served MapReduce,
  FlumeJava and Dremel, so batch jobs produced data that analysts could query immediately.

## What they got wrong or what changed later

The 2020 retrospective (with five BigQuery engineers added as authors) is unusually direct about
this. Its own list of misses: the need for a **reliable, fast shuffle layer rather than a static
aggregation tree**, the importance of **managed storage alongside in situ analysis**, and the need
for **rigorous SQL design** that follows standards.

### Disaggregated storage

Dremel began in 2006 as a 20% project on a few hundred shared-nothing servers with data on local
disks. Moving to Borg in early 2009 meant sharing spindles with other jobs, so tables were kept as
three replicas on local disks. That coupled storage and compute: resizing required moving data,
scaling storage meant buying CPU, and data was locked inside Dremel. The team then moved Dremel onto
GFS. The first experiment was **an order of magnitude slower**, partly because opening hundreds of
thousands of files took seconds and the metadata format assumed disk seeks rather than network round
trips. After tuning the format, metadata, prefetching and affinity, the disaggregated version beat
local disks on latency and throughput for typical workloads. Colossus (the successor to GFS, see
[GFS & MapReduce](gfs-mapreduce.md)) added more headroom.

### Disaggregated memory: the shuffle

```mermaid
flowchart LR
    Q["Query coordinator<br/>builds a DAG of stages"] --> S1["Stage 1 workers<br/>scan, filter, partial agg"]
    S1 -->|"hash partition"| SH[("Distributed in-memory<br/>shuffle tier")]
    SH --> S2["Stage 2 workers<br/>final GROUP BY, sort"]
    S2 --> SH2[("Shuffle tier")]
    SH2 --> S3["Stage 3 worker<br/>final ORDER BY, LIMIT"]
    STO[("Colossus<br/>columnar files")] --> S1
    SCH["Central scheduler<br/>slots, reservations"] -.-> Q
```

Shortly after the 2010 paper Dremel added joins through a MapReduce-style shuffle on workers' local
RAM and disk. Colocating shuffle with compute scaled badly (shuffle cost grows with producers times
consumers) and stranded resources. After a Colossus-based attempt in 2012, in 2014 they settled on a
**separate, distributed, in-memory transient storage tier** for shuffle. The paper reports an order
of magnitude lower shuffle latency, an order of magnitude larger shuffles and more than 20% lower
resource cost; in BigQuery this disaggregated memory accounts for about 80% of the service's memory
footprint, and the same layer powers Cloud Dataflow's shuffle.

The shuffle tier changed the execution model. Persisted shuffle output acts as a **checkpoint**
between stages, so the fixed serving tree gave way to **flexible execution DAGs** built per query,
with **centralized scheduling** (from 2012) handing out slots and supporting reservations. Plans can
change at run time: Dremel starts a join as a hash join, and if one side turns out small it cancels
that shuffle and switches to a broadcast join.

### In situ was not enough, and SQL needed rigor

Dremel's self-describing columnar format, shared inside Google, let MapReduce output become
queryable with no load step, a pattern that anticipated data lakes. It later read Avro, CSV and JSON
and federated queries to Bigtable, F1 and Cloud Storage. But in situ data can't be reorganized or
given statistics, many queries hit data seen for the first time, and DML on loose files is
impractical; external customers also did not want to manage files securely. Hence **BigQuery managed
storage** next to external tables. On the language side, Dremel's quirky dialect (it initially had
no joins) was replaced by **GoogleSQL**, an ANSI-based dialect shared by BigQuery, Spanner, Bigtable
and others. Its parser and analyzer are open source; the project was called ZetaSQL until it was
[renamed GoogleSQL in 2026](https://opensource.googleblog.com/2026/02/zetasql-is-being-renamed-to-googlesql.html).

### Columnar format: Capacitor, Parquet and the alternatives

In 2014 Google began moving to **Capacitor**, a successor format that embeds a small predicate
evaluator in the storage library (partition and predicate pruning, vectorization, skip indexes,
heuristic predicate reordering) and **reorders rows** to lengthen run-length-encoded runs, saving
about 17% overall across 40 datasets in the paper's test.

Outside Google, Twitter and Cloudera announced **Apache Parquet** in 2013, citing Dremel, and Parquet
adopted the repetition and definition level encoding. ORC and Apache Arrow chose a different
encoding: **lengths (or offsets) of repeated fields and presence bits**. The retrospective compares
them honestly: levels let a reader decode one column without reading ancestors, but repeat structural
information in every child column; on 65 deep, wide internal datasets the length and presence
encoding was **13% smaller** on average. Neither is strictly better.

## Lessons you can reuse

1. **Store data the way you query it.** Analytical scans touch few columns of many rows; columnar
   layout plus lightweight compression turns 87 TB of reads into 0.5 TB. See
   [Data Pipelines](../patterns/data-pipelines.md) for where columnar formats sit in a lakehouse.
2. **Denormalize into nested records when joins are the bottleneck.** Dremel succeeded for years with
   almost no join support because related data lived inside one record.
3. **Use tree aggregation for fan-in.** A single node merging thousands of partial results is a
   bottleneck; add intermediate levels, or better, shuffle by key so many nodes share the final
   merge.
4. **Split work into many small tasks and re-dispatch stragglers.** Latency then depends on total
   capacity, not the slowest machine. The same logic drives hedged requests; see
   [Resilience Patterns](../patterns/resilience.md).
5. **Offer approximate or partial answers explicitly.** "98% of tablets" or HyperLogLog-style
   distinct counts can cut latency severalfold; make the trade a user-visible option.
6. **Disaggregate storage, compute and even memory once the network allows it.** Independent
   scaling and pooling beat local-disk speed for multi-tenant analytics, but expect to re-engineer
   metadata and file access when every seek becomes a network round trip.
7. **Provide both in situ and managed storage.** Querying files in place is great for adoption;
   managed tables are needed for statistics, layout optimization, DML and governance.

## Where it shows up in interviews

- **"Design an analytics system / ad click aggregation / metrics dashboard over petabytes."**
  Strong answers separate the OLTP path from an OLAP store using columnar files (Parquet) on object
  storage, a distributed query engine with partial aggregation, and partition pruning. See
  [Ad Click Aggregation](../case-studies/ad-click-aggregation.md) and
  [Metrics & Monitoring](../case-studies/metrics-monitoring.md).
- **"Row store or column store?"** Explain selective column reads, compression on homogeneous
  columns, and the write and point-lookup costs of columnar layouts. See
  [Relational Databases & Storage Engines](../building-blocks/databases-relational.md).
- **"How would you make a 1,000-node query fast at p99?"** Small tasks, speculative re-execution,
  replicas, approximate answers, stand-by worker pools.
- **"Why is BigQuery (or Snowflake) serverless and what does that cost you?"** Disaggregated storage
  and shuffle, slot-based scheduling, cold data reads over the network.

## Check yourself

??? question "What problem do repetition and definition levels solve that a plain column store does not?"
    A plain column of values loses record structure: for a repeated field you can't tell whether two
    values came from the same parent, different parents, or different records, and for a missing
    optional field you can't tell which ancestors existed. The repetition level says at which
    repeated ancestor a value starts a new list entry (0 means a new record), and the definition
    level says how many optional or repeated ancestors are present. Together they let any single
    column be decoded and records be rebuilt losslessly from any subset of columns.

??? question "In the paper's example, the second Name of record r1 has no Language. Why does the Name.Language.Code column still contain a NULL for it?"
    Without that placeholder, the next value 'en-gb' would appear to belong to the second Name
    rather than the third. The NULL with repetition level 1 marks "Name repeated here", and its
    definition level of 1 says Name is present but Language is not. NULLs cost almost nothing because
    they are encoded only by the levels, not stored as values.

??? question "Why did a deeper serving tree halve the time of one GROUP BY query but barely help another?"
    The query with a few hundred groups returns small partial results, so the root merges them
    quickly regardless of depth. The query with about 1.1 million distinct groups returns large
    partial results from thousands of leaves; with a shallow tree, one root merges them nearly
    serially. Adding a level spreads that merge across intermediate servers. Aggregation cost
    depends on result size, not only input size.

??? question "The 2020 paper says a static aggregation tree was a mistake. What replaced it, and why?"
    A disaggregated in-memory shuffle tier and per-query execution DAGs scheduled centrally. The
    fixed tree suited single-pass aggregations but could not do large joins or sorts efficiently,
    and colocating shuffle data with compute scaled badly and stranded resources. Persisting shuffle
    output between stages also acts as a checkpoint, letting the scheduler preempt or resize work and
    letting the engine change join strategy at run time.

??? question "Parquet uses Dremel's encoding but Arrow and ORC do not. What is the trade-off?"
    Repetition and definition levels put all structural information in each leaf column, so you can
    read one column without its ancestors, at the cost of redundancy in deep or wide schemas.
    Length or offset plus presence encoding stores structure once per level, which the 2020 paper
    found about 13% smaller on average, but readers must also read ancestor columns. Offsets suit
    Arrow's in-memory random access; lengths compress better on disk.

??? question "Your team wants interactive queries directly over raw JSON logs in object storage. What will hurt, according to Dremel's experience?"
    Record-oriented formats force reading whole records and converting on the fly, so I/O and CPU
    rise sharply versus columnar files. In situ data has no statistics or optimized layout, so
    pruning and planning are weak, and DML or schema changes on loose files are impractical. Expect
    to add a managed or compacted columnar copy (Parquet with partitioning, or a table format) for
    hot data, while keeping in situ access for exploration.

## Sources

- Melnik et al. "Dremel: Interactive Analysis of Web-Scale Datasets." VLDB 2010 (PVLDB 3(1)).
  [research.google](https://research.google/pubs/dremel-interactive-analysis-of-web-scale-datasets-2/)
- Melnik et al. "Dremel: A Decade of Interactive SQL Analysis at Web Scale." VLDB 2020 (PVLDB
  13(12)), Test of Time Award paper.
  [PDF](https://www.vldb.org/pvldb/vol13/p3461-melnik.pdf) ·
  [research.google](https://research.google/pubs/dremel-a-decade-of-interactive-sql-analysis-at-web-scale/)
- Apache Parquet format specification (nested encoding with definition and repetition levels).
  [parquet.apache.org](https://parquet.apache.org/docs/file-format/nestedencoding/) ·
  [parquet-format on GitHub](https://github.com/apache/parquet-format)
