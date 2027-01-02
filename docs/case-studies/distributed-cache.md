# Design a Distributed Cache

!!! abstract "The problem in one minute"
    Design a Memcached- or Redis-Cluster-like service that holds terabytes of hot data in RAM across
    dozens to hundreds of nodes and answers millions of lookups per second at sub-millisecond latency,
    shielding databases that could never take that load. The mechanics (hash the key to a shard, keep a
    replica, evict when full) fit on a slide. The real design work is in what happens at the edges:
    **resharding without a miss storm, hot keys that melt one node, thundering herds on expiry, cold
    restarts, and stale data** after the database changes. The core trade-off: a cache buys latency and
    database offload at the cost of a second copy of the truth that can be **stale, cold or lost**, and once
    your hit ratio is load-bearing, the cache is no longer optional infrastructure but part of your
    availability story.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
| --- | --- | --- |
| Pure cache or primary data store? | Pure cache: every value can be recomputed from a database | Durability not required; losing a node is a capacity event, not data loss |
| Data types? | Opaque blobs (strings) plus a few structures (counters, sets) | Memory layout; Redis-like vs Memcached-like |
| Workload? | 5M reads/s and 500K writes/s at peak; read-heavy but not read-only | Shard count, replication |
| Working set? | ~10 TB of values, average 1 KB, ~10 billion items | Memory sizing |
| Latency target? | p99 < 1 ms server-side, < 2–3 ms client-observed in the same zone | Single-hop routing, no disk |
| Consistency expectations? | Eventual, bounded staleness (seconds); some keys need read-after-write for the writer | Invalidation design |
| Multi-region? | 3 regions, each with its own cache tier; database replicated from a primary region | Cross-region invalidation |
| Tenancy? | Shared platform for many services | Isolation, quotas, key namespaces |

## 2. Requirements

**Functional**

- `get`, `set` with TTL, `delete`, multi-get, atomic `incr`, compare-and-set (CAS).
- Namespaces per service; per-namespace memory quotas and eviction policy.
- Online scaling: add or remove nodes without downtime.

**Non-functional**

- **Latency:** sub-millisecond server-side at p99.
- **Throughput:** millions of operations per second, scaling linearly with nodes.
- **Availability:** losing a node, or a zone, must not cause a database overload.
- **Hit ratio:** ≥ 99% for the main namespaces (the database is sized for that, see section 3).
- **Staleness:** cached values converge to the database within seconds after a write.

**Out of scope:** persistence guarantees (no AOF/RDB durability promises), transactions across keys,
and search inside values.

## 3. Back-of-the-envelope estimates

**Memory.** 10 billion items × (1 KB value + ~50 B key + ~50–100 B per-item overhead for headers,
hash-table entry and pointers):

$$
10^{10} \times \sim 1.15 \text{ KB} \approx 11.5 \text{ TB}
$$

Add ~25% for allocator fragmentation and headroom: **~15 TB of RAM** for one copy. At ~200 GB usable per
256 GB node: \( 15{,}000 / 200 = 75 \) **primary nodes**. With one replica each: **150 nodes**.

**Throughput per node.** \( 5.5 \times 10^6 \text{ ops/s} / 75 \approx 73{,}000 \) ops/s per primary,
comfortably within the ~100K+ simple operations per second a single Redis process handles, and far below
what a multi-threaded Memcached server handles. Memory, not CPU, is what sizes this cluster.

**Network.** \( 5.5 \times 10^6 \times 1.1 \text{ KB} \approx 6 \text{ GB/s} \approx 48 \text{ Gbps} \)
cluster-wide, or ~80 MB/s per node. Fine on average; not fine for a hot key (below).

**The number that matters most: hit ratio vs database capacity.** Suppose the databases behind the cache
can serve 60K reads/s in total.

