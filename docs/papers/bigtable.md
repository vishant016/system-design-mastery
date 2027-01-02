# Bigtable

!!! abstract "Why read this"
    Bigtable (OSDI 2006) is the template for the wide-column store and for the **LSM-tree storage
    engine** behind HBase, Cassandra, ScyllaDB, RocksDB-based systems and Google Cloud Bigtable. In
    about fifteen pages it shows how to build a petabyte-scale, sorted, range-partitioned store from
    three pieces you already have: a distributed file system (GFS), a lock service (Chubby), and an
    immutable file format (SSTable). It also contains one of the most quoted design decisions in
    distributed systems: offer **single-row transactions only** and wait for real demand before
    building anything bigger. Read it to understand memtables, SSTables and compaction from the
    source, and to see how a small, opinionated API kept a system operable at Google scale.

## Context — the problem they faced

By 2004–2005 Google had many products that needed structured storage at a scale no commercial
database served affordably: the web index (a table of crawled pages and their metadata), Google
Earth imagery, Google Analytics, Personalized Search and Google Finance, among others. The demands
pulled in opposite directions. Web indexing wanted throughput over billions of rows and batch
processing with MapReduce; user-facing products wanted low-latency point reads. Data sizes ranged
from URLs to satellite imagery.

The authors (Fay Chang, Jeffrey Dean, Sanjay Ghemawat, Wilson Hsieh, Deborah Wallach, Mike
Burrows, Tushar Chandra, Andrew Fikes and Robert Gruber) chose not to build a relational database.
They aimed for a simple data model that gives clients control over layout and locality, scales by
adding machines, and runs on Google's existing infrastructure: GFS for durability, Chubby for
coordination and the cluster scheduler for machine management.

## Key ideas / architecture

### The data model: a sorted, sparse, multi-dimensional map

A Bigtable is a **sparse, distributed, persistent, multi-dimensional sorted map**:

```text
(row: string, column: string, timestamp: int64)  ->  value: uninterpreted bytes
```

- **Rows** are arbitrary strings (up to 64 KB), kept in **lexicographic order**. Every read or
  write of a single row is atomic, regardless of how many columns it touches. Because rows are
  sorted, the choice of row key *is* the physical layout. The canonical example stores web pages
  under reversed hostnames (`com.cnn.www/index.html`) so that pages from the same domain sit next
  to each other and domain-level scans are efficient.
- **Columns** are grouped into **column families** (`family:qualifier`, for example
  `anchor:cnnsi.com`). Families are declared in the schema, are few (hundreds at most), and are the
  unit of access control, compression and memory accounting. Qualifiers are unbounded and created on
  write, so one row can have millions of columns while its neighbor has three.
- **Timestamps** version each cell. Bigtable can assign them or clients can supply them. Per-family
  garbage-collection settings keep only the last *n* versions or only versions newer than some age.

Sparse means an absent cell costs nothing, which made Bigtable a natural fit for data whose shape
varies per row.

### Tablets and the system architecture

A table is range-partitioned by row key into **tablets**, each roughly 100–200 MB by default.
Tablets split as they grow and can merge; they are the unit of distribution and load balancing.

```mermaid
flowchart TB
    CL["Client library<br/>caches tablet locations"]
    CH["Chubby<br/>5 replicas, Paxos"]
    MA["Master<br/>assigns tablets, balances,<br/>schema, garbage collection"]
    subgraph TS["Tablet servers"]
        T1["Tablet server 1<br/>tablets A-F"]
        T2["Tablet server 2<br/>tablets G-M"]
        T3["Tablet server 3<br/>tablets N-Z"]
    end
    GFS[("GFS<br/>SSTables + commit logs")]
    CL -->|"locate root tablet"| CH
    CL -->|"reads and writes, direct"| TS
    MA -->|"master lock, server liveness"| CH
    TS -->|"server locks"| CH
    MA -.->|"load and unload tablets"| TS
    TS --> GFS
```

