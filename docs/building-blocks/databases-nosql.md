# NoSQL Databases

!!! abstract "In one minute"
    "NoSQL" is not one technology. It covers several data models, each giving up some relational
    generality to gain something specific: horizontal write scale, a flexible schema, fast graph
    traversal, compressed time series, full-text relevance, or nearest-neighbor search over
    vectors. The shared idea is **model the data for the queries you will run**, not for
    normalization. You denormalize and precompute so that every important query is a single-key
    or single-partition lookup. The trade-off is query flexibility and multi-entity consistency:
    you give them up for predictable performance at scale. Use a NoSQL store when its model is a
    natural fit, or when your access patterns are known, simple and large in volume.

## Why it matters

At some scale, the generality of SQL becomes the bottleneck. Joins across shards, global
secondary indexes and multi-row transactions are exactly the operations that stop scaling
linearly. Amazon built Dynamo because the shopping cart had to accept writes during network
partitions and failures, not because SQL was unfashionable
([Dynamo, SOSP 2007](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)).
Google built Bigtable because it needed petabytes of sorted, sparse data with predictable
row-level access
([Bigtable, OSDI 2006](https://research.google/pubs/bigtable-a-distributed-storage-system-for-structured-data/)).

The skill interviewers look for is not reciting store names. It is choosing a store from the
**access patterns, consistency needs and scale**, and then showing a key design that makes the
main queries cheap. Picking Cassandra for a 10 GB dataset with ad hoc queries is as much a red
flag as putting 10 PB of click logs in Postgres.

## Core ideas

### The families

=== "Key-value"

    **Model:** an opaque value under a unique key, with get, put and delete. Some add
    conditional writes, TTLs and atomic counters.

    **Strengths:** the simplest possible partitioning (hash the key), predictable single-digit-ms
    latency at any scale, and near-linear horizontal scaling.

    **Weaknesses:** no queries by value, no joins, and no cross-key transactions in the pure
    form.

    **Examples:** DynamoDB (in its simplest use), Redis, Riak, FoundationDB (an ordered
    key-value store with full ACID transactions, used as a substrate for other models), and the
    storage layer of many systems.

    **Fits:** sessions, user preferences, shopping carts, feature flags, idempotency keys,
    URL shortener mappings.

=== "Wide-column"

    **Model:** rows identified by a **partition key**. Within a partition, cells are sorted by
    **clustering columns**, so a partition is a sorted map you can range-scan. Bigtable-style
    stores add **column families** with per-family storage settings. Under the hood these are
    usually LSM-trees.

    **Strengths:** very high write throughput, efficient range scans within a partition, a sparse
    schema, multi-datacenter replication (Cassandra), and petabyte scale.

    **Weaknesses:** queries must follow the key design. Large partitions and tombstones are
    traps. Cross-partition transactions are absent or limited: Cassandra offers lightweight
    transactions (Paxos-based compare-and-set) on a single partition, and Bigtable/HBase offer
    single-row atomicity. Cassandra 6.0 is adding general multi-partition transactions (Accord), but
    it was still a pre-release in January 2027.

    **Examples:** Apache Cassandra, ScyllaDB
    ([source-available](https://www.scylladb.com/2024/12/18/why-were-moving-to-a-source-available-license/)
    rather than open source since December 2024), Google Bigtable, Apache HBase.

    **Fits:** messages by channel and time, event logs, IoT readings, user activity timelines,
    and wide sparse feature tables for ML.

=== "Document"

    **Model:** self-describing JSON-like documents (BSON in MongoDB) in collections. Documents
    nest arrays and sub-documents, and you can index any field.

    **Strengths:** a flexible schema; one document maps to one aggregate (an order with its line
    items), so one read returns everything; rich secondary indexes and queries; developer
    ergonomics.

    **Weaknesses:** many-to-many relationships need application joins or `$lookup`. Unbounded
    arrays grow documents (MongoDB caps documents at 16 MB). Schema drift moves validation into
    code. Multi-document transactions exist (MongoDB 4.0+ on replica sets, 4.2+ across shards)
    but cost more than single-document writes.

    **Examples:** MongoDB, Couchbase, Firestore, Amazon DocumentDB, and Postgres `jsonb` as a
    capable hybrid.

    **Fits:** catalogs with heterogeneous attributes, content management, user profiles,
    aggregates read and written as a whole.

=== "Graph"

    **Model:** nodes and edges, each with properties. Queries traverse relationships
    (Cypher, Gremlin, GQL).

    **Strengths:** multi-hop traversals ("friends of friends who like X", fraud rings,
    dependency graphs) run in time proportional to the part of the graph touched, not the size
    of the tables. Neo4j stores direct pointers between adjacent records ("index-free
    adjacency").

    **Weaknesses:** hard to partition. A good graph cut is NP-hard in general, and traversals
    that cross machines are slow, so many graph databases scale up rather than out. Neo4j's
    [Infinigraph](https://neo4j.com/blog/graph-database/infinigraph-is-generally-available/) (2026)
    shards only the properties and keeps the graph structure together for this reason. Bulk
    analytics fit better in a batch graph engine.

    **Examples:** Neo4j, Amazon Neptune, JanusGraph. Facebook's TAO serves the social graph from
    sharded MySQL with a graph-aware cache instead
    ([TAO & Memcache](../papers/tao-memcache.md)).

    **Fits:** social graphs, recommendations, fraud and identity resolution, knowledge graphs,
    network topology.

=== "Time-series"

    **Model:** series identified by a metric name plus labels/tags, each a stream of
    (timestamp, value) points, appended in time order and queried by time range with
    aggregation.

    **Strengths:** extreme compression. Delta-of-delta timestamps and XOR-encoded floats, from
    Facebook's [Gorilla paper](https://www.vldb.org/pvldb/vol8/p1816-teller.pdf), bring
    Prometheus to roughly 1–2 bytes per sample
    ([Prometheus storage docs](https://prometheus.io/docs/prometheus/latest/storage/)). They also
    offer fast range aggregation, downsampling and retention by dropping whole time blocks.

    **Weaknesses:** **cardinality**. Each unique label combination is a separate series with its
    own index entries and memory. Putting user IDs or request IDs in labels creates millions of
    series and takes the TSDB down. Updates and deletes are poor, and joins are limited.

    **Examples:** Prometheus TSDB, InfluxDB, TimescaleDB (on Postgres), M3, VictoriaMetrics.

    **Fits:** metrics, IoT telemetry, financial ticks. See
    [Metrics & Monitoring](../case-studies/metrics-monitoring.md).

=== "Search engine"

    **Model:** documents analyzed into an **inverted index** (term → posting list of document
    IDs), plus columnar doc values for sorting and aggregation.

    **Strengths:** full-text relevance ranking (BM25), fuzzy matching, faceting, log analytics
    and geo queries.

    **Weaknesses:** **near-real-time**, not real-time: new documents become searchable after a
    refresh, by default about 1 s in Elasticsearch on indexes that are being searched. It is not a system of record, because
    durability and consistency are weaker than a database's, and the number of primary shards
    is fixed at index creation (changing it means split, shrink or reindex). Reindexing is
    expensive.

    **Examples:** Elasticsearch, OpenSearch, Apache Solr; Lucene underneath all three.

    **Fits:** product search, log search, autocomplete. Feed it from the primary database via
    CDC. See [Search & Inverted Indexes](search.md).

=== "Vector"

    **Model:** high-dimensional embedding vectors with metadata, queried by approximate nearest
    neighbor (ANN) under cosine, dot-product or L2 distance.

    **Strengths:** semantic search, recommendations and retrieval-augmented generation (RAG).
    Indexes such as **HNSW** (a navigable layered proximity graph,
    [Malkov and Yashunin](https://arxiv.org/abs/1603.09320)) and **IVF-PQ** (cluster, then
    product-quantize) answer top-k queries over billions of vectors in milliseconds.

    **Weaknesses:** results are **approximate**; you tune recall against latency and memory.
    HNSW indexes are memory-hungry: 1B vectors × 768 dimensions × 4 bytes ≈ 3 TB before
    compression. Combining metadata filters with ANN is hard, and updates and deletes degrade
    some index types.

    **Examples:** pgvector (Postgres), Pinecone, Milvus, Weaviate, Qdrant; also vector support in
    Elasticsearch/OpenSearch, Redis, MongoDB and Cassandra 5, and
    [S3 Vectors](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-vectors.html) for large,
    rarely queried collections. Most products you already run can now store vectors, so start there
    and add a dedicated vector store only when scale or recall forces it.

    **Fits:** semantic search, RAG for LLM apps, image similarity, dedup. See
    [LLM Inference Platform](../case-studies/llm-serving.md).

### Access-pattern-first modeling

In a relational design you normalize first and write queries later. In a partitioned NoSQL
store, that order produces scatter-gather queries and hot partitions. The DynamoDB
documentation states the rule plainly: do not design the schema until you know the questions
it must answer
([NoSQL design for DynamoDB](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-general-nosql-design.html)).

The process:

1. **List the access patterns** with their expected QPS, latency target and result size.
2. **Pick partition keys** that spread load evenly and put everything a query needs into one
   partition.
3. **Pick sort keys** so that each query becomes a range scan in sort order (`begins_with`,
   `between`).
4. **Add secondary indexes** only for patterns the base key cannot serve.
5. **Validate against hot-key and size limits**, then re-run the list.

### Worked example: DynamoDB single-table design

An e-commerce order service needs these access patterns:

| # | Access pattern | Peak QPS |
|---|---|---|
| AP1 | Get customer profile by customer ID | 20K |
| AP2 | List a customer's orders, newest first, paginated | 5K |
| AP3 | Get an order with all its line items | 8K |
| AP4 | Warehouse: list PENDING orders oldest first | 200 |
| AP5 | Look up a customer by email (login), and keep email unique | 2K |

One table with generic key names `PK` and `SK` holds several entity types:

| PK | SK | Other attributes | GSI1PK / GSI1SK | GSI2PK / GSI2SK |
|---|---|---|---|---|
| `CUST#c42` | `PROFILE` | name, email, tier | | |
| `EMAIL#ana@example.com` | `EMAIL` | customerId = c42 | | |
| `ORDER#o789` | `SUMMARY` | customerId, status, total | `CUST#c42` / `ORDER#2026-12-20T10:15Z#o789` | `PENDING#3` / `2026-12-20T10:15Z` |
| `ORDER#o789` | `ITEM#001` | sku, qty, price | | |
| `ORDER#o789` | `ITEM#002` | sku, qty, price | | |

How each pattern is served:

- **AP1:** `GetItem(PK=CUST#c42, SK=PROFILE)`. One item, one partition.
- **AP3:** `Query(PK=ORDER#o789)` returns the summary and all items in one round trip. The
  order and its items form an **item collection**, which is a pre-joined aggregate.
- **AP2:** `Query(GSI1, GSI1PK=CUST#c42, ScanIndexForward=false, Limit=20)`. The GSI projects
  order summaries under the customer, sorted by timestamp.
- **AP4:** GSI2 is a **sparse index**: only pending orders carry `GSI2PK`, and shipping an order
  removes the attribute. The index therefore holds only the working set. The suffix `#0`–`#9` is
  **write sharding**, so all pending orders do not land on one GSI partition (limited to roughly
  1,000 writes/s). The warehouse reader queries the 10 shards and merges them.
- **AP5:** `GetItem(PK=EMAIL#ana@example.com)`. Uniqueness is enforced at sign-up with a
  `TransactWriteItems` that puts the profile and the email item, each with
  `attribute_not_exists(PK)`. Two sign-ups with the same email cannot both succeed.

```mermaid
flowchart LR
    subgraph T["Base table: PK, SK"]
        P["Customer profile<br/>PK CUST c42, SK PROFILE"]
        E["Email claim<br/>PK EMAIL ana, SK EMAIL"]
        S["Order summary<br/>PK ORDER o789, SK SUMMARY"]
        I["Line items<br/>PK ORDER o789, SK ITEM n"]
    end
    subgraph G1["GSI1: orders by customer"]
        G1E["PK CUST c42<br/>SK ORDER ts o789"]
    end
    subgraph G2["GSI2: sparse pending queue"]
        G2E["PK PENDING 0..9<br/>SK created ts"]
    end
    S -->|"projected"| G1E
    S -->|"only while pending"| G2E
```

!!! note "Concatenated GSI keys are now optional"
    Strings such as `CUST#c42` still make sense in the base table, where different item types share one
    key. For GSIs, DynamoDB now accepts
    [up to four attributes each](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/GSI.DesignPattern.MultiAttributeKeys.html)
    for the partition key and the sort key. You can index the natural attributes directly, without
    writing and backfilling a synthetic `GSI1SK`.

What this costs you:

- **GSIs are eventually consistent** and asynchronously maintained. A just-placed order may not
  appear in AP2 for a moment. Every GSI also consumes its own write capacity, so each write to an
  indexed attribute is paid again per index.
- **New access patterns may need backfills** or new GSIs. A query you did not plan for is a
  `Scan`, which reads the whole table.
- The design is **opaque** to anyone who did not read the access-pattern list. Document it as
  carefully as a relational schema.

### Denormalization and its costs

Denormalizing means storing the same fact in several places so that each read is a single
lookup: the order summary under the customer, the author's display name inside each comment,
precomputed follower counts. You pay for it in:

- **Write amplification and fan-out:** changing a display name means updating every copy, which
  is unbounded for a prolific user. Decide which copies may be stale, and update them
  asynchronously from a change stream.
- **Consistency:** without multi-item transactions, copies diverge on partial failure. Use
  idempotent, retryable updaters driven by CDC or an outbox (see
  [Event-Driven, CQRS & Event Sourcing](../patterns/event-driven.md)).
- **Storage:** usually the cheapest cost, and the one people over-weight.

Store immutable or rarely changing facts by copy (an order's shipping address *at purchase time*
should be copied anyway). Store volatile facts by reference, or accept bounded staleness.

### Secondary indexes in distributed stores

When data is partitioned by key, an index on another attribute can be built two ways (details in
[Partitioning](partitioning.md)):

- **Local (document-partitioned) index:** each partition indexes only its own data. Writes are
  cheap and synchronous, but a query by the indexed attribute must ask **every** partition
  (scatter-gather), so tail latency follows the slowest partition. Examples: Cassandra secondary
  indexes (including the faster storage-attached indexes, SAI, added in 5.0), DynamoDB **LSIs** (which share the base partition key, must be defined at table
  creation, and cap each item collection at 10 GB), MongoDB indexes on sharded collections
  queried without the shard key, and Elasticsearch shards.
- **Global (term-partitioned) index:** the index is itself partitioned by the indexed value. A
  read goes to one index partition, but a write may touch a remote index partition, so global
  indexes are typically updated **asynchronously**. Examples: DynamoDB **GSIs**, and global
  indexes in distributed SQL systems (which update them transactionally, at a latency cost).

### Tunable consistency

Many NoSQL stores let you choose consistency per request:

- **Cassandra:** consistency levels per query: `ONE`, `QUORUM`, `LOCAL_QUORUM`,
  `EACH_QUORUM`, `ALL`. With replication factor 3, writing and reading at `QUORUM` (2 of 3)
  makes read and write sets overlap, so reads see the latest acknowledged write, barring
  concurrent writes and clock-based conflict resolution. `LOCAL_QUORUM` keeps that guarantee
  within one datacenter without cross-region latency. See [Replication](replication.md) for
  the quorum math.
- **DynamoDB:** reads are eventually consistent by default. A strongly consistent read costs
  twice the read capacity (1 RCU per 4 KB instead of 0.5) and is not available on GSIs.
  Transactions (`TransactWriteItems`) cover up to 100 items. Global tables are last-writer-wins
  across regions by default; an optional
  [multi-region strong consistency mode](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/V2globaltables_HowItWorks.html)
  uses exactly three regions and adds cross-region latency to writes and strong reads.
- **MongoDB:** write concern (`w: 1` vs `w: "majority"`) controls durability across replicas.
  Read concern (`local`, `majority`, `linearizable`) and read preference (primary vs secondary)
  control what you see.

The design rule: **default to the cheaper level and raise it per operation** where a stale read
causes harm (balances, uniqueness checks, idempotency lookups). The theory is in
[Consistency Models](../distributed/consistency-models.md) and
[CAP & PACELC](../distributed/cap-pacelc.md).

## How it works under the hood

Most of these stores share a small set of mechanisms. Once you recognize them, a new database is
a recombination of familiar parts:

| Mechanism | Where you see it | Covered in |
|---|---|---|
| LSM-tree storage with Bloom filters and compaction | Cassandra, ScyllaDB, HBase, Bigtable, RocksDB-backed stores | [Relational Databases & Storage Engines](databases-relational.md) |
| Hash partitioning with consistent hashing / vnodes | Cassandra, Dynamo, Riak, DynamoDB | [Partitioning](partitioning.md) |
| Range partitioning with dynamic splitting | Bigtable, HBase, MongoDB (ranged), CockroachDB | [Partitioning](partitioning.md) |
| Leaderless quorums, hinted handoff, read repair, Merkle trees | Cassandra, Dynamo-style stores | [Replication](replication.md) |
| Single-leader per partition with consensus | DynamoDB (Paxos per partition), MongoDB replica sets (Raft-like), CockroachDB (Raft) | [Consensus](../distributed/consensus.md) |
| Inverted index + segment merging | Elasticsearch, Solr | [Search](search.md) |

Notice that "NoSQL" does not mean "eventually consistent". DynamoDB replicates each partition
with a Paxos-elected leader and offers strongly consistent reads
([DynamoDB, USENIX ATC '22](https://www.usenix.org/conference/atc22/presentation/elhemali)).
MongoDB with `w: "majority"` writes and `linearizable` read concern gives linearizable
single-document reads (plain `majority` read concern is weaker: it can return data that is
already superseded). Cassandra at `QUORUM` behaves very
differently from Cassandra at `ONE`.

### A big comparison table

| | DynamoDB | Cassandra / ScyllaDB | Bigtable / HBase | MongoDB | Neo4j | Prometheus / InfluxDB | Elasticsearch | Postgres (for contrast) |
|---|---|---|---|---|---|---|---|---|
| Model | Key-value + sorted item collections | Wide-column | Wide-column, sorted rows | Document | Property graph | Time-series | Inverted index, documents | Relational |
| Partitioning | Hash on PK, automatic splits | Hash ring, vnodes | Range (row key), auto-split tablets | Hash or range on shard key | Mostly single cluster | Per series / time blocks | Hash into fixed primary shards | No built-in sharding (partitions live on one node; Citus or manual) |
| Replication | Leader per partition, 3 AZs | Leaderless, tunable | Distributed FS underneath; replicas per cluster | Leader per shard (replica set) | Leader + followers (cluster) | Usually per instance + remote write | Primary + replica shards | Leader + replicas |
| Consistency | Eventual or strong per read | Tunable per query | Strong per row | Tunable via concerns | Strong on leader | Local | Near-real-time | Strong |
| Transactions | Multi-item, up to 100 items | Single-partition LWT | Single row | Multi-document (costly) | ACID | None | None | Full ACID |
| Query flexibility | Low: key + GSIs | Low: key + clustering | Low: row key ranges | High | High for traversals | Time-range aggregations | High for search | Highest |
| Scale ceiling | Very high, managed | Very high | Very high | High | Moderate (scale-up) | High per shard; federate | High | One primary, then shard |
| Ops burden | Lowest (serverless) | High (repair, compaction, tombstones) | Low on Bigtable, high on HBase | Moderate | Moderate | Low to moderate | High (shards, JVM, mappings) | Moderate |
| Pick it for | Known patterns, massive scale, low ops | Write-heavy, multi-DC, time-ordered data | Huge sorted datasets, analytics serving | Aggregates with evolving schema | Deep relationships | Metrics | Search and log analytics | The default |

### Choosing a database: a decision flow

```mermaid
flowchart TB
    Q1{"Need multi-row transactions<br/>or ad hoc queries?"} -->|"yes"| Q2{"Fits one primary<br/>or a few shards?"}
    Q2 -->|"yes"| PG["Relational<br/>Postgres or MySQL"]
    Q2 -->|"no"| NS["Distributed SQL<br/>Spanner, CockroachDB, Vitess"]
    Q1 -->|"no"| Q3{"What is the<br/>dominant query?"}
    Q3 -->|"get by key"| KV["Key-value<br/>DynamoDB, Redis"]
    Q3 -->|"range within a key,<br/>heavy writes"| WC["Wide-column<br/>Cassandra, Bigtable"]
    Q3 -->|"whole aggregate,<br/>flexible fields"| DOC["Document<br/>MongoDB"]
    Q3 -->|"multi-hop<br/>relationships"| GR["Graph<br/>Neo4j, Neptune"]
    Q3 -->|"time-range<br/>aggregation"| TS["Time-series<br/>Prometheus, InfluxDB"]
    Q3 -->|"text relevance"| SE["Search engine<br/>Elasticsearch"]
    Q3 -->|"semantic similarity"| VEC["Vector index<br/>pgvector, Milvus"]
```

Treat the flowchart as a starting point. Two more filters usually decide it: **what your team can
operate**, and **whether the data is a system of record**. Search, vector and cache stores are
usually derived views fed from a system of record, rather than the system of record itself.

## Trade-offs

| Choice | Gain | Cost | Switch when |
|---|---|---|---|
| Relational → key-value/wide-column | Linear write scale, predictable latency | Ad hoc queries, joins, multi-row transactions | Write QPS or data size exceeds what you can shard by hand |
| Normalized → denormalized | Single-lookup reads | Write fan-out, staleness, storage | Read QPS dominates and the copied facts rarely change |
| Local → global secondary index | One-partition index reads | Async index lag, double write cost | Index queries are frequent and need low tail latency |
| Strong → eventual reads | Lower latency and cost; reads stay available during failures | Stale reads | Data tolerates staleness (feeds, counts, recommendations) |
| One store → polyglot | Best tool per workload | Consistency across stores, ops tax, skills | Specialized needs are proven and quantified |
| Self-managed → managed (DynamoDB, Bigtable) | Ops burden, elasticity | Cost at steady high load, lock-in, provider limits | Team is small or load is spiky |

## Numbers to remember

- DynamoDB: max item 400 KB; per-partition throughput roughly 3,000 RCU and 1,000 WCU; 1 RCU =
  one strongly consistent read/s of up to 4 KB (or two eventually consistent); transactions up to
  100 items; `Query` returns up to 1 MB per page.
- MongoDB: max document 16 MB.
- Cassandra: keep partitions well under ~100 MB; tombstones are kept for `gc_grace_seconds`,
  10 days by default; replication factor 3 is the norm.
- Elasticsearch: default refresh ~1 s, so a document becomes searchable after about a second.
- Prometheus: ~1–2 bytes per sample after compression; the cost driver is active series, not
  samples.
- Vectors: 768-dim float32 = 3 KB per vector; 1B vectors ≈ 3 TB raw, before index overhead or
  quantization.

## Failure modes and gotchas

- **Hot partitions.** A celebrity, a viral product or a timestamp-prefixed key sends most traffic
  to one partition. Throughput is capped per partition no matter how large the cluster is.
  Discord's Cassandra cluster suffered exactly this with busy channels
  ([Discord](https://discord.com/blog/how-discord-stores-trillions-of-messages)). See
  [Partitioning](partitioning.md) for salting and splitting.
- **Unbounded partitions or documents.** A chat channel partitioned by `channel_id` alone grows
  forever. Bucket by time (`channel_id + month`), and cap arrays inside documents.
- **Tombstone storms (Cassandra).** Deleting or TTLing many cells in a partition leaves
  tombstones. Reads must scan past them until compaction after `gc_grace_seconds`, causing
  latency spikes and read failures. Queue-like access patterns in Cassandra are an anti-pattern.
- **Scatter-gather by accident.** A query without the partition key (or a local secondary
  index) hits every node. It works in testing on 3 nodes and fails on 300.
- **Cardinality explosions in TSDBs.** One label with unbounded values (user ID, URL with IDs)
  multiplies series count. Enforce label allowlists at ingestion.
- **Using search as the source of truth.** Elasticsearch has historically lost acknowledged writes
  in some network-partition scenarios, its durability guarantees are weaker than a database's, and mappings cannot be changed in place. Rebuild indexes from the system of
  record.
- **Polyglot persistence pitfalls.** Writing to a database and then to a search index (or cache,
  or queue) from application code is a **dual write**. If the second write fails or happens in
  a different order than another request's writes, the stores diverge permanently. Use CDC or a
  transactional outbox, and make consumers idempotent. Each additional store also adds on-call
  load, backups, security reviews, version upgrades and skills to hire for. Many teams end up
  with six databases and no expert in any of them.
- **Schema-less does not mean schema-free.** The schema moves into application code, and old
  document shapes live forever. Version documents and migrate lazily on read, or in a backfill.

## In the real world

- **Amazon Dynamo** introduced the leaderless, consistent-hashing, sloppy-quorum design that
  inspired Cassandra and Riak:
  [Dynamo (SOSP 2007)](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf).
  DynamoDB, the managed service, is a different design with a leader per partition:
  [USENIX ATC '22](https://www.usenix.org/conference/atc22/presentation/elhemali). See
  [Dynamo](../papers/dynamo.md).
- **Discord** stores trillions of messages partitioned by channel plus time bucket. It moved
  from 177 Cassandra nodes to 72 ScyllaDB nodes and put Rust data services with request
  coalescing in front:
  [How Discord stores trillions of messages](https://discord.com/blog/how-discord-stores-trillions-of-messages).
  See [Discord](../real-world/discord.md).
- **Google Bigtable** introduced the sorted, sparse, multi-dimensional map with tablets and
  SSTables:
  [Bigtable (OSDI 2006)](https://research.google/pubs/bigtable-a-distributed-storage-system-for-structured-data/).
  See [Bigtable](../papers/bigtable.md).
- **Facebook Gorilla** introduced the time-series compression scheme most TSDBs now use:
  [Gorilla (VLDB 2015)](https://www.vldb.org/pvldb/vol8/p1816-teller.pdf).
- **Cassandra**'s original design paper: [Cassandra](../papers/cassandra.md).

!!! tip "Principal's lens"
    - **The access-pattern list is the schema.** In NoSQL designs, the reviewed artifact should be
      the table of access patterns with QPS and the key that serves each one. If a team cannot
      produce it, they are not ready to pick a NoSQL store.
    - **Ask what the second year looks like.** Key-value stores are great at the patterns you knew
      on day one. Product teams will invent new queries. Plan the path: GSIs, a CDC feed into a
      search or analytics store, or keeping a relational system of record with NoSQL as a
      serving layer.
    - **Count the stores.** Every database in the architecture needs an owner, backups, restore
      drills, capacity plans, upgrades and security patching. Prefer fewer, well-run stores; a
      specialized store must beat "Postgres plus an index" by a quantified margin.
    - **Derived stores should be rebuildable.** If the search index, cache or vector store can be
      rebuilt from the system of record plus a change log, losing it is an incident, not a
      disaster. Design and test that rebuild path.
    - **Managed vs self-run is a cost curve, not a principle.** DynamoDB on-demand pricing is cheap
      for spiky, small workloads and expensive at sustained high QPS. Model both at 1×, 10× and
      100× load before committing.

## Interview angle

Interviewers listen for whether your store choice follows from the requirements. Strong answers:

- State the **access patterns** before naming a database.
- Pick a store and give **one sentence of why** plus **one sentence of what you give up**.
- Write the **partition key and sort key** and explain why they spread load evenly and serve the
  main query in one partition.
- Name the **hot-key risk** and the mitigation.
- Say which data is the **system of record** and which stores are derived, and how derived
  stores stay in sync (CDC, outbox).

Sample questions:

1. Design the storage for a chat app's message history: 1B messages/day, reads by channel,
   newest first.
2. Model a Twitter-like follow graph and timeline in DynamoDB. What are the PK/SK and GSIs?
3. When would you choose MongoDB over Postgres? When would you regret it?
4. Your Cassandra reads time out on one table after a feature launch. What do you suspect?
5. How do you keep Elasticsearch in sync with your primary database?

Related case studies: [Chat System](../case-studies/chat-system.md),
[Key-Value Store](../case-studies/key-value-store.md),
[Metrics & Monitoring](../case-studies/metrics-monitoring.md),
[Proximity Service](../case-studies/proximity-service.md).

## Check yourself

??? question "Why is 'design the schema after you know the access patterns' the rule in DynamoDB but not in Postgres?"
    In Postgres, the planner, joins and secondary indexes let you answer new questions over a
    normalized schema, with performance tuned by adding indexes later. In DynamoDB, only key
    lookups, range queries on the sort key, and GSIs are efficient. Anything else is a full
    table scan. So the keys must be shaped for the queries up front.

??? question "In the single-table example, why does the pending-orders GSI use PENDING#0 to PENDING#9 instead of just PENDING?"
    All pending orders would share one GSI partition key, and therefore one partition, with a
    write ceiling of roughly 1,000 WCU/s and hot-partition throttling. Spreading across 10
    suffixes gives about 10× write headroom. The reader queries all 10 and merges the results,
    which is cheap because the pattern is low-QPS.

??? question "What is the difference between a local and a global secondary index in a partitioned store, and when is each better?"
    A local index lives with each data partition. Writes update it synchronously and cheaply,
    but queries by the indexed attribute must fan out to every partition. A global index is
    partitioned by the indexed value, so reads hit one partition, but writes go to another
    partition and are usually applied asynchronously. Local suits write-heavy data with rare
    index queries, or queries that also supply the partition key. Global suits frequent index
    lookups that need low tail latency.

??? question "Your team writes to Postgres and then to Elasticsearch in the same request handler. What can go wrong and what is the fix?"
    If the Elasticsearch write fails after the database commit, the index misses the change. Two
    concurrent requests can also reach the two stores in different orders, leaving the index
    stale permanently. Fix: write only to Postgres, and update Elasticsearch from CDC (logical
    decoding/Debezium) or a transactional outbox, with idempotent, version-checked upserts.

??? question "Why is a time-series database's cost driven by cardinality rather than by data points?"
    Compression makes points cheap (around 1–2 bytes each), but every unique series needs index
    entries, in-memory head structures and per-series metadata. A label with a million values
    creates a million series per metric, which blows up memory and query fan-out regardless of
    how few points each series has.

??? question "Is 'NoSQL' the same as 'eventually consistent'? Give counterexamples."
    No. DynamoDB offers strongly consistent reads per partition via a Paxos-elected leader.
    MongoDB with majority write concern and `linearizable` read concern gives linearizable
    single-document reads. HBase and
    Bigtable give strong per-row consistency. Cassandra's guarantees depend on the consistency
    level you choose per query.

## Further reading

- [Dynamo: Amazon's Highly Available Key-value Store (SOSP 2007)](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)
- [Amazon DynamoDB: A Scalable, Predictably Performant, and Fully Managed NoSQL Database Service (USENIX ATC '22)](https://www.usenix.org/conference/atc22/presentation/elhemali)
- [NoSQL design for DynamoDB (AWS docs)](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-general-nosql-design.html)
- [Bigtable: A Distributed Storage System for Structured Data (OSDI 2006)](https://research.google/pubs/bigtable-a-distributed-storage-system-for-structured-data/)
- [Gorilla: A Fast, Scalable, In-Memory Time Series Database (VLDB 2015)](https://www.vldb.org/pvldb/vol8/p1816-teller.pdf)
- [Efficient and robust approximate nearest neighbor search using HNSW graphs](https://arxiv.org/abs/1603.09320)
- [How Discord stores trillions of messages](https://discord.com/blog/how-discord-stores-trillions-of-messages)
- [Prometheus storage documentation](https://prometheus.io/docs/prometheus/latest/storage/)
