# Partitioning & Consistent Hashing

!!! abstract "In one minute"
    Partitioning (sharding) splits a dataset across machines so that each holds and serves only
    a slice. It is how you scale **writes and storage** past one node. Replication only scales
    reads. You choose a **partition key** and a **scheme** that maps keys to partitions: by
    range (sorted, good for scans, prone to hot spots) or by hash (even, but no range queries).
    **Consistent hashing** and its relatives (rendezvous, jump, Maglev) keep data movement small
    when nodes come and go. The hard parts are everything that crosses partitions: hot keys,
    secondary indexes, rebalancing, routing, and queries or transactions that touch more than one
    partition. Choose the key so that the most important operations stay inside one partition.

## Why it matters

A single database primary handles roughly 5K–20K writes/s and a few TB comfortably. A product
with 50K writes/s at peak, or 200 TB of data, does not fit, no matter how many read replicas you
add, because every replica must still apply every write. Partitioning is the only way to scale
writes horizontally. With P partitions, each node handles about 1/P of the writes and 1/P of the
data, **if** the load spreads evenly and **if** each operation touches one partition.

Those two "ifs" are where the engineering lives. The partition key you choose on day one decides
which queries are cheap forever, which users can melt a node, and how painful your first
resharding will be. Interviewers know this, which is why "how would you shard this?" is the most
common follow-up in system design interviews.

## Core ideas

### Range vs hash partitioning

**Range partitioning** assigns contiguous key ranges to partitions: `[a–f)`, `[f–m)`, and so on.
Bigtable, HBase, Spanner, CockroachDB and MongoDB's ranged sharding work this way.

- Range scans are efficient: "all events for device 42 between 10:00 and 11:00" reads one or a
  few adjacent partitions.
- Ranges can split dynamically where the data actually is.
- **Sequential keys create hot spots.** If the key is a timestamp or an auto-increment ID, every
  new write goes to the last range. One partition takes 100% of the writes while the rest sit
  idle.

**Hash partitioning** applies a hash function to the key and assigns hash ranges to partitions.
Dynamo, Cassandra, DynamoDB, Redis Cluster and most caches work this way.

- Load spreads evenly, even for sequential keys.
- **Range queries over the key are gone.** Adjacent keys land on random partitions, so a range
  query becomes a scatter-gather over all partitions.

**Compound keys get both.** Cassandra hashes the *partition key* to choose the node, and sorts
rows within a partition by *clustering columns*. With `PRIMARY KEY ((sensor_id, day), ts)`, each
sensor-day spreads by hash, and within it you can range-scan by time. DynamoDB's partition
key plus sort key is the same idea. This is the most common pattern in practice.

| | Range partitioning | Hash partitioning | Hash + sorted within partition |
|---|---|---|---|
| Load balance | Depends on key distribution | Even | Even across partition keys |
| Range queries on key | Efficient | Scatter-gather | Efficient within a partition key |
| Hot spots from sequential keys | Severe | None | None |
| Rebalancing | Split and move ranges | Move hash ranges / vnodes | Same as hash |
| Examples | Bigtable, HBase, Spanner, CockroachDB | Dynamo, Riak, Redis Cluster | Cassandra, DynamoDB |

### Why `hash(key) mod N` fails

The naive scheme assigns a key to node `hash(key) mod N`. It is perfectly even, but when N
changes, almost every key moves. A key stays put only if `hash mod N` equals `hash mod (N+1)`,
which happens for about 1/(N+1) of keys. Going from 10 to 11 nodes **moves about 10/11 ≈ 91%
of the data**. In a cache, that is a near-total miss storm. In a database, it is a full reshuffle.
The schemes below exist to move only the data that must move: about 1/(N+1) of it when adding
the (N+1)-th node.

### Consistent hashing