| Hit ratio | Misses at 5M reads/s | Database load |
| --- | --- | --- |
| 99.5% | 25K/s | 42% of capacity |
| 99% | 50K/s | 83% |
| 98% | 100K/s | **167% — overload** |
| 90% (after losing 10% of nodes, cold) | 500K/s | **8x capacity — outage** |

A one-point drop in hit ratio doubles database load. That is why **cold starts, resharding and node loss
are the real design problems**, and why the cache's availability is part of the database's availability.

**Hot key.** A celebrity profile read 300K times per second at 1 KB is 300 MB/s (2.4 Gbps) and 300K ops/s
on one shard: roughly 3x what a ~100K ops/s node can serve, on top of its normal load. Hashing does not help; the key lives on one node.

## 4. API design

A text or binary protocol over persistent TCP connections (Memcached and Redis protocols are both
simple and pipelined). The client library exposes:

```text
get(key)                         -> value | miss
get_multi([k1, k2, ...])         -> {k: value}          # batched per shard, executed in parallel
set(key, value, ttl_s)           -> ok
add(key, value, ttl_s)           -> ok | exists          # only if absent (used for locks/leases)
cas(key, value, cas_token, ttl)  -> ok | conflict        # optimistic concurrency
delete(key)                      -> ok
incr(key, delta)                 -> new_value
lease_get(key)                   -> value | (miss, lease_token) | (miss, wait)
lease_set(key, value, token)     -> ok | invalid_token   # rejected if key was deleted since
```

Keys are namespaced (`svc:profile:v3:user:12345`); the **version segment** in the key lets you change
the value format without a flush: deploy code that reads `v4`, and `v3` entries age out. Values carry
the TTL; there is no "cache forever" in a cache that fronts mutable data.

## 5. Data model

Inside a node, the cache is a hash table from key to item, plus eviction metadata, plus a memory
allocator. The per-item header is the hidden cost at 10 billion items: every 8 bytes of overhead is 80 GB.

| Field | Size (typical) | Purpose |
| --- | --- | --- |
| Hash chain pointer | 8 B | Collision chain in the hash table |
| LRU prev/next pointers | 16 B | Eviction ordering (Memcached-style); Redis uses a 24-bit clock field and sampling instead |
| Expiry time | 4 B | TTL |
| CAS version | 8 B | Compare-and-set |
| Flags, key length, value length, refcount | ~8 B | Bookkeeping |
| Key bytes + value bytes | variable | Payload |

**Cluster metadata** (which shard owns which keys, who is primary, which replicas exist) is small and
changes rarely. It lives in a strongly consistent configuration store (ZooKeeper/etcd-style, see
[Chubby and ZooKeeper](../papers/chubby-zookeeper.md)) or, in Redis Cluster's case, in the nodes
themselves, propagated by gossip with an epoch number to resolve conflicts.

## 6. High-level design

```mermaid
flowchart TB
    subgraph App["Application tier"]
        S1["Service + smart client<br/>slot map cached"]
        S2["Service + sidecar proxy<br/>(mcrouter / Envoy style)"]
    end
    Cfg["Config service<br/>slot map, membership, epochs"]
    subgraph Cluster["Cache cluster in one region"]
        subgraph Sh1["Shard A (slots 0-5460)"]
            A1["Primary A"]
            A2["Replica A (other zone)"]
        end
        subgraph Sh2["Shard B (slots 5461-10922)"]
            B1["Primary B"]
            B2["Replica B (other zone)"]
        end
        subgraph Sh3["Shard C (slots 10923-16383)"]
            C1["Primary C"]
            C2["Replica C (other zone)"]
        end
    end
    DB[("Database primary")]
    CDC["Invalidation pipeline<br/>tails DB change log"]
    S1 -->|"get/set direct"| A1
    S1 --> B1
    S2 --> C1
    A1 -->|"async replication"| A2
    B1 --> B2
    C1 --> C2
    Cfg -.->|"push slot map"| S1
    Cfg -.-> S2
    S1 -->|"on miss"| DB
    DB --> CDC
    CDC -->|"delete keys"| A1
```