- **One master** assigns tablets to tablet servers, detects servers joining and leaving, balances
  load, garbage-collects files in GFS, and handles schema changes. It is **not on the data path**:
  clients find tablets through the location hierarchy and talk to tablet servers directly, so the
  master is lightly loaded in practice.
- **Many tablet servers** each serve somewhere between tens and a thousand tablets, handle reads
  and writes, and split tablets that grow too large.
- **Chubby** (see [Chubby & ZooKeeper](chubby-zookeeper.md)) is the source of truth for
  membership and leadership. It guarantees at most one active master, stores the bootstrap location
  of the root tablet, holds schema and access-control lists, and acts as the failure detector for
  tablet servers.

### Membership through Chubby locks

Each tablet server, on startup, creates a uniquely named file in a Chubby "servers" directory and
takes an exclusive lock on it. A tablet server that loses its lock (for example, during a network
partition that expires its Chubby session) stops serving. The master periodically asks each server
about its lock; if a server is unreachable or reports a lost lock, the master tries to take that
server's lock itself. If it succeeds, Chubby is alive and the server is either dead or cut off, so
the master deletes the file (guaranteeing the server can never serve again) and reassigns its
tablets. If the master's own Chubby session expires, it kills itself. This is a clean pattern:
**the lock service, not the master's own heartbeats, decides who is alive**, so a partitioned
master cannot cause two servers to serve one tablet.

### The tablet location hierarchy

```mermaid
flowchart LR
    CF["Chubby file<br/>points to root tablet"]
    RT["Root tablet<br/>(first METADATA tablet,<br/>never split)"]
    M1["METADATA tablet 1"]
    M2["METADATA tablet N"]
    U1["User tablet"]
    U2["User tablet"]
    U3["User tablet"]
    CF --> RT
    RT --> M1
    RT --> M2
    M1 --> U1
    M1 --> U2
    M2 --> U3
```

Tablet locations are stored in Bigtable itself, in a three-level B+-tree-like hierarchy. A Chubby
file holds the root tablet's location; the root tablet indexes the METADATA tablets; each METADATA
row maps a (table, end row) key to a user tablet's location. The root tablet never splits, so the
hierarchy never grows beyond three levels. With roughly 1 KB per METADATA row and 128 MB METADATA
tablets, the paper calculates this addresses \( 2^{34} \) tablets.

Clients cache locations aggressively and prefetch neighbors. A cold client needs three network
round trips (including one to Chubby); a stale cache can cost up to six, because stale entries are
discovered only on a miss. Because Chubby is consulted only to bootstrap, it stays out of the steady
state request path.

### Inside a tablet server: the LSM write and read path

```mermaid
flowchart LR
    W["Write"] -->|"1. append, group commit"| LOG[("Commit log in GFS")]
    W -->|"2. insert"| MEM["Memtable<br/>sorted, in memory"]
    MEM -->|"minor compaction<br/>when full"| SS1[("SSTable")]
    SS1 --> MC["Merging / major compaction"]
    SS2[("SSTable")] --> MC
    MC --> SS3[("SSTable<br/>no deletion markers")]
    R["Read"] -->|"merged view"| MEM
    R -->|"bloom filter, then block index"| SS2
    R --> SS3
```

- A **write** is checked for authorization, appended to the tablet server's commit log in GFS
  (with group commit to amortize small writes), and then inserted into the **memtable**, a sorted
  in-memory buffer.
- An **SSTable** is an immutable, sorted file of key-value pairs, divided into blocks (64 KB by
  default) with a block index loaded into memory, so a lookup costs at most one disk seek.
- A **read** consults a merged view of the memtable and the tablet's SSTables. Since all are
  sorted, merging is cheap.
- **Minor compaction** freezes a full memtable and writes it out as a new SSTable, which bounds
  memory and shortens log replay on recovery.
- **Merging compaction** combines a few SSTables and the memtable into one, bounding how many files
  a read must touch.
- **Major compaction** rewrites all of a tablet's SSTables into exactly one and is the only point at
  which deleted data and deletion markers are physically removed. That matters for both disk usage
  and privacy: deleted data is gone only after a major compaction.