Hash both keys and nodes onto the same ring, for example the space \( [0, 2^{64}) \) wrapped
around. Each key belongs to the first node clockwise from its position
([Karger et al., STOC 1997](https://dl.acm.org/doi/10.1145/258533.258660)). When a node joins, it
takes over only the keys between its predecessor and itself. When a node leaves, only its keys
move, to its successor. Expected movement is about 1/N of the keys, which is the minimum possible.

```mermaid
flowchart LR
    K1["key: user 17"] -->|"clockwise"| A["Node A<br/>token 0x2A..."]
    K2["key: user 93"] -->|"clockwise"| B["Node B<br/>token 0x7F..."]
    K3["key: user 51"] -->|"clockwise"| C["Node C<br/>token 0xC4..."]
    C -.->|"ring wraps"| A
```

**The problem with one token per node is variance.** With N randomly placed points, arc lengths
are very uneven. The largest arc is around \( \ln N / N \) of the ring, so with 100 nodes, the
unluckiest node owns about \( \ln(100) \approx 4.6\times \) its fair share. And when a node dies,
its entire load lands on one neighbor.

**Virtual nodes (vnodes)** fix both problems. Each physical node places V tokens on the ring and
owns V small arcs. A node's total share is then the sum of V roughly independent arc lengths, so
its relative standard deviation shrinks like \( 1/\sqrt{V} \):

| Vnodes per node V | Std. dev. of load (relative) | Typical max over 100 nodes (~mean + 2.5σ) |
|---|---|---|
| 1 | ~100% | several × mean |
| 16 | ~25% | ~1.6× mean |
| 100 | ~10% | ~1.25× mean |
| 256 | ~6% | ~1.15× mean |
| 1,000 | ~3% | ~1.08× mean |

When a node with V vnodes fails, its V arcs are spread over many different successors, so the
load spreads across the cluster instead of doubling one neighbor. Vnodes also give
**heterogeneous capacity** for free: give a machine with twice the disk twice the vnodes.

The cost of more vnodes is metadata (a ring of N × V tokens), more ranges to stream during
rebalancing, and, in replicated stores, more distinct replica sets, which raises the chance that
some range loses all its replicas when several nodes fail together. Cassandra lowered its default
`num_tokens` from 256 to 16 in version 4.0 and paired it with a token allocation algorithm that
places tokens deliberately instead of randomly, getting good balance with few tokens.

**Bounded loads.** Even with vnodes, a skewed key distribution can overload one node. *Consistent
hashing with bounded loads* caps each node at \( \lceil (1+\varepsilon) \cdot \text{average} \rceil \).
A key whose node is full moves clockwise to the next node with room. Google's researchers
described it in 2017, and Vimeo implemented it in HAProxy, reducing cache bandwidth by almost
8× ([Google Research](https://research.google/blog/consistent-hashing-with-bounded-loads/)).

Build intuition for all of this in the [Consistent Hashing lab](../labs/consistent-hashing.md):
add and remove nodes, change vnode counts, and watch load variance and key movement.

### Rendezvous (highest random weight) hashing

For each key, compute a score for every node, \( \text{score}(k, n) = h(k, n) \), and pick the
node with the highest score. For replication, take the top R nodes.

- **Minimal disruption:** removing a node only moves the keys for which it had the top score.
  Adding a node takes only keys where it now wins, about 1/(N+1) of them.
- **Excellent balance without vnodes**, because each key is an independent contest.
- **Weighted** variant: \( \text{score} = -w_n / \ln(u) \), where \( u \in (0,1) \) is the hash
  mapped to a uniform value. Node n then wins a share of keys proportional to its weight \( w_n \).
- **Cost:** O(N) hash computations per lookup. That is trivial for tens of nodes, but for
  thousands you add a hierarchy (pick a group by rendezvous, then a node within it).

It is popular for client-side sharding over small, changing server sets, such as cache clients,
CDN edge selection and distributed schedulers.

### Jump consistent hash

[Lamping and Veach (2014)](https://arxiv.org/abs/1406.2294) found a few-line function that maps a
64-bit key to one of `num_buckets` buckets with perfect balance and minimal movement. It uses no
memory and runs in O(ln N) time:

```python
def jump_hash(key: int, num_buckets: int) -> int:
    """Map a 64-bit key to a bucket in [0, num_buckets)."""
    b, j = -1, 0
    while j < num_buckets:
        b = j
        key = (key * 2862933555777941757 + 1) & 0xFFFFFFFFFFFFFFFF   # 64-bit LCG step
        j = int((b + 1) * (float(1 << 31) / float((key >> 33) + 1)))
    return b
```

The catch: buckets are numbered 0..N−1, and you can only **add or remove at the end**. It fits
**data sharding with replicated buckets**, where bucket count grows and a bucket never just
disappears (each bucket is a replica set). It does not fit cache servers that fail at arbitrary
positions.

### Maglev hashing

Google's Maglev network load balancer needed per-packet lookups at line rate, even balance, and
minimal disruption when backends change
([Maglev, NSDI '16](https://www.usenix.org/conference/nsdi16/technical-sessions/presentation/eisenbud)).
It builds a **lookup table** of prime size M (for example 65,537). Each backend derives a
permutation of table slots from two hashes (offset and skip). Backends take turns claiming their
next preferred empty slot until the table is full. A lookup is just `table[hash(flow) mod M]`,
which is O(1) and cache-friendly. Every backend owns almost exactly M/N slots. When a backend
changes, most slots keep their owner, though slightly more move than with ring hashing. Maglev
deliberately trades a little extra disruption for near-perfect balance and constant-time lookup.

| Scheme | Lookup cost | Memory | Balance | Keys moved on change | Arbitrary node removal | Typical use |
|---|---|---|---|---|---|---|
| `mod N` | O(1) | None | Perfect | ~all | Yes (but moves everything) | Fixed-size, never-resized tables |
| Ring + vnodes | O(log NV) binary search | N × V tokens | Good (±1/√V) | ~1/N | Yes | Cassandra, Dynamo, cache clients |
| Ring + bounded loads | O(log NV) + probing | Ring + loads | Capped at (1+ε) | Slightly more than 1/N | Yes | Load balancers, caches with skew |
| Rendezvous (HRW) | O(N) | None | Very good | ~1/N | Yes | Small server sets, CDN, schedulers |
| Jump hash | O(ln N) | None | Perfect | ~1/N | **No**, end only | Sharded storage with numbered buckets |
| Maglev | O(1) table lookup | Table of size M | Near-perfect | Small, slightly above 1/N | Yes | L4 load balancers |

### Directory-based (lookup) partitioning

Every scheme above **computes** the location from the key: a range boundary, a hash, a ring
position. **Directory-based partitioning looks it up**: an explicit, stored map says where each
key or group of keys lives. Because the map is data rather than a function, you can put any key
on any shard and move one key without touching the others.

```mermaid
flowchart LR
    C["Request<br/>tenant_id = 42"] --> R["Router<br/>cached directory"]
    R -->|"42 → shard B, v7"| SB["Shard B"]
    R -.->|"other tenants"| SA["Shard A"]
    R -.->|"EU tenants"| SE["Shard EU-1"]
    DIR[("Directory<br/>tenant → shard, version<br/>consensus-backed store")] -.->|"watch or refresh"| R
```

**Granularity is the key design choice.**

| Maps | Directory size | Strength | Weakness |
|---|---|---|---|
| **Every key** (`user_id → shard`) | As large as the dataset | Total freedom | The directory is now a huge, hot, global index: every read pays for it |
| **Entity group** (`tenant_id`, `shop_id`, `workspace_id` → shard) | One entry per tenant: 10M tenants × ~50 bytes ≈ 500 MB | Move, pin or isolate individual tenants; data residency | Still large; needs a placement policy for new tenants |
| **Logical bucket** (`hash(key) mod 4,096 → bucket`, bucket → shard) | 4,096 entries, a few kilobytes | Tiny, cached everywhere; rebalancing moves whole buckets | Cannot place a single tenant on its own |

Production systems usually combine the last two: hash keys into a fixed set of buckets for the
common case, plus an **override table** that pins specific large tenants to dedicated shards. The
router checks the override first, then the bucket map. Notice that some schemes you already know
are directories at bucket granularity: Redis Cluster's 16,384-slot → node map, Kafka's
partition → broker assignment, and the "logical shards → physical hosts" layer at Notion and
Figma. Range partitioning in Bigtable, HBase and MongoDB is a directory of *ranges*: the
boundaries and owners live in a metadata table (`METADATA` tablets, `hbase:meta`, MongoDB config
servers) rather than in a formula.

**Why choose a directory:**

- **Isolate the whale.** The tenant that is 30% of load gets its own shard, without resharding
  everyone else.
- **Data residency.** EU tenants go to EU shards by rule at creation time.
- **Tiers and hardware.** Premium tenants on dedicated or larger shards; shards need not be equal.
- **Gradual migrations.** Moving from an old database to a new one becomes "flip one tenant's
  entry at a time", with per-tenant rollback (cheap only while changes are still replicated back
  to the old store).

**What it costs:**

- **A lookup on every request.** Routers and clients cache the map; a cache hit is a memory read.
- **A critical dependency.** If the directory is the only way to find data, its outage is a total
  outage. Design for **static stability**: routers keep serving from their cached copy while the
  directory is down, so only tenant moves and new-tenant placement stop. Store the source of truth
  in a consensus-backed store (etcd, ZooKeeper, Spanner) or a small replicated SQL database, never
  in one of the shards it describes.
- **Stale caches.** A router with an old entry sends a write to a shard that no longer owns the
  tenant. Every entry carries a **version**, and every shard knows which tenants it owns at which
  version. A shard rejects requests for tenants it does not own with "wrong shard, current version
  v8" (MongoDB's `StaleConfig` error; Redis Cluster's `MOVED` reply, which names the new owner
  instead of a version), and the router refreshes and retries. The shard's check is what makes
  staleness safe; the cache's TTL only makes it rare.
- **A placement policy.** Someone must decide where each new tenant goes: least-loaded shard,
  the region required by residency rules, or the tier the customer pays for.

**Moving one tenant with a few seconds of write pause:**

1. **Copy** a snapshot of the tenant's rows from shard A to shard B.
2. **Tail changes**: stream A's binlog or CDC events for that tenant into B until B is seconds behind.
3. **Fence**: mark the tenant read-only and bump its version, in the directory *and on A
   itself*, then wait for writes already in flight on A to commit or abort. A now rejects the
   tenant's writes, so no new change can start there. The check must be part of each write (in
   its transaction, or behind a lock), or a write that passed the check just before the fence
   could still commit after it.
4. **Drain and verify**: apply A's remaining changes, up to its log position after the fence,
   until B has everything, then compare row counts or checksums.
5. **Flip**: record on B that it owns the tenant at the new version, update the directory entry
   to shard B with compare-and-set on the version, and clear read-only.
6. **Clean up**: A keeps rejecting the tenant, reads as well as writes; delete the old copy after
   a grace period.

Writes for that one tenant pause for steps 3 to 5, usually seconds. Reads can continue from A
until the flip, because A is read-only and up to date; after it, A must reject reads too, or a
router with a stale entry could read data that B has since changed. Every other tenant is
unaffected. Shopify moves shops between its database "pods" this way with its open-source tool
Ghostferry; its fence is an application-level write lock on the shop, held while the last binlog
events are applied and the routing table is updated. Step 3 is the one people skip and regret:
without fencing, a write that reaches A after the final catch-up (a slow request, or a router
with a stale entry) is silently lost.

An alternative to a directory is to **encode the location in the ID**: Pinterest's 64-bit IDs
carry the shard number, so any service can route without a lookup. The cost is that an object
can never move to another *logical* shard without changing its ID; Pinterest keeps flexibility
by mapping its many logical shards to fewer physical hosts in configuration, which is itself a
small directory.

### Hot partitions and the celebrity problem

Hashing balances **keys**, not **load**. If one key gets 30% of the traffic (a celebrity's
timeline, a viral product, a global counter, a big tenant), its partition takes 30% no matter how
many partitions exist. Per-partition throughput is the hard ceiling. In DynamoDB, a single
partition serves at most 3,000 read units and 1,000 write units per second
([AWS docs](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/burst-adaptive-capacity.html)).

Mitigations, from least to most invasive:

1. **Cache hot reads.** A local or distributed cache in front absorbs read-heavy hot keys (see
   [Caching](caching.md#hot-keys)).
2. **Key salting / write sharding.** Append a suffix `0..S−1` to a hot key (`counter#7`). Writes
   pick a random suffix, and reads fan out to all S sub-keys and combine. With S = 10, one key's
   write ceiling rises 10×, and reads cost 10 lookups. Apply it **only to known-hot keys**, or
   every read in the system pays the fan-out.
3. **Split the partition.** Range-partitioned systems split a hot range. If the heat is in a
   single key, splitting cannot help, which is why you need salting or a different key design.
4. **Adaptive capacity / isolation.** Managed stores do some of this automatically. DynamoDB can
   shift throughput to hot partitions and even isolate a hot item onto its own partition, but it
   cannot exceed the per-partition maximum for a single key.
5. **Change the model.** Twitter-style timelines solve the celebrity problem by **not** fanning
   out celebrity posts on write. Readers pull celebrity posts at read time and merge them with
   their precomputed timeline. See [News Feed](../case-studies/news-feed.md).

Also watch **time-based hot spots**. A key prefixed by date sends all of today's writes to one
range. Hash-prefix the key, or put the date after a high-cardinality component.

### Secondary indexes on partitioned data

A partition key serves lookups by that key. Queries on any other attribute ("all orders with
status = SHIPPED", "users in city = Pune") need a secondary index, and there are two ways to
partition one:

```mermaid
flowchart TB
    subgraph LOC["Local index: per partition"]
        P1["Partition 1<br/>rows + index of its rows"]
        P2["Partition 2<br/>rows + index of its rows"]
        P3["Partition 3<br/>rows + index of its rows"]
    end
    Q1["Query: color = red"] -->|"scatter"| P1
    Q1 -->|"scatter"| P2
    Q1 -->|"scatter"| P3
    subgraph GLO["Global index: partitioned by term"]
        I1["Index part A-M<br/>color=blue, green"]
        I2["Index part N-Z<br/>color=red, white"]
    end
    Q2["Query: color = red"] -->|"one hop"| I2
```

**Local (document-partitioned) index.** Each partition indexes only its own rows.

- Writes are cheap and synchronous, because the index lives with the data.
- Reads by the indexed attribute must **scatter to all P partitions and gather**. Tail latency
  compounds. If each partition's p99 is 10 ms and a query touches 100 partitions, the chance
  that all 100 respond faster than their p99 is \( 0.99^{100} \approx 0.37 \). So **63% of
  queries see at least one p99-slow partition**, so the query's *median* latency is already
  above a single partition's p99.
- Used by Cassandra secondary indexes, DynamoDB LSIs, MongoDB indexes on sharded collections,
  and Elasticsearch shards.

**Global (term-partitioned) index.** The index is partitioned by the indexed value: all entries
for `color = red` live on one index partition.

- Reads go to one partition, or a few for range terms.
- **Writes are distributed:** inserting one row may update index partitions on other nodes. To
  keep writes fast and available, most systems update global indexes **asynchronously**
  (DynamoDB GSIs are eventually consistent). Distributed SQL systems update them
  transactionally, paying a cross-partition commit.
- A very popular term ("status = ACTIVE") makes a hot index partition. Low-cardinality
  attributes make poor global indexes; use sparse indexes or composite terms.

The rule of thumb: local indexes when queries usually also include the partition key or are rare;
global indexes when index lookups are frequent and latency-sensitive. Often the best answer is
neither: maintain a **separate denormalized table** keyed the way the query needs, fed by CDC.
That is effectively a global index you control.

### Rebalancing strategies

Data and load drift, nodes are added and removed, and partitions must move. Three strategies:

| Strategy | How it works | Pros | Cons | Examples |
|---|---|---|---|---|
| **Fixed number of partitions** | Create many more partitions than nodes up front (for example 1,000 for 10 nodes). Rebalancing moves whole partitions between nodes; key → partition never changes | Simple; moves are cheap and well-understood | Must choose the count up front; too few limits scale, too many adds overhead; partitions grow with data | Redis Cluster (16,384 hash slots), Couchbase (1,024 vBuckets), Elasticsearch (fixed primary shards), Riak |
| **Dynamic splitting** | A partition that exceeds a size or load threshold splits in two; small neighbors may merge | Adapts to data volume and skew; works for range partitioning | An empty or new table starts with one partition (pre-split it); splits cause brief disruption | Bigtable, HBase, MongoDB chunks, CockroachDB, Spanner, DynamoDB |
| **Proportional to nodes** | Each node owns a fixed number of partitions (vnodes); a new node splits existing ranges and takes some halves | Partition size stays stable as the cluster grows | Random splits can be uneven without smart allocation | Cassandra vnodes |

Two operational principles apply to all three:

- **Do not fully automate rebalancing triggered by failure detection.** If an overloaded node is
  marked dead and its data is moved, the move adds load to everyone, and more nodes get marked
  dead. Automatic placement is fine; a human or a rate-limited controller should gate big data
  movements.
- **Throttle data movement** so rebalancing never competes with foreground traffic.

### Request routing

Once data is spread out, something must answer "which node holds key k?":

```mermaid
flowchart LR
    subgraph A1["Option 1: any node forwards"]
        CA["Client"] --> NA["Any node"]
        NA -->|"forward"| NB["Owner node"]
    end
    subgraph A2["Option 2: routing tier"]
        CB["Client"] --> RT["Router / proxy"]
        RT --> NC["Owner node"]
    end
    subgraph A3["Option 3: partition-aware client"]
        CC["Smart client<br/>caches the map"] --> ND["Owner node"]
    end
    META["Metadata service<br/>ZooKeeper, etcd, config server"] -.->|"partition map"| RT
    META -.->|"partition map"| CC
```

1. **Any node can coordinate.** The client contacts any node, which forwards to the owner (or
   coordinates a quorum). Nodes learn the ring through **gossip**. Used by Cassandra and Dynamo.
   It is simple for clients but adds a hop.
2. **Routing tier.** A proxy layer holds the partition map: MongoDB's `mongos`, Vitess's VTGate,
   Twemproxy or mcrouter for caches, Figma's DBProxy, DynamoDB's request routers. Clients stay simple. The tier is another
   hop and another service to scale and keep highly available.
3. **Partition-aware client.** The client library caches the map and connects directly to the
   owner: Redis Cluster clients, Kafka clients. The latency
   is lowest, but every client in every language must implement the logic. Stale maps are
   handled by **redirects**: Redis replies `MOVED` or `ASK`, and the client refreshes its map.

Behind options 2 and 3 sits a **metadata service** that is the source of truth for partition
assignment: ZooKeeper (HBase, older Kafka), etcd (Kubernetes-hosted systems, Vitess topology
server), Kafka's KRaft controller quorum, or MongoDB config servers. It must be strongly
consistent (built on consensus), because two routers disagreeing about ownership is a
split-brain for data. See [Chubby & ZooKeeper](../papers/chubby-zookeeper.md).

## How it works under the hood

### Resharding a live system, step by step

Sooner or later you outgrow the partition count, or the key, or you move from one database to a
sharded fleet. The safe pattern combines **double-writes, a backfill, verification, and a gradual
cutover**, with a rollback at every step. It is the same expand/contract discipline used for
schema migrations ([Stripe's version](https://stripe.com/blog/online-migrations)).

```mermaid
sequenceDiagram
    participant App as App / router
    participant Old as Old shards
    participant New as New shards
    participant BF as Backfill + verifier
    Note over App,New: Step 1, provision new layout, no traffic
    App->>Old: writes (source of truth)
    App->>New: Step 2, double-write (best effort, idempotent)
    BF->>Old: Step 3, copy historical rows in chunks
    BF->>New: upsert if newer (version check)
    BF->>BF: Step 4, verify counts and checksums, shadow-read compare
    App->>New: Step 5, move reads per key range behind a flag
    App->>New: Step 6, new shards become source of truth for writes
    Note over App,Old: Step 7, keep old in sync briefly for rollback, then retire
```

1. **Prepare the new layout.** Create the new partitions or clusters and the new routing map.
   Decide the mapping function (for example, 64 old shards to 256 new ones, each new shard
   covering a quarter of an old one, so that each new shard has exactly one source).
2. **Double-write.** All writes go to the old location (still the source of truth) and also to
   the new one. New-side writes must be **idempotent and versioned** (row version or update
   timestamp), so a backfill and a live write for the same row converge regardless of order.
   Prefer CDC from the old store over application dual writes: it captures every writer and
   preserves commit order.
3. **Backfill.** Copy historical data in chunks, throttled by replica lag and load. Use
   "insert if absent or older" semantics so the backfill never overwrites a newer double-written
   row.
4. **Verify.** Compare row counts and per-range checksums, and run **shadow reads**: serve from
   old, also read new, compare, and log mismatches. Do not proceed until the mismatch rate is
   zero, or explained, for days.
5. **Cut over reads** gradually: 1%, 10%, 50%, 100% of traffic, per key range, behind a feature
   flag that can revert instantly.
6. **Cut over writes.** Flip the source of truth to the new layout. This is the one moment that
   needs care. Either take a brief per-range write pause (milliseconds to seconds: block, drain
   in-flight writes, let replication catch up, flip the routing entry, unblock), or rely on a
   store that supports atomic ownership transfer. Vitess's resharding workflow, for example,
   briefly stops writes on the source shards while the targets catch up, then switches. Notion
   took a five-minute scheduled maintenance window so its catch-up script could drain the last
   writes before switching.
7. **Keep the old side in sync in reverse** for a while, so you can roll back, then decommission.

Figma added a twist that de-risks this further: **logical sharding before physical sharding**.
First the application routes every query as if the data were sharded, via per-shard views on
the still-unsharded database. Any query that cannot be routed by shard key surfaces as a bug,
and rollback is a configuration change. Only then is data physically moved
([Figma](https://www.figma.com/blog/how-figmas-databases-team-lived-to-tell-the-scale/)).

### Cross-partition queries and transactions

Every operation that touches several partitions costs more latency, more failure probability and
more code. In order of preference:

1. **Avoid it with the key choice.** Co-locate data that is read or written together. Shard all
   of a tenant's tables by `tenant_id`, all of a workspace's blocks by `workspace_id` (Notion),
   or a "colo" of related tables by the same key (Figma). Then joins and transactions stay
   single-shard.
2. **Scatter-gather for reads** that truly span partitions (admin search, global reports), with
   timeouts, partial-result handling and concurrency limits. Better still, serve those queries
   from a separate analytics or search store fed by CDC.
3. **Single-partition atomic operations plus asynchronous workflows** for writes: update one
   partition atomically, publish an event via an outbox, and let other partitions react (a
   saga). Accept and design for intermediate states.
4. **Distributed transactions** (two-phase commit, or a distributed SQL database that does it for
   you) when you need atomicity across partitions. They cost at least an extra round trip, and
   classic 2PC has a blocking coordinator-failure mode. See
   [Distributed Transactions](../distributed/distributed-transactions.md).

Uniqueness across partitions is a special case worth remembering. "Usernames must be globally
unique" while partitioning users by `user_id` needs either a separate table partitioned by
`username` that is written first (a reservation), or a cross-partition transaction.

## Trade-offs

| Decision | Option A | Option B | Choose A when | Choose B when |
|---|---|---|---|---|
| Scheme | Range | Hash | Range scans on the key dominate; keys are not sequential, or you can prefix them | Point lookups dominate; keys are sequential or skewed |
| Placement | Computed (hash or range function) | Directory (stored lookup) | Keys are uniform and small; nothing needs to live in a particular place | You must move, pin or isolate individual tenants, or meet data-residency rules |
| Partition count | Fixed, many (e.g. 1,024) | Dynamic splitting | Data growth is predictable; simple ops wanted | Growth is unpredictable or skewed; range-partitioned |
| Routing | Partition-aware client | Proxy tier | Few languages, latency-critical, you control clients | Many clients and languages; want central control |
| Secondary index | Local | Global | Writes heavy, index queries rare or include the partition key | Index lookups frequent and latency-critical |
| Hot key handling | Salting | Caching | Write-hot keys | Read-hot keys |
| Cross-partition writes | Saga / async | Distributed transaction | Business tolerates intermediate states | Strict atomicity required, latency budget allows |

## Numbers to remember

- `mod N` → `mod (N+1)` moves about N/(N+1) of keys (91% for 10 → 11). Consistent hashing moves
  about 1/(N+1) (9%).
- Ring load standard deviation ≈ 1/√V: V = 100 gives ~10%, V = 256 gives ~6%.
- One token per node: the most loaded node holds about ln N × its fair share (≈4.6× at N = 100).
- Scatter-gather over P partitions: P(no partition exceeds its p99) = 0.99^P, which is 37% at
  P = 100.
- Redis Cluster: 16,384 hash slots. Couchbase: 1,024 vBuckets. Cassandra 4.0 default: 16 tokens
  per node.
- DynamoDB per-partition ceiling: ~3,000 RCU and 1,000 WCU per second.
- Salting a hot key S ways: S× write capacity, S× read fan-out.

## Failure modes and gotchas

- **The wrong partition key.** Partitioning orders by `order_id` when every query is "orders for
  customer X" turns every page view into scatter-gather. Partitioning by `customer_id` when one
  enterprise customer is 40% of the traffic creates a permanent hot shard. Model the access
  patterns and the skew first.
- **Monotonic keys on range partitioning.** Timestamps and auto-increment IDs send all writes to
  the last range. Hash-prefix the key or use hash partitioning.
- **Rebalancing storms.** A node failure triggers automatic data movement, which saturates
  network and disk and causes more timeouts and more "failures". Throttle movement and gate
  large moves.
- **Stale routing maps.** A client or proxy writes to a node that no longer owns the range. Every
  node must check ownership (epoch or version numbers) and redirect or reject.
- **Cross-shard queries creeping in.** A new feature adds an unsharded query path, and p99
  latency follows the slowest shard. Enforce shard-key presence in the data access layer and
  reject queries without it (Figma's proxy does this).
- **Resharding without idempotent writes.** Backfill and double-writes race, and old data
  overwrites new. Use version-checked upserts.
- **Uneven shard sizes over time.** Tenants grow at different rates. Plan for moving individual
  tenants between shards (a directory-based mapping, tenant → shard, makes this easy) rather than
  relying only on hash ranges.
- **The directory as a single point of failure.** Routers that must call the directory on every
  request go down with it. Cache the whole map (or the hot part of it) in every router, serve
  from the cache when the directory is unreachable, and keep the directory off the shards it
  describes.
- **Moving a tenant without a fence.** A write lands on the old shard after the final catch-up
  and vanishes when traffic flips. Make the old shard itself reject the tenant's writes
  (read-only plus a version bump, checked inside each write) before the final catch-up, and its
  reads after the flip.

## In the real world

- **Amazon Dynamo** used consistent hashing with virtual nodes, then moved to fixed, equal-sized
  partitions for easier rebalancing and bootstrapping:
  [SOSP 2007](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf); see
  [Dynamo](../papers/dynamo.md).
- **Google Maglev** introduced table-based consistent hashing for its software load balancer:
  [NSDI '16](https://www.usenix.org/conference/nsdi16/technical-sessions/presentation/eisenbud).
- **Jump consistent hash** from Google:
  [arXiv 1406.2294](https://arxiv.org/abs/1406.2294).
- **Notion** sharded Postgres by workspace ID into 480 logical shards across 32 physical
  databases. It double-wrote through an audit log, backfilled with version checks, verified with
  sampling and "dark reads" that compared both stores, and then switched over:
  [Herding elephants](https://www.notion.com/blog/sharding-postgres-at-notion). Later it spread the
  same data over 96 databases:
  [The Great Re-shard](https://www.notion.com/blog/the-great-re-shard).
- **Figma** used logical-then-physical sharding with "colos" of tables sharing a shard key and a
  proxy that routes by key:
  [Figma engineering](https://www.figma.com/blog/how-figmas-databases-team-lived-to-tell-the-scale/);
  see [Figma](../real-world/figma.md).
- **Shopify** runs each shop on one of many database "pods" and rebalances by moving individual
  shops between pods with Ghostferry:
  [Shard balancing: moving shops with zero downtime](https://shopify.engineering/mysql-database-shard-balancing-terabyte-scale).
- **Vitess** routes by *vindexes*; a lookup vindex is a directory table from a column value to a
  keyspace ID, used when the shard cannot be computed from the key:
  [Vitess vindexes](https://vitess.io/docs/reference/features/vindexes/).
- **Pinterest** puts the shard ID inside every object ID and maps its logical shards to MySQL
  hosts in configuration:
  [Sharding Pinterest](https://medium.com/pinterest-engineering/sharding-pinterest-how-we-scaled-our-mysql-fleet-3f341e96ca6f).
- **Vimeo** put consistent hashing with bounded loads into HAProxy:
  [Google Research blog](https://research.google/blog/consistent-hashing-with-bounded-loads/).

!!! tip "Principal's lens"
    - **The shard key is a business decision disguised as a technical one.** It decides tenant
      isolation, noisy-neighbor blast radius, data residency (EU tenants on EU shards), and which
      features will be expensive. Choose it with product and compliance in the room.
    - **Add a level of indirection.** Map keys → logical partitions (many, fixed) → physical
      hosts (a mutable directory). Moving a logical partition is then a metadata change plus a
      copy, and you can move a single noisy tenant without resharding everything.
    - **Shard late, but prepare early.** A tenant or owner ID in every table and every index
      prefix costs nothing in year one and saves quarters later. Physical sharding should wait
      until vertical scaling and functional partitioning are exhausted, because it permanently
      taxes every new feature.
    - **Resharding is a product launch.** It needs a plan, metrics, shadow verification, staged
      rollout and rollback, often over months. Staff it that way, and make "how do we reshard
      next time" part of the design.
    - **Watch the operational surface.** 500 shards means 500 backups, 500 failovers and 500
      upgrade steps. Automation (Vitess-style tooling, managed services) is part of the
      architecture, not an afterthought.

## Interview angle

Partitioning is a follow-up in nearly every design: "your table has 10B rows, now what?" Strong
answers:

- Estimate first: data size and write QPS against single-node limits, which gives the number of
  partitions needed, with headroom.
- Choose the **partition key from access patterns** and check it for skew: who is the biggest
  tenant or the hottest key?
- Choose **hash vs range** and justify it, and use compound keys when you need range scans within
  an entity.
- Explain **consistent hashing with vnodes** crisply, including why it beats `mod N` (quantify
  the movement).
- Address **hot keys, secondary indexes, cross-shard queries and resharding** without being
  prompted.

Sample questions:

1. Design the sharding scheme for a multi-tenant SaaS database where one tenant is 30% of the load.
   (A directory with a pinned shard for that tenant is the usual answer; explain how you move it.)
2. Explain consistent hashing. Why do we need virtual nodes, and how many?
3. How would you reshard a live 64-shard MySQL fleet to 256 shards with no downtime?
4. A query needs "all orders with status = FAILED in the last hour" but orders are sharded by
   customer. Options?
5. How do you enforce globally unique usernames when users are sharded by user ID?

Related case studies: [Key-Value Store](../case-studies/key-value-store.md),
[Distributed Cache](../case-studies/distributed-cache.md),
[Chat System](../case-studies/chat-system.md),
[Distributed Message Queue](../case-studies/distributed-message-queue.md).

## Check yourself

??? question "You go from 20 to 21 cache servers using hash mod N. Roughly what hit ratio do you have right after the change, and what would consistent hashing give?"
    With `mod N`, a key keeps its server only about 1/21 of the time, so roughly 95% of keys move
    and the hit ratio briefly drops to about 5% of its previous value: a miss storm. With
    consistent hashing, only about 1/21 ≈ 5% of keys move, so you keep about 95% of hits.

??? question "Why do virtual nodes improve balance, and why not use 10,000 per node?"
    A node's load becomes a sum of many small random arcs, so the relative deviation falls like
    1/√V (about 10% at V = 100). Very high V inflates ring metadata and lookup cost, multiplies
    the number of ranges to stream during rebalancing, and creates more distinct replica sets,
    which raises the chance that correlated failures take out every replica of some range. Smart
    token allocation gets good balance at low V.

??? question "When would you choose jump consistent hash over a ring, and when can't you?"
    Choose it for sharded storage where buckets are numbered and only grow (each bucket is a
    replicated shard). It uses no memory, balances perfectly and moves minimal data. You cannot
    use it when arbitrary nodes leave, as in a cache fleet with random failures, because it only
    supports adding or removing the highest-numbered bucket.

??? question "Local vs global secondary index: a query by email on a users table partitioned by user ID runs at 5K QPS. Which do you pick?"
    Global, or a separate email → user_id lookup table partitioned by email. A local index would
    scatter each of the 5K QPS to every partition, multiplying load by P and pushing latency
    toward the slowest partition's tail. Accept that the global index updates asynchronously, or
    write the lookup row in the same transaction or workflow as the user.

??? question "During resharding, why must double-writes and backfill be idempotent and version-checked?"
    The backfill copy of a row and a live double-write of the same row can arrive at the new
    shard in either order. Without a version check, an older backfilled copy can overwrite a
    newer live write and silently lose data. "Upsert if newer" makes them converge regardless
    of order, and makes retries safe.

??? question "When would you choose directory-based partitioning over hashing by tenant ID?"
    When individual tenants must be placed deliberately: one tenant is a large fraction of the
    load and needs its own shard, EU tenants must stay on EU shards, premium tenants get dedicated
    hardware, or you are migrating tenants one at a time between databases. Pure hashing cannot
    move one tenant without moving a whole range of others. If tenants are many, small and similar,
    hashing (or hashing into buckets) is simpler and has no directory to run.

??? question "The directory service is down for 10 minutes. What should still work?"
    Reads and writes for every existing tenant, served by routers from their cached copy of the
    directory; the shards still check ownership by version, so a stale cache cannot cause a wrong
    write. What stops is anything that changes the map: creating tenants (no placement) and moving
    them. If routers query the directory per request instead of caching it, the whole product is
    down, which is why the cache is part of the design rather than an optimization.

??? question "A router has a stale entry and sends tenant 42's write to shard A, which gave the tenant to shard B a minute ago. What prevents data loss?"
    Shard A's own ownership check. After the move, A's record says it no longer owns tenant 42
    (or owns it only at an older version), so it rejects the write with "wrong shard, current
    version v8". The router refreshes its entry and retries on B. The rejection must come from the
    shard, because the router cannot know its cache is stale.

??? question "A celebrity's follower-count key receives 50K increments/s, and a partition handles 1K writes/s. Design a fix."
    Salt the counter across at least 50 sub-keys, say 64 for headroom. Each increment goes to a
    random sub-key, and reads sum all 64, cached for a second or two since exact real-time counts
    are rarely needed. Alternatively, aggregate increments in memory or in a stream processor and
    flush batched deltas every second, which turns 50K writes/s into one write/s per aggregator.

## Further reading

- [Consistent Hashing and Random Trees — Karger et al., STOC 1997](https://dl.acm.org/doi/10.1145/258533.258660)
- [A Fast, Minimal Memory, Consistent Hash Algorithm (jump hash) — Lamping and Veach](https://arxiv.org/abs/1406.2294)
- [Maglev: A Fast and Reliable Software Network Load Balancer — NSDI '16](https://www.usenix.org/conference/nsdi16/technical-sessions/presentation/eisenbud)
- [Consistent Hashing with Bounded Loads — Google Research](https://research.google/blog/consistent-hashing-with-bounded-loads/)
- [Rendezvous hashing — overview](https://en.wikipedia.org/wiki/Rendezvous_hashing)
- [Herding elephants: lessons learned from sharding Postgres at Notion](https://www.notion.com/blog/sharding-postgres-at-notion)
- [How Figma's databases team lived to tell the scale](https://www.figma.com/blog/how-figmas-databases-team-lived-to-tell-the-scale/)
- [Shard balancing at Shopify: moving shops with zero downtime](https://shopify.engineering/mysql-database-shard-balancing-terabyte-scale)
- [Vitess vindexes](https://vitess.io/docs/reference/features/vindexes/)
- [Bigtable: A Distributed Storage System for Structured Data, OSDI 2006](https://research.google/pubs/bigtable-a-distributed-storage-system-for-structured-data/) (section 5.1, tablet location hierarchy)
- [DynamoDB burst and adaptive capacity](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/burst-adaptive-capacity.html)
