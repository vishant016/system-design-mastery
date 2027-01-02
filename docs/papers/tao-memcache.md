# Memcache and TAO at Facebook

!!! abstract "Why read this"
    These two 2013 papers are the most detailed public account of running a cache in front of a
    relational database at planetary scale. *Scaling Memcache at Facebook* shows how a simple
    look-aside cache grows into a system handling billions of requests per second, and every problem
    it hits along the way: thundering herds, stale sets, incast congestion, failed cache servers,
    cold clusters, and cross-region replication lag. *TAO* shows what Facebook built next: a
    graph-aware, write-through caching layer that moved the cache logic out of clients and into the
    cache itself. Read them together to learn the hard parts of [caching](../building-blocks/caching.md)
    that tutorials skip, and to see a principled case for **when to stop using a generic cache**.

**Papers:** Rajesh Nishtala, Hans Fugal, Steven Grimm, Marc Kwiatkowski, Herman Lee, Harry C. Li,
Ryan McElroy, Mike Paleczny, Daniel Peek, Paul Saab, David Stafford, Tony Tung, Venkateshwaran
Venkataramani. *Scaling Memcache at Facebook.* NSDI 2013. Nathan Bronson, Zach Amsden, George Cabrera,
Prasad Chakka, Peter Dimov, Hui Ding, Jack Ferris, Anthony Giardullo, Sachin Kulkarni, Harry Li, Mark
Marchukov, Dmitri Petrov, Lovro Puzar, Yee Jiun Song, Venkat Venkataramani. *TAO: Facebook's
Distributed Data Store for the Social Graph.* USENIX ATC 2013.

## Context — the problem they faced

Facebook's data lived in sharded MySQL, but rendering one page could touch hundreds of items: the
viewer's friends, their posts, likes, comments and privacy settings. The workload was overwhelmingly
reads, with very wide fan-out per request. No database fleet could serve that directly at acceptable
cost, so memcached sat in front of it. By 2013 the memcache deployment handled billions of requests per
second and held trillions of items, and TAO (which by then served the social graph) sustained about a
billion reads and millions of writes per second over a data set of many petabytes, with only about
0.2% of requests being writes.

Facebook ran multiple **frontend clusters** (web servers plus memcached) sharing a **storage
cluster** in each region, and multiple **regions** with one master region per MySQL shard and
asynchronous replication to the others. The memcache paper is organized around those three scales,
and its design philosophy is explicit: the probability of reading transiently stale data is a
parameter to tune, like latency, not a property to eliminate at any cost.

## Key ideas / architecture

### Memcache: a demand-filled look-aside cache

The basic pattern is the textbook **look-aside** (cache-aside) cache:

- **Read:** get the key from memcache; on a miss, query the database and set the value in memcache.
- **Write:** update the database, then **delete** the key from memcache.

Facebook deletes rather than updates on writes because deletes are idempotent: repeating or reordering
them cannot install a wrong value. Memcache is not the source of truth, so it may evict anything.

```mermaid
flowchart TB
    subgraph REGION["Region (master for some shards)"]
        subgraph FC1["Frontend cluster 1"]
            WS1["Web servers<br/>memcache client + mcrouter"]
            MC1["memcached pool"]
            G1["Gutter pool<br/>about 1% of servers"]
        end
        subgraph FC2["Frontend cluster 2"]
            WS2["Web servers"]
            MC2["memcached pool"]
        end
        RP["Regional pool<br/>shared by clusters"]
        subgraph SC["Storage cluster"]
            DB[("MySQL")]
            SQ["mcsqueal<br/>tails commit log"]
        end
    end
    WS1 -->|"get (UDP)"| MC1
    WS1 -->|"on miss: query"| DB
    WS1 -.->|"server down: retry"| G1
    WS1 --> RP
    DB --> SQ
    SQ -->|"batched deletes"| MC1
    SQ -->|"batched deletes"| MC2
```

### Inside a cluster: latency and load

**Fan-out and incast.** With hundreds of memcached servers per cluster, every web server talks to
nearly all of them within a short window. Clients build a dependency graph of a page's data and fetch
independent items in parallel batches. Gets use **UDP** (no per-connection memory; a dropped packet is
just a miss), while sets and deletes go over **TCP** through **mcrouter**, a local proxy that
coalesces connections. To avoid **incast congestion** at rack switches, clients cap outstanding
requests with a **sliding window** that grows on success and shrinks on loss, like TCP.