**Read path (cache-aside).** The client hashes the key to a slot, looks up the slot's primary in its
cached slot map, and sends `get`. On a hit (99%+), done in one round trip (~0.5 ms in-zone). On a miss,
the client obtains a **lease** (section 7.5), reads the database, and fills the cache with `lease_set`.

**Write path.** The application writes to the database first, then **deletes** (not sets) the cache key.
Independently, the invalidation pipeline tails the database's change log and deletes affected keys in
every region, which covers writers that forgot, crashed between the two steps, or live in another region.

## 7. Deep dives

### 7.1 Sharding: modulo, consistent hashing or hash slots

| Scheme | How it maps | Keys moved when N → N+1 | Operational notes |
| --- | --- | --- | --- |
| `hash(key) mod N` | Direct | ~\( N/(N+1) \), nearly all keys | Unusable for caches: scaling causes a near-total miss storm |
| Consistent hashing with virtual nodes (Ketama) | Key to the next point clockwise on a ring; each node owns 100–200 points | ~\( 1/(N+1) \) | Client-side only, no coordination; mapping depends on every client having the same node list |
| Fixed hash slots (Redis Cluster) | `CRC16(key) mod 16384` → slot; slot → node via a table | Only the slots you choose to move | Explicit, observable ownership; moves are planned slot by slot; needs a protocol for in-flight moves |
| Directory / range map | Lookup table key-range → node | Whatever you reassign | Flexible but the directory is a dependency |

**Decision: fixed hash slots.** Consistent hashing minimizes movement, but the mapping is implicit:
every client must agree on the exact membership list, and you cannot move "just the hot part" of a
node. With slots, the unit of ownership is explicit, you can move one slot at a time with throttling, and
the slot table is a small piece of metadata (16,384 entries) that every client can cache. Redis Cluster
uses 16,384 slots; its author has explained that the number keeps the per-node slot bitmap in gossip
heartbeats at 2 KB while clusters are not expected to exceed roughly 1,000 primaries.

**Hash tags.** Multi-key operations need keys on the same shard. Redis hashes only the substring inside
`{...}`, so `{user:42}:profile` and `{user:42}:settings` land in the same slot. Use sparingly: a popular
tag recreates a hot shard. The [consistent hashing lab](../labs/consistent-hashing.md) shows how virtual
nodes smooth load and how many keys move when a node joins.

### 7.2 Client-side vs proxy routing

| | Smart client | Proxy tier (twemproxy, mcrouter) | Sidecar proxy |
| --- | --- | --- | --- |
| Hops | 1 | 2 (client → proxy → cache) | 1 network hop + local loopback |
| Latency added | None | ~0.2–0.5 ms per extra hop | Tens of µs |
| Connection count | Clients × nodes (can reach hundreds of thousands) | Proxies multiplex: far fewer connections to cache nodes | Per host, multiplexed |
| Topology changes | Every client library must handle redirects and slot maps, in every language | Only proxies need to know | Only sidecars need to know |
| Features | Whatever each library implements | Central place for replication to pools, failover, shadowing, prefix routing | Same as proxy |
| Failure mode | Library bugs spread across all services | Proxy tier is a new tier to run and scale | Sidecar resource use on every host |

At large scale, **connection count** often decides it: 20,000 application processes × 150 cache nodes =
3 million connections, each consuming memory and file descriptors on the cache nodes. Facebook built
mcrouter for this reason among others (routing, pools, failover, connection pooling). **Decision:** smart
clients for the few latency-critical services written in one language; a sidecar or proxy for everyone
else.