**Immutability does a lot of work.** Readers of SSTables need no locks. Removing data becomes a
garbage-collection problem: the master runs mark-and-sweep over SSTables listed in METADATA.
Splitting a tablet is nearly free because both children keep sharing the parent's SSTables until
compaction rewrites them. Only the memtable is mutable, and it uses copy-on-write rows so reads and
writes proceed in parallel.

### Refinements that made it fast

- **Locality groups.** Column families can be grouped so each group gets its own SSTables. A scan
  of page metadata never reads page contents. A locality group can be marked in-memory, which Google
  used for small, hot data such as the METADATA table's location family.
- **Compression** is per locality group and per block, so a small read decompresses only one block.
  Many clients used a two-pass scheme: a long-window pass that finds repeated strings across rows (a
  web crawl has many near-duplicate pages, especially when versions of a page are stored together)
  followed by a fast local compressor. Good row-key design increased the compression ratio because
  similar data ended up adjacent.
- **Two caches**: a scan cache of key-value pairs for repeated reads of the same data, and a block
  cache of SSTable blocks for reads near recently read data.
- **Bloom filters** per SSTable (optional per locality group) answer "might this SSTable contain
  this row/column?" so most reads for absent data never touch disk. See
  [Probabilistic Data Structures](../building-blocks/probabilistic.md).
- **One commit log per tablet server**, not per tablet. Per-tablet logs would mean many concurrent
  GFS files and many seeks. The cost shows up at recovery, when a dead server's tablets are spread
  across many servers that would each read the whole log. Bigtable sorts the log by
  (table, row, sequence number) in parallel first, so each new owner reads only its contiguous
  piece.
- **Fast tablet migration**: before moving a tablet, the source does a minor compaction, stops
  serving, and does another tiny compaction, so the destination does not need to replay any log.

### Single-row transactions only

Bigtable gives atomic read-modify-write on a single row and nothing across rows. The team reasoned
that many applications they studied needed only single-row atomicity, and that general distributed
transactions would add complexity and cost for everyone. The one notable cross-row need,
secondary indexes, they planned to address with a specialized mechanism rather than general
transactions. Single-row atomicity is cheap because a row always lives in exactly one tablet on
exactly one server.

## What was clever

- **Composing, not reinventing.** Durability is GFS's job, leadership and membership are Chubby's,
  and the tablet server is close to stateless: all state is in GFS, so any server can take over
  any tablet. This is why recovery is a reassignment, not a data copy.
- **Making the row key the schema.** Sorted rows plus client-chosen keys let applications design
  locality (all of a user's data together, all of a domain's pages together) and turn scans into
  sequential I/O.
- **An LSM tree on top of an append-only file system.** GFS was good at large sequential writes
  and poor at random small writes. Turning all writes into log appends plus immutable SSTable
  writes fits the underlying system perfectly.
- **Metadata stored in the system itself**, with only the bootstrap pointer in Chubby. The location
  service scales exactly as the data does.
- **Narrow API, wide reach.** By refusing to support joins, multi-row transactions or SQL, the
  team kept the system simple enough to run many large clusters across many products.

## What they got wrong or what changed later

**Applications wanted cross-row transactions after all.** Within a few years Google built three
systems on or alongside Bigtable to add them:

- **Percolator** (OSDI 2010) added snapshot-isolation transactions on top of Bigtable using a
  timestamp oracle and lock columns, to update the web index incrementally rather than in large
  batch rebuilds.
- **Megastore** (CIDR 2011) added ACID transactions within "entity groups" and synchronous
  cross-datacenter replication with Paxos, trading write throughput for availability and easier
  programming.
- **Spanner** (OSDI 2012) went further, with general distributed transactions and SQL. Its paper
  argues it is better to have application developers deal with performance problems from overusing
  transactions than to always code around their absence. See [Spanner](spanner.md).

The lesson is not that Bigtable's decision was wrong, since it shipped and scaled, but that "most
applications don't need X" is a statement about **today's** applications.