**Leases: one mechanism, two bugs fixed.** Look-aside caching has two classic failure modes:

- **Stale sets.** Client A misses and reads value v1 from the database. Before A sets it, client B
  updates the row to v2 and deletes the key. A then sets v1, and the cache holds stale data
  indefinitely.
- **Thundering herds.** A hot key is deleted (or expires) and thousands of concurrent readers all miss
  and all hit the database at once.

On a miss, memcached hands the client a **lease**, a 64-bit token bound to that key. The client must
present the token when it sets the value. A delete for the key invalidates outstanding tokens, so A's
late set of v1 is rejected. To tame herds, each server hands out at most one token per key every 10
seconds; other clients that miss during that window are told to wait briefly and retry, by which time
the lease holder has usually filled the cache within milliseconds. Over one week of measurements on
keys prone to herds, peak database query rate fell from 17K/s without leases to 1.3K/s with them. A
refinement lets a waiting client accept a recently deleted value marked as **stale** if the
application can tolerate it, rather than waiting at all.

```mermaid
sequenceDiagram
    participant A as Web server A
    participant B as Web server B
    participant M as memcached
    participant D as MySQL
    A->>M: get k
    M-->>A: miss + lease token T1
    A->>D: SELECT k (reads v1)
    B->>D: UPDATE k to v2
    B->>M: delete k (invalidates T1)
    A->>M: set k=v1 with token T1
    M-->>A: rejected, token invalid
    Note over M: stale set prevented
```

**Pools.** Keys with different size, churn and miss cost compete for memory, so each cluster is
split into pools: a default **wildcard** pool, pools tuned for cheap or expensive misses, and
**replicated** pools for small, extremely hot key sets. The replication argument is subtle: if clients
fetch 100 keys per request, splitting the keys across two servers still sends every request to both,
so per-server request rate does not drop; replicating the set and sending each request to one replica
halves it.