**Resharding with slots** (Redis Cluster style): when slot 7000 moves from B to D, B marks it
`MIGRATING` and D marks it `IMPORTING`; keys move in batches. Requests show the protocol:

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant B as Node B (old owner)
    participant D as Node D (new owner)
    C->>B: GET user:9 (slot 7000)
    alt key not yet moved
        B-->>C: value
    else key already moved
        B-->>C: ASK 7000 node D
        C->>D: ASKING then GET user:9
        D-->>C: value
    end
    Note over B,D: All keys moved, slot ownership updated with a new epoch
    C->>B: GET user:9
    B-->>C: MOVED 7000 node D
    C->>C: update cached slot map
    C->>D: GET user:9
```

`ASK` is a one-time redirect during migration; `MOVED` means "update your map permanently".

Moving key by key has known weak spots: multi-key commands fail while their keys are split between two nodes,
and an interrupted migration leaves a half-moved slot. [Valkey 9.0](https://www.infoq.com/news/2025/11/valkey-9-atomic-migration)
(October 2025) and [Redis 8.4](https://redis.io/docs/latest/commands/cluster-migration/) added **atomic slot migration**: the source streams the whole slot and its ongoing
writes to the target, then ownership switches in one step, so clients only ever see `MOVED`.

### 7.3 Replication and failover

Each shard has a primary and one or two replicas in **different zones**, replicated asynchronously.

- **Failure detection:** nodes ping each other; a node suspected by one peer is `PFAIL`; when a majority of
  primaries agree, it becomes `FAIL` and a replica is promoted with a higher **config epoch** that wins
  any conflict. Alternatively, an external control plane (Sentinel, or your own orchestrator) does the
  detection and promotion.
- **Write loss window:** with async replication, writes acknowledged by the old primary but not yet
  replicated are lost on failover. For a pure cache, that is acceptable *if* lost writes were deletes
  that the invalidation pipeline will replay, and dangerous if they were `set`s of fresher values
  (the replica serves an older value until TTL). `WAIT n` can make a write wait for replicas, at a
  latency cost.
- **Split brain:** a primary isolated in a minority network partition keeps accepting writes until it
  notices it cannot see a majority (`node_timeout`), then stops. Writes in that window are lost.
- **Do you even need replicas?** For a pure cache, replicas buy **warm failover** (no hit-ratio dip) and
  **read capacity**, at the cost of 2x memory. The alternative is a **gutter pool**: a small set of idle
  servers that temporarily absorb the traffic of failed nodes with short TTLs, which Facebook described as
  much cheaper than replicating everything. Choose replicas for namespaces whose miss traffic the database
  cannot absorb; choose gutter or nothing for the rest.

### 7.4 Eviction and memory management

**Eviction policies.**

| Policy | Mechanism | Good for | Weakness |
| --- | --- | --- | --- |
| LRU (exact) | Doubly linked list, move to head on access | Recency-skewed workloads | Pointer overhead; lock contention on every hit; a single scan flushes the cache |
| Approximated LRU (Redis) | Sample N keys (default 5), evict the oldest among them; a pool of good candidates carries over | Low memory overhead | Slightly worse hit ratio than exact LRU |
| LFU with decay (Redis 4.0+) | 8-bit logarithmic (Morris-style) counter per key, decayed over time | Stable popularity, scan resistance | Slow to adapt to new hot items without decay tuning |
| Segmented LRU (Memcached's modern LRU) | HOT, WARM and COLD segments; items must be hit twice to be promoted to WARM | Scan resistance, less lock churn | More tuning knobs |
| W-TinyLFU (Caffeine) | Small window LRU plus a frequency sketch that admits newcomers only if more popular than the victim | Best hit ratio across mixed workloads in published benchmarks | More complex; typically in-process caches |
| TTL-only | Expire by time, evict only when full | Data with natural lifetimes | Memory wasted on dead keys until reclaimed |

The [cache eviction lab](../labs/cache-eviction.md) lets you run LRU, LFU and FIFO on the same trace and
watch the hit ratios diverge on scan-heavy and skewed workloads.

**TTL reclamation** matters as much as eviction: an expired key still occupies memory until something
notices. Redis expires lazily on access plus an active sampler; Memcached's LRU crawler reclaims expired
items in the background. Twitter's analysis of its production cache clusters (OSDI 2020) highlighted how
strongly TTLs and write-heavy workloads shape memory use, contrary to the common read-mostly assumption.

**Memory allocation: slabs and fragmentation.** Memcached preallocates 1 MB **pages** and splits each into
fixed-size **chunks** for a **slab class** (chunk sizes grow by a factor of 1.25: 96 B, 120 B, 152 B, …).
An item goes into the smallest chunk that fits.

- **Internal fragmentation:** a 610-byte item lands in a 752-byte chunk and wastes ~19%. Tune the growth factor to
  your value-size distribution.
- **Slab calcification:** pages assigned to the 1 KB class stay there even if the workload shifts to
  10 KB values; the 10 KB class then evicts aggressively while memory sits idle elsewhere. Modern
  Memcached rebalances pages between classes in the background (slab automove).
- Redis uses a general allocator (jemalloc) instead, which avoids calcification but suffers **external
  fragmentation** after many deletes of mixed sizes. Watch `mem_fragmentation_ratio`; active
  defragmentation moves values to compact memory at some CPU cost.

### 7.5 Thundering herds, hot keys and cold caches

**Thundering herd on a miss.** A popular key expires; 10,000 concurrent requests miss and all query the
database. Fixes, from simplest to strongest:

- **Leases** (Facebook's memcache design): the first miss gets a lease token; others get "wait and retry
  shortly". Only the token holder may fill the key, and a `delete` invalidates outstanding tokens, which
  also prevents stale sets (section 7.6).
- **Request coalescing** in the client or proxy: concurrent misses for the same key in one process share
  one database call.
- **Probabilistic early refresh** (the XFetch approach): each reader refreshes early with a probability
  that rises as expiry approaches, so one reader refreshes before the herd forms.
- **Serve stale while revalidating**: keep the expired value briefly and serve it while one worker refreshes.

**Hot keys.** Detect them with client-side sampling or a top-K sketch ([count-min sketch](../building-blocks/probabilistic.md))
in the proxy. Mitigate:

| Technique | How | Cost |
| --- | --- | --- |
| Local L1 cache | Cache hot keys in-process for 1–5 s | Staleness of up to the L1 TTL; memory on every host |
| Key replication | Store `key#0 … key#N-1` on different shards; readers pick one at random | N-fold writes and invalidations |
| Read from replicas | Spread reads of hot shards across replicas | Replica lag; only helps reads |
| Split the value | Break a huge value (a 1 MB list) into pages | Application change |

