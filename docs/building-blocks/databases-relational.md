# Relational Databases & Storage Engines

!!! abstract "In one minute"
    A relational database stores rows in tables and answers declarative SQL queries. Underneath,
    a **storage engine** decides how bytes sit on disk: usually a **B+tree** (update in place,
    fast reads) or an **LSM-tree** (append and merge, fast writes). It keeps data safe through a
    **write-ahead log**. Transactions give you ACID, and **isolation levels** decide which
    concurrency anomalies you accept in exchange for throughput. Relational databases are the
    right default for most systems: they are mature, flexible to query and strongly consistent.
    You leave them only when one primary cannot carry your write volume or dataset, and even then
    you usually shard them before you abandon them.

## Why it matters

Most of the systems that run the world's money, orders and identities sit on PostgreSQL, MySQL,
Oracle or SQL Server, or on distributed SQL systems built in their image. Interviewers probe
databases more than any other component because the database is where correctness lives. Your
caches, queues and services can be rebuilt; your primary data cannot.

To reason about a relational database as a principal engineer, you need to look below SQL. Why
does a random UUID primary key make inserts slow? Why did a harmless-looking `ALTER TABLE` take
the site down? Why do two concurrent transactions both pass a "balance ≥ 0" check and overdraw
an account? Each answer is a storage-engine or isolation mechanism, and none of them is visible
from the query text.

## Core ideas

### Storage engines: B+tree vs LSM-tree

**B+tree.** Data lives in fixed-size pages (8 KB in PostgreSQL, 16 KB in InnoDB). Pages form a
balanced tree. Internal pages hold separator keys and child pointers. Leaf pages hold the rows,
or pointers to them, in key order, and leaves are linked for range scans. A lookup walks from
root to leaf, and an update modifies the leaf page **in place** in memory and eventually writes
it back.

The fan-out is what makes B+trees work. With 8 KB pages and ~16-byte entries, an internal page
holds about 500 children:

- 3 levels: 500 × 500 = 250,000 leaf pages. At ~100 rows per leaf that is about **25M rows**.
- 4 levels: 125M leaf pages, or about **12.5B rows**.

The top two or three levels are always in memory, so even a billion-row table costs one or two
disk reads per point lookup.

**LSM-tree (log-structured merge tree).** Writes go to an in-memory sorted structure (the
**memtable**) and to a log for durability. When the memtable fills (tens of MB), it is flushed as
an immutable sorted file, an **SSTable**. Background **compaction** merges SSTables, discards
overwritten and deleted values, and pushes data into larger levels. Reads check the memtable,
then SSTables from newest to oldest. Each SSTable has a **Bloom filter** that answers "definitely
not here" for most files, so a point read usually touches one file. RocksDB, LevelDB, Cassandra,
ScyllaDB, HBase, Bigtable and the storage layers of CockroachDB and TiDB are all LSM-based.

```mermaid
flowchart TB
    subgraph BT["B+tree write path"]
        W1["UPDATE row"] --> WAL1["Append to WAL<br/>fsync on commit"]
        WAL1 --> BP["Modify page in buffer pool"]
        BP -->|"checkpoint, later"| PG["Write dirty page in place"]
    end
    subgraph LSM["LSM-tree write path"]
        W2["PUT key"] --> WAL2["Append to commit log"]
        WAL2 --> MT["Insert into memtable"]
        MT -->|"memtable full"| L0["Flush to L0 SSTable"]
        L0 -->|"compaction"| L1["Merge into L1 ... Ln"]
    end
```

The trade-off is best expressed as three **amplification factors**:

- **Write amplification:** bytes written to disk per byte of user data.
- **Read amplification:** disk reads per logical read.
- **Space amplification:** bytes on disk per byte of live data.

| | B+tree (InnoDB, Postgres) | LSM, leveled compaction | LSM, tiered (size-tiered/universal) |
|---|---|---|---|
| Write amplification | High for small rows: a 100-byte change rewrites a whole 8–16 KB page eventually, plus WAL (and full-page images after checkpoints) | Moderate to high: pushing data from one level into the next rewrites the overlapping, ~10× larger files there, so bytes are rewritten many times on the way down, often 10–30× total | Lowest: data is merged fewer times |
| Write pattern | Random page writes | Sequential appends and large merges | Sequential |
| Point-read amplification | ~1 I/O (upper levels cached) | 1 I/O typical, thanks to Bloom filters | Several sorted runs to check |
| Range-scan cost | Excellent: leaves are sorted and linked | Good: merge one run per level | Worse: more overlapping runs |
| Space amplification | Pages ~50–70% full after random inserts | Low, ~1.1× | High; up to 2× needed temporarily during merges |
| Deletes | Immediate in place (MVCC aside) | Tombstones that live until compaction | Tombstones, slower to purge |
| Latency predictability | Steady; checkpoint spikes | Compaction can steal I/O and cause stalls | Bigger compaction bursts |
| Best for | Read-heavy OLTP, mixed workloads, range queries | Write-heavy workloads, large datasets on SSD | Write-heaviest, time-series, ingest |