**SQL came back too, without the transactions.** Google Cloud's Bigtable now accepts GoogleSQL queries and
has continuous materialized views (generally available April 2026), which can also serve as asynchronous
secondary indexes ([release notes](https://docs.cloud.google.com/bigtable/docs/release-notes)). The write
model is still atomic per row only, so the row key remains the main design decision.

**Single-cluster scope.** The 2006 Bigtable replicated through GFS within one cluster;
cross-cluster replication was eventually added (asynchronous, eventually consistent), and Cloud
Bigtable later offered it to customers. Applications needing strongly consistent multi-region
writes moved to Megastore and Spanner.

**Chubby as a hard dependency.** If Chubby is unavailable for long, Bigtable becomes unavailable.
The paper measured this explicitly across 14 clusters and found the impact very small (0.0047% of
server hours on average), but it is a reminder that a coordination service is part of your
availability budget.

**Hot-spotting from sequential keys.** Because tablets are key ranges, monotonically increasing row
keys (timestamps, auto-increment IDs) send all writes to one tablet. The model hands that problem
to the schema designer; modern guidance for Cloud Bigtable and HBase spends many pages on key design
(salting, field promotion, reversing timestamps).

**Its open-source descendants diverged.** HBase is a direct clone (HMaster, RegionServers, HFiles,
ZooKeeper, the `hbase:meta` table). Cassandra took the data model and LSM storage engine but
replaced the master and range-partitioning with Dynamo's leaderless ring (see
[Cassandra](cassandra.md) and [Dynamo](dynamo.md)). LSM compaction strategies became a field of
their own.

## Lessons you can reuse

1. **Make servers stateless by pushing state into a replicated store.** If all durable state lives
   in a shared, replicated layer, failover becomes reassignment of ownership, measured in seconds,
   rather than data copy, measured in hours.
2. **Use a lock service as the arbiter of liveness and ownership.** Do not let a leader decide on
   its own that a worker is dead; take the worker's lease or lock so the two cannot both act. Add
   fencing (the master deletes the server's file) so an old owner can never come back.
3. **Choose the row key for your dominant access pattern.** Range-partitioned stores reward keys
   that cluster related data and punish keys that are monotonic. Model the top three queries
   before you pick a key.
4. **Use an LSM design when writes dominate.** Append to a log, buffer in memory, flush immutable
   sorted files, and compact in the background. Budget for compaction I/O and read amplification,
   and add bloom filters to keep point reads cheap.
5. **Separate data by access pattern physically.** Locality groups (or separate tables or column
   stores) keep small, hot metadata from being dragged through caches with large, cold blobs.
6. **Keep the hierarchy shallow and cached.** A three-level index with client caching and prefetch
   makes the metadata path almost free; design so the coordination service only bootstraps.
7. **Ship the narrow API first, but plan for the wide one.** Single-row atomicity was the right v1.
   Know which future feature (cross-row transactions, secondary indexes, multi-region) would force a
   redesign, and keep the door open.

## Where it shows up in interviews

- **"Design a key-value store / wide-column store / time-series store."** Interviewers expect you
  to explain memtable, commit log, SSTables, compaction and bloom filters, and to choose between
  range partitioning (Bigtable, HBase, Spanner) and hash partitioning (Dynamo, Cassandra). See
  [Key-Value Store](../case-studies/key-value-store.md),
  [Relational Databases & Storage Engines](../building-blocks/databases-relational.md) and
  [NoSQL Databases](../building-blocks/databases-nosql.md).
- **"Design a web crawler or search index."** The Webtable (reversed-URL row keys, contents and
  anchors as column families, timestamps as crawl versions) is a ready-made data model. See
  [Web Crawler](../case-studies/web-crawler.md).
- **"Design metrics or monitoring storage."** Row-key design for time series (metric plus entity
  plus bucketed time, not a raw timestamp prefix) is a classic Bigtable question. See
  [Metrics & Monitoring](../case-studies/metrics-monitoring.md).
- **Partitioning follow-ups:** how range partitioning splits and rebalances, and how to avoid hot
  tablets. See [Partitioning & Consistent Hashing](../building-blocks/partitioning.md).

## Check yourself

??? question "Why is a single-row transaction cheap in Bigtable while a two-row transaction is not?"
    A row always belongs to exactly one tablet served by exactly one tablet server, so single-row
    atomicity is a local operation guarded by that server's commit log and memtable. Two rows may live
    in different tablets on different servers, which would require a distributed commit protocol
    (two-phase commit or similar) with its coordination cost and failure modes.

??? question "Walk through what happens when a tablet server is partitioned from Chubby but not from clients."
    Its Chubby session expires and it loses the exclusive lock on its server file, so it stops
    serving its tablets even though clients can still reach it. The master notices it cannot confirm
    the server's lock, acquires the lock itself, deletes the file so the server can never serve again,
    and reassigns the tablets. The new owners read SSTable lists and redo points from METADATA and
    replay the relevant section of the commit log. Clients with stale location caches get errors and
    re-resolve.

??? question "Why does Bigtable use one commit log per tablet server instead of one per tablet, and what does that cost?"
    One log per server turns all writes into appends to a single GFS file, giving good group-commit
    batching and avoiding many concurrent files and seeks. The cost is recovery: the dead server's
    tablets are reassigned to many servers, each of which needs only its own entries. Bigtable sorts
    the log by table, row and sequence number first so each recovering server reads one contiguous
    range.

??? question "When is deleted data actually gone from disk, and why does that matter?"
    A delete writes a deletion marker. The old value remains in older SSTables until a major
    compaction rewrites all of the tablet's SSTables into one without the deleted data or markers.
    That affects disk usage, read cost (readers must skip shadowed data) and privacy or compliance
    deadlines that require data to be erased.

??? question "Why are monotonically increasing row keys a problem, and what are two fixes?"
    Rows are range-partitioned, so new keys always land in the last tablet and one tablet server
    takes all the writes. Fixes: prefix the key with a hash or salt bucket (at the cost of turning
    time-range scans into scatter-gather), or promote a high-cardinality field ahead of the time
    component (for example, `sensor_id#timestamp`) so writes spread across tablets while
    per-entity scans stay sequential.

??? question "What role do bloom filters play in the read path?"
    A read may need to check the memtable and every SSTable of the tablet. A per-SSTable bloom
    filter answers "definitely not here" for most SSTables without disk I/O, so lookups for absent
    rows or columns, which are common in sparse tables, usually avoid disk entirely. False positives
    cost only a wasted block read.

## Sources

- Chang et al. "Bigtable: A Distributed Storage System for Structured Data." OSDI 2006.
  [USENIX](https://www.usenix.org/conference/osdi-06/bigtable-distributed-storage-system-structured-data) ·
  [research.google](https://research.google/pubs/bigtable-a-distributed-storage-system-for-structured-data/)
- Burrows. "The Chubby lock service for loosely-coupled distributed systems." OSDI 2006.
  [research.google](https://research.google/pubs/the-chubby-lock-service-for-loosely-coupled-distributed-systems/)
- Peng, Dabek. "Large-scale Incremental Processing Using Distributed Transactions and
  Notifications" (Percolator). OSDI 2010.
  [USENIX](https://www.usenix.org/conference/osdi10/large-scale-incremental-processing-using-distributed-transactions-and)
- Baker et al. "Megastore: Providing Scalable, Highly Available Storage for Interactive Services."
  CIDR 2011.
  [research.google](https://research.google/pubs/megastore-providing-scalable-highly-available-storage-for-interactive-services/)
- Corbett et al. "Spanner: Google's Globally-Distributed Database." OSDI 2012.
  [USENIX](https://www.usenix.org/conference/osdi12/technical-sessions/presentation/corbett)
- Apache HBase reference guide. [hbase.apache.org](https://hbase.apache.org/book.html)
- Google Cloud. "Schema design best practices" for Bigtable.
  [cloud.google.com](https://cloud.google.com/bigtable/docs/schema-design)
