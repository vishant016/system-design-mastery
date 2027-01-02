# Uber

!!! abstract "Why read this"
    Uber is the best-documented example of an architecture shaped by hypergrowth. Its public posts trace a
    full arc: a few services that hit their limits, a sprawl of thousands of microservices, and then a
    deliberate reorganization into **domains with gateways** (DOMA). Along the way Uber built its own
    datastore on top of MySQL (Schemaless, later Docstore), a hexagonal geospatial index (H3), a gossip-based
    sharding library for its real-time matching services (Ringpop), and a durable workflow engine (Cadence,
    whose creators went on to found Temporal). Then, in 2021, it replaced the eventually consistent core of
    its fulfillment platform with a strongly consistent one on Google Cloud Spanner. Read this page to see
    each of those decisions in context, including the ones Uber later reversed.

## Context: the problem they faced

Uber's core product is a real-time, two-sided marketplace: riders (or eaters, or shippers) on one side,
drivers and couriers on the other, matched within seconds, in thousands of cities. That creates a few
hard constraints:

- **Trips are money.** A trip record drives billing, payouts and receipts, so losing a write is not
  acceptable. In early 2014 the Postgres storage for trips was running out of room, and Uber projected that
  infrastructure would fail by the end of 2014 ([Thomsen, 2016a](https://www.uber.com/blog/schemaless-part-one-mysql-datastore/)).
- **Location is the primary key of the marketplace.** Supply and demand, pricing and matching are all
  computed per area, continuously.
- **Hypergrowth outran organization.** By 2020 Uber had about 2,200 critical microservices. Engineers
  sometimes had to work through around 50 services across 12 teams to find the root cause of one problem
  ([Gluck, 2020](https://www.uber.com/blog/microservice-architecture/)).
- **Scale.** By 2021 the fulfillment platform operated in more than 10,000 cities, with more than 1 million
  concurrent users and billions of database transactions per day
  ([Neerabail, Massoudi and Srivastava, 2021](https://www.uber.com/blog/fulfillment-platform-rearchitecture/)).

## Key ideas and architecture

### From microservices to DOMA

Uber's microservices gave teams independence, but at about 2,200 services the costs became visible: deep
call chains where latency in one dependency cascaded upstream, features that needed coordinated changes in
several teams' services (one flow had ten touch points), and "networked monoliths" whose services had to be
deployed together ([Gluck, 2020](https://www.uber.com/blog/microservice-architecture/)).

**Domain-Oriented Microservice Architecture (DOMA)** did not merge services back together. It added
structure on top of them:

- **Domains**: a collection of related microservices for one logical area of functionality. A domain can be
  a single service.
- **Layers**: rules about which domains may depend on which. Lower layers are more general and have a
  larger blast radius.
- **Gateways**: one entry point per domain. Callers depend on the gateway's interface, not on the services
  behind it, so the domain can be rewritten without migrating its callers.
- **Extensions**: ways to customize a domain without changing its core, either logic extensions
  (plugin interfaces) or data extensions (opaque payloads such as Protobuf `Any`).

```mermaid
flowchart TB
    Edge["Edge layer<br/>exposes Uber to the outside"]
    Pres["Presentation layer<br/>consumer-facing features"]
    Prod["Product layer<br/>a specific line of business"]
    Biz["Business layer<br/>logic shared across products"]
    Infra["Infrastructure layer<br/>storage, networking, general tooling"]
    Edge --> Pres
    Pres --> Prod
    Prod --> Biz
    Biz --> Infra
    subgraph DOM["Inside one domain"]
        GW["Domain gateway<br/>single entry point"]
        S1["Service A"]
        S2["Service B"]
        EXT["Extension points<br/>logic and data"]
        GW --> S1
        GW --> S2
        S1 --> EXT
    end
    Prod -->|"calls only the gateway"| GW
```

*Simplified, based on Uber's DOMA post (2020). Arrows mean "may depend on".*

Uber reported that about 2,200 microservices were classified into 70 domains, with roughly half
implemented. Uber Maps became three domains of 80 microservices behind three gateways. Onboarding time for a
new product integration fell by 25–50%, one platform consumer cut new-feature integration from three days to
three hours, and two of the previous year's largest platform rewrites happened behind gateways, sparing
hundreds of callers a migration. Uber also measured a microservice "half-life" of 1.5 years: about half its
services churn every 1.5 years, which is exactly why stable interfaces matter more than stable
implementations ([Gluck, 2020](https://www.uber.com/blog/microservice-architecture/)). For the general
pattern, see [Monoliths, Microservices & DDD](../patterns/microservices.md).

### Schemaless: an append-only store on sharded MySQL

When trip storage hit its limits in 2014, Uber evaluated Cassandra, Riak and MongoDB and decided none fit its
requirements on its timeline. It built **Schemaless**, in production since October 2014
([Thomsen, 2016a](https://www.uber.com/blog/schemaless-part-one-mysql-datastore/);
[Thomsen, 2016b](https://www.uber.com/blog/schemaless-part-two-architecture/)).

**Data model.** Schemaless is an append-only, sparse, three-dimensional hash map, inspired by Bigtable. The
unit of storage is an **immutable cell** holding a JSON blob, addressed by `(row_key UUID, column_name,
ref_key integer)`. You never update a cell; you write a new one with a higher `ref_key`, and the highest is
current. The application, not the database, owns the schema.

**Architecture.**

- **Worker nodes** take HTTP requests, route them to storage, aggregate results and run background jobs.
  Writes are idempotent, so clients can retry on another worker.
- **Storage** is split into a fixed number of shards, typically **4,096**, chosen by row key. Each shard is a
  separate MySQL database; shards map to storage clusters of **one master and two minions**, with minions in
  other data centers.
- **Reads** default to the master (read-your-writes) and can fail over to a possibly stale minion.
- **Writes** go to the cell's master, which replicates asynchronously. If the master is down, the write is
  parked on a random other master, similar to hinted handoff in Dynamo.
- **Buffered writes** cover the async replication gap: the worker writes first to a secondary cluster's
  buffer table, then to the primary, and only acknowledges when both succeed. A background job deletes the
  buffered copy once the cell reaches the primary's replicas.

```mermaid
flowchart LR
    C["Client library"] -->|"write cell"| W["Worker node<br/>stateless, idempotent"]
    W -->|"1. buffer copy"| SEC["Secondary master<br/>buffer table"]
    W -->|"2. write"| PRI["Primary master<br/>for the shard"]
    PRI -->|"async replication"| R1["Minion DC 2"]
    PRI -->|"async replication"| R2["Minion DC 3"]
    PRI -->|"ordered cell changes"| TRG["Triggers<br/>e.g. bill the trip"]
    R1 -.->|"seen on minion, delete buffer copy"| SEC
```

*Simplified, based on "The Architecture of Schemaless" (2016).*

Because every write to a shard goes through a single master, writes per shard are totally ordered, which is
what makes **triggers** possible: an append-only log of cell writes is a change feed, so downstream systems
(for example, billing when a trip's base column is written) can subscribe to it. **Secondary indexes** are
sharded by a chosen immutable field so a query touches one shard; they are updated outside the cell's
transaction, so they are eventually consistent, with lag usually well under 20 ms
([Thomsen, 2016a](https://www.uber.com/blog/schemaless-part-one-mysql-datastore/)).

**What changed later: Docstore.** By 2021 Uber described evolving Schemaless into **Docstore**, a
general-purpose transactional database. Schemaless's append-only API was reliable but hard to use for general
workloads, and Uber's teams found Cassandra's eventual consistency added design complexity. Docstore keeps
MySQL as the storage engine but replicates each partition (3–5 nodes across zones) with **Raft**, gives
strict serializability per partition, enforces schemas on write, and adds materialized views and change data
capture. It explicitly chooses consistency over availability during network partitions
([Chaudhary, Tariq and Chatterjee, 2021](https://www.uber.com/blog/schemaless-sql-database/)).

### H3: hexagons for a marketplace

Uber measures supply, demand and prices by area. **H3**, open-sourced in 2018, divides the earth into
hexagonal cells ([Brodsky, 2018](https://www.uber.com/blog/h3/)):

- **Why hexagons.** A hexagon has one distance from its center to every neighbor's center. Squares have two
  (edge and corner neighbors) and triangles three. One kind of neighbor means one set of coefficients for
  smoothing and analysis, and less quantization error as people move.
- **Hierarchy.** 16 resolutions (0–15). Each finer cell has about one seventh the area of its parent.
  Children are only approximately contained in parents, which is the price of using hexagons.
- **Projection.** Cells are laid out on the faces of an icosahedron, with 122 base cells. Hexagons alone
  cannot tile a sphere, so there are exactly 12 pentagons, placed at the icosahedron's vertices.
- **Operations.** Cell IDs are 64-bit integers. `kRing` returns all cells within k steps, a cheap
  approximation of "everything within radius r", and sets of cells can be compacted into coarser parents.

Surge pricing is computed per hexagon, and the post cites matching use cases such as finding nearby ride
requests for uberPOOL. Compare H3 with geohash and quadtrees in [Proximity Service](../case-studies/proximity-service.md).

### Real-time matching: Ringpop, and what replaced it

Uber's **geospatial service**, the first layer of its matching system, tracks online drivers to find
candidates for a ride request. The earlier version held all active vehicles in memory and scanned them on
every request, which stopped scaling. Uber built **Ringpop** (Node.js), a library that turns many instances
into a cooperating, sharded cluster ([Lozinski, 2016](https://www.uber.com/blog/ringpop-open-source-nodejs-library/)):

- **Membership** through a variant of the SWIM gossip protocol, with failure detection.
- **Consistent hashing** (FarmHash, a uniform number of replica points per node) to assign keys to nodes.
- **Handle-or-forward**: any node can receive a request and transparently forwards it to the owner.

In 2021 Uber described its 2014-era fulfillment design: two services, one for trips (demand) and one for
driver sessions (supply), using Ringpop for sharding and application-level locking, with a serial queue per
instance, storage on Cassandra and Redis behind an in-memory cache, and saga-style coordination for writes
that spanned entities. Cities were grouped into failure-isolated "pods"
([Neerabail et al., 2021](https://www.uber.com/blog/fulfillment-platform-rearchitecture/)).

That design's problems are a list every interviewer would recognize: consistency was best-effort, and
Cassandra's last-write-wins behavior could overwrite data during split-brain events; multi-entity
operations could be left half-done and needed ad hoc reconciliation; Ringpop's peer-to-peer design put a
ceiling on pod size; multiple cache tiers made coherence hard; and over 400 engineers had modified the core
with no clear extension model ([Neerabail et al., 2021](https://www.uber.com/blog/fulfillment-platform-rearchitecture/)).

```mermaid
flowchart LR
    subgraph OLD["2014 design"]
        D1["rt-demand<br/>trips"]
        S1["rt-supply<br/>driver sessions"]
        RP["Ringpop ring<br/>sharding and locks"]
        CA["Cassandra + Redis<br/>last write wins"]
        D1 --- RP
        S1 --- RP
        D1 --> CA
        S1 --> CA
    end
    subgraph NEW["2021 design"]
        BTC["Business transaction coordinator<br/>statecharts per entity"]
        SP["Cloud Spanner<br/>multi-region, transactional"]
        LATE["LATE table<br/>post-commit tasks"]
        WK["Workers<br/>at-least-once"]
        BTC -->|"one read-write transaction"| SP
        BTC -->|"same transaction"| LATE
        WK -->|"poll and run"| LATE
    end
```

*Simplified, based on Uber's fulfillment re-architecture post (2021).*

The new platform models each entity (trip, order, job) as a **statechart** (a hierarchical state machine),
and a coordinator executes the triggered changes across entities inside a **single Spanner read-write
transaction**. Because Spanner did not offer change data capture at the time (change streams arrived in 2022), Uber built **LATE** (Latent Asynchronous
Task Execution): post-commit work is written to a table in the same transaction and executed by workers
with at-least-once semantics, the transactional outbox pattern. The rewrite took about two years, more than
100 engineers across 30+ teams, and was validated with shadow comparisons and dedicated test cities
([Neerabail et al., 2021](https://www.uber.com/blog/fulfillment-platform-rearchitecture/)). See
[Distributed Transactions](../distributed/distributed-transactions.md) and [Spanner](../papers/spanner.md).

### Cadence: workflows as durable code

Many Uber processes are long-running and multi-step: sign-ups, order fulfillment, payouts, ML pipelines.
Writing those as chains of queues, cron jobs and retry tables spreads one business process across many
places. **Cadence**, built at Uber starting in 2015 and open-sourced in 2017, lets engineers write the
whole process as ordinary code ([Uber, 2019](https://www.uber.com/blog/open-source-orchestration-tool-cadence-overview/);
[Demirkaya, 2023](https://www.uber.com/blog/announcing-cadence/)).

- Developers write **activities** (side-effecting steps) and compose them into **workflows**.
- The Cadence service, with frontend, history and matching services on top of Cassandra, persists each
  workflow's progress, owns timers and task queues, and dispatches tasks to workers.
- A worker can be killed and restarted; the workflow continues where it left off.

```go
// Illustrative pseudocode, not the exact Cadence API.
func OrderWorkflow(ctx Context, order Order) error {
    if err := ExecuteActivity(ctx, ChargeCard, order); err != nil {
        return err                       // retries and timeouts are policy, not hand-written loops
    }
    ExecuteActivity(ctx, NotifyRestaurant, order)
    Sleep(ctx, 30*time.Minute)           // durable timer: survives worker restarts
    return ExecuteActivity(ctx, SendReceipt, order)
}
```

In 2023 Uber reported Cadence running more than 12 billion executions and 270 billion actions per month,
across more than 1,000 services ([Demirkaya, 2023](https://www.uber.com/blog/announcing-cadence/)). Cadence's
co-creators, Maxim Fateev and Samar Abbas, previously built Amazon's Simple Workflow Service and went on to
found Temporal, which describes Cadence as its predecessor ([Temporal](https://temporal.io/about)). Uber
kept developing Cadence as its own open source project and released version 1.0 in 2023; it became a
CNCF sandbox project in 2025 ([Uber, 2025](https://www.uber.com/blog/cadence-workflow-joins-the-cloud-native-computing-foundation/)). See
[Distributed Job Scheduler](../case-studies/job-scheduler.md).

## What was clever

- **Immutable cells turned a database into an event log.** Because Schemaless never updates in place, every
  write is a change event, which gave Uber triggers and auditability almost for free.
- **Buffered writes** are a small, cheap patch over MySQL's async replication: a second durable copy on
  another master closes the "acknowledged but lost on failover" window without synchronous replication.
- **Gateways as migration shields.** DOMA's main payoff was not tidiness; it was that rewrites could happen
  behind a stable interface without coordinating hundreds of callers.
- **Picking geometry for the analysis, not the storage.** Hexagons make neighbor operations uniform, which
  matters more for pricing and forecasting than the perfect parent-child containment that squares give.
- **The outbox pattern on Spanner.** LATE gets atomic "state change plus side effect intent" without a
  distributed transaction to a queue.

## What they got wrong or what changed later

- **Thousands of fine-grained services without structure** produced networked monoliths and debugging
  nightmares, which is why DOMA exists ([Gluck, 2020](https://www.uber.com/blog/microservice-architecture/)).
- **Eventually consistent core state** caused overwrites and half-finished multi-entity operations. Uber
  moved fulfillment to a strongly consistent, transactional store and wrote off the consistency-for-latency
  trade it made in 2014 ([Neerabail et al., 2021](https://www.uber.com/blog/fulfillment-platform-rearchitecture/)).
- **Peer-to-peer sharding has a ceiling.** Ringpop let stateful services scale out quickly, but its gossip
  ring limited pod size, and the 2021 platform moved state into the database instead of the app tier. Cadence kept
  Ringpop longer and hit another limit: hashing balances the number of shards, not their load. In 2026 Uber
  described **Shard Manager**, an open-source service that assigns shards explicitly from reported load,
  stores assignments in etcd and stays off the request path; the hottest Cadence matching host dropped 38%
  in CPU ([Taankvist et al., 2026](https://www.uber.com/blog/introducing-shard-manager/)).
- **Schemaless was too narrow** as a general-purpose database. Docstore added schemas, transactions and Raft
  replication on top of the same MySQL foundation ([Chaudhary et al., 2021](https://www.uber.com/blog/schemaless-sql-database/)).
- **Every team built its own cache in front of Docstore** until Uber put one inside it. **CacheFront**, a
  Redis cache in Docstore's query layer, served over 150 million rows per second at peak in 2025. The first
  version relied on TTLs and change data capture, so reads could be stale for a moment after a write. Now
  the write path itself invalidates the affected rows, and a checker compares cached values with the
  binlog to measure staleness
  ([Pozniansky and Narayanareddy, 2025](https://www.uber.com/blog/how-uber-serves-over-150-million-reads/)).
- **Languages and frameworks aged.** The 2021 post notes that Node.js and the HTTP/JSON framework of the
  original fulfillment services were no longer recommended at Uber by 2018.

## Lessons you can reuse

1. **Put a gateway in front of every domain before you need to rewrite it.** The interface is the asset;
   implementations will churn (Uber measured half of services churning every 1.5 years).
2. **Make writes idempotent and storage append-only where you can.** Safe retries plus a natural change feed
   simplify failover, auditing and downstream processing.
3. **Close async-replication loss windows deliberately.** Either accept the RPO in writing, or add a cheap
   second durable copy (buffered writes) or synchronous quorum replication.
4. **Choose consistency for the system of record of money and state machines.** If multi-entity updates
   must be atomic, a transactional store is cheaper than years of reconciliation jobs.
5. **Use the transactional outbox for side effects.** Write "what to do next" in the same transaction as the
   state change, then execute it at-least-once with idempotent handlers.
6. **Index space with a grid that fits your analysis.** Hexagons for neighbor-heavy analytics and pricing;
   geohash or S2 when prefix queries or exact hierarchy matter more.
7. **Model long-running business processes as durable workflows**, not as chains of queues, crons and retry
   tables scattered across services.

## Where it shows up in interviews

- **"Design Uber / a ride-hailing service"**: location ingestion, spatial indexing (H3 versus geohash),
  sharding live driver state by area, matching, and trip state as a state machine with strong consistency.
  See [Ride Hailing](../case-studies/ride-hailing.md).
- **"Design a proximity service / nearby search"**: hexagonal versus square grids and kRing-style neighbor
  expansion. See [Proximity Service](../case-studies/proximity-service.md).
- **Microservices questions**: "you have 2,000 services and every feature touches ten of them; what do you
  do?" DOMA's domains, layers and gateways are a strong answer.
- **Data store design**: Schemaless is a compact example of building a sharded store on MySQL with fixed
  shard counts, leader-per-shard ordering and idempotent writes. See
  [Partitioning & Consistent Hashing](../building-blocks/partitioning.md) and
  [Replication](../building-blocks/replication.md).
- **Workflow orchestration**: payments, onboarding or delivery flows that need retries, timers and
  compensation map directly to Cadence/Temporal-style engines.

## Check yourself

??? question "Why does Schemaless use a fixed number of shards (typically 4,096) instead of hashing directly to nodes?"
    A fixed shard count decouples data placement from cluster size. Keys map to shards once and forever;
    shards map to storage clusters through a table you can change. Growing the fleet means moving whole
    shards (whole MySQL databases), not rehashing every key. The count must be chosen large enough up front,
    because changing it later means resharding everything.

??? question "What problem do Schemaless buffered writes solve, and what do they cost?"
    MySQL replicates asynchronously, so a master can acknowledge a write and fail before any replica has it.
    Writing a buffered copy to a randomly chosen secondary master before the primary means an acknowledged
    write exists on two machines. The cost is an extra write per request and a background cleanup job, which
    is still cheaper than synchronous replication across data centers.

??? question "Why did Uber choose hexagons for H3?"
    All six neighbors of a hexagon are the same distance from its center, so there is one neighbor type.
    That makes smoothing, gradients and "nearby" queries uniform, and reduces error when things move
    between cells. The cost is that hexagons do not nest exactly, so parent-child relationships are
    approximate, and 12 pentagons are needed to cover the sphere.

??? question "What were the main reasons Uber moved its fulfillment platform to Spanner?"
    The old design gave best-effort consistency: Cassandra's last-write-wins could overwrite data during
    split-brain, and multi-entity operations used sagas that could leave inconsistent intermediate states.
    Ringpop's peer-to-peer model also capped pod size. Spanner offered transactions across tables and shards
    with external consistency, and horizontal scaling by key range.

??? question "In DOMA, what is a gateway and why does it matter more than the domain boundary itself?"
    A gateway is the single entry point to a domain. Callers depend only on its interface, so the services
    behind it can be split, merged or rewritten without migrating callers. Uber reported that two major
    platform rewrites happened behind gateways without migrating hundreds of upstream services.

??? question "How does a durable workflow engine like Cadence survive a worker crash in the middle of a workflow?"
    The service, not the worker, persists the workflow's progress and owns timers and task queues. When a
    worker dies, its tasks are dispatched to another worker, which rebuilds the workflow's state from the
    persisted history and continues. Activities must be idempotent or safely retryable, because a step may
    run more than once.

## Sources

- Gluck (2020). [Introducing Domain-Oriented Microservice Architecture](https://www.uber.com/blog/microservice-architecture/).
- Thomsen (2016a). [Designing Schemaless, Uber Engineering's Scalable Datastore Using MySQL](https://www.uber.com/blog/schemaless-part-one-mysql-datastore/).
- Thomsen (2016b). [The Architecture of Schemaless, Uber Engineering's Trip Datastore Using MySQL](https://www.uber.com/blog/schemaless-part-two-architecture/).
- Chaudhary, Tariq, Chatterjee (2021). [Evolving Schemaless into a Distributed SQL Database](https://www.uber.com/blog/schemaless-sql-database/).
- Brodsky (2018). [H3: Uber's Hexagonal Hierarchical Spatial Index](https://www.uber.com/blog/h3/).
- Lozinski (2016). [How Ringpop from Uber Engineering Helps Distribute Your Application](https://www.uber.com/blog/ringpop-open-source-nodejs-library/).
- Neerabail, Massoudi, Srivastava (2021). [Uber's Fulfillment Platform: Ground-up Re-architecture to Accelerate Uber's Go/Get Strategy](https://www.uber.com/blog/fulfillment-platform-rearchitecture/).
- Uber (2019). [Conducting Better Business with Uber's Open Source Orchestration Tool, Cadence](https://www.uber.com/blog/open-source-orchestration-tool-cadence-overview/).
- Demirkaya (2023). [Announcing Cadence 1.0](https://www.uber.com/blog/announcing-cadence/).
- Uber (2025). [Cadence workflow joins the Cloud Native Computing Foundation](https://www.uber.com/blog/cadence-workflow-joins-the-cloud-native-computing-foundation/) (sandbox project).
- Pozniansky, Narayanareddy (2025). [How Uber serves over 150 million reads per second from integrated cache](https://www.uber.com/blog/how-uber-serves-over-150-million-reads/).
- Taankvist, Holt, Yestemirova (2026). [Introducing Shard Manager](https://www.uber.com/blog/introducing-shard-manager/).
- Temporal. [About Temporal (company history)](https://temporal.io/about).
