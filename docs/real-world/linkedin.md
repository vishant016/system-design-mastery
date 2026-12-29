# LinkedIn

!!! abstract "Why read this"
    LinkedIn is where Apache Kafka, Samza, Espresso and Venice came from, and its engineering blog explains
    one idea across more than a decade: **put every change into a durable, ordered log, and build everything
    else (replicas, search indexes, caches, recommendations) as consumers of that log.** Jay Kreps's 2013
    essay "The Log" states the philosophy. Later posts show what it cost to run at trillions of messages a
    day: controller bottlenecks, rebalancing tools, a read-time merge of batch and streaming results that had
    to be moved into the storage layer, and finally, in 2025, a new log system to replace Kafka inside
    LinkedIn. Read this page to learn to separate source-of-truth data from derived data, which is one of
    the most reusable skills in data-intensive system design.

## Context: the problem they faced

**Many systems, one dataset.** A professional network keeps one set of facts (profiles, connections,
messages, job views) and needs them in many places: the online database, the search index, the social
graph,
Hadoop for analytics, caches, and recommendation models such as People You May Know. Kreps called this
problem **data integration**: making all of an organization's data available in all of its services and
systems. His answer was to put that data into a central log that any system can subscribe to in real time
([Kreps, 2013](https://web.archive.org/web/2023/https://engineering.linkedin.com/distributed-systems/log-what-every-software-engineer-should-know-about-real-time-datas-unifying)).

**Relational databases did not fit the online tier.** LinkedIn's 2015 Espresso post lists the problems
with its Oracle-style setup: schema changes needed expensive `ALTER TABLE` work from DBAs, adding shards was
manual, data center failover needed DBA coordination and usually some downtime, and hardware and licenses
were expensive. Voldemort, its key-value store, had no change-capture stream
([Auradkar and Quiggle, 2015](https://engineering.linkedin.com/espresso/introducing-espresso-linkedins-hot-new-distributed-document-store)).

**Scale grew by orders of magnitude.** LinkedIn's own posts give a growth curve for Kafka alone:

| Year | Kafka at LinkedIn | Source |
|---|---|---|
| 2015 | 800+ billion messages/day, 1,100+ brokers in 60+ clusters, peak 13M+ messages/s | [Palino, 2015](https://engineering.linkedin.com/kafka/running-kafka-scale) |
| 2016 | 1.4+ trillion messages/day across 1,400+ brokers | [Koshy, 2016](https://www.linkedin.com/blog/engineering/open-source/kafka-ecosystem-at-linkedin) |
| 2019 | 7+ trillion messages/day, 100+ clusters, 4,000+ brokers, 100,000+ topics, 7M partitions | [Lee and Wu, 2019](https://www.linkedin.com/blog/engineering/open-source/apache-kafka-trillion-messages) |
| 2025 | 32+ trillion records/day, 17 PB/day, about 400K topics, 10K+ machines | [Karaman and Wu, 2025](https://www.linkedin.com/blog/engineering/infrastructure/introducing-northguard-and-xinfra) |

## Key ideas and architecture

### The log as the unifying abstraction

Kreps defines a log as an append-only sequence of records, totally ordered by time, where the position in
the log, not a wall clock, defines what happened first. Two ideas from the essay carry the rest of this page
([Kreps, 2013](https://web.archive.org/web/2023/https://engineering.linkedin.com/distributed-systems/log-what-every-software-engineer-should-know-about-real-time-datas-unifying)):

- **The state machine replication principle.** If two identical, deterministic processes start in the same
  state and receive the same inputs in the same order, they end in the same state. A log is a way to give
  every replica the same inputs in the same order. This is the same principle behind
  [consensus](../distributed/consensus.md) and database replication.
- **Tables and events are dual.** A table is the current state; a complete log of changes can rebuild the
  table, and every earlier version of it. So the log is the more fundamental record, and a table is a
  cached view of it.

For data integration this means: instead of a pipeline from each source to each destination (which grows
with sources times destinations), every source writes to the log once and every destination reads from it
independently, at its own pace. The essay expanded into the short O'Reilly book *I Heart Logs* (2014). For
the design of Kafka itself, see the [Kafka paper page](../papers/kafka.md) and
[Queues, Pub/Sub & Logs](../building-blocks/messaging.md).

### Kafka in production: tiers, mirroring and audit

Todd Palino's 2015 post describes how LinkedIn organized Kafka
([Palino, 2015](https://engineering.linkedin.com/kafka/running-kafka-scale)):

- **Clusters by data type.** Queuing (messages within one application, such as sending emails), metrics,
  logs, and tracking (user and application actions consumed by Samza and Hadoop) each had their own
  clusters. The post calls tracking the most visible category and the one tied to revenue.
- **Local and aggregate tiers.** Each data type had a *local* cluster in every data center holding messages
  produced there, and an *aggregate* cluster combining all local clusters. MirrorMaker copied local to
  aggregate. Copying only from local clusters avoids loops and copies each message once per data center.
  Applications that need only local data read the local cluster; applications such as search indexing that
  need everything read the aggregate.
- **Audit by counting.** Producers periodically send per-topic message counts to an audit topic; an auditor
  on each cluster counts what it consumed; consumers such as the Hadoop grids report their counts too.
  Comparing counts across tiers detects loss or duplication and shows which tier is at fault.

```mermaid
flowchart LR
    subgraph DC1["Data center 1"]
        P1["Producers"] --> L1["Local cluster"]
    end
    subgraph DC2["Data center 2"]
        P2["Producers"] --> L2["Local cluster"]
    end
    L1 -->|"MirrorMaker"| AGG["Aggregate cluster"]
    L2 -->|"MirrorMaker"| AGG
    L1 --> LC["Local consumers"]
    AGG --> HD["Hadoop"]
    AGG --> SZ["Samza jobs"]
    P1 -.->|"per-topic counts"| AU["Audit topic and auditors"]
    AGG -.->|"consumed counts"| AU
```

*Simplified, based on public posts ("Running Kafka At Scale", 2015). One aggregate cluster shown; LinkedIn
ran local and aggregate tiers per data type.*

By 2016 the ecosystem around the brokers had grown: an Avro **schema registry** (producers register a
schema and embed its ID in each message), a **REST proxy** for non-Java clients, **Burrow** for consumer lag
monitoring, **Gobblin** to load Kafka into Hadoop, and a continuous validation framework testing end-to-end
latency and data loss. Kafka also took over **Espresso's replication**, replacing MySQL replication
([Koshy, 2016](https://www.linkedin.com/blog/engineering/open-source/kafka-ecosystem-at-linkedin)).

### Espresso: the source of truth, with a change stream built in

Espresso is LinkedIn's document store for primary data. In 2015 it powered about 30 applications, including
Member Profile and InMail, served millions of records per second at peak, and held hundreds of terabytes
(not counting replicas) across more than a dozen clusters
([Auradkar and Quiggle, 2015](https://engineering.linkedin.com/espresso/introducing-espresso-linkedins-hot-new-distributed-document-store)).
The design choices map directly onto general building blocks:

- **Hierarchical keys that encode the access pattern.** Data is organized as database, table, collection,
  document. The leading key part is the partition key; the rest are sub-keys. In the post's example, a
  mailbox ID is the partition key and the message ID the sub-key, so "all messages in a mailbox" is a
  collection inside one partition. See [Partitioning](../building-blocks/partitioning.md).
- **Transactions only inside a partition.** Multi-document writes are atomic only when the documents share
  a partition key and arrive in one request. Cross-partition transactions are not supported. That is the
  honest price of hash partitioning (see [Distributed Transactions](../distributed/distributed-transactions.md)).
- **Synchronous secondary indexes** on the storage node, so a query after a write sees the write.
- **A stateless router** hashes the partition key, routes to the right storage node, and caches its routing
  table from ZooKeeper.
- **Storage nodes on MySQL/InnoDB**, one leader per partition and configurable followers. **Apache Helix**
  computes the desired placement, compares it with the actual state, and issues transitions, including
  promoting a follower when a leader fails.
- **Databus** streams committed transactions in commit order from MySQL binary logs to downstream consumers
  (search indexes, caches) and to cross-data-center replicators.
- **A per-partition sequence number (SCN)**: the high 32 bits are a generation, incremented on each
  leadership change; the low 32 bits count commits. This is the same idea as a Raft term plus log index.

```mermaid
flowchart LR
    APP["Application"] -->|"HTTP, key in URL"| RT["Router<br/>stateless, hashes partition key"]
    RT --> SN1["Storage node<br/>MySQL InnoDB, leader for P1"]
    RT --> SN2["Storage node<br/>follower for P1"]
    HX["Helix and ZooKeeper<br/>placement, failover"] -.-> SN1
    HX -.-> SN2
    SN1 -->|"commit log, in order"| DB["Change stream<br/>Databus"]
    DB --> SI["Search indexes"]
    DB --> CA["Caches"]
    DB --> XR["Cross-DC replicator"]
    DB --> HDFS["Snapshots to HDFS"]
```

*Simplified, based on public posts ("Introducing Espresso", 2015).*

The point to notice is that the database publishes its own ordered change stream. Downstream systems never
dual-write; they subscribe. That is "The Log" applied to an OLTP store, and it is the same change data
capture pattern described in [Event-Driven, CQRS & Event Sourcing](../patterns/event-driven.md).

### Samza: stream processing with local state backed by a log

Samza was developed at LinkedIn in 2013 and became a top-level Apache project in 2014. By late 2018 LinkedIn
ran over 3,000 Samza applications in production
([Venkatraman, 2018](https://www.linkedin.com/blog/engineering/open-source/samza-1-0-stream-processing-at-massive-scale)).
Its key design choice is **local state with a changelog**: each task keeps its state in local storage on the
same machine, and every write to that state is also written to a Kafka changelog topic. If the machine
dies, a new task replays the changelog to rebuild the state. Later additions, host affinity and incremental
checkpoints, reduced how much replay a restart needs. The post reports a peak of 1.2 million messages per
second on a single machine. The design is described in detail in the VLDB 2017 paper
([Noghabi et al., 2017](https://www.vldb.org/pvldb/vol10/p1634-noghabi.pdf)).

The trade-off: local state makes joins and aggregations fast (no network call per event) but makes recovery
proportional to state size, which is why host affinity (restart on the machine that still has the data on
disk) matters. See [Data Pipelines](../patterns/data-pipelines.md).

### Venice: a store built only for derived data

Recommendation features, model outputs and other **derived data** are recomputed from primary data, written
in bulk, and read at very high rates. They do not need, and should not pay for, strongly consistent online
writes. Venice is LinkedIn's store for exactly this. It entered production at the end of 2016, replaced
Voldemort Read-Only (about 500 use cases were migrated by 2018), and by 2022 held more than 1,800 datasets
used by over 300 applications, including People You May Know
([GV, 2022](https://www.linkedin.com/blog/engineering/open-source/open-sourcing-venice-linkedin-s-derived-data-platform)).
The 2022 post is explicit that Venice is eventually consistent, writes are asynchronous only, and it is not a
primary database.

**How writes work** ([Wise, 2017](https://www.linkedin.com/blog/engineering/open-source/venice-hybrid-doing-lambda-better);
[GV, 2022](https://www.linkedin.com/blog/engineering/open-source/open-sourcing-venice-linkedin-s-derived-data-platform)):

1. A Hadoop **push job** writes a complete new *version* of a dataset. In the 2017 design each push gets its
   own Kafka "version topic", which storage nodes consume.
2. The previous version keeps serving reads while the new one loads. Each data center switches reads to the
   new version only when loading is complete. The old version is kept for rollback.
3. Stream processors (Samza) write recent updates to a **real-time buffer topic**. For a "hybrid" store,
   Venice replays the buffer on top of each new batch version, starting from a configurable rewind time (six
   hours in the 2017 example), before the swap.
4. Conflicts resolve by **last writer wins**: a streaming update for a key overrides the batch value.

```mermaid
sequenceDiagram
    participant H as Hadoop push job
    participant VT as Version topic v8
    participant RT as Real-time buffer topic
    participant SN as Venice storage nodes
    participant R as Readers
    Note over SN,R: Version 7 serves all reads
    H->>VT: full snapshot, then end-of-push marker
    VT->>SN: load version 8 in background
    RT->>SN: replay recent stream writes from rewind time
    Note over SN: caught up on batch data and buffer
    SN->>R: swap reads to version 8, keep v7 for rollback
```

*Simplified, based on public posts ("Venice Hybrid: Doing Lambda Better", 2017; "Open Sourcing Venice",
2022).*

The 2022 post gives the scale: on average 14 GB/s and 39 million rows/s ingested, peaks of 50 GB/s and 113
million rows/s, about 1.2 PB per day; reads peak at 6.25 million single-key queries per second and 45 million
key lookups per second for batch gets. It also describes **Da Vinci**, a client library that keeps a local,
eagerly updated copy of some or all partitions inside the application, which the authors compare to a cache
with a 100% hit rate ([GV, 2022](https://www.linkedin.com/blog/engineering/open-source/open-sourcing-venice-linkedin-s-derived-data-platform)).

## What was clever

- **One abstraction, many systems.** Replication, change data capture, stream processing state and derived
  data ingestion all use the same primitive: an ordered, replayable log. Teams learn one model.
- **Separating primary from derived data.** Espresso pays for consistency and transactions; Venice gives
  them up for bulk throughput and read speed. Each store does one job well.
- **Whole-dataset version swaps.** Loading a new version beside the old one and switching atomically makes
  a bad push a rollback, not a data repair.
- **Moving reconciliation to write time.** Merging batch and streaming results once, inside the store,
  removed per-request work and a second database from every reader.
- **Audit by counting.** Comparing message counts across tiers is cheap, works at any scale, and pinpoints
  which hop lost data.

## What they got wrong or what changed later

- **The Lambda architecture at read time.** Before Venice hybrid stores, the PYMK service queried a batch
  store and a separate speed-layer store, then reconciled the results per request. It waited for the slower
  of the two, was down when either was down, and carried two client libraries
  ([Wise, 2017](https://www.linkedin.com/blog/engineering/open-source/venice-hybrid-doing-lambda-better)).
- **Kafka's controller did not scale with cluster size.** In 2019 LinkedIn reported that clusters with more
  than 140 brokers and one million replicas caused slow controllers and memory-pressure failures that could
  cascade. Slow broker startup and shutdown slowed deployments, and new topics kept placing replicas on bad
  brokers. LinkedIn maintained its own Kafka release branches with patches, a broker "maintenance mode",
  and upstream proposals ([Lee and Wu, 2019](https://www.linkedin.com/blog/engineering/open-source/apache-kafka-trillion-messages)).
- **Replication moved onto the log.** Espresso's 2015 design used Databus on MySQL binlogs; by 2016 Kafka-based
  replication had replaced MySQL replication for Espresso
  ([Koshy, 2016](https://www.linkedin.com/blog/engineering/open-source/kafka-ecosystem-at-linkedin)).
- **Venice internals were rebuilt.** The storage engine moved from BDB-JE to RocksDB without user changes,
  and the hybrid-store bookkeeping from 2017 was redesigned
  ([GV, 2022](https://www.linkedin.com/blog/engineering/open-source/open-sourcing-venice-linkedin-s-derived-data-platform)).
- **LinkedIn began replacing Kafka itself.** In 2025 LinkedIn introduced **Northguard**, a log storage system,
  and **Xinfra**, a virtual pub/sub layer. The post lists Kafka's limits at its scale: metadata and a single
  controller stressed by millions of partition replicas, rebalancing that needed an external service and
  data movement when adding brokers, partitions as heavyweight replication units, and the operating burden
  of more than 100 clusters. Northguard replicates smaller *segments* (sealed at 1 GB or after an hour),
  stripes them across brokers so a new broker takes new segments without moving old data, and shards
  metadata across Raft-backed groups placed by consistent hashing instead of one controller. Xinfra lets a
  topic span a Kafka and a Northguard cluster during migration, using dual writes, moving producers first
  and consumers second. Over 90% of applications already used Xinfra clients
  ([Karaman and Wu, 2025](https://www.linkedin.com/blog/engineering/infrastructure/introducing-northguard-and-xinfra)).

## Lessons you can reuse

1. **Make the ordered change log the integration point.** When more than two systems need the same data,
   have the source publish changes once and let each consumer subscribe, instead of building pipelines
   between pairs.
2. **Classify every dataset as primary or derived.** Store primary data where you get transactions and
   read-after-write; serve derived data from a store optimized for bulk loads and reads, and make it
   rebuildable from the log.
3. **Encode the access pattern in the key, and limit transactions to one partition.** If a business
   operation needs a cross-partition transaction, reconsider the partition key before adding distributed
   transactions.
4. **Publish bulk data as immutable versions and swap atomically.** Keep the previous version for rollback.
5. **Merge batch and streaming outputs once, at write time.** Read-time merges multiply latency and failure
   modes on every request.
6. **Verify pipelines by counting.** Emit per-topic counts at each hop and compare them; alert on gaps.
7. **Choose a replication unit small enough to move.** Large partitions make rebalancing and recovery slow;
   segment-level replication and striping let capacity changes avoid bulk data movement.
8. **Put an indirection layer in front of infrastructure you may replace.** Xinfra's virtual topics made a
   migration from Kafka possible without every application changing at once.

## Where it shows up in interviews

- **"Design a news feed, notifications, or activity tracking"**: event ingestion through a partitioned log,
  fan-out by consumers, and derived views. See [News Feed](../case-studies/news-feed.md) and
  [Notification System](../case-studies/notification-system.md).
- **"Design a distributed message queue / Kafka"**: partitions, offsets, retention, replication, and the
  scaling limits of a single controller. See [Distributed Message Queue](../case-studies/distributed-message-queue.md).
- **"How do you keep search, cache and the database consistent?"**: change data capture from the primary
  store instead of dual writes. Strong answers name the ordering guarantee and how consumers resume.
- **"Design a recommendation system"**: offline training, batch pushes of features or results, a nearline
  stream for freshness, and a read-optimized serving store. See
  [Recommendation System](../case-studies/recommendation-system.md).
- **Lambda vs Kappa** questions: what it costs to maintain two code paths and to reconcile at read time.

## Check yourself

??? question "Why does a central log reduce integration work compared with point-to-point pipelines?"
    With point-to-point pipelines, each source needs a pipeline to each destination, so work grows with
    sources times destinations. With a central log, each source writes once and each destination reads once,
    so work grows with sources plus destinations. Consumers also read at their own pace and can replay from
    an earlier position, which a direct push pipeline cannot offer.

??? question "Espresso supports multi-document transactions only within one partition key. What design does that force on you?"
    You must choose the partition key so that data changed together lives together, for example all messages
    in one mailbox. Operations that must touch several partitions atomically need another approach, such as
    an idempotent multi-step workflow driven by events, or a different key design. The upside is that each
    transaction stays local to one leader, with no two-phase commit.

??? question "Why did LinkedIn move batch/stream reconciliation for PYMK into Venice?"
    Read-time reconciliation meant each request queried two stores, waited for the slower one, failed if
    either was down, and needed merge logic in the application. Venice hybrid stores replay the streaming
    buffer onto each new batch version and resolve with last writer wins at write time, so readers query one
    store.

??? question "What does Samza's changelog buy you, and what does it cost?"
    It makes local state durable: every state write goes to a Kafka changelog, so a failed task can rebuild
    state on a new machine by replaying it. The cost is extra write traffic and recovery time proportional to
    state size, which LinkedIn reduced with host affinity and incremental checkpoints.

??? question "Northguard replicates segments rather than whole partitions. Why does that help operations?"
    A partition grows without bound, so moving or re-replicating it is slow and adding a broker requires
    moving existing data to balance load. Segments are bounded and sealed; new segments can be placed on new
    brokers, so load spreads without bulk data movement and recovery work is split into small pieces.

## Sources

- Kreps (2013). [The Log: What every software engineer should know about real-time data's unifying abstraction](https://web.archive.org/web/2023/https://engineering.linkedin.com/distributed-systems/log-what-every-software-engineer-should-know-about-real-time-datas-unifying). LinkedIn Engineering. Expanded into the book [I Heart Logs](https://www.oreilly.com/library/view/i-heart-logs/9781491909379/) (O'Reilly, 2014).
- Palino (2015). [Running Kafka At Scale](https://engineering.linkedin.com/kafka/running-kafka-scale).
- Auradkar and Quiggle (2015). [Introducing Espresso - LinkedIn's hot new distributed document store](https://engineering.linkedin.com/espresso/introducing-espresso-linkedins-hot-new-distributed-document-store).
- Koshy (2016). [Kafka Ecosystem at LinkedIn](https://www.linkedin.com/blog/engineering/open-source/kafka-ecosystem-at-linkedin).
- Wise (2017). [Venice Hybrid: Doing Lambda Better](https://www.linkedin.com/blog/engineering/open-source/venice-hybrid-doing-lambda-better).
- Noghabi et al. (2017). [Samza: Stateful Scalable Stream Processing at LinkedIn](https://www.vldb.org/pvldb/vol10/p1634-noghabi.pdf). PVLDB 10(12).
- Venkatraman (2018). [Samza 1.0: Stream Processing at Massive Scale](https://www.linkedin.com/blog/engineering/open-source/samza-1-0-stream-processing-at-massive-scale).
- Lee and Wu (2019). [How LinkedIn customizes Apache Kafka for 7 trillion messages per day](https://www.linkedin.com/blog/engineering/open-source/apache-kafka-trillion-messages).
- GV (2022). [Open Sourcing Venice – LinkedIn's Derived Data Platform](https://www.linkedin.com/blog/engineering/open-source/open-sourcing-venice-linkedin-s-derived-data-platform).
- Karaman and Wu (2025). [Introducing Northguard and Xinfra: scalable log storage at LinkedIn](https://www.linkedin.com/blog/engineering/infrastructure/introducing-northguard-and-xinfra).