For hot **writes** (a global counter), batch increments locally and flush periodically, or shard the
counter into N sub-counters summed on read.

**Cold cache.** A new cluster, a new region, or a flushed namespace starts at 0% hit ratio, which from
section 3 is an 80x overload. Techniques: **warm from a peer** (on a miss in the cold cluster, read from a
warm cluster before the database, as Facebook described for new clusters); **replay recent keys** from
access logs; **shift traffic gradually** (1% → 10% → 50%) while watching database load; and never flush
a large namespace in one step; bump the key version and let traffic warm the new version progressively.

### 7.6 Consistency with the database and across regions

**The classic race with cache-aside.**

```mermaid
sequenceDiagram
    autonumber
    participant R as Reader
    participant W as Writer
    participant Ca as Cache
    participant DB as Database
    R->>Ca: get k
    Ca-->>R: miss
    R->>DB: read k
    DB-->>R: v1
    W->>DB: update k to v2
    W->>Ca: delete k
    R->>Ca: set k v1
    Note over Ca: Stale v1 cached until TTL. Leases fix this - the delete voids the reader token, so set k v1 is rejected
```

Patterns compared:

| Pattern | Write behavior | Staleness risk | Notes |
| --- | --- | --- | --- |
| Cache-aside, update cache on write | Write DB, then `set` | High: concurrent writers can interleave and leave the older value | Avoid |
| Cache-aside, delete on write | Write DB, then `delete` | The race above; small window | Add leases or short TTLs |
| Delete + lease | As above, `lease_set` rejected after a delete | Very small | Facebook's approach |
| Write-through | Cache layer writes DB and cache together | Low for single-writer paths | Cache becomes part of the write path's availability |
| Versioned values + CAS | Store DB row version with value; only replace with higher version | Very low | Needs a version column in the DB |
| CDC-driven invalidation | Tail the DB change log, delete keys | Bounded by pipeline lag | Catches every writer, including scripts and other services |

