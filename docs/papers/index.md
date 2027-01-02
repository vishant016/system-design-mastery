# Papers

Most of what interviewers and design reviews call "system design" was first written down in a
small set of industry papers. Consistent hashing with virtual nodes, LSM trees, leases, sloppy
quorums, commit wait, log-structured storage and cluster schedulers all come from systems that
Google, Amazon, Facebook and LinkedIn built under real load and then described in detail. This
section walks through fourteen of them in an order that builds on itself, and ends with a list of
the next eleven to read.

!!! abstract "Why read papers at all"
    Blog posts tell you *what* a system does. Papers tell you **what problem forced each decision,
    what the authors traded away, and what they measured**. That is the reasoning a principal
    engineer is expected to reproduce on a whiteboard. Papers also age well in a useful way: the
    "what changed later" story (GFS to Colossus, Dynamo to DynamoDB, Bigtable to Spanner) teaches
    you how good designs fail when the workload shifts.

## How to read a systems paper

Use a **three-pass method** (adapted from S. Keshav's well-known "How to Read a Paper"):

1. **Pass 1 — the shape (10 minutes).** Read the title, abstract, introduction, section headings
   and conclusion. Look at every figure. Decide: what problem, what kind of system, what is claimed
   to be new?
2. **Pass 2 — the design (1 hour).** Read the design sections carefully, skip proofs and most of
   the evaluation. Redraw the architecture diagram from memory. Write down the read path and the
   write path.
3. **Pass 3 — the critique (2–3 hours, for the papers that matter).** Re-derive the key mechanism
   as if you had to implement it. Ask what happens under each failure, and check whether the
   evaluation actually tests the claims.

While you read, fill in this template. The paper pages on this site follow the same structure.

| Extract | Questions to answer |
|---|---|
| **Problem** | What workload, at what scale, with what constraints? Why did existing systems fail? |
| **Assumptions** | Failure model, trusted environment, workload shape (append-heavy? small objects?), hardware. Which assumption, if false, breaks the design? |
| **Design** | Components, data flow, the one or two central mechanisms. Where is state? Who is the leader? |
| **Evaluation** | What was measured, on what hardware, against what baseline? What was *not* measured? |
| **Limitations** | What the authors admit, what later papers or blog posts revealed, what changed in production. |

!!! tip "Principal's lens"
    Do not memorize numbers from papers; memorize **the shape of the trade-off**. "GFS gave up
    consistent concurrent writes to get a simple single-master design" is reusable in a hundred
    designs. "GFS chunks are 64 MB" is trivia unless you know *why* (metadata in RAM) and what it
    cost (hot small files).

## Suggested reading order

1. **Storage foundations:** [GFS & MapReduce](gfs-mapreduce.md), then [Bigtable](bigtable.md).
2. **Coordination:** [Chubby & ZooKeeper](chubby-zookeeper.md), which Bigtable and HBase depend on
   (as Kafka did until version 4.0 in 2025), then [Raft](raft.md) for the consensus algorithm underneath etcd and many databases.
3. **The leaderless branch:** [Dynamo](dynamo.md), then [Cassandra](cassandra.md).
4. **Transactions:** [Percolator](percolator.md) (snapshot isolation on Bigtable), then [Spanner](spanner.md).
5. **Logs and caches in production:** [Kafka](kafka.md), [TAO & Memcache at Facebook](tao-memcache.md).
6. **Infrastructure:** [Borg](borg.md) and [Aurora](aurora.md).
7. **Analytics and authorization:** [Dremel](dremel.md) and [Zanzibar](zanzibar.md).

Before you start, make sure [Replication](../building-blocks/replication.md),
[Partitioning & Consistent Hashing](../building-blocks/partitioning.md) and
[Consensus](../distributed/consensus.md) are comfortable.

## The papers at a glance

| System | Year | Venue | One-line idea | What it influenced |
|---|---|---|---|---|
| GFS / MapReduce | 2003 / 2004 | SOSP / OSDI | Single metadata master off the data path; batch computation made fault tolerant by re-execution | HDFS, Hadoop, Spark, Colossus, Dataflow |
| Bigtable | 2006 | OSDI | Sorted, range-partitioned wide-column store on memtables and SSTables | HBase, Cassandra's storage engine, Cloud Bigtable, LSM stores |
| Dynamo | 2007 | SOSP | Always-writable key-value store with consistent hashing, sloppy quorums and vector clocks | Cassandra, Riak, Voldemort, the "design a KV store" interview |
| Cassandra | 2009 | LADIS | Dynamo's distribution plus Bigtable's data model; per-request consistency; LWW timestamps | ScyllaDB, wide-column data modeling practice |
| Spanner | 2012 | OSDI | TrueTime and commit wait give externally consistent global transactions | F1, Google Cloud's Spanner, CockroachDB, YugabyteDB |
| Kafka | 2011 | NetDB | A partitioned, replicated append-only log with consumer-managed offsets | Event streaming, CDC, Pulsar, Redpanda, Kinesis-style services |
| Chubby / ZooKeeper | 2006 / 2010 | OSDI / USENIX ATC | Coarse-grained locks and small consistent metadata as a shared service | etcd, Consul, leader election everywhere |
| Borg | 2015 | EuroSys | One cluster manager packing batch and serving work with priorities and quotas | Kubernetes, Omega, cluster schedulers |
| TAO / Memcache | 2013 | USENIX ATC / NSDI | Look-aside caching and a graph-aware cache tier for a read-heavy social graph | Cache invalidation patterns, leases, regional cache design |
| Aurora | 2017 | SIGMOD | "The log is the database": ship only redo records to a quorum storage layer | Cloud-native databases (Neon, AlloyDB-style designs), storage disaggregation |
| Raft | 2014 | USENIX ATC | Consensus designed for understandability: strong leader, randomized elections, election restriction | etcd, Consul, CockroachDB, TiKV, Kafka KRaft |
| Percolator | 2010 | OSDI | Snapshot-isolation transactions on Bigtable via a timestamp oracle and primary locks, plus observers | Google's incremental web indexing (Caffeine), TiDB and TiKV |
| Dremel | 2010 (retrospective 2020) | VLDB | Columnar storage for nested records and tree-shaped aggregation; later disaggregated storage and shuffle | BigQuery, Apache Parquet, serverless data warehouses |
| Zanzibar | 2019 | USENIX ATC | Relation tuples, userset rewrites and zookies for consistent global authorization | Google Cloud IAM, SpiceDB, OpenFGA |

## Paper pages

<div class="grid cards" markdown>

-   :material-file-tree:{ .lg .middle } **GFS & MapReduce**

    ---

    Single master and chunkservers, leases, record append and relaxed consistency, re-execution,
    stragglers and backup tasks.

    [:octicons-arrow-right-24: Read](gfs-mapreduce.md)

-   :material-table-large:{ .lg .middle } **Bigtable**

    ---

    Rows, column families and timestamps; tablets, memtables, SSTables, compaction, Chubby and the
    location hierarchy.

    [:octicons-arrow-right-24: Read](bigtable.md)

-   :material-cart-outline:{ .lg .middle } **Dynamo**

    ---

    Consistent hashing with vnodes, sloppy quorums, hinted handoff, vector clocks, Merkle trees, and
    how DynamoDB differs.

    [:octicons-arrow-right-24: Read](dynamo.md)

-   :material-eye-outline:{ .lg .middle } **Cassandra**

    ---

    The Dynamo plus Bigtable hybrid; tunable consistency, LWW, compaction strategies, tombstones and
    repair.

    [:octicons-arrow-right-24: Read](cassandra.md)

-   :material-earth:{ .lg .middle } **Spanner**

    ---

    TrueTime, commit wait, Paxos groups, two-phase commit, lock-free snapshot reads, and the HLC
    alternative.

    [:octicons-arrow-right-24: Read](spanner.md)

-   :material-format-list-numbered:{ .lg .middle } **Kafka**

    ---

    The partitioned log as a data backbone: sequential I/O, consumer offsets, replication and
    retention.

    [:octicons-arrow-right-24: Read](kafka.md)

-   :material-lock-outline:{ .lg .middle } **Chubby & ZooKeeper**

    ---

    Coordination as a service: locks, leases, sessions, watches and why fine-grained locking is
    avoided.

    [:octicons-arrow-right-24: Read](chubby-zookeeper.md)

-   :material-server-network:{ .lg .middle } **Borg**

    ---

    Cluster management at Google: cells, priorities, quotas, bin packing and the lessons that shaped
    Kubernetes.

    [:octicons-arrow-right-24: Read](borg.md)

-   :material-graph-outline:{ .lg .middle } **TAO & Memcache at Facebook**

    ---

    Look-aside caching at scale, leases against thundering herds, regional replication and a graph
    cache.

    [:octicons-arrow-right-24: Read](tao-memcache.md)

-   :material-database-arrow-right:{ .lg .middle } **Aurora**

    ---

    Separating compute from a quorum-replicated log storage layer; 4-of-6 writes across three
    availability zones.

    [:octicons-arrow-right-24: Read](aurora.md)

-   :material-vote-outline:{ .lg .middle } **Raft**

    ---

    Consensus built for understandability: terms, randomized elections, the election restriction,
    the Figure 8 commit rule, membership changes.

    [:octicons-arrow-right-24: Read](raft.md)

-   :material-water-sync:{ .lg .middle } **Percolator**

    ---

    Snapshot isolation on Bigtable: timestamp oracle, primary lock commit point, lazy lock cleanup,
    observers, and TiKV's adoption.

    [:octicons-arrow-right-24: Read](percolator.md)

-   :material-table-search:{ .lg .middle } **Dremel**

    ---

    Nested columnar storage with repetition and definition levels, serving trees, and the decade-later
    move to disaggregated storage and shuffle.

    [:octicons-arrow-right-24: Read](dremel.md)

-   :material-shield-account-outline:{ .lg .middle } **Zanzibar**

    ---

    Relation tuples and userset rewrites, the new enemy problem and zookies, Leopard, hot-spot
    handling and hedging.

    [:octicons-arrow-right-24: Read](zanzibar.md)

</div>

## The next 11 papers to read

Once the fourteen above feel familiar, these fill in the gaps: Paxos itself, the road from Bigtable to
Spanner, deterministic and hardware-assisted transactions, lakehouse storage, monitoring, streaming
joins and tail latency.

| # | Paper | Venue | Why read it |
|---|---|---|---|
| 1 | [Paxos Made Simple](https://lamport.azurewebsites.net/pubs/paxos-simple.pdf) | Lamport, 2001 | The classic, in plain prose; read it after [Raft](raft.md) |
| 2 | [F1: A Distributed SQL Database That Scales](https://research.google/pubs/f1-a-distributed-sql-database-that-scales/) | VLDB 2013 | Moving Google's ads business from sharded MySQL to SQL on Spanner |
| 3 | [Megastore: Providing Scalable, Highly Available Storage for Interactive Services](https://research.google/pubs/megastore-providing-scalable-highly-available-storage-for-interactive-services/) | CIDR 2011 | Paxos per entity group; the bridge between Bigtable and Spanner |
| 4 | [Monarch: Google's Planet-Scale In-Memory Time Series Database](https://research.google/pubs/monarch-googles-planet-scale-in-memory-time-series-database/) | VLDB 2020 | Why monitoring chose availability over consistency, and regional versus global query |
| 5 | [Photon: Fault-tolerant and Scalable Joining of Continuous Data Streams](https://research.google/pubs/photon-fault-tolerant-and-scalable-joining-of-continuous-data-streams/) | SIGMOD 2013 | Exactly-once stream joins across data centers for ad clicks |
| 6 | [The Tail at Scale](https://research.google/pubs/the-tail-at-scale/) | CACM 2013 | Hedged and tied requests, micro-partitions; why p99 dominates fan-out systems |
| 7 | [Calvin: Fast Distributed Transactions for Partitioned Database Systems](https://cs.yale.edu/homes/thomson/publications/calvin-sigmod12.pdf) | SIGMOD 2012 | Deterministic ordering of transactions before execution; the anti-Spanner design |
| 8 | [FaRM: Fast Remote Memory](https://www.usenix.org/conference/nsdi14/technical-sessions/dragojevi%C4%87) | NSDI 2014 | Distributed transactions over RDMA; how hardware changes the design space |
| 9 | [Delta Lake: High-Performance ACID Table Storage over Cloud Object Stores](https://www.vldb.org/pvldb/vol13/p3411-armbrust.pdf) and [Lakehouse](https://www.cidrdb.org/cidr2021/papers/cidr2021_paper17.pdf) | VLDB 2020 / CIDR 2021 | Transaction logs on object storage; the lakehouse architecture |
| 10 | [Gorilla: A Fast, Scalable, In-Memory Time Series Database](https://www.vldb.org/pvldb/vol8/p1816-teller.pdf) | VLDB 2015 | Delta-of-delta timestamps and XOR float compression, used widely in TSDBs |
| 11 | [Slicer: Auto-Sharding for Datacenter Applications](https://www.usenix.org/conference/osdi16/technical-sessions/presentation/adya) | OSDI 2016 | Auto-sharding and assignment for stateful services, separated from storage |

For a broader bibliography (books, blogs and courses), see [Resources](../reference/resources.md).
To practice applying these papers, go to the [Case Studies](../case-studies/index.md) and the
[Question Bank](../interview/question-bank.md).
