# Percolator

!!! abstract "Why read this"
    Percolator ("Large-scale Incremental Processing Using Distributed Transactions and
    Notifications", Daniel Peng and Frank Dabek, OSDI 2010) is how Google moved web indexing from a
    chain of batch MapReduces to **continuous, per-document processing**. It adds two things on top
    of Bigtable: **cross-row ACID transactions with snapshot isolation**, built entirely in a client
    library with locks stored in Bigtable itself, and **observers**, code that runs when a column
    changes. The commit protocol (a **timestamp oracle**, a **primary lock** as the single commit
    point, lazy lock cleanup) is the most copied transaction design in open source: TiDB and TiKV
    implement it nearly directly. Read it to learn how to build distributed transactions on a
    store that only offers single-row atomicity, and to see an honest trade of latency and CPU for
    freshness.

## Context — the problem they faced

Google's web index was built by a pipeline of roughly **100 MapReduces** over the whole crawled
repository. Batch processing makes invariants easy: each stage finishes for every document before
the next starts, so when you invert links you know every page's canonical URL and PageRank are
already final. The cost is that **a new page waits for the whole pipeline**. The paper says each
document spent 2–3 days being indexed before it could appear in results, and that rerunning the
pipeline for a small batch of new pages is wasted work, because links connect new pages to the rest
of the web, so the whole repository must be reprocessed.

The two obvious alternatives both failed:

- **A traditional database** could update documents individually with transactions, but the
  repository was **tens of petabytes** with **billions of updates per day** on thousands of
  machines, beyond any DBMS of the time.
- **Bigtable** ([see the Bigtable paper page](bigtable.md)) scaled to that size but offered only
  single-row transactions. Indexing invariants span rows: the duplicates table, mapping a content
  hash to its canonical URL, must agree with the document table. A crash between two writes would
  leave permanent corruption.

What they needed was random access to a multi-petabyte repository, transactions spanning rows and
tables, and a way to know **which documents still need work**. Crucially, they did **not** need
low latency per transaction: a few seconds was fine for indexing. That relaxed requirement shapes
every design choice in the paper.

## Key ideas / architecture

Every machine runs three processes: a **Percolator worker** (observers linked in as code), a
**Bigtable tablet server** and a **GFS chunkserver**. Two small shared services complete the
picture: the **timestamp oracle** and a **lightweight lock service** used only to make notification
scanning efficient. Percolator has no central transaction manager and no global deadlock detector.

```mermaid
flowchart TB
    subgraph M["Each machine"]
        W["Percolator worker<br/>observers + transaction library"]
        TS["Bigtable tablet server"]
        CS["GFS chunkserver"]
    end
    TSO["Timestamp oracle<br/>strictly increasing ts"]
    LLS["Lightweight lock service<br/>advisory, scan coordination"]
    CH["Chubby<br/>worker liveness tokens"]
    W -->|"row transactions,<br/>conditional mutations"| TS
    TS -->|"SSTables and logs"| CS
    W -->|"start ts, commit ts"| TSO
    W -.->|"lock row before scan"| LLS
    W -.->|"liveness"| CH
```

### Data layout: one logical column, several Bigtable columns

Percolator keeps Bigtable's model (rows, columns, versions by timestamp) and stores its metadata in
extra columns next to the data. For a logical column `c`:

| Bigtable column | Holds |
|---|---|
| `c:data` | The value, written at the transaction's **start timestamp** |
| `c:lock` | Present while an uncommitted transaction is writing; contains the location of the **primary lock** |
| `c:write` | A committed **write record** at the **commit timestamp**, pointing to the start timestamp where the data lives |
| `c:notify` | A hint that an observer may need to run (not transactional) |
| `c:ack_O` | For observer O, the start timestamp of its last successful run |

Locks live in Bigtable, not a separate lock server, because they must be durable (a lock that
vanished between the two commit phases could let conflicting transactions both commit), highly
available, and sharded across thousands of clients. Bigtable already provided all of that, and its
single-row transactions let a worker check and set a lock atomically with the data in the same row.

### Snapshot isolation with a timestamp oracle

Each transaction gets a **start timestamp** from the oracle and reads a consistent snapshot as of
that time; its writes become visible at a later **commit timestamp**. Two concurrent transactions
writing the same cell cannot both commit. Snapshot isolation is not serializability: it allows
**write skew** (two transactions read overlapping data and write disjoint cells based on it). The
benefit is cheap reads: a read is a Bigtable lookup at a timestamp, with no read locks.

The oracle hands out **strictly increasing timestamps**. It persists only the top of an allocated
range, then serves timestamps from memory; after a restart it jumps past the persisted maximum, so
timestamps never go backward. Workers batch requests (one outstanding RPC each), so batches
naturally grow as the oracle gets busier. The paper reports about **2 million timestamps per second from a single
machine**. Every transaction calls it twice.

### The commit protocol

Writes are buffered in the client until commit, then committed with **client-coordinated two-phase
commit**:

```mermaid
sequenceDiagram
    participant C as Client (worker)
    participant O as Timestamp oracle
    participant P as Primary row
    participant S as Secondary rows
    C->>O: get start_ts
    O-->>C: start_ts
    Note over C: reads at start_ts, writes buffered
    C->>P: prewrite primary: check conflicts, write data and lock at start_ts
    C->>S: prewrite each secondary: lock points to primary
    C->>O: get commit_ts
    O-->>C: commit_ts
    C->>P: row txn: lock still mine? write record at commit_ts, erase lock
    Note over P: COMMIT POINT
    C->>S: write records at commit_ts, erase locks (may be lazy)
```

1. **Prewrite.** One written cell is chosen (arbitrarily) as the **primary**. For each cell, in a
   Bigtable row transaction, the client aborts if it finds a **write record newer than its start
   timestamp** (a write-write conflict) or **any lock at any timestamp** (someone else is mid-commit).
   Otherwise it writes the data and a lock at its start timestamp. Secondary locks record where the
   primary is.
2. **Commit.** The client gets a commit timestamp, then in one row transaction on the primary checks
   that its lock is still present, writes a write record at the commit timestamp pointing to the
   data, and erases the lock. **That single-row write is the commit point.** Afterward it writes
   write records and removes locks on the secondaries.

A **read** at start timestamp T first looks for locks in `[0, T]`. If it finds one, a writer may be
about to commit at a timestamp below T, so the reader waits (and may clean up). Otherwise it reads
the newest write record at or below T and follows its pointer to the data.

Why are reads correct? If a writer W committed at `commit_ts < T`, then W obtained `commit_ts`
before the reader obtained T, and W had already written all its locks before asking for
`commit_ts`. So when the reader looks, it sees either W's write record or W's lock, and waits.
Strictly increasing timestamps plus "lock before asking for commit_ts" give the guarantee without
any coordination between reader and writer.

### Lock cleanup after client failure

Percolator clients are ordinary workers that crash. A crash mid-commit leaves locks that would block
every future reader of those cells. Cleanup is **lazy**: when transaction A hits a lock left by B
and believes B is dead, A cleans it up. The danger is a race in which A rolls back B while B, still
alive, commits. The primary lock resolves it: **both commit and cleanup must modify the primary in
a Bigtable row transaction, so exactly one wins.**

```mermaid
flowchart TB
    L["Reader finds a stale lock on a secondary"] --> P{"Look at the primary"}
    P -->|"primary lock still present"| RB["Owner did not commit:<br/>erase primary lock (roll back),<br/>then erase this lock"]
    P -->|"primary replaced by write record"| RF["Owner committed:<br/>roll forward, write a write record<br/>at the same commit_ts, erase lock"]
```

Because the primary always commits first, "primary not committed" safely means "roll back".
Cleaning up a live transaction is still correct (it just aborts it), so Percolator only cleans up
when it suspects death: workers hold a token in [Chubby](chubby-zookeeper.md) that disappears when
the process dies, and locks carry a wall-clock time that committing workers refresh, so a lock that
is too old is cleaned even if its worker is technically alive but stuck. The paper notes this lazy
approach can delay a commit by **tens of seconds**, acceptable for indexing, unacceptable for OLTP.

### Notifications and observers

Transactions keep data consistent; **observers** drive the computation. An observer registers
for a column, and Percolator runs it in a new transaction after that column is written in any row.
The indexing system was a chain: a MapReduce loads crawled documents, which triggers the document
processor (parse, extract links), which triggers clustering, which triggers export to serving.
Caffeine, the Percolator-based indexing system, had about **10 observers** replacing about **100
MapReduces**.

- **Semantics.** At most one observer transaction commits per change of an observed column, but
  several writes may trigger only one run (**message collapsing**), which is fine for "reprocess
  this page". The `ack_O` column records the last run's start timestamp; two concurrent runs of the
  same notification conflict on it and one aborts.
- **Unlike database triggers**, an observer runs in a separate transaction from the write that
  triggered it, so it cannot enforce invariants, only move the system toward a clean state.
- **Finding work.** Trillions of cells, millions dirty: writers set a `notify` cell, stored in its own
  Bigtable **locality group** so scanners read only the dirty cells. Worker threads scan from random
  positions, taking an advisory lock per row from the lightweight lock service to avoid duplicate
  work. Scanners tended to bunch up behind a slow one, like buses on a route; the fix was for a
  scanner that catches up to another to jump to a random new location.
- **Weak notifications.** Many duplicates triggering the same cluster caused conflicts, so they added
  a notify-only, non-transactional signal, and the advice to split a hot observer into two observers
  connected by such a signal.

### Making it fast enough

Percolator performs about **50 Bigtable operations per document**, versus a MapReduce that reads
hundreds of pages in one sequential GFS read. To cope, they added **conditional mutations** to
Bigtable (read-check-write in one RPC), **batched** lock and read RPCs per tablet server (delaying
them by up to several seconds to form batches), and **prefetched** columns predicted from past
behavior, which cut Bigtable reads by about 10x. Workers use thousands of blocking threads rather
than event-driven code; simple application code was worth fixing kernel issues with high thread
counts.

## What was clever

- **Transactions as a client library.** No new servers sit in the data path; Bigtable's single-row
  atomicity plus a timestamp service is enough to build multi-row snapshot isolation.
- **The primary lock as the single source of truth.** A multi-row transaction's fate is decided by one
  row-level atomic operation, which also makes failure recovery a local decision any reader can make.
- **Lazy recovery instead of a coordinator.** No transaction manager to fail over, no deadlock
  detector to scale; the price is latency only when something has actually failed.
- **Observers plus message collapsing.** Incremental computation is expressed as small transactional
  steps, and collapsing turns bursts of changes into one unit of work.
- **Matching the system to the workload.** The authors designed for throughput and freshness, not
  low latency per transaction, and said so plainly.

## What they got wrong or what changed later

The paper is candid about costs:

- **Efficiency.** Caffeine used roughly **twice the resources** of the batch system for the same crawl
  rate. On a TPC-E-like benchmark it scaled linearly to 11,200 transactions per second on 15,000
  cores, but the authors estimate about **30x more CPU per transaction** than the fastest commercial
  TPC-E system of the time on a single 64-core machine. Raw Percolator writes ran at about a quarter
  of Bigtable's write throughput because each commit adds a lock check, a lock write and a lock
  erase.
- **Latency.** Average TPC-E transaction latency was 2–5 seconds with outliers of minutes, from
  backoff on conflicts and tablet unavailability.
- **Contention.** Optimistic conflict detection with retries works only at low contention. In
  TPC-E, a broker updated every few seconds caused repeated conflicts; they removed that write.
- **Single data center.** Bigtable's cross-cluster replication was consistent only per tablet, which
  would break multi-row invariants, so Percolator accepted the availability of one data center.
  Spanner ([see the Spanner page](spanner.md)) later provided multi-row transactions with
  synchronous cross-data-center replication, and its timestamps come from TrueTime instead of a
  single oracle.
- **The timestamp oracle is a centralized dependency.** Every transaction needs two round trips to
  it. That is fine inside one data center and a real latency cost across regions.

### The open-source descendant: TiDB and TiKV

TiKV, the storage layer under TiDB, implements Percolator almost directly. Each Raft-replicated
region stores three RocksDB column families mirroring the paper's columns: **lock** (keyed by user
key only, since a key holds at most one lock), **write** (keyed by key plus commit timestamp) and
**default** (data keyed by key plus start timestamp). The **Placement Driver (PD)** cluster serves as
the timestamp oracle. TiKV drops notify and ack because it is a database, not an incremental
processor, and adds explicit rollback records and lock-only records for `SELECT ... FOR UPDATE`.