**Decision:** delete-on-write with leases for correctness of the common path, **plus CDC-driven
invalidation** as the backstop, plus **TTLs everywhere** as the last line of defense against any bug.

**Multi-region.** The database primary is in region 1; regions 2 and 3 have read replicas and their own
caches. A write in region 1 must invalidate caches in all regions, but **not before** each region's
database replica has applied the write, or region 2 will re-fill its cache from a stale replica.

```mermaid
sequenceDiagram
    autonumber
    participant W as Writer (region 1)
    participant P as DB primary (region 1)
    participant R2 as DB replica (region 2)
    participant I2 as Invalidator (region 2)
    participant C2 as Cache (region 2)
    W->>P: update row k
    P-->>R2: replicate change (async, ~100 ms+)
    R2->>R2: apply change
    R2-->>I2: change log entry for k
    I2->>C2: delete k
    Note over I2,C2: Invalidation is driven by the replica's own log, so it never precedes the data
```

Driving invalidation from **each region's replica log** (rather than broadcasting deletes from the writer)
guarantees ordering: by the time region 2 deletes `k`, its replica already has the new value. For the
writer's own read-after-write in a non-primary region, Facebook's design used a **remote marker**: the
writer sets a marker in its region's cache, and reads that see the marker go to the primary region until
replication catches up.

## 8. Scaling and evolution

| Stage | Load | Shape | What breaks first |
| --- | --- | --- | --- |
| v1 | 50K ops/s | 1 primary + 1 replica per service, client-side `mod N` hashing | Adding a node flushes the cache (modulo), first big miss storm |
| v2 | 500K ops/s | Shared cluster with hash slots or consistent hashing, smart clients, TTLs, delete-on-write | Hot keys, thundering herds, connection counts, noisy neighbors |
| v3 | 5M ops/s | Proxy/sidecar routing, leases, per-namespace pools (separate pools for different access patterns), gutter pool, CDC invalidation | Multi-region staleness, cold starts of new regions, memory cost |
| v4 | 50M+ ops/s, multi-region | Regional pools with replica-driven invalidation, tiered memory (RAM + flash for large cold values), cache-as-a-platform with quotas and cost attribution | Organizational: ownership of keys, schemas and hit-ratio SLOs per team |

Separating workloads into **pools** is underrated: a pool of small, frequently changing keys and a pool
of large, rarely changing values have different eviction and memory behavior; mixing them makes both
worse.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
| --- | --- | --- | --- |
| Single node loss | 1/N of keys miss until failover or warm-up | Node health, shard hit ratio | Replica promotion, gutter pool, DB headroom for 1/N misses |
| Zone loss | Up to 1/3 of nodes gone at once | Zone health | Replicas in other zones; DB load-shedding; serve stale where acceptable |
| Thundering herd on a hot key expiry | DB spike, latency, possible DB outage | DB QPS per query pattern | Leases, coalescing, early refresh, jittered TTLs |
| Hot key | One node saturated, its other keys slow | Per-key/top-K metrics, per-node CPU skew | L1 cache, key replication, read from replicas |
| Mass expiry (same TTL set during warm-up) | Synchronized misses hours later | Periodic miss spikes | Add random jitter (e.g., ±10%) to TTLs |
| Stale data after write | Users see old values | Consistency sampling (compare cache vs DB) | Delete + leases, CDC invalidation, TTL |
| Invalidation pipeline lag | Staleness grows | Pipeline lag SLI | Alert, scale consumers; TTLs bound worst case |
| Memory fragmentation / slab calcification | Hit ratio drops while memory looks "full" | Fragmentation ratio, per-slab eviction rates | Slab automove, active defrag, restart with warm-up |
| Resharding miss storm | DB overload during scaling | Miss rate during migration | Slot-by-slot moves with throttling; migrate keys, do not drop them |
| Split brain during network partition | Lost writes, stale values | Epoch conflicts | Majority-based failover, minority primaries stop writes, TTLs |
| Cache used as a database | Data loss on eviction or restart | Audit of namespaces without a backing store | Policy: anything that must persist goes to a durable store |

