# Building Blocks

!!! abstract "In one minute"
    Almost every large system is put together from the same dozen or so components: load balancers,
    caches, databases, replication, partitioning, queues and logs, search indexes, blob storage,
    rate limiters, ID generators, probabilistic sketches, geospatial indexes, distributed locks, and a
    gateway or mesh that ties services together. This section covers each one the way a principal engineer uses it: what problem it
    solves, how it works inside, what it costs, how it fails, and when to pick something else.

## What this section is for

System design interviews and real architecture reviews share a structure. You decompose the problem,
then choose and size components for each part. Candidates who struggle usually don't lack component
*names*. They can say "add a cache" or "use Kafka". What they lack is the next level: *which*
caching strategy, what hit rate is realistic, what happens to the database when the cache is
cold, how partitions are rebalanced, what ordering a log actually guarantees.

Each page here goes to that next level and follows the same template: core ideas, internals,
trade-off tables, numbers to remember, failure modes, real-world systems with primary sources, a
"Principal's lens" box, interview angles and self-check questions.

## Suggested reading order

1. **Traffic in:** [Load Balancing](load-balancing.md) → [CDN & Edge](cdn.md) →
   [API Gateway, Service Discovery & Mesh](gateway-discovery.md) → [Rate Limiting](rate-limiting.md).
   How requests reach your services and how you protect them.
2. **Making reads cheap:** [Caching](caching.md). The single highest-leverage component and the
   source of many of the subtlest bugs.
3. **Storing data:** [Relational Databases & Storage Engines](databases-relational.md) →
   [NoSQL Databases](databases-nosql.md) → [Object & Blob Storage](object-storage.md) →
   [Search & Inverted Indexes](search.md).
4. **Scaling data:** [Replication](replication.md) → [Partitioning & Consistent Hashing](partitioning.md).
   These two pages underpin every distributed datastore. Read them before the
   [Distributed Systems](../distributed/index.md) section.
5. **Moving data asynchronously:** [Queues, Pub/Sub & Logs](messaging.md).
6. **Small but decisive tools:** [Unique ID Generation](id-generation.md) and
   [Probabilistic Data Structures](probabilistic.md).
7. **Specialized coordination and indexing:** [Distributed Locks & Leases](distributed-locks.md)
   (read after [Consensus](../distributed/consensus.md) if you can) and
   [Geospatial Indexing](geospatial.md) for location-based designs.

If you are short on time before an interview, read Load Balancing, Caching, the two database pages,
Replication, Partitioning and Messaging. Those seven come up in nearly every case study.

## The blocks

<div class="grid cards" markdown>

-   :material-scale-balance:{ .lg .middle } **Load Balancing**

    ---

    L4 vs L7, algorithms from round robin to power of two choices and Maglev, health checks,
    draining, global and client-side balancing.

    [:octicons-arrow-right-24: Read](load-balancing.md)

-   :material-earth:{ .lg .middle } **CDN & Edge**

    ---

    PoPs, anycast, cache hierarchies and origin shield, Cache-Control, invalidation, video
    delivery, edge compute, egress economics.

    [:octicons-arrow-right-24: Read](cdn.md)

-   :material-lightning-bolt:{ .lg .middle } **Caching**

    ---

    Cache-aside, write-through, write-back, eviction, stampedes, hot keys, consistency with the
    source of truth.

    [:octicons-arrow-right-24: Read](caching.md)

-   :material-database:{ .lg .middle } **Relational Databases & Storage Engines**

    ---

    B-trees vs LSM-trees, indexes, transactions and isolation levels, WAL, query planning, scaling
    a relational primary.

    [:octicons-arrow-right-24: Read](databases-relational.md)

-   :material-database-outline:{ .lg .middle } **NoSQL Databases**

    ---

    Key-value, wide-column, document and graph stores. Data modeling by access pattern and when
    NoSQL is the wrong call.

    [:octicons-arrow-right-24: Read](databases-nosql.md)

-   :material-content-copy:{ .lg .middle } **Replication**

    ---

    Leader-follower, multi-leader and leaderless replication, sync vs async, replication lag
    anomalies, failover.

    [:octicons-arrow-right-24: Read](replication.md)

-   :material-chart-pie:{ .lg .middle } **Partitioning & Consistent Hashing**

    ---

    Range vs hash partitioning, consistent hashing and virtual nodes, hot partitions, rebalancing,
    secondary indexes.

    [:octicons-arrow-right-24: Read](partitioning.md)

-   :material-transit-connection-variant:{ .lg .middle } **Queues, Pub/Sub & Logs**

    ---

    Work queues vs pub/sub vs partitioned logs, delivery semantics, ordering, backpressure,
    consumer groups.

    [:octicons-arrow-right-24: Read](messaging.md)

-   :material-magnify:{ .lg .middle } **Search & Inverted Indexes**

    ---

    Tokenization, inverted indexes, ranking, sharding search clusters, keeping indexes in sync
    with the source of truth.

    [:octicons-arrow-right-24: Read](search.md)

-   :material-bucket:{ .lg .middle } **Object & Blob Storage**

    ---

    S3-style storage, durability via replication and erasure coding, multipart upload,
    presigned URLs, storage tiers.

    [:octicons-arrow-right-24: Read](object-storage.md)