TiDB also chipped away at Percolator's latency, which matters for OLTP in a way it never did for
indexing: a pessimistic transaction mode that locks during execution instead of failing at commit
time, plus **async commit** (acknowledge once every prewrite has succeeded, finishing the second
phase in the background) and **one-phase commit** for transactions that touch a single region,
both new in TiDB 5.0.

## Lessons you can reuse

1. **Build multi-key atomicity from single-key atomicity plus one designated commit record.**
   Whenever you need "all or nothing" across items in a store with only per-item compare-and-set
   (DynamoDB items, Redis keys, object store manifests), pick one record as the commit point and make
   every other record point to it.
2. **Make recovery a decision any participant can make.** Store enough state (the primary's
   location, timestamps) that a reader who finds debris can roll it forward or back without asking a
   coordinator.
3. **Use a monotonic timestamp source to order transactions, and batch it.** Allocating ranges and
   persisting only the high-water mark gives millions of timestamps per second from one node; see
   [Unique ID Generation](../building-blocks/id-generation.md).
4. **Choose incremental over batch when the update is small relative to the corpus.** The paper's
   own benchmark shows the crossover: at low crawl rates Percolator clustered a new document in
   about 2 seconds versus about 30 minutes for MapReduce, but MapReduce wins when the new input
   approaches the size of the repository.