## 10. Trade-offs and alternatives

| Decision | Options | Lean toward |
| --- | --- | --- |
| Memcached vs Redis | Memcached: multi-threaded, simple blobs, slab allocator, no replication built in. Redis: rich data structures, replication, cluster mode, mostly single-threaded command execution | Memcached for huge, simple look-aside caches; Redis when you need structures (sorted sets for [leaderboards](leaderboard-top-k.md), counters for [rate limiting](rate-limiter.md)) or built-in replication |
| Redis vs Valkey | Redis left the BSD license in 2024; Redis 8 (2025) is offered under RSALv2, SSPLv1 or AGPLv3 ([licenses](https://redis.io/legal/licenses/)). [Valkey](https://valkey.io/) is the BSD-licensed fork of Redis 7.2 under the Linux Foundation | Same protocol and cluster model, so this design fits both. Decide on license, managed-service support and the newer features you need, which now differ |
| In-process vs remote cache | In-process: ~100 ns, no network, but duplicated per host and hard to invalidate | Both: small L1 in-process with short TTL for the hottest keys, remote L2 for the rest |
| Replicas vs gutter pool | Replicas: warm failover, 2x memory. Gutter: cheap, cold failover | Replicas where the DB cannot absorb a node's misses |
| Look-aside vs read-through | Look-aside: app controls fills, any data source. Read-through: cache loads from DB itself | Look-aside for flexibility; read-through when you want one team to own caching logic |
| Strong consistency | Possible with write-through + versions + synchronous replication | Rarely worth it for a cache; if you need it, you probably need a database with a good buffer pool |

See [caching](../building-blocks/caching.md) for the general patterns and
[TAO and Memcache at Facebook](../papers/tao-memcache.md) for the canonical large-scale deployment.

!!! tip "Principal's lens"
    - **A cache with a load-bearing hit ratio is a database tier you forgot to plan for.** Document the
      minimum hit ratio the database needs, alert on it, and load-test what happens at 0% for one shard
      and for one zone.
    - **Cold start is a design requirement**, not an incident. Every new region, every flush, every
      resharding must have a warm-up plan with gradual traffic shifting.
    - **Invalidation is the hard part, so make it someone's job.** CDC-driven invalidation owned by the
      platform beats hoping every service remembers to delete keys correctly.
    - **Prefer TTLs everywhere.** A bug in invalidation with a 1-hour TTL is an annoyance; the same bug
      with no TTL is permanent corruption that only a flush (and a miss storm) fixes.
    - **Cost is memory.** At tens of terabytes, per-item overhead, value encoding (compress large values),
      and evicting low-value namespaces are worth real engineering. Attribute memory per namespace so
      teams see what their cache costs.

## 11. Interview follow-ups

??? question "Why not just use hash(key) mod N?"
    Changing N remaps almost every key: going from 100 to 101 nodes moves ~99% of keys, so the hit ratio
    collapses and the database receives nearly the full read load. Consistent hashing or hash slots move
    only ~1/N of keys, and slots let you move them gradually.

??? question "How does a client find the right node when a slot is moving?"
    The old owner serves keys it still has; for keys already moved it replies `ASK` with the new node, and
    the client retries there once with an `ASKING` prefix. When the move finishes, the old owner replies
    `MOVED`, and the client updates its cached slot map. With atomic slot migration (Valkey 9.0, Redis 8.4) the
    `ASK` phase disappears: the old owner serves the slot until ownership switches.
    Proxies hide all of this from applications.

??? question "A key gets 1 million reads per second. What do you do?"
    Confirm with a top-K sketch, then cache it in-process for 1–5 seconds (cuts remote reads by orders of
    magnitude, at the cost of that much staleness). If more is needed, replicate it as `key#0..key#N` across
    shards and read a random copy, and read from replicas. For writes to such a key, batch or shard the
    value.

??? question "Explain the stale-set race in cache-aside and how to fix it."
    A reader misses and reads v1 from the DB; a writer updates to v2 and deletes the key; the reader then
    sets v1, which stays until TTL. Leases fix it: the miss returns a token, the delete invalidates the
    token, and the reader's set with an invalid token is rejected. Versioned CAS sets are an alternative.

??? question "What happens when a cache node in a 100-node cluster dies?"
    1% of keys miss. With replicas, a replica is promoted within seconds to tens of seconds (detection
    timeout, e.g. Redis Cluster's `cluster-node-timeout` of 15 s by default, plus election),
    and the miss spike is small. Without replicas, those requests go to the database (1% of 5M = 50K/s
    extra, which may be the whole DB's headroom) until a gutter pool or replacement warms. Size the
    database for at least one node's misses, or have replicas.

??? question "How do you keep caches in three regions consistent with a single primary database?"
    Invalidate in each region from that region's database replica change log, so deletes never precede
    the replicated data. Use TTLs to bound staleness from pipeline bugs, and remote markers (or
    read-from-primary) for a user's read-after-write in non-primary regions.

??? question "When would you use Redis with persistence as a primary store?"
    For data that is naturally in-memory, small, and tolerant of losing the last second of writes, such as
    session state or rate-limiter counters, with AOF persistence and replicas. Not for data you cannot
    lose or reconstruct: async replication and fsync-per-second persistence both have loss windows.

## References

- Nishtala et al. — [Scaling Memcache at Facebook (NSDI 2013)](https://www.usenix.org/conference/nsdi13/technical-sessions/presentation/nishtala)
- Redis docs — [Redis Cluster specification](https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/), [Scaling with Redis Cluster](https://redis.io/docs/latest/operate/oss_and_stack/management/scaling/), [Key eviction](https://redis.io/docs/latest/develop/reference/eviction/)
- Memcached blog — [Replacing the cache replacement algorithm in memcached (modern LRU)](https://memcached.org/blog/modern-lru/)
- Yang et al. — [A large scale analysis of hundreds of in-memory cache clusters at Twitter (OSDI 2020)](https://www.usenix.org/conference/osdi20/presentation/yang)
- Vattani, Chierichetti, Lowenstein — [Optimal Probabilistic Cache Stampede Prevention (VLDB 2015)](https://www.vldb.org/pvldb/vol8/p886-vattani.pdf)
- [mcrouter](https://github.com/facebook/mcrouter) and [twemproxy](https://github.com/twitter/twemproxy) — production cache routing proxies
- Caffeine wiki — [Design (W-TinyLFU)](https://github.com/ben-manes/caffeine/wiki/Design)

**Related pages on this site:** [Caching](../building-blocks/caching.md) ·
[Cache eviction lab](../labs/cache-eviction.md) · [Consistent hashing lab](../labs/consistent-hashing.md) ·
[Partitioning and consistent hashing](../building-blocks/partitioning.md) · [Replication](../building-blocks/replication.md) ·
[TAO and Memcache at Facebook](../papers/tao-memcache.md) · [Key-value store](key-value-store.md) ·
[Probabilistic data structures](../building-blocks/probabilistic.md) · [Consistency models](../distributed/consistency-models.md)