**Gutter: failing over without cascading.** When a get gets no response, the client assumes the server
is down and retries against a small **Gutter** pool (about 1% of the cluster's memcached servers). On a
Gutter miss it queries the database and fills Gutter, with short expiry and no invalidations. The paper
explains why it does not simply rehash the dead server's keys onto the survivors: key popularity is
skewed (one key can account for 20% of a server's requests), so rehashing could overload the next
server and cascade. Gutter reduced client-visible failures by 99% and converted 10 to 25% of failures
into hits each day.

### Within a region: invalidation and shared pools

**mcsqueal: invalidations from the commit log.** Web servers that write could delete keys themselves,
but that is unreliable (a crash after the commit leaves stale data) and inefficient. Instead, SQL
statements that modify data carry the memcache keys to invalidate, and a daemon called **mcsqueal**
on each database tails the commit log, extracts those deletes and broadcasts them to every frontend
cluster in the region. Deletes are batched to dedicated mcrouter instances in each cluster, which
fan them out; batching improved the median deletes per packet by 18 times. Because invalidations live
in the database's durable log, lost or misrouted ones can be replayed. Only about 4% of deletes
actually removed cached data, a reminder that invalidation traffic is mostly wasted work you pay for
correctness.

**Regional pools.** Replicating every key in every frontend cluster wastes memory for large, rarely
read items. Those go into a **regional pool** shared by all clusters in the region, trading extra
cross-cluster latency for memory.

**Cold cluster warmup.** A new cluster's clients fill misses from a warm cluster's memcache instead
of the databases, with a two-second hold-off on deletes to limit races, bringing it to full capacity
in hours instead of days.

### Across regions: replication lag and remote markers

Each MySQL shard has one master region; other regions hold asynchronous replicas. Two hazards follow:

- **Invalidating too early.** If a web server in the master region invalidates caches in a replica
  region immediately, a reader there may refill from the not-yet-updated replica database. Because
  mcsqueal runs on each database and emits deletes from the *replicated* commit stream, invalidations
  in a region arrive only after the data does.
- **Reading your own write from a non-master region.** A user who writes in a replica region and reads
  back may see the old value from the lagging local replica. Before writing, the web server sets a
  **remote marker** for the key in the regional pool, writes to the master (embedding the key and the
  marker for invalidation), and deletes the key locally. A later miss that finds the marker reads
  from the master region instead of the local replica. This trades cross-region latency on that miss
  for a much lower chance of stale reads.

### TAO: a graph-aware, write-through cache

By 2013 the social graph had moved to **TAO**, because the look-aside model had structural problems
for graph data:

- **Edge lists fit key-value caches badly.** Caching "all of user X's likes" as one value means any new
  like invalidates and reloads the whole list.
- **Control logic lives in clients that do not talk to each other**, so preventing herds and races
  requires mechanisms like leases bolted on from outside.
- **Read-after-write across regions is expensive**, needing remote markers.

TAO restricts the data model to two types, then puts the cache in charge of the database:

- **Objects:** `id -> (otype, key-value data)`. IDs are 64-bit and embed a shard ID.
- **Associations:** `(id1, atype, id2) -> (time, key-value data)`, typed directed edges. Many have
  an **inverse** type (a FRIEND edge in each direction, or AUTHORED and AUTHORED_BY).
- **Association lists:** all associations with a given `(id1, atype)`, sorted newest first by time.

The API is small and shaped by product queries: `assoc_add`, `assoc_delete`, `assoc_get` (by id2
set and optional time range), `assoc_count`, `assoc_range` (by position), and `assoc_time_range`,
with a per-type cap on results (typically 6,000) so clients page through long lists. Every association
is stored on the shard of its `id1`, so any list query is served by one server.

```mermaid
flowchart LR
    subgraph MASTER["Master region for shard S"]
        FM["Follower tiers"] --> LM["Leader tier"]
        LM --> DBM[("MySQL master")]
    end
    subgraph SLAVE["Replica region"]
        FS["Follower tiers"] --> LSR["Leader tier"]
        LSR --> DBS[("MySQL replica")]
    end
    CL["Web clients"] --> FS
    LSR -->|"writes forwarded"| LM
    DBM -->|"async replication<br/>plus invalidations and refills"| DBS
    DBS -->|"deliver cache messages"| LSR
    LSR -->|"invalidate or refill"| FS
```

**Leaders and followers.** Each region has one **leader tier** of cache servers and several **follower
tiers**. Clients talk only to a nearby follower tier. Followers forward misses and writes to the
leader responsible for that shard; only leaders talk to MySQL. Because a single leader mediates all
access to a shard in a region, it serializes concurrent writes and coalesces concurrent misses, which
solves herds inside the cache instead of in clients. Splitting into two levels keeps each tier small
(large tiers suffer hot spots and quadratic all-to-all connections) while read capacity grows by adding
follower tiers.

**Write-through with asynchronous invalidation.** A write goes follower, to leader, to the database. The
follower that issued the write is updated synchronously from the leader's reply, giving that user
**read-after-write within a tier**. Other followers receive invalidations (for objects) or **refills**
(for associations, because truncating a cached list on invalidation would throw away many edges)
asynchronously, with version numbers to discard out-of-order messages.

**Multi-region.** Writes in a replica region are forwarded by the local leader to the leader in the
shard's master region, which writes the master database. Cache-maintenance messages are embedded in the
MySQL replication stream and delivered in each region only after the transaction reaches the local
replica, the same principle as mcsqueal. Reads are always served within the region, so read latency
does not depend on inter-region distance. Consistency is **eventual**: the paper reports replicas
lagging the master by under 1 second 85% of the time, under 3 seconds 99% of the time, and under 10
seconds 99.8% of the time. For the few reads that need fresher data (for example, during
authentication), clients mark them **critical** and they are proxied to the master region.

Measured results: overall read hit rate was 96.4%, and leaders and followers fail over automatically
(followers fall back to the database directly when a leader is down, and writes are rerouted to another
leader-tier member).

## What was clever

1. **Leases.** A single token per key both prevents stale sets (a delete invalidates the token) and
   throttles herds (one token per key per interval). It is the cleanest fix for the two worst bugs in
   cache-aside, and it costs one extra field in the protocol.
2. **Invalidations from the database's commit log.** Driving cache deletes from the durable,
   replicated log makes invalidation reliable, replayable and correctly ordered relative to
   replication. This is [change data capture](../patterns/event-driven.md) used for cache coherence.
3. **Gutter instead of rehashing.** Isolating a failed server's load onto idle spare capacity, rather
   than redistributing it onto busy servers, is a small idea that prevents cascading failures caused by
   skewed key popularity.
4. **Treating staleness as a tunable parameter.** Stale values, warmup hold-offs and remote markers each
   accept a small, bounded window of staleness to avoid a large cost elsewhere. The team made those
   trades explicitly and measured them (for example, by sampling one in a million deletes and checking
   caches for leftovers).
5. **Restricting the data model to gain control.** TAO's narrow objects-and-associations API let the
   cache understand what it stores, so it can refill lists incrementally, serialize writes, coalesce
   misses and keep inverse edges in sync. Generality was traded for efficiency and correctness.

## What they got wrong or what changed later

- **Look-aside reached its limits for the graph.** The memcache paper itself describes the growing
  pile of client-side mechanisms (leases, remote markers, warmup hold-offs) needed to keep a generic
  cache correct. TAO exists because, for the social graph, moving that logic into a purpose-built
  cache was simpler than continuing to patch clients.
- **Mcsqueal came late.** The memcache paper notes that commit-log-driven invalidation was added after
  Facebook had already scaled to multiple regions; the paper explains why web-server-issued
  invalidations batch poorly and offer no recourse when a delete is lost or misrouted.
- **No atomicity for inverse edges.** TAO writes the inverse association on the id2 shard and then
  the forward one on the id1 shard without a transaction; failures leave "hanging" associations that
  an asynchronous job repairs. Facebook later published follow-up work on stronger guarantees across
  its read-optimized stores (FlightTracker, OSDI 2020) and on layering atomic read transactions over
  TAO (RAMP-TAO, VLDB 2021), which tells you the purely eventual model eventually became a product
  constraint.
- **Rare stale reads remain.** Both papers document races (for example, an eviction in a replica
  region racing with replication) that can leave stale data until the next update. The designs
  minimize them; they do not eliminate them. Meta later built **Polaris**, a service that acts as a cache
  client and checks replicas against invalidation events, and reported raising TAO's measured consistency
  from 99.9999% to 99.99999999%
  ([Meta, 2022](https://engineering.fb.com/2022/06/08/core-infra/cache-made-consistent/)). You cannot fix
  staleness you do not measure. The memcache team's own lessons add that stateful
  components are much harder to operate than stateless ones.

## Lessons you can reuse

1. **On writes, delete from cache instead of setting it.** Deletes are idempotent and order-safe; sets
   from writers race with sets from readers.
2. **Add a lease or version check to cache fills.** Any read-through or cache-aside fill should be
   conditional (a lease token, a version, or a compare-and-set) so a slow reader cannot overwrite newer
   data. Many Redis-based caches skip this and silently serve stale values.
3. **Protect the database from herds explicitly.** Use request coalescing, per-key leases, or "serve
   stale while one caller refreshes." Size the database for the herd you have not prevented.
4. **Drive invalidation from the database's change log.** Tail the binlog or WAL (Debezium-style CDC)
   rather than relying on application code to delete keys after commits. It survives crashes and
   orders correctly with replication.
5. **Fail over cache servers to spare capacity, not onto peers.** A small dedicated pool with short
   TTLs limits blast radius; consistent-hash rehashing can move a hot key onto an already busy node.
6. **Make freshness requirements explicit per query.** Default to eventual consistency, provide
   read-your-writes for the writer's own session, and offer a "critical" path to the primary for the
   few reads that need it.
7. **Consider a domain-specific cache when the generic one needs too many patches.** If your clients
   carry complex coordination logic for one data shape (lists, graphs, counters), a cache that
   understands that shape may be simpler overall.

!!! tip "Principal's lens"
    At this scale the cache is not an optimization; it *is* the read capacity, so cache failures are
    database outages waiting to happen. Capacity models must assume realistic miss rates during
    failures and warmups, cold-start procedures must exist before you need them, and the invalidation
    pipeline needs SLOs (Facebook sampled deletes and alerted when stale keys survived). Ask in every
    design review: "what happens to the database when the hit rate drops from 96% to 80% for ten
    minutes?"

## Where it shows up in interviews

- **[News feed](../case-studies/news-feed.md) and social graph designs:** follower lists, likes,
  comments and privacy checks are exactly TAO's objects and associations. Strong answers describe the
  cache tier, how lists are cached and updated incrementally, and the consistency the user sees after
  posting.
- **[Distributed cache](../case-studies/distributed-cache.md) design:** expect follow-ups on thundering
  herds, hot keys, cache server failure and invalidation. Leases, gutter pools and replicated pools are
  model answers.
- **Multi-region read-heavy systems:** "a user updates their profile in Europe and immediately reloads;
  the master is in the US. What do they see?" Remote markers, sticky sessions and critical reads are the
  tools. Tie this to [replication](../building-blocks/replication.md) and
  [consistency models](../distributed/consistency-models.md).
- **Estimation:** with a 96% hit rate, the database sees 4% of reads. A 1% drop in hit rate (to 95%)
  raises database read load by a quarter. Interviewers love candidates who notice that miss rate, not
  hit rate, drives backend load.

## Check yourself

??? question "Why does Facebook delete cache entries on writes rather than updating them?"
    Deletes are idempotent and safe to repeat or reorder; at worst they cause an extra miss. Updates
    from writers can race with fills from readers and with other writers, installing an older value
    after a newer one. Since memcache is not authoritative, losing an entry is always safe while
    caching a wrong value is not.

??? question "Explain how a lease prevents a stale set. Walk through the race."
    Reader A misses and receives lease token T. A reads v1 from the database. Writer B commits v2 and
    deletes the key, which invalidates T. A then tries to set v1 with T; memcached rejects it because
    T is no longer valid. Without the lease, A's set would place v1 in the cache after the delete, and
    it would stay stale until the next update or eviction.

??? question "Why use a separate Gutter pool rather than rehashing a failed server's keys onto the remaining servers?"
    Key popularity is highly skewed, so a failed server may own keys that account for a large share
    of its traffic. Rehashing moves that load onto a few already busy peers, which may then fail too,
    cascading. Gutter is a small idle pool that absorbs the failed server's traffic with short TTLs,
    isolating the problem and keeping database load bounded until remediation replaces the server.

??? question "Why must cross-region cache invalidations be delivered after replication, not immediately after the write?"
    If a replica region's cache is invalidated before the replica database has the new value, the
    next reader misses, reads the old value from the lagging replica, and caches it, leaving stale
    data with no further invalidation coming. Embedding invalidations in the replication stream
    guarantees they arrive after the data they describe.

??? question "Your hit rate is 96% and the database is at 70% of capacity. A deploy flushes 20% of cache servers. What happens and what should you have done?"
    Roughly 20% of keys now miss, so the miss rate jumps from about 4% to about 23%, almost six times
    the database read load, far beyond capacity. Expect timeouts and cascading retries. Mitigations:
    roll out cache changes gradually, warm new servers from peers (cold cluster warmup), use leases or
    request coalescing to suppress herds, serve stale values where acceptable, and keep spare
    database headroom sized for realistic miss spikes rather than steady state.

## Sources

- Nishtala et al. [Scaling Memcache at Facebook](https://www.usenix.org/conference/nsdi13/technical-sessions/presentation/nishtala), NSDI 2013 ([PDF](https://www.usenix.org/system/files/conference/nsdi13/nsdi13-final170_update.pdf)).
- Bronson et al. [TAO: Facebook's Distributed Data Store for the Social Graph](https://www.usenix.org/conference/atc13/technical-sessions/presentation/bronson), USENIX ATC 2013 ([PDF](https://www.usenix.org/system/files/conference/atc13/atc13-bronson.pdf)).
- Shi et al. [FlightTracker: Consistency across Read-Optimized Online Stores at Facebook](https://www.usenix.org/conference/osdi20/presentation/shi), OSDI 2020 (how TAO's read-your-writes guarantee was later reimplemented).
- Meta Engineering. [TAO: The power of the graph](https://engineering.fb.com/2013/06/25/core-infra/tao-the-power-of-the-graph/), 2013.
- Meta Engineering. [Introducing mcrouter: a memcached protocol router for scaling memcached deployments](https://engineering.fb.com/2014/09/15/web/introducing-mcrouter-a-memcached-protocol-router-for-scaling-memcached-deployments/), 2014, and the [mcrouter source on GitHub](https://github.com/facebook/mcrouter).