5. **Separate "something changed" hints from the transactional data.** A cheap, non-transactional
   dirty marker in its own storage area keeps change detection scans small; the transactional
   check happens only on the dirty items.
6. **Collapse notifications.** For idempotent "recompute X" work, processing once per batch of
   changes is far cheaper than once per change. The same idea powers debounced cache refreshes and
   coalesced re-index jobs.
7. **Price optimistic concurrency by your contention.** Snapshot isolation with abort-on-conflict is
   cheap when conflicts are rare; for hot rows, move the hot write out (side tables, aggregated
   counters) or switch to pessimistic locking.

## Where it shows up in interviews

- **"Implement transactions across partitions without a distributed database."** Describe
  Percolator: start and commit timestamps, prewrite with a primary lock, commit point on the primary,
  lazy roll-forward or roll-back. Contrast with classic two-phase commit with a coordinator and with
  Spanner. See [Distributed Transactions](../distributed/distributed-transactions.md).
- **"Design a web crawler or search indexer that shows new pages within minutes."** Incremental
  processing with change notifications versus periodic batch rebuilds. See
  [Web Crawler](../case-studies/web-crawler.md) and [Web Search Engine](../case-studies/search-engine.md).
- **"What anomaly does snapshot isolation allow?"** Write skew, with an example such as two on-call
  engineers each going off call because the other is still on.