**Compaction strategies** decide where an LSM sits on these curves. RocksDB's
[compaction wiki](https://github.com/facebook/rocksdb/wiki/Compaction) describes the spectrum:

- **Leveled** (LevelDB, RocksDB default, Cassandra LCS): each level is about 10× larger than the
  one above and holds non-overlapping files. It keeps space and read amplification low and pays
  in write amplification.
- **Tiered / size-tiered** (Cassandra STCS, RocksDB "universal"): merge several similar-sized
  runs together. Write amplification is low, but read and space amplification are higher.
- **Time-window** (Cassandra TWCS) and **FIFO**: for append-only, TTL'd data, group by time and
  drop whole files when they expire. Compaction then barely runs.
- **Unified** (Cassandra UCS, new in 5.0): one strategy whose settings move it between tiered and
  leveled behaviour, so you can change the trade-off without changing strategy. The Cassandra docs
  recommend it for new workloads, although STCS is still the default
  ([Cassandra compaction](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/compaction/overview.html)).

### Write-ahead logging and crash recovery

The rule is simple: **never modify a data page on disk before the log record describing the
change is durable.** On commit, the database appends the transaction's log records to the WAL
and `fsync`s it, a sequential write of a few KB. Dirty data pages stay in memory and are written
back lazily.

Recovery after a crash follows the ARIES pattern that most engines use in some form:

1. **Analysis:** find the last checkpoint, then determine which transactions were active and
   which pages may be dirty.
2. **Redo:** replay log records from the checkpoint forward, so every change that reached the log
   reaches the pages, including changes from transactions that later aborted.
3. **Undo:** roll back transactions that never committed. InnoDB uses its undo logs. PostgreSQL
   needs no undo pass, because uncommitted row versions are simply invisible under MVCC and get
   vacuumed later.

**Checkpoints** bound recovery time. They flush dirty pages so the log before the checkpoint is
no longer needed. More frequent checkpoints mean faster recovery but more write I/O. PostgreSQL
also writes a **full-page image** the first time a page changes after each checkpoint, to protect
against torn pages. That is one reason its WAL volume jumps right after a checkpoint.

The WAL serves two other roles that matter for system design. It is the **replication stream**
(physical in PostgreSQL, the binlog in MySQL). It is also the source for **change data capture**
(see [Replication](replication.md)).

### Buffer pool and page splits

The **buffer pool** is the database's own page cache: InnoDB's `innodb_buffer_pool_size`
(commonly 50–75% of RAM on a dedicated host), and PostgreSQL's `shared_buffers` plus the OS page
cache. A database whose hot pages fit in the buffer pool is a different machine from one that
reads from disk on every query. The **buffer pool hit ratio** is the first metric to check when
latency rises.

When an insert targets a full leaf page, the engine **splits** it into two half-full pages and
adds a separator to the parent, which may split in turn. Sequential keys (auto-increment,
time-ordered IDs) always insert at the rightmost leaf. Engines optimize this case, so pages
fill nearly completely, and only the rightmost path needs to be in memory.

### Indexes

- **Clustered index:** the table *is* the index, with rows stored in primary-key order in the
  B+tree leaves. InnoDB tables are always clustered on the primary key. A **secondary index**
  in InnoDB stores the indexed columns plus the **primary key**, so a secondary lookup is two
  tree traversals, and a wide primary key bloats every secondary index.
- **Heap table:** PostgreSQL stores rows in an unordered heap. Every index, including the primary
  key, points to a physical tuple location (ctid). Lookups through any index cost the same,
  but an update that creates a new tuple version may have to touch every index, unless it
  qualifies as a heap-only tuple (HOT) update.
- **Composite index and the left-prefix rule:** an index on `(tenant_id, created_at, status)` is
  sorted by tenant, then time, then status. It serves `WHERE tenant_id = ?`, `WHERE tenant_id = ?
  AND created_at > ?`, and `ORDER BY created_at` within a tenant. It cannot efficiently serve
  `WHERE created_at > ?` alone, because those rows are scattered across every tenant's segment.
  Put equality columns first and the range or sort column after them. A range condition stops
  later columns from narrowing the scan. The exception is a **skip scan** (PostgreSQL 18+, and MySQL
  in limited cases): the engine probes the index once per distinct value of the leading column. That
  pays off only when the leading column has few distinct values, so it does not rescue an index that
  starts with `tenant_id`
  ([PostgreSQL docs](https://www.postgresql.org/docs/current/indexes-multicolumn.html)).
- **Covering index:** if the index contains every column the query needs, the engine answers from
  the index alone, with no table lookup. Postgres calls this an index-only scan and supports
  `INCLUDE (...)` columns. In InnoDB, any secondary index covers the PK columns for free.
- **Partial index:** index only rows matching a predicate, for example
  `CREATE INDEX ... WHERE status = 'pending'`. When 0.1% of 1B rows are pending, the index is
  1,000× smaller and stays hot in memory. This is a PostgreSQL feature; MySQL has no direct
  equivalent.

**Why random UUIDv4 keys hurt B-trees.** Each insert lands on a random leaf. With 1B rows the
index has millions of leaves. Every insert needs a random leaf in memory, so the whole index is
the working set instead of only its right edge. Splits happen everywhere, leaving pages about
half to two-thirds full, so the index is larger and caches worse. In PostgreSQL every touched
page also produces a full-page image in the WAL after a checkpoint, so WAL volume and replica lag
grow too. The fix is a **time-ordered unique ID**: UUIDv7 (standardized in RFC 9562, 2024), a
Snowflake-style 64-bit ID, or ULID. PostgreSQL 18 generates UUIDv7 natively with `uuidv7()`. These keep inserts at the right edge while still being
globally unique. See [Unique ID Generation](id-generation.md).

Every index speeds some reads and slows **every** write: each insert updates every index on the
table. A table with 12 indexes does 13 B-tree modifications per insert. Index for your top
queries, and delete indexes nobody uses (check `pg_stat_user_indexes`).

### Query planning and EXPLAIN

SQL says *what* you want, and the **planner** chooses *how*. It enumerates candidate plans
(sequential scan vs index scan; nested loop vs hash join vs merge join; join order) and picks
the one with the lowest estimated cost. Those estimates come from **statistics**: row counts,
histograms and distinct-value counts gathered by `ANALYZE`. Most bad plans come from bad
estimates: stale statistics, correlated columns the planner treats as independent, or a
parameterized query planned for a typical value and executed for a skewed one.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT o.id, o.total
FROM orders o
WHERE o.customer_id = 4711 AND o.created_at > now() - interval '30 days'
ORDER BY o.created_at DESC
LIMIT 20;

-- Limit  (actual time=0.041..0.067 rows=20 loops=1)
--   ->  Index Scan Backward using orders_customer_created_idx on orders o
--         Index Cond: ((customer_id = 4711) AND (created_at > ...))
--         Buffers: shared hit=24
```

What to read in a plan:

- **Scan type:** `Seq Scan` on a large table for a selective query means a missing or unusable
  index. `Index Only Scan` means the index covers the query.
- **Estimated vs actual rows:** a 100× mismatch points to bad statistics and probably a bad join
  choice downstream.
- **Buffers:** `shared hit` comes from memory, `read` from disk. This is the real cost.
- **Sort / Hash nodes spilling to disk:** look for `external merge`; consider an index providing
  the order, or more `work_mem`.
- **Nested loop with a large outer side:** a classic N×M explosion when the estimates were wrong.

### ACID, precisely

- **Atomicity:** all of a transaction's writes happen, or none do. It is implemented with the
  WAL plus undo or MVCC visibility.
- **Consistency:** the database moves from one valid state to another with respect to declared
  constraints (keys, foreign keys, checks). Application invariants are your job, helped by the
  right isolation level.
- **Isolation:** concurrent transactions do not see each other's partial work. How strong this is
  depends on the isolation level, and it is the subtle letter.
- **Durability:** once commit returns, the data survives a crash. That depends on `fsync` of the
  WAL, and on replication if it must survive losing the machine.

### Isolation levels and anomalies

The anomalies, using a bank example where `x` and `y` are account balances:

- **Dirty read:** T1 reads T2's uncommitted write, and T2 then aborts.
- **Non-repeatable read:** T1 reads `x` twice and gets different values, because T2 committed in
  between.
- **Phantom:** T1 runs `SELECT ... WHERE balance < 0` twice and a new matching row appears.
- **Lost update:** T1 and T2 both read `x = 100`, both compute `x + 10`, and both write 110. One
  deposit vanishes.
- **Write skew:** two on-call doctors, each in their own transaction, check "at least one other
  doctor is on call", see two, and each removes themselves. Each transaction's check was valid
  on its snapshot, but together they break the invariant. They wrote *different* rows, so no
  write-write conflict is detected.

The ANSI SQL definitions describe isolation in terms of the first three anomalies only, which
[Berenson et al. (1995)](https://www.microsoft.com/en-us/research/publication/a-critique-of-ansi-sql-isolation-levels/)
showed to be ambiguous and incomplete. What matters in practice is what each engine actually
does:

| Level (engine) | Dirty read | Non-repeatable read | Phantom | Lost update | Write skew |
|---|---|---|---|---|---|
| Read Committed (Postgres) | No | Possible | Possible | Possible | Possible |
| Repeatable Read (Postgres = snapshot isolation) | No | No | No | **No**, the second writer aborts with a serialization error | **Possible** |
| Serializable (Postgres = SSI) | No | No | No | No | No |
| Read Committed (InnoDB) | No | Possible | Possible | Possible | Possible |
| Repeatable Read (InnoDB, default) | No | No for plain reads (snapshot) | No for plain reads; locking reads use gap locks | **Possible** for read-then-write in the app | **Possible** |
| Serializable (InnoDB = locking) | No | No | No | No | No |

How they work:

- **MVCC (both engines).** Writers create new row versions instead of overwriting in place, from
  the reader's perspective. Each transaction reads from a **snapshot**, so readers never block
  writers and writers never block readers. PostgreSQL keeps old versions in the heap, marked
  with creating and deleting transaction IDs (`xmin`/`xmax`). **VACUUM** removes dead versions
  later. InnoDB updates the row in place and keeps the previous versions in **undo logs**, which
  snapshot readers follow backward. A **purge** thread cleans them up. In both, a long-running
  transaction pins old versions and causes table or undo bloat. Long transactions are an
  operational hazard, not just a style issue.
- **PostgreSQL Read Committed** takes a new snapshot per statement. **Repeatable Read** takes one
  snapshot per transaction. If it tries to update a row that a concurrent transaction changed
  and committed, it fails with `could not serialize access due to concurrent update` (first
  updater wins). The application must retry. Write skew still gets through, because the two
  transactions wrote different rows.
- **PostgreSQL Serializable** is **Serializable Snapshot Isolation (SSI)**, available since 9.1.
  It runs like snapshot isolation but tracks read/write dependencies with non-blocking predicate
  "locks" (SIREAD). It aborts a transaction when it detects a dangerous structure: two
  consecutive read-write anti-dependencies between concurrent transactions. It never blocks
  extra, but it can abort transactions that would actually have been safe (false positives),
  so clients must retry on SQLSTATE 40001. See
  [Ports and Grittner, VLDB 2012](https://arxiv.org/abs/1208.4179).
- **InnoDB Repeatable Read** gives plain `SELECT`s a snapshot from the first read. But `UPDATE`,
  `DELETE` and **locking reads** (`SELECT ... FOR UPDATE` / `FOR SHARE`) operate on the **latest
  committed** version and take **next-key locks**: a record lock plus a lock on the gap before
  it. These stop other transactions from inserting into scanned ranges and so prevent phantoms
  for locking reads
  ([MySQL docs](https://dev.mysql.com/doc/refman/9.7/en/innodb-next-key-locking.html)). There is
  no first-updater-wins check. If your app reads `balance` with a plain `SELECT`, computes a new
  value and writes it, a concurrent update is silently overwritten. Either use
  `SELECT ... FOR UPDATE` or write `UPDATE ... SET balance = balance + 10`.
- **InnoDB Serializable** behaves like Repeatable Read, but turns plain `SELECT`s into
  `SELECT ... FOR SHARE` when autocommit is off. That is classic locking, and it serializes
  through blocking and deadlocks rather than aborts.

```mermaid
sequenceDiagram
    participant A as Txn A (Alice)
    participant DB as Database (snapshot isolation)
    participant B as Txn B (Bob)
    A->>DB: SELECT count(*) on call = 2
    B->>DB: SELECT count(*) on call = 2
    A->>DB: UPDATE doctors SET on_call=false WHERE name='Alice'
    B->>DB: UPDATE doctors SET on_call=false WHERE name='Bob'
    A->>DB: COMMIT ok
    B->>DB: COMMIT ok
    Note over DB: Zero doctors on call. SSI would abort one commit.
```

**Fixing write skew without Serializable:** lock the rows the decision depends on
(`SELECT ... FOR UPDATE` on all on-call doctors), or **materialize the conflict**: give the
invariant a row of its own, such as a `shifts` row both transactions must update, so the
conflict becomes a write-write conflict the engine detects.

### Locking and deadlocks

Even with MVCC, writes take row locks held until commit. Two transactions that lock the same rows
in opposite orders deadlock: A locks row 1 and wants row 2, while B locks row 2 and wants row 1.
Both engines run a deadlock detector that builds a wait-for graph and aborts one victim. Postgres
checks after `deadlock_timeout` (1 s by default), while InnoDB detects immediately by default.

To avoid deadlocks:

- **Lock in a consistent order**, for example update accounts in ascending ID order in a transfer.
- **Keep transactions short.** Do not call external services or wait for user input while holding
  locks.
- **Set lock timeouts** (`lock_timeout`, `innodb_lock_wait_timeout`) so a stuck transaction
  fails fast instead of piling up waiters.
- **Retry on deadlock or serialization failure** with backoff. Under SSI or snapshot isolation,
  retries are part of the contract.

Pessimistic locking (`FOR UPDATE`) suits high-contention rows. **Optimistic concurrency** (a
`version` column checked in `UPDATE ... WHERE id = ? AND version = ?`) suits low-contention
rows and long user think-time, because nothing is locked while the user edits.

### Connections are expensive: pooling

PostgreSQL forks a **process per connection**. Each one costs several MB of memory, plus
per-backend caches that grow with schema size, plus contention on shared structures (snapshot
computation scales with connection count). MySQL uses a thread per connection, which is
cheaper, but still not free. 5,000 idle connections from autoscaled app pods can take more
memory and CPU than the actual queries do. Uber cited connection handling among its reasons for
moving from Postgres to MySQL in 2016
([Uber engineering](https://www.uber.com/blog/postgres-to-mysql-migration/)).

**Little's law tells you how many connections you actually need:** concurrent connections =
throughput × time per query. At 10,000 queries/s and 2 ms each, that is 10,000 × 0.002 = **20**
connections busy on average. A database server is CPU- and I/O-bound. Beyond roughly 2–4× its
core count in *active* connections, adding more only adds context switching and lock contention.
The HikariCP team's
[pool sizing guide](https://github.com/brettwooldridge/HikariCP/wiki/About-Pool-Sizing)
makes the same argument.

**PgBouncer** (or RDS Proxy, Odyssey, PgDog) sits between apps and Postgres and multiplexes many
client connections onto a small server pool:

- **Session pooling:** a server connection is held for the client's whole session. This is safe
  but gives little multiplexing.
- **Transaction pooling:** a server connection is held only during a transaction. Multiplexing
  is huge, but session state does not survive between transactions: `SET` variables, advisory
  locks, `LISTEN`, and in older PgBouncer versions protocol-level prepared statements.
- **Statement pooling:** per statement; multi-statement transactions are not allowed.

Transaction pooling is the usual production choice. Make your ORM and driver compatible with it
deliberately.

## How it works under the hood

### The scaling path

Scale a relational database in this order. Each step costs more complexity than the one before,
so take it only when the previous one is exhausted.

```mermaid
flowchart LR
    V["1. Vertical<br/>bigger box, tune,<br/>index, pool"] --> RR["2. Read replicas<br/>+ caching"]
    RR --> FP["3. Functional partitioning<br/>split by domain"]
    FP --> SH["4. Horizontal sharding<br/>app or proxy routed"]
    SH --> NS["5. Distributed SQL<br/>Spanner, CockroachDB,<br/>Vitess, TiDB"]
```

1. **Vertical scaling and hygiene.** A modern cloud instance with 64–192 vCPUs, hundreds of GB
   of RAM and NVMe storage handles very large workloads. Before scaling out, fix indexes, kill
   N+1 queries, add pooling and archive cold data. This is usually a 2–10× win for little effort.
   In 2020 Figma still ran on a single Postgres database on AWS's largest physical instance.
2. **Read replicas.** Send reads that tolerate lag to replicas. This multiplies read capacity
   but does nothing for writes, and introduces [replication-lag anomalies](replication.md).
   Put a [cache](caching.md) in front for hot data.
3. **Functional (vertical) partitioning.** Move whole tables or domains (billing, messaging,
   analytics) to their own clusters. Cross-domain joins become application joins, and
   cross-domain transactions become sagas. Figma ran about a dozen vertically partitioned
   databases before sharding horizontally.
4. **Horizontal sharding.** Split one table's rows across clusters by a shard key, such as tenant,
   user or workspace. This scales writes and storage nearly linearly. The costs: cross-shard
   queries, cross-shard transactions, resharding, and operational tooling. Notion sharded
   Postgres by workspace ID into 480 logical shards over 32 physical databases, and later
   [moved them onto 96 databases](https://www.notion.com/blog/the-great-re-shard) without changing
   the logical shard count. Figma built a proxy that routes queries by a small set of shard keys
   ("colos" of tables that share a key). See [Partitioning](partitioning.md).
5. **Distributed SQL / NewSQL.** These systems do the sharding, replication and distributed
   transactions for you. **Spanner** uses Paxos-replicated splits and TrueTime for externally
   consistent transactions ([Spanner](../papers/spanner.md)). **CockroachDB** and **TiDB** use
   Raft-replicated ranges over RocksDB-style engines with serializable or snapshot transactions.
   **Vitess** keeps MySQL and adds a routing and resharding layer; it powers YouTube and many
   large MySQL fleets. The costs are higher per-query latency (a consensus round trip per
   write), new failure modes, and sometimes cost or lock-in. **Aurora** is a different axis: it
   moves the storage layer into a distributed, replicated log service but keeps a single writer
   ([Aurora](../papers/aurora.md)). **Aurora DSQL**, a separate AWS service, is distributed SQL in
   the Spanner sense: PostgreSQL-compatible, serverless and active-active across Regions
   ([docs](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/what-is-aurora-dsql.html)).

### Online schema migrations

Schema changes on big tables are a top cause of self-inflicted outages. There are two dangers:

- **Long rewrites:** some `ALTER TABLE` forms rewrite the whole table. Postgres needs this for a
  column type change; older MySQL versions needed it for many changes. On a 2 TB table that
  takes hours.
- **Lock queues:** in Postgres, even a fast `ALTER` needs an `ACCESS EXCLUSIVE` lock for a moment.
  If a long-running query holds a conflicting lock, the `ALTER` waits, and **every new query
  queues behind the waiting ALTER**. The table is effectively down. Always set `lock_timeout`
  (for example 2 s) and retry.

Techniques:

- **Metadata-only changes where possible.** In Postgres 11+, `ADD COLUMN` with a constant default
  is metadata-only. MySQL 8.0+ supports `ALGORITHM=INSTANT` for adding columns.
- **Rewrite without blocking:** PostgreSQL 19 adds
  [`REPACK (CONCURRENTLY)`](https://www.postgresql.org/docs/release/19.0/), which rebuilds a bloated
  table while reads and writes continue. Before 19 this needed the `pg_repack` extension, because
  `VACUUM FULL` locks the table for the whole rewrite.
- **Build indexes without blocking writes:** Postgres `CREATE INDEX CONCURRENTLY`, and online DDL
  in InnoDB.
- **Shadow-table tools for MySQL:** [gh-ost](https://github.com/github/gh-ost) creates a ghost
  table with the new schema, copies rows in chunks, applies ongoing changes by tailing the
  binlog (no triggers), and swaps tables atomically at the end. pt-online-schema-change does the
  same using triggers.
- **Expand / migrate / contract** for anything an application reads:
    1. **Expand:** add the new column or table. Old code ignores it.
    2. **Dual-write:** deploy code that writes both old and new.
    3. **Backfill** historical rows in small batches, throttled by replica lag.
    4. **Switch reads** to the new shape, behind a flag, and verify.
    5. **Contract:** stop writing the old shape, then drop it in a later release.

    Each step is independently deployable and reversible. Stripe's
    [Online migrations at scale](https://stripe.com/blog/online-migrations) is the canonical write-up.

### When relational is the right default

Choose a relational database unless you have a specific reason not to:

- Your data has **relationships and invariants** (orders reference customers, money must
  balance) that benefit from joins, foreign keys and multi-row transactions.
- Your **query patterns will change**. SQL plus secondary indexes lets you ask new questions
  without remodeling, while access-pattern-first NoSQL makes you remodel.
- Your write volume fits on one primary, or on a modest number of shards. Up to roughly
  5K–20K writes/s per primary covers the large majority of products.
- You need **mature tooling**: backups, point-in-time recovery, migrations, observability,
  and engineers who already know it.

Look elsewhere when writes must scale beyond what you can shard by hand, when the data is a
natural fit for another model (time series, graph traversals, full-text search, blobs), or when
you need multi-region active-active writes. Even then, consider distributed SQL before
abandoning SQL. See [NoSQL Databases](databases-nosql.md).

## Trade-offs

| Decision | Option A | Option B | Guidance |
|---|---|---|---|
| Engine | B+tree (InnoDB, Postgres heap + B-tree) | LSM (RocksDB-based: MyRocks, CockroachDB) | B+tree for read-heavy mixed OLTP; LSM for write-heavy, large-on-SSD, compression-sensitive data |
| Primary key | Auto-increment / time-ordered | Random UUIDv4 | Time-ordered for B-trees; random only if you need unguessable IDs, and then add a separate public ID |
| Isolation | Read Committed | Serializable / SSI | RC plus explicit locks for most OLTP; Serializable where invariants span rows and you can retry |
| Concurrency control | Pessimistic (`FOR UPDATE`) | Optimistic (version column) | Pessimistic under high contention; optimistic for low contention and long think-time |
| Read scaling | Read replicas | Cache | Replicas for complex queries on lagged data; cache for hot keys |
| Write scaling | Shard yourself | Distributed SQL | Shard yourself when you have one obvious shard key and strong DB ops skills; distributed SQL when you need cross-shard transactions or lack that team |
| Postgres vs MySQL | Richer SQL, partial and expression indexes, SSI, extensions | Clustered PK, cheaper connections, mature sharding (Vitess), logical replication by default | Both are excellent; choose by team expertise and ecosystem |

## Numbers to remember

- Page size: 8 KB (Postgres), 16 KB (InnoDB). B+tree fan-out ~hundreds; 3–4 levels covers
  10⁷–10¹⁰ rows.
- A well-indexed primary: ~5K–20K writes/s and tens of thousands of simple reads/s. Commit
  latency is dominated by WAL `fsync`, ~0.1–1 ms on NVMe and more with synchronous replication.
- LSM leveled compaction: write amplification often 10–30×; Bloom filters at ~10 bits/key give
  ~1% false positives.
- Postgres: a process per connection, several MB each. Keep **active** connections near a small
  multiple of the core count. Use Little's law: QPS × query time.
- InnoDB buffer pool: commonly 50–75% of RAM on a dedicated host.
- A hot read path should run at a buffer-pool hit ratio above 99%.

## Failure modes and gotchas

- **Long-running transactions** pin MVCC snapshots. Vacuum and purge cannot clean, tables and
  undo bloat, and queries slow down. Alert on transaction age and kill idle-in-transaction
  sessions (`idle_in_transaction_session_timeout`).
- **Transaction ID wraparound (Postgres).** Transaction IDs are 32-bit. If vacuum falls far
  behind, Postgres eventually stops accepting writes to protect data. Monitor
  `age(datfrozenxid)` and never disable autovacuum.
- **Running past end of life.** PostgreSQL supports each major version for five years (14 ended in
  [November 2026](https://www.postgresql.org/support/versioning/)). MySQL 8.0 ended in
  [April 2026](https://endoflife.date/mysql); the long-term-support lines are now 8.4 and 9.7. Budget
  a major upgrade every few years, and rehearse it with logical replication to a new-version replica.
- **Plan flips.** Statistics change, the planner switches to a bad plan at 3 a.m., and latency
  rises 100×. Monitor per-query latency (`pg_stat_statements`), and pin or hint critical queries
  where your engine allows (MySQL optimizer hints; in Postgres the `pg_hint_plan` extension, or
  `pg_plan_advice` from version 19).
- **Connection storms.** A deploy or autoscaling event opens thousands of connections at once,
  and the database spends its CPU on authentication and process creation. Use a pooler and
  cap pool size per pod.
- **Replication lag from big transactions.** A single 50M-row `UPDATE` replicates as one giant
  unit and lags replicas for minutes. Batch large changes, around 1K–10K rows per transaction.
- **Hot rows.** A global counter row updated by every request serializes all writers on one row
  lock. Shard the counter (N rows, sum on read) or move it to a cache with periodic flush.
- **Auto-increment exhaustion.** A 32-bit `INT` primary key runs out at 2.1B. Use `BIGINT` from
  day one; migrating later is painful.
- **ORMs generating N+1 queries.** One page view issues 500 queries. Detect it with per-request
  query counts in tracing.

## In the real world

- **Uber** documented why it moved from Postgres to MySQL in 2016: write amplification from
  tuple rewrites and index updates, physical replication, upgrades and connection handling.
  It is a good primer on engine internals even if your conclusion differs:
  [Why Uber Engineering Switched from Postgres to MySQL](https://www.uber.com/blog/postgres-to-mysql-migration/).
- **Notion** sharded Postgres by workspace ID into 480 logical shards on 32 physical databases:
  [Herding elephants](https://www.notion.com/blog/sharding-postgres-at-notion).
- **Figma** grew from one Postgres instance through vertical partitioning to horizontal sharding
  with a custom query proxy and logical-before-physical sharding:
  [How Figma's databases team lived to tell the scale](https://www.figma.com/blog/how-figmas-databases-team-lived-to-tell-the-scale/).
  See [Figma](../real-world/figma.md).
- **GitHub** built gh-ost for triggerless online MySQL migrations:
  [gh-ost](https://github.com/github/gh-ost).
- **Google Spanner** shows what it takes to make SQL transactions global:
  [OSDI '12](https://www.usenix.org/conference/osdi12/technical-sessions/presentation/corbett).
  See [Shopify](../real-world/shopify.md) for a sharded-MySQL "pods" architecture.

!!! tip "Principal's lens"
    - **The database outlives every service that touches it.** Schema and key choices (shard key,
      ID format, tenant column on every table) are among the least reversible decisions you make.
      Spend design-review time there, not on the web framework.
    - **Isolation level is a product decision.** Ask which invariants span multiple rows (money,
      inventory, uniqueness across tables) and decide per invariant: database constraint,
      explicit lock, materialized conflict, or Serializable with retries. "We use the default" is
      not an answer at principal level.
    - **Scale up before you scale out, but plan the shard key early.** Add `tenant_id` to every
      table and every index prefix in year one, even on one box. When you shard in year four,
      that one decision turns a two-year project into a two-quarter one.
    - **Operability is capacity.** Vacuum, backups, PITR restore drills, migration tooling and
      lock-timeout discipline determine your real availability more than the engine's
      benchmark numbers do.
    - **Every new datastore is a permanent tax.** Postgres can do queues, JSON, full-text search
      and vectors adequately at moderate scale. Adding a specialized store should clear a
      quantified bar.

## Interview angle

Interviewers check whether you can pick a store and defend it, model the schema and keys, and
scale it with your eyes open. Strong answers:

- Choose relational by default and say why: relationships, transactions, query flexibility.
- Show the **primary key and indexes** for the main access patterns, including a composite index
  that follows the left-prefix rule.
- Estimate **write QPS** against what one primary handles, and say at what point you add
  replicas, partition functionally, or shard. Name the **shard key**.
- Spot concurrency bugs (double booking, overselling, lost updates) and fix them with the right
  tool: unique constraints, `SELECT ... FOR UPDATE`, optimistic versions or Serializable.
- Mention operations: migrations without downtime, connection pooling, replica lag.

Sample questions:

1. Two users try to book the last seat at the same moment. Show how the database prevents a
   double booking, at Read Committed and at Serializable.
2. Your `orders` table has 3B rows and inserts slowed after switching to UUID primary keys.
   Explain why and fix it.
3. When would you choose an LSM-based engine over a B-tree for an OLTP workload?
4. Walk through adding a NOT NULL column to a 1 TB table serving 20K QPS without downtime.
5. Your Postgres primary is at 80% CPU with 4,000 connections. What do you check first?

Related: [Ticket Booking](../case-studies/ticket-booking.md),
[Payment System](../case-studies/payment-system.md),
[Distributed Transactions](../distributed/distributed-transactions.md).

## Check yourself

??? question "Why does an index on (a, b) help WHERE a = 1 AND b > 5 but not WHERE b > 5?"
    The index is sorted by `a` first, then by `b` within each `a`. With `a = 1` the engine jumps
    to that contiguous segment and range-scans `b`. With only `b > 5`, matching entries are
    scattered across every value of `a`, so the engine must scan the whole index or table. Some
    engines (PostgreSQL 18+, MySQL in limited cases) can do a "skip scan" when `a` has few distinct
    values, but you should not count on it.

??? question "In PostgreSQL Repeatable Read, two transactions read balance 100 and both try to set it to 110. What happens? And in MySQL InnoDB Repeatable Read?"
    PostgreSQL: the second updater blocks on the first's row lock. When the first commits, the
    second fails with a serialization error (first updater wins), and the app retries. InnoDB:
    the second `UPDATE` blocks, then proceeds against the latest committed row and overwrites
    it with 110. The deposit is lost, unless the read was `SELECT ... FOR UPDATE` or the
    update was written as `balance = balance + 10`.

??? question "What is write skew, and why doesn't snapshot isolation prevent it?"
    Two transactions read an overlapping set, check an invariant, and each write a *different*
    row in a way that is valid alone but breaks the invariant together. Snapshot isolation only
    detects write-write conflicts on the same row, so it sees nothing. Fix it with Serializable
    (SSI), by locking the read set with `FOR UPDATE`, or by materializing the conflict into a
    single row both transactions must update.

??? question "Your service runs 300 pods, each with a pool of 20 connections to Postgres. What's wrong and what would you do?"
    That is 6,000 server connections, each a process using several MB, plus contention. The
    actual concurrency need, from Little's law (QPS × query time), is probably tens of
    connections. Put PgBouncer in transaction mode in front, shrink per-pod pools, and size the
    server pool near a small multiple of the database's core count.

??? question "Why is LSM write amplification sometimes higher than a B-tree's, even though LSMs are called write-optimized?"
    LSMs turn random writes into sequential ones, which is what makes them fast on disks and
    gentle on SSDs. But leveled compaction merges each file pushed into a level with the
    overlapping data already there (that level is ~10× larger), so every byte is rewritten
    several times at each level as it moves down, often 10–30× in total. A B-tree rewrites a whole page per change, which is extreme for tiny
    rows but can be lower for large rows or batched updates. "Write-optimized" refers to
    throughput and sequential I/O, not always to bytes written.

??? question "What makes a schema migration take down a Postgres database even when the ALTER itself is instant?"
    The lock queue. The `ALTER` needs a brief `ACCESS EXCLUSIVE` lock. If a long query holds a
    conflicting lock, the `ALTER` waits, and every subsequent query on the table queues behind
    it. Set `lock_timeout`, retry in a loop, and kill or avoid long transactions during
    migrations.

## Further reading

- [PostgreSQL docs: Transaction Isolation](https://www.postgresql.org/docs/current/transaction-iso.html)
- [MySQL docs: InnoDB transaction isolation levels](https://dev.mysql.com/doc/refman/9.7/en/innodb-transaction-isolation-levels.html)
- [A Critique of ANSI SQL Isolation Levels — Berenson et al., 1995](https://www.microsoft.com/en-us/research/publication/a-critique-of-ansi-sql-isolation-levels/)
- [Serializable Snapshot Isolation in PostgreSQL — Ports and Grittner, VLDB 2012](https://arxiv.org/abs/1208.4179)
- [RocksDB wiki: Compaction](https://github.com/facebook/rocksdb/wiki/Compaction)
- [Use The Index, Luke — SQL indexing and tuning](https://use-the-index-luke.com/)
- [PostgreSQL docs: Using EXPLAIN](https://www.postgresql.org/docs/current/using-explain.html)
- [Online migrations at scale — Stripe](https://stripe.com/blog/online-migrations)