-   :material-speedometer:{ .lg .middle } **Rate Limiting**

    ---

    Token bucket, leaky bucket, fixed and sliding windows, distributed limiters, quotas and
    fairness.

    [:octicons-arrow-right-24: Read](rate-limiting.md)

-   :material-identifier:{ .lg .middle } **Unique ID Generation**

    ---

    UUIDv4 vs UUIDv7, Snowflake-style IDs, ticket servers, ordering and clock skew.

    [:octicons-arrow-right-24: Read](id-generation.md)

-   :material-filter-variant:{ .lg .middle } **Probabilistic Data Structures**

    ---

    Bloom filters, Count-Min Sketch, HyperLogLog. Trading exactness for orders of magnitude less
    memory.

    [:octicons-arrow-right-24: Read](probabilistic.md)

-   :material-router-network:{ .lg .middle } **API Gateway, Service Discovery & Mesh**

    ---

    Edge gateways, BFFs, service registries, sidecars and service meshes, and what each layer
    should and shouldn't own.

    [:octicons-arrow-right-24: Read](gateway-discovery.md)

-   :material-map-marker-radius:{ .lg .middle } **Geospatial Indexing**

    ---

    Geohash, quadtrees, Google S2, Uber H3 and R-trees. Radius and nearest-K queries, moving
    objects, sharding geo data and hot cells.

    [:octicons-arrow-right-24: Read](geospatial.md)

-   :material-lock-outline:{ .lg .middle } **Distributed Locks & Leases**

    ---

    Why locks become leases, fencing tokens, ZooKeeper, etcd, Consul, database locks, Redis and the
    Redlock debate, and lock-free alternatives.

    [:octicons-arrow-right-24: Read](distributed-locks.md)

</div>

## Which block solves which problem

| Problem you see | First blocks to reach for | Watch out for |
|---|---|---|
| One server can't handle the request rate | [Load Balancing](load-balancing.md), stateless services | Sticky state, uneven load from long-lived connections |
| Users far away see high latency | [CDN & Edge](cdn.md), regional deployment | Cache invalidation, data residency |
| Same data read far more often than written | [Caching](caching.md), [CDN](cdn.md), read [replicas](replication.md) | Staleness, stampedes on expiry, cold-start load |
| Dataset or write rate exceeds one machine | [Partitioning](partitioning.md), [NoSQL](databases-nosql.md) | Hot keys, cross-partition queries and transactions |
| Need to survive machine or zone failure | [Replication](replication.md), multi-AZ load balancing | Replication lag, split brain, failover correctness |
| Spiky writes or slow downstream work | [Queues & logs](messaging.md) | Ordering, duplicates, unbounded backlog |
| Fan-out to many consumers or systems | [Pub/sub and logs](messaging.md), change data capture | Schema evolution, consumer lag |
| Full-text, fuzzy or faceted queries | [Search](search.md) | Index lag, reindexing cost |
| Large files, images, video, backups | [Object Storage](object-storage.md) + [CDN](cdn.md) | Egress cost, no atomic rename or in-place update |
| Abuse, noisy tenants, overload protection | [Rate Limiting](rate-limiting.md), gateway quotas | Distributed counter accuracy, fairness |
| Need globally unique, sortable IDs | [Unique ID Generation](id-generation.md) | Clock skew, hot partitions from sequential keys |
| "Have we seen this?" or counting at huge scale | [Probabilistic Data Structures](probabilistic.md) | False positives, error bounds |
| Many services need discovery, auth, retries, mTLS | [Gateway, Discovery & Mesh](gateway-discovery.md) | Extra hops, a control plane that becomes a SPOF |
| Strong correctness on related records (money, inventory) | [Relational databases](databases-relational.md) | Write scaling limits, lock contention |
| "Find what is near this point" or "which zone contains it" | [Geospatial Indexing](geospatial.md) | Cell-edge misses, hot cells in dense areas |
| Exactly one worker or leader must act at a time | [Distributed Locks & Leases](distributed-locks.md) | Paused holders without fencing tokens; prefer lock-free designs |

## How the blocks fit together

```mermaid
flowchart LR
    U["Users"] --> CDN["CDN / edge"]
    CDN --> LB["Load balancer"]
    LB --> GW["API gateway<br/>auth + rate limits"]
    GW --> SVC["Stateless services"]
    SVC --> CACHE["Cache"]
    SVC --> DB["Partitioned, replicated<br/>database"]
    SVC --> Q["Queue / log"]
    Q --> W["Workers"]
    W --> SEARCH["Search index"]
    W --> OBJ["Object storage"]
    OBJ --> CDN
```

This is the skeleton behind most of the [case studies](../case-studies/index.md). What differs
from one design to the next is which blocks carry the load, how each is sized, and which failure
modes matter most.

!!! tip "Principal's lens"
    Every block you add is something to operate, secure, upgrade and pay for, with its own on-call
    burden and failure modes. Senior engineers ask "which block?". Principal engineers also ask
    "can we avoid this block?" and "who owns it at 3 a.m.?". A managed service, an existing
    platform component, or a slightly smarter use of the database you already run often beats a
    new technology.