- **"How does TiDB or CockroachDB order transactions?"** TiDB: centralized timestamp oracle
  (Percolator). CockroachDB: hybrid logical clocks. Spanner: TrueTime.
- **Batch versus streaming trade-offs.** Percolator is an early, transactional form of stream
  processing over a mutable store. See [Data Pipelines](../patterns/data-pipelines.md).

## Check yourself

??? question "Why does Percolator abort a prewrite if it finds a lock at any timestamp, even an old one?"
    A lock means another transaction is between prewrite and commit, or crashed there. Its commit
    timestamp is not yet known and could be anything, so the two transactions might conflict.
    Waiting is possible, but aborting is simpler and, at Percolator's low contention, rare. The lock
    might belong to a transaction that has already committed below our start timestamp and just
    has not cleaned up yet; the paper accepts the occasional unnecessary abort.

??? question "A client crashes after writing the primary's write record but before touching the secondaries. What happens to the transaction?"
    It is committed: writing the primary's write record was the commit point. The secondaries still
    hold locks pointing to the primary. The next transaction that reads one of them checks the
    primary, finds a write record instead of a lock, and rolls the secondary forward by writing a
    write record at the same commit timestamp and erasing the lock.

??? question "Why must a writer write all its locks before it requests its commit timestamp?"
    That ordering is what makes snapshot reads correct. If a reader got start timestamp T after the
    writer got commit_ts (so commit_ts is less than T), the writer's locks were already in place
    before T was issued, and therefore before the reader's first read. The reader sees either the
    lock (and waits) or the write record. If locks could be written after obtaining commit_ts, a
    reader could miss a write that logically happened before its snapshot.

??? question "Why are Percolator's locks stored in Bigtable rather than in a dedicated lock server like Chubby?"
    Locks must survive machine failures (a lost lock between commit phases breaks isolation), must
    handle thousands of machines locking concurrently, and are read on every Get. That calls for a
    replicated, sharded, persistent, high-throughput store, which Bigtable already was. Keeping the
    lock in the same row as the data also lets one Bigtable row transaction check the lock and
    read or write the data atomically. Chubby is used only for coarse worker liveness tokens.

??? question "Your incremental pipeline built on observers keeps aborting on one hot cluster row. What do you do?"
    Follow the paper's advice: split the observer so the hot write happens through a weak,
    non-transactional notification instead of inside every transaction, letting message collapsing
    merge the bursts into one recompute. Alternatively, write increments to a side table and
    aggregate periodically, as the authors suggest for the TPC-E broker counter. If the
    contention is inherent, consider pessimistic locking for that row.

??? question "When would you still choose a nightly batch MapReduce over a Percolator-style system?"
    When most of the dataset changes between runs, or the computation cannot be decomposed into small
    per-item updates (a global sort, for example). Sequential scans are far cheaper per byte than
    random lookups, so at high update rates batch wins on cost; the paper's clustering benchmark shows
    Percolator saturating at a crawl rate of 40% of the repository per hour while MapReduce kept up
    beyond 100%. Batch is also simpler when freshness of hours is acceptable.

## Sources

- Peng and Dabek. "Large-scale Incremental Processing Using Distributed Transactions and
  Notifications." OSDI 2010.
  [USENIX](https://www.usenix.org/conference/osdi10/large-scale-incremental-processing-using-distributed-transactions-and) ·
  [research.google](https://research.google/pubs/large-scale-incremental-processing-using-distributed-transactions-and-notifications/)
- TiKV deep dive. "Percolator."
  [tikv.org](https://tikv.org/deep-dive/distributed-transaction/percolator/)
- PingCAP documentation. "TimeStamp Oracle (TSO) in TiDB."
  [docs.pingcap.com](https://docs.pingcap.com/tidb/stable/tso) ·
  [Optimistic transactions](https://docs.pingcap.com/tidb/stable/optimistic-transaction)
- PingCAP documentation. System variables `tidb_enable_async_commit` and `tidb_enable_1pc`
  (new in v5.0).
  [docs.pingcap.com](https://docs.pingcap.com/tidb/stable/system-variables)
