# Caching

!!! abstract "In one minute"
    A cache keeps a copy of expensive-to-produce data somewhere cheaper and closer to the reader, so
    that most requests never touch the source of truth. Caches give the largest latency and cost
    gains of any tool in system design. They also cause the most subtle correctness bugs: every
    cache is a second copy of the data that can drift from the first. The core trade-off is
    **freshness against load and latency**. Each caching decision answers four questions: where
    the copy lives, who fills it, how it is evicted, and how it learns that the source changed.
    Reach for a cache when reads outnumber writes, when you can tolerate bounded staleness, and
    when the working set is small next to the full dataset.

## Why it matters

Caches are how real systems meet their latency budget. A well-indexed database read on SSD costs
roughly 1–10 ms once you count the network, the query parse and the disk. A read from an
in-memory distributed cache in the same datacenter costs roughly 0.2–1 ms. A read from process
memory costs about 100 ns. Those are gaps of one to five orders of magnitude.

Caches are also how real systems survive their cost budget. If a database cluster can handle
20K reads/s and your peak is 400K reads/s, you can buy about 20 times more database, or you
can put a cache with a 95% hit ratio in front of it. The 95% hit ratio leaves 20K reads/s for
the database, exactly what it can handle.

That last sentence hides the danger. Once the cache absorbs 95% of the load, **the database is
provisioned for the cache, not for the traffic**. If the cache cold-starts, loses a node or
mass-expires keys, the database sees 20 times its capacity and falls over. Many of the
large-scale outages you will read about started as cache incidents. A principal engineer treats
a cache as a load-bearing part of the system, not as an optimization.

## Core ideas

### Where caches live: the layers

A request passes through as many as six places where a copy can sit. Each layer is closer to
the user, cheaper per hit and harder to invalidate than the one behind it.

```mermaid
flowchart LR
    C["Client cache<br/>browser, mobile app"] --> CDN["CDN / edge<br/>PoP cache"]
    CDN --> RP["Reverse proxy<br/>Varnish, NGINX"]
    RP --> APP["App server<br/>in-process cache"]
    APP --> DC["Distributed cache<br/>Redis, Memcached"]
    DC --> DB["Database<br/>buffer pool + disk"]
```

| Layer | Typical hit latency | What it caches well | Invalidation control | Main risk |
|---|---|---|---|---|
| Client (HTTP cache, app storage) | 0 network | Static assets, user's own recent data | Weak: `Cache-Control`, ETags, versioned URLs | Users stuck on stale data you cannot purge |
| CDN / edge | 5–30 ms from the user | Static and semi-static public content, API responses with `s-maxage` | Purge APIs (seconds to minutes), surrogate keys | Caching personalized data under a shared key |
| Reverse proxy | under 1 ms from the app tier | Full HTTP responses, rendered pages | Local purge, short TTLs | Cache-key mistakes (missing `Vary`) |
| In-process (Caffeine, Guava, an LRU map) | ~100 ns | Config, feature flags, hot reference data, hot keys | Hard: N copies across N servers | Inconsistency between servers, GC pressure |
| Distributed (Redis, Memcached) | 0.2–1 ms | Objects, query results, sessions, counters | Explicit delete/set, one logical copy | Network hop, a shared point of overload |
| Database buffer pool | µs (memory) | Pages of tables and indexes | Automatic, always consistent | Sized by the DB host's RAM |

The database buffer pool is the only cache on this list that is always consistent, because the
database itself owns it. Every other layer is a copy that someone must keep correct. CDN design
gets its own page: [CDN & Edge](cdn.md).

A useful rule: **cache as close to the reader as the freshness requirement allows.** Product
images can live in browsers for a year behind content-hashed URLs. A user's account balance
should probably not be cached outside the service that owns it.

### Who fills the cache: the five patterns

=== "Cache-aside (lazy loading)"

    The application owns all the logic. On a read, it checks the cache; on a miss, it reads the
    database and populates the cache. On a write, it updates the database and **deletes** the
    cache entry.

    ```mermaid
    sequenceDiagram
        participant A as App
        participant C as Cache
        participant D as Database
        A->>C: GET user:42
        C-->>A: miss
        A->>D: SELECT ... WHERE id = 42
        D-->>A: row
        A->>C: SET user:42 (TTL 10 min)
        Note over A,D: Write path
        A->>D: UPDATE users SET ... WHERE id = 42
        A->>C: DEL user:42
    ```

    It is the default for most systems. The cache holds only data that someone asked for, and a
    cache outage degrades to "slower" rather than "down", as long as the database can take the
    load. The cost is that every miss pays three hops, and the app code must handle the races
    described under [Invalidation](#invalidation-the-hard-part).

=== "Read-through"

    The application talks only to the cache. On a miss, the cache itself (or a library around it)
    calls a loader function that reads the database.

    ```mermaid
    sequenceDiagram
        participant A as App
        participant C as Cache with loader
        participant D as Database
        A->>C: get(user:42)
        C->>D: loader reads row 42
        D-->>C: row
        C-->>A: value (now cached)
    ```

    This is the same data flow as cache-aside, with the logic centralized. In-process libraries
    such as Caffeine's `LoadingCache` work this way, and they coalesce concurrent misses for free.
    The cost is coupling: the cache tier now needs to know how to reach the database.

=== "Write-through"

    Writes go to the cache, and the cache synchronously writes the database before acknowledging.

    ```mermaid
    sequenceDiagram
        participant A as App
        participant C as Cache
        participant D as Database
        A->>C: put(user:42, v2)
        C->>D: UPDATE row 42 = v2
        D-->>C: ok
        C-->>A: ok
    ```

    Reads after writes hit a warm, fresh cache. The costs are higher write latency (two
    synchronous writes), a cache full of data that may never be read, and the fact that writes
    which bypass the cache (batch jobs, admin SQL) make it stale. Pair it with a TTL as a
    safety net.

=== "Write-behind (write-back)"

    Writes land in the cache and are acknowledged immediately. The cache flushes them to the
    database asynchronously, often batched or coalesced.

    ```mermaid
    sequenceDiagram
        participant A as App
        participant C as Cache
        participant D as Database
        A->>C: INCR views:video9
        C-->>A: ok
        A->>C: INCR views:video9
        C-->>A: ok
        Note over C: Flush every 5 s, coalesced
        C->>D: UPDATE views = views + 2
    ```

    This gives the lowest write latency and can collapse thousands of writes into one. The cost is
    durability: anything not yet flushed is lost if the cache node dies. Use it for data you can
    afford to lose or rebuild, such as view counters and rate-limit counters, or put a durable log
    in front of it. CPU caches and the OS page cache work this way.

=== "Refresh-ahead"

    The cache reloads popular entries **before** they expire, so readers almost never see a miss
    on a hot key.

    ```mermaid
    sequenceDiagram
        participant A as App
        participant C as Cache
        participant D as Database
        A->>C: get(config:pricing)
        C-->>A: value (age 55 s of 60 s TTL)
        Note over C: Past refresh threshold
        C->>D: async reload
        D-->>C: fresh value
    ```

    This keeps latency flat for hot keys. The cost is extra load spent refreshing keys that may
    not be read again. Caffeine's `refreshAfterWrite` and the probabilistic early expiration
    described below are two ways to do it.

| Pattern | Read latency on miss | Write latency | Staleness risk | Data loss risk | Best for |
|---|---|---|---|---|---|
| Cache-aside | 3 hops | DB write + delete | Medium (races, TTL) | None | General default |
| Read-through | 2 hops (cache does the 3rd) | Same as cache-aside | Medium | None | In-process caches, shared loader libraries |
| Write-through | Low (usually warm) | DB + cache, synchronous | Low for writes through it | None | Read-after-write heavy data |
| Write-behind | Low | Lowest | Low in cache, DB lags | **High** if a cache node dies | Counters, metrics, buffered writes |
| Refresh-ahead | Near zero for hot keys | Unchanged | Low for hot keys | None | Hot, predictable, expensive keys |

### Eviction: what to throw away

A cache is smaller than the data behind it, so it must choose victims. The policy decides your
hit ratio for a given memory budget. You can watch these policies compete on real access traces
in the [Cache Eviction lab](../labs/cache-eviction.md).

- **LRU (least recently used).** Evict the entry untouched for the longest time. Implement it as
  a hash map plus a doubly linked list for O(1) get and put. It adapts quickly to change. Its
  weakness is **scan pollution**: one sequential pass over cold data (a report, a crawler, a
  backfill) flushes the entire hot set.
- **LFU (least frequently used).** Evict the entry with the fewest hits. It resists scans, but
  pure LFU never forgets. Last week's viral item keeps its huge count and squats in the cache.
  Practical LFU adds aging. Redis's LFU uses a logarithmic Morris counter in a few bits per key
  and decays it over time.
- **FIFO.** Evict in insertion order, with no bookkeeping on hits. That sounds naive, but it
  scales well because reads need no locks or list updates. Twitter's
  [OSDI '20 analysis of 153 production cache clusters](https://www.usenix.org/conference/osdi20/presentation/yang)
  found FIFO performed about as well as LRU for many workloads. Newer FIFO-based designs with a
  small probationary queue (for example S3-FIFO) build on that observation.
- **CLOCK.** An LRU approximation: entries sit in a circular buffer with a "referenced" bit, and a
  hand sweeps the buffer, clearing bits and evicting the first unreferenced entry. Hits only set
  a bit. PostgreSQL's buffer manager uses a clock-sweep variant.
- **TinyLFU and W-TinyLFU.** TinyLFU is an **admission** policy, not an eviction policy. When a
  new item would push out a victim, compare their estimated frequencies in a compact Count-Min
  sketch and admit the newcomer only if it is more popular. Halving all counters periodically
  provides aging. W-TinyLFU adds a small LRU "window" (about 1% of capacity) in front, so bursts
  of new items get a chance to build frequency. The main region is a segmented LRU. This is the
  policy in Java's [Caffeine](https://github.com/ben-manes/caffeine). Its published benchmarks
  show near-optimal hit ratios across very different traces; see
  [the TinyLFU paper](https://arxiv.org/abs/1512.00727).
- **ARC (adaptive replacement cache).** It keeps two LRU lists, one for items seen once (recency)
  and one for items seen at least twice (frequency). It also keeps "ghost" lists of recently
  evicted keys, without their values. A hit on a ghost tells ARC which list it shrank too far,
  and it shifts the split. It is self-tuning and scan-resistant
  ([Megiddo and Modha, FAST '03](https://www.usenix.org/conference/fast-03/arc-self-tuning-low-overhead-replacement-cache)).
  ZFS uses a variant.

| Policy | Hit cost | Scan resistant | Adapts to shifts | Metadata per entry | Where you meet it |
|---|---|---|---|---|---|
| LRU | List move, needs a lock | No | Fast | 2 pointers | Default nearly everywhere; Redis `allkeys-lru` (sampled) |
| LFU (aged) | Counter update | Yes | Slow unless decayed | Counter | Redis `allkeys-lfu` |
| FIFO | None | No (but cheap) | Fast | None | Large-scale caches, flash caches |
| CLOCK | Set one bit | Partially | Fast | 1 bit | OS page caches, DB buffer pools |
| W-TinyLFU | Sketch increment | Yes | Yes (window + aging) | ~1 byte in sketch | Caffeine, Ristretto (Go) |
| ARC | List moves | Yes | Self-tuning | 2 lists + ghosts | ZFS, storage controllers |

Redis does not run exact LRU. It samples `maxmemory-samples` keys (default 5) and evicts the best
candidate from a pool, trading a little accuracy for no per-key list
([Redis eviction docs](https://redis.io/docs/latest/develop/reference/eviction/)).

### TTL design

TTL is your staleness budget written as a number. Set it from the business question "how stale
may this be?", not from habit.

- **Short TTL (seconds):** fresher data, lower hit ratio, more database load.
- **Long TTL (hours or days):** higher hit ratio, but you rely on explicit invalidation for
  correctness. The TTL becomes only a safety net that bounds how long a missed invalidation
  can hurt.
- **Always set some TTL**, even on data you invalidate explicitly. Invalidation messages get lost,
  code paths forget to delete, and a TTL bounds the damage.

**Add jitter.** If you warm 1M keys at 09:00 with a 1-hour TTL, they all expire at 10:00 and the
database gets 1M misses in a few seconds. Spread expiry with a random factor:

$$
\text{TTL}_{\text{effective}} = \text{TTL}_{\text{base}} \times (1 + U(-j, +j)), \quad j \approx 0.1
$$

With a 3,600 s base and ±10% jitter, expiries spread over a 720 s window. That turns a spike of
1M misses into about 1,400 misses/s. Treat this as the minimum standard for any bulk-loaded cache.

### Invalidation: the hard part

There are two kinds of invalidation: time-based (TTL) and event-based (delete or update when the
source changes). Event-based invalidation has a famous race.

**Why delete instead of set?** On a write, you can either `SET` the new value or `DEL` the key.
Deleting is preferred. It is idempotent, it does not race two writers setting different values
in the wrong order, and it avoids paying to compute values nobody may read.

Even delete-on-write has a hole. It is called the **stale set**:

```mermaid
sequenceDiagram
    participant R as Reader
    participant W as Writer
    participant C as Cache
    participant D as Database
    R->>C: GET k
    C-->>R: miss
    R->>D: read k
    D-->>R: v1
    Note over R: Reader pauses (GC, slow network)
    W->>D: write k = v2
    W->>C: DEL k
    R->>C: SET k = v1
    Note over C,D: Cache holds v1 until TTL, DB holds v2
```

The reader read before the write and populated the cache after the delete. Now the stale value
lives for a full TTL. Doing it the other way around, deleting before writing the database, is
worse. Any reader between the delete and the commit re-caches the old value.

Fixes, from cheapest to strongest:

1. **Short TTL as a backstop.** This bounds the damage but does not prevent it.
2. **Delayed double delete.** Delete after the write, then delete again after roughly the
   database replication lag plus typical read time (for example 500 ms). It narrows the window
   but does not close it, and it adds a second operation to every write.
3. **Leases.** This is Facebook's approach in
   [Scaling Memcache at Facebook](https://www.usenix.org/conference/nsdi13/technical-sessions/presentation/nishtala).
   On a miss, the cache hands the reader a lease token. A `DEL` on that key invalidates
   outstanding tokens. When the reader tries to `SET`, the cache rejects it if its token is no
   longer valid. The stale set in the diagram above fails, because the writer's delete voided the
   reader's lease.
4. **Versioning / compare-and-set.** Store a version (row version or commit timestamp) with the
   cached value, and accept a set only if its version is newer than what is cached. Use Redis
   Lua or Memcached `cas`. Uber's CacheFront does this: it deduplicates cache writes by row
   timestamp in an atomic Lua script
   ([Uber, 2024](https://www.uber.com/blog/how-uber-serves-over-40-million-reads-per-second-using-an-integrated-cache/)).
   It later added synchronous invalidation: the storage engine returns the keys each write
   touched, and the write path can invalidate them before it replies, with CDC and TTL kept as
   backstops ([Uber, 2025](https://www.uber.com/blog/how-uber-serves-over-150-million-reads/)).
5. **CDC-driven invalidation.** Stop trusting application code to invalidate. Tail the database's
   commit log (MySQL binlog, Postgres logical decoding) and delete or update cache keys from it.
   Only committed changes produce events, every write path is covered (including ad hoc SQL),
   and ordering follows commit order. Facebook's mcsqueal daemons read the MySQL commit log to
   broadcast deletes. Uber's CacheFront uses its Flux CDC stream, which brought staleness from
   minutes to seconds. The cost is a pipeline to operate, and the invalidation lag is the
   pipeline's lag.

```mermaid
flowchart LR
    APP["App servers"] -->|"writes"| DB["Primary DB"]
    DB -->|"binlog / WAL"| CDC["CDC reader<br/>Debezium, custom"]
    CDC -->|"change events"| BUS["Log / queue"]
    BUS --> INV["Invalidator"]
    INV -->|"DEL or versioned SET"| CACHE["Cache cluster"]
    APP -->|"reads"| CACHE
```

In practice, use delete-after-write plus a TTL for most data. Add versioned sets or leases where
staleness is visible to users. Use CDC when many writers touch the same tables or when
correctness matters enough to fund a pipeline.

### Thundering herd and cache stampede

When a hot key expires or is evicted, every concurrent request for it misses at once and goes to
the database. A key read 50K times per second whose recomputation takes 200 ms produces about
50,000 × 0.2 = **10,000 identical database queries** before the first one finishes and refills
the cache. Three defenses work together:

**1. Request coalescing (singleflight).** Inside one process, only the first caller for a key
does the work, and the rest wait for its result. Go ships this as
[`golang.org/x/sync/singleflight`](https://pkg.go.dev/golang.org/x/sync/singleflight). This turns
10,000 calls into one call per app server. With 200 app servers, that is 200 calls: much better,
but not one.

**2. Distributed lock or lease.** The first miss takes a short lock in the cache (`SET lock:k
NX PX 2000`), recomputes and fills the cache. Others either wait and retry, or serve the stale
value if you kept one. Facebook's lease mechanism also does this: a server hands out a lease
token for a key at most once every 10 seconds and tells other clients to wait briefly. In their
measurements on keys prone to herds, peak database query rate fell from 17K/s to 1.3K/s.

**3. Probabilistic early expiration (XFetch).** Instead of everyone missing at the instant of
expiry, each reader independently decides to refresh a little early, with a probability that
rises as expiry approaches. Store the value along with \( \delta \), how long the last
recomputation took. On each read, recompute if

$$
t_{\text{now}} - \delta \cdot \beta \cdot \ln(\text{rand}()) \ \ge\ t_{\text{expiry}}
$$

where \( \text{rand}() \in (0, 1] \), so \( -\ln(\text{rand}()) \) is an exponential random
variable with mean 1, and \( \beta > 0 \) (default 1) tunes eagerness: \( \beta > 1 \) refreshes earlier, \( \beta < 1 \) later. Expensive keys
(large \( \delta \)) start refreshing earlier. With many readers, one of them almost certainly
refreshes before expiry, so the key never actually goes cold. Vattani, Chierichetti and
Lowenstein showed this exponential choice is optimal
([VLDB 2015](https://www.vldb.org/pvldb/vol8/p886-vattani.pdf)).

```python
import math, random, time

def xfetch(cache, key, ttl, recompute, beta=1.0):
    entry = cache.get(key)                      # (value, delta, expiry) or None
    now = time.time()
    if entry is None or now - entry.delta * beta * math.log(random.random() or 1e-12) >= entry.expiry:
        start = time.time()
        value = recompute()
        delta = time.time() - start
        cache.set(key, (value, delta, now + ttl), ttl)
        return value
    return entry.value
```

Also, **serve stale while revalidating.** Keep the old value past its soft TTL and return it while
one request refreshes in the background. HTTP standardizes this as `stale-while-revalidate`. It
is the single most effective stampede defense when slight staleness is acceptable.

### Hot keys

Consistent hashing puts each key on exactly one cache shard (see
[Partitioning](partitioning.md)). A single Redis shard serves roughly 100K–200K simple ops/s per
core. If one key (a celebrity profile, a flash-sale item, a global config) gets 1M reads/s,
that shard melts no matter how many shards you add. Defenses:

- **Local (L1) cache in front of the distributed (L2) cache.** Cache the hottest keys in process
  memory for a short TTL, around 1–5 s. With 500 app servers and a 1 s TTL, the shard sees at
  most about 500 reads/s for that key instead of 1M. The cost is up to 1 s of cross-server
  inconsistency.
- **Key replication / suffixing.** Store N copies as `k#0 … k#N-1` on different shards. Readers
  pick a random suffix, and writers update or delete all N. Read capacity grows N-fold and
  writes cost N-fold, so this only fits read-dominated keys.
- **Detect hotness automatically.** Sample keys at the client or proxy (a heavy-hitter sketch
  such as Count-Min or Space-Saving) and promote detected hot keys to local caching or
  replication dynamically. Static lists go stale exactly when you need them.
- **Read from replicas.** Redis Cluster replicas can serve reads (`READONLY`), multiplying
  capacity for hot shards at the price of replication lag.

### Negative caching

If a lookup finds nothing, cache the absence too: `user:999999 -> NOT_FOUND` with a short TTL
(30–300 s). Without it, requests for nonexistent keys always miss and always hit the database.
That includes typos, deleted items, enumeration attacks and a bug that requests the same
missing ID in a loop. These requests are a well-known way to bypass a cache by accident or on
purpose. Two cautions:

- Use a **shorter** TTL than for positive entries, and invalidate on create. Otherwise a newly
  created item looks missing until the negative entry expires.
- For large keyspaces under attack, a [Bloom filter](probabilistic.md) of existing keys in front
  of the cache rejects most bogus keys without storing one entry per miss.

### Cache failure modes

The sections above each fix one mechanism. In incident reviews and interviews, the same problems
come up under three names that describe **what the database sees**: **penetration** (misses for
keys that exist nowhere), **breakdown** (one hot key expires), and **avalanche** (many keys, or
the whole cache, disappear at once). Cold starts and warming sit next to them, because every one
of these failures ends the same way: the database receives traffic it was never sized for.

```mermaid
flowchart LR
    REQ["Requests"] --> VAL["Input validation<br/>reject malformed IDs"]
    VAL --> BF["Bloom filter<br/>of existing keys"]
    BF -->|"maybe present"| L1["L1 in-process<br/>short TTL"]
    BF -.->|"definitely absent"| NF["404, no DB read"]
    L1 -->|"miss"| L2["L2 distributed cache<br/>jittered TTL, replicas"]
    L2 -->|"miss"| SF["Single-flight<br/>per key"]
    SF --> CB["Circuit breaker +<br/>concurrency limit"]
    CB --> DB[("Database")]
    CB -.->|"open or full"| DEG["Serve stale or<br/>degrade"]
```

Each layer in the diagram removes one class of miss before it reaches the database: validation
and the Bloom filter stop penetration, the L1 and single-flight stop breakdown, jitter and
replicas prevent avalanche, and the breaker keeps the remaining misses below what the database
can serve.

#### Cache penetration

**What it is.** Requests for keys that exist neither in the cache nor in the database. Every
such request misses the cache by definition, so the cache gives no protection at all. Sources
include enumeration attacks (`/users/1`, `/users/2`, …), scrapers with random IDs, a client bug
that retries a deleted ID in a loop, and links to removed content.

**Symptom.** Database QPS rises while the cache hit ratio looks normal for real keys. The miss
log is full of keys that return no rows.

**Mitigations, in the order you apply them:**

1. **Validate input at the edge.** Reject IDs with the wrong format, length, checksum or range
   before any lookup. If IDs are Snowflake-style, an ID whose embedded timestamp is in the future
   cannot exist. If IDs are exposed publicly, consider making them unguessable (random, or signed
   with an HMAC) so enumeration does not work. This is the cheapest defense and stops most
   accidental traffic.
2. **Negative caching with a short TTL.** Cache `NOT_FOUND` for 30–300 s, as described in
   [Negative caching](#negative-caching). It works well for a few repeated bad keys. It does not
   work against random keys, because every new key is a new miss and the negative entries just
   fill memory.
3. **A Bloom filter of existing keys in front of the cache.** A Bloom filter never gives a false
   negative, so a "definitely absent" answer lets you return 404 without touching the cache or the
   database. A "maybe present" answer (a real key, or a false positive at the configured rate)
   proceeds normally. At 1% false positives it costs about 9.6 bits per key, so 100M keys need
   about 120 MB. Add each key to the filter **before** the create commits, or new items will be
   rejected for a moment. Standard Bloom filters cannot delete, so deleted keys stay "maybe
   present" until you rebuild the filter on a schedule, or you use a counting or cuckoo filter.
   See [Bloom filters](probabilistic.md#bloom-filters) and the [Bloom Filter lab](../labs/bloom-filter.md).
4. **Rate-limit misses per client.** A caller whose requests are 90% not-found is almost certainly
   scanning. Limit on miss rate, not only on total rate (see [Rate Limiting](rate-limiting.md)).

#### Cache breakdown (hot-key expiry)

**What it is.** One very hot key expires or is evicted, and every concurrent reader misses at
the same moment. This is the [stampede](#thundering-herd-and-cache-stampede) applied to a single
key: the request rate multiplied by the recomputation time arrives at the database as identical
queries.

**Symptom.** A sharp, short spike of identical queries at a regular interval (the key's TTL),
often with a latency spike on one endpoint.

**Mitigations:**

- **Mutex or single-flight rebuild.** Only one caller recomputes, and the rest wait or get the
  previous value. Do this per process with singleflight, and across processes with a short
  `SET lock:k NX PX` lock or a lease, as described in
  [Thundering herd and cache stampede](#thundering-herd-and-cache-stampede). Always give the lock
  a timeout, so a crashed rebuilder does not block the key forever.
- **Logical expiry.** Do not let hot keys physically expire. Store the value with an
  `expires_at` field inside it, and set a long physical TTL (or none). A reader that sees a
  logically expired value **returns it anyway** and, if it wins a rebuild lock, refreshes the
  value in the background. Readers never wait and the database sees one rebuild at a time, as
  long as the lock timeout is longer than a rebuild. The cost is staleness: about one rebuild's
  duration past the logical expiry, or longer if rebuilds fail, so alert on value age.

    ```python
    def get_hot(cache, key, ttl, rebuild):
        entry = cache.get(key)                    # {"value": ..., "expires_at": ...}
        if entry is None:
            return rebuild_and_set(cache, key, ttl, rebuild)   # true cold miss: single-flight
        if time.time() >= entry["expires_at"] and cache.set(f"lock:{key}", 1, nx=True, px=5000):
            submit_background(lambda: rebuild_and_set(cache, key, ttl, rebuild))
        return entry["value"]                     # stale for at most one rebuild
    ```

- **Probabilistic early refresh.** XFetch lets each reader refresh slightly early with a
  probability that rises toward expiry, so the key is usually refreshed before it expires and no
  lock is needed. Vattani, Chierichetti and Lowenstein proved the exponential form optimal in
  [Optimal Probabilistic Cache Stampede Prevention (VLDB 2015)](https://www.vldb.org/pvldb/vol8/p886-vattani.pdf);
  the formula and code are [above](#thundering-herd-and-cache-stampede).
- **Make the hot key cheaper to lose.** Put it in an L1 in-process cache as well
  (see [Hot keys](#hot-keys)), so an L2 expiry is absorbed by hundreds of local copies.

#### Cache avalanche

**What it is.** A large fraction of the cache becomes unavailable at once. There are two
causes with different fixes:

- **Mass simultaneous expiry.** A bulk load or a deploy wrote millions of keys with the same TTL,
  and they all expire in the same minute.
- **Cache cluster loss.** A cache node, a whole cluster or an availability zone goes down, or a
  bad deploy or `FLUSHALL` empties it.

**Symptom.** The hit ratio falls off a cliff across many key prefixes at once. Database CPU and
connection counts saturate, latency rises everywhere, and retries make it worse. If the cache
absorbed 95% of reads, the database now sees 20 times its normal load.

**Mitigations:**

- **TTL jitter.** Spread expiry with a random ±10–20% factor, as in [TTL design](#ttl-design).
  It turns a one-minute cliff into a spread-out trickle of misses at almost no cost, which is
  usually enough for the first cause; it does nothing for the second.
- **Multi-level caches.** An L1 in-process cache in front of the L2 cluster keeps serving the
  hottest keys, possibly stale, while L2 is down. Read-mostly reference data can also be served
  from a local snapshot.
- **Warm standby and redundancy.** Replicate each shard across availability zones, so losing one
  node triggers a failover to a warm replica instead of a cold rebuild. Spread shards so no zone
  holds a large share of primaries. For node loss, send misses to a small
  [gutter pool](#what-facebook-learned-running-memcache-at-scale) instead of rehashing onto
  neighbors. Persistence (RDB snapshots) lets a restarted node come back partly warm.
- **Circuit-break the path to the database.** Put a [circuit breaker](../patterns/resilience.md#circuit-breakers)
  and a concurrency limit on the miss path. When the database is saturated, excess misses fail
  fast, serve stale data or a degraded response, or are shed with a 503 and `Retry-After`.
  A slower, partial service is better than a database that falls over and takes every feature
  with it. See [Load shedding and admission control](../patterns/resilience.md#load-shedding-and-admission-control).
- **Provision for the bad day.** Know the database's real capacity, and decide in advance what
  miss ratio it can survive. The [sizing example](#sizing-the-working-set-and-hit-ratio-math)
  works this through for the loss of one shard.

#### Cache warming strategies

A new or flushed cache has a 0% hit ratio. Warming fills it before, or while, it takes real
traffic.

- **Pre-load from logs.** Take the top-N keys from yesterday's access logs, or from a heavy-hitter
  sketch kept by the clients, and load them before cutover. Because access is skewed, the top
  1–5% of keys usually cover most reads. Load at a throttled rate so the warmer itself does not
  overload the database, and use jittered TTLs so the warmed keys do not expire together later.
- **Read from a warm peer.** Fill misses from another cache cluster (an existing region or the
  old cluster) instead of the database. Facebook warms new memcache clusters this way.
- **Shadow traffic.** Mirror a copy of production reads to the new cluster, which fills itself
  from misses while the old cluster still serves users. Responses from the shadow are discarded.
  Its misses still reach the database, so mirror a throttled sample or fill it from the old
  cluster. Watch its hit ratio and switch over once it matches the old one.
- **Gradual traffic ramp.** Shift traffic by weight (1% → 5% → 25% → 50% → 100%) and gate each
  step on hit ratio and database load. If the cluster takes 300K reads/s at full traffic, the
  database can absorb 20K reads/s, and a cold cluster misses about 50% in its first minutes, then
  the first step can carry at most \( 20{,}000 / (300{,}000 \times 0.5) \approx 13\% \) of
  traffic. Start at 5% and move up as the miss ratio falls.

#### Thundering herd on cold start

A cold start combines every problem above: after a full restart, a new region launch or a cache
flush, **every** key misses at once, not just one. On top of the data herd there is often a
**connection herd**: thousands of app servers reconnect at the same moment, retry with the same
backoff schedule, and synchronize their load.

Prevent it rather than survive it:

- **Never send full traffic to a cold cache.** Warm it first, then ramp, as described above.
- **Restart cache nodes one at a time**, waiting for each to warm (or to resync from its replica)
  before the next.
- **Single-flight and a concurrency limit on misses** cap duplicate and total database load while
  the cache fills.
- **Jitter everything**: reconnection delays, retry backoff and TTLs (see
  [Retries with exponential backoff and jitter](../patterns/resilience.md#retries-with-exponential-backoff-and-jitter)).
  You can watch synchronized retries keep a system down in the
  [Retry Storms lab](../labs/retry-storm.md).
- **Serve stale or degraded responses** for non-critical features until the hit ratio recovers.

#### Summary: problem, symptom, mitigation

| Problem | What triggers it | Symptom | Primary mitigations |
|---|---|---|---|
| Penetration | Requests for keys that exist nowhere | DB load rises; misses return no rows; hit ratio on real keys looks fine | Input validation, Bloom filter of existing keys, short-TTL negative caching, per-client miss rate limits |
| Breakdown | One hot key expires or is evicted | Spike of identical queries every TTL period | Single-flight or mutex rebuild, logical expiry with background refresh, XFetch early refresh, L1 copy |
| Avalanche (expiry) | Many keys written with the same TTL | Hit ratio cliff at a fixed time after a bulk load | TTL jitter, staggered loading |
| Avalanche (cluster loss) | Node, cluster or zone failure; flush | Hit ratio cliff across all prefixes; DB saturates | Replicas across zones, gutter pool, L1 caches, circuit breaker and load shedding on the miss path |
| Cold-start herd | Restart, new region, new cluster | 0% hit ratio, connection storm, retry storm | Pre-load from logs, warm-peer fill, shadow traffic, gradual ramp, jittered reconnects |
| Hot key (not expiring) | One key exceeds a shard's capacity | One shard at 100% CPU, others idle | L1 cache, key replication, read replicas (see [Hot keys](#hot-keys)) |

## How it works under the hood

### Sizing: the working set and hit-ratio math

The quantity that matters is the **effective latency** seen by callers:

$$
t_{\text{eff}} = h \cdot t_{\text{cache}} + (1 - h) \cdot (t_{\text{cache}} + t_{\text{db}})
\approx h \cdot t_{\text{cache}} + (1-h) \cdot t_{\text{db}}
$$

The approximation drops the cache lookup that every miss pays, which is small next to the
database time. With \( t_{\text{cache}} = 0.5 \) ms and \( t_{\text{db}} = 10 \) ms:

| Hit ratio \( h \) | Effective latency | DB load (share of reads) |
|---|---|---|
| 0.80 | 0.8 × 0.5 + 0.2 × 10 = **2.4 ms** | 20% |
| 0.90 | 0.45 + 1.0 = **1.45 ms** | 10% |
| 0.99 | 0.495 + 0.1 = **0.6 ms** | 1% |
| 0.999 | 0.4995 + 0.01 = **0.51 ms** | 0.1% |

Read the last column carefully. **Going from 90% to 99% cuts database load tenfold.** Hit ratio
is not a vanity metric. Miss ratio is what you provision the database for, so talk about misses,
not hits.

**How much memory buys how much hit ratio?** Real access patterns are skewed, often close to a
Zipf distribution, where the k-th most popular item gets traffic proportional to \( 1/k \). For
Zipf with exponent 1 over N items, caching the top C items gives a hit ratio of about

$$
h \approx \frac{H_C}{H_N} \approx \frac{\ln C + 0.577}{\ln N + 0.577}
$$

With N = 100M items, caching 1M (1%) gives \( (13.8 + 0.58)/(18.4 + 0.58) \approx 0.76 \), and
caching 10M (10%) gives \( (16.1 + 0.58)/18.98 \approx 0.88 \). Each tenfold increase in memory
adds only about 12 points of hit ratio, so returns diminish. When skew is steeper than Zipf-1,
which is common for social and media content, small caches do much better. Measure your own
curve. Replaying a day of production keys through a simulator is the honest way to size a cache.

**Worked sizing example.** A profile service has 200M users and 40M daily actives. A serialized
profile is about 1 KB, and per-key overhead in Redis is roughly 50–100 bytes, so call it
1.1 KB per entry. The daily working set is 40M × 1.1 KB ≈ **44 GB**. Add about 30% headroom
for fragmentation and growth, giving roughly 57 GB. That fits in about 4 shards of 16 GB, or 8
shards for throughput and smaller failure blast radius. Each shard gets a replica, so 16 nodes.
Peak reads at 300K/s spread over 8 shards is about 37K ops/s per shard, comfortably within
range. Losing one shard sends one eighth of the traffic to the database: 300K × 1/8 ≈ 37K
reads/s. **Check that the database survives that number**, or have a fallback such as a gutter
pool or replica promotion that keeps the miss storm short.

### Redis as a distributed cache

Redis is the default distributed cache in most designs, so know the four things it is judged on.

**Data structures.** Redis is a data structure server, not only a byte store. Strings (with
`INCR` and bitmaps) hold serialized objects and counters. Hashes hold an object's fields, so you
can read or update one field without rewriting the whole value. Sorted sets hold leaderboards,
timelines and sliding-window rate limiters. Lists and streams hold queues and logs, and
HyperLogLog counts distinct items in at most 12 KB. Picking the right structure often removes a
read-modify-write race, because each command is atomic on the single command thread
([Redis data types](https://redis.io/docs/latest/develop/data-types/)).

**Eviction.** Set `maxmemory` and a `maxmemory-policy`. On 64-bit builds `maxmemory` defaults to
0 (no limit), so an unconfigured Redis grows until the OS kills it. The open-source default
policy is `noeviction`, which returns errors on commands that add data once memory is full. That
is right for a primary data store and wrong for a cache. For a pure cache, use `allkeys-lru` (the
docs' suggested default when a subset of keys is much hotter than the rest) or `allkeys-lfu` for
stable popularity. Redis 8.6 added `allkeys-lrm` (least recently *modified*), which ignores reads, so
entries that are read but never refreshed can still age out. The `volatile-*` policies evict only keys with a TTL and are meant for an
instance that mixes cache keys with keys that must not be evicted; with no TTL keys they behave
like `noeviction`. Managed services differ: ElastiCache's default parameter group uses
`volatile-lru`, so check the setting rather than assuming. Running two instances is usually
cleaner than mixing. Leave memory headroom for replication and persistence
buffers, which are not counted against `maxmemory`
([Redis key eviction](https://redis.io/docs/latest/develop/reference/eviction/)).

**Replication.** Each primary streams its writes to one or more replicas **asynchronously**.
Replicas can serve reads, and Sentinel or Cluster promotes one if the primary dies. Because
replication is asynchronous, a failover can lose writes the primary had already acknowledged.
`WAIT` reduces that window but does not make Redis strongly consistent
([Redis replication](https://redis.io/docs/latest/operate/oss_and_stack/management/replication/)).
For a cache that is acceptable, because a lost write is just a future miss. It is not acceptable
for data that exists only in Redis.

**Cluster mode.** Redis Cluster splits the keyspace into 16,384 hash slots, with
`slot = CRC16(key) mod 16384`, and assigns slot ranges to primaries. Clients cache the slot map
and are redirected with `MOVED` (slot has moved) or `ASK` (slot is migrating) when it is stale.
Multi-key commands and Lua scripts work only when all keys are in the same slot. Force that with
a **hash tag**: only the part inside braces is hashed, so `{user42}:profile` and `{user42}:feed`
land together. Resharding moves slots between nodes while the cluster stays online
([Redis Cluster specification](https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/)).
Older versions moved a slot key by key, which is where `ASK` redirects and failed multi-key commands
came from. [Redis 8.4](https://redis.io/docs/latest/develop/whats-new/8-4/) and
[Valkey 9.0](https://valkey.io/blog/atomic-slot-migration/) can move whole slots atomically.
The alternative is client-side or proxy-based sharding of independent primaries, which is how
many Memcached and older Redis fleets run. The [Distributed Cache](../case-studies/distributed-cache.md)
case study designs both.

### Redis vs Memcached

| Dimension | Redis (and the Valkey fork) | Memcached |
|---|---|---|
| Data model | Strings, hashes, lists, sets, sorted sets, streams, HyperLogLog, bitmaps, geo | Opaque byte strings |
| Threading | Command execution on one main thread (I/O threads optional) | Multithreaded |
| Scaling a node | Scale out with more shards; one shard ≈ one core | Scales up with cores on one node |
| Persistence | RDB snapshots, AOF log (optional) | None |
| Replication / HA | Built-in replicas, Sentinel, Redis Cluster (16,384 hash slots) | None built in; the client or proxy (mcrouter) handles it |
| Memory management | jemalloc, per-key overhead, fragmentation to watch | Slab allocator with fixed-size chunk classes, less fragmentation, slab calcification risk |
| Atomic operations | Rich: INCR, Lua scripts, transactions (MULTI), CAS-like WATCH | `cas`, `incr`, `add` |
| Eviction | Configurable: LRU, LFU, random, TTL-based (sampled) | Segmented LRU per slab class |
| Best for | Caches that also need structures: leaderboards, rate limiters, queues, sessions | Pure, huge, simple look-aside object caches |

Default to Redis when you need anything beyond get and set, or built-in replication. Memcached
still wins for very large, simple look-aside caches where multithreaded efficiency per node and
operational simplicity matter.

**Redis or Valkey?** Redis left the BSD license in March 2024 (version 7.4), and the Linux
Foundation's **Valkey** fork continued from 7.2 under BSD. Since Redis 8 (May 2025), Redis is also
available under AGPLv3, an OSI-approved open-source license, next to its two source-available ones
([Redis licenses](https://redis.io/legal/licenses/)). Both speak the same protocol, and the core
commands on this page work on either. They are diverging at the edges, though: Redis 8 bundles JSON,
search, probabilistic and vector types into the core, while Valkey works mainly on throughput and
memory per node. Check which one, and which version, your cloud provider actually runs.

### Consistency across regions

A multi-region deployment usually has one write region per data item and a cache per region.
Three problems appear:

1. **Invalidation must cross regions.** A write in us-east must evict the key in eu-west. If
   eu-west invalidates on a timer or on its own app writes only, it serves stale data for a
   full TTL. Drive invalidation from the **replicated** commit stream in each region, so each
   region's cache is invalidated when its local replica applies the change.
2. **Replication lag races invalidation.** If eu-west's cache is invalidated before the eu-west
   database replica has applied the write, the next miss re-reads the old row from the replica
   and caches it again. That is the stale set across an ocean. Invalidating from the replica's
   own log fixes the ordering.
3. **Read-your-writes for the writer.** A user who writes in a non-primary region and immediately
   reads may see old data. Facebook's answer was **remote markers**. Before writing, the web
   server sets a marker for the key in its region. On a miss, a reader that sees the marker
   goes to the primary region's database instead of the lagging local replica. Facebook
   explicitly trades extra latency on those misses for less staleness.

See [Replication](replication.md) for the lag anomalies and
[Multi-Region & Cell-Based Architecture](../patterns/multi-region-cells.md) for region design.

### What Facebook learned running memcache at scale

The NSDI '13 paper
[Scaling Memcache at Facebook](https://www.usenix.org/conference/nsdi13/technical-sessions/presentation/nishtala)
is the most useful caching document ever published. Its summary page here is
[TAO & Memcache at Facebook](../papers/tao-memcache.md). The lessons that transfer:

- **Look-aside with delete on write.** The cache is just a cache. Deletes are idempotent and safe
  to retry.
- **Leases** solve both the stale set and the thundering herd with one mechanism, described above.
- **Gutter pools.** When a memcached server stops responding, clients do not rehash its keys onto
  the surviving servers. Rehashing would push a hot shard's load onto a neighbor and can cascade.
  Instead, they retry against a small dedicated **Gutter** pool, about 1% of the cluster's
  servers. Its entries expire quickly, and the backing store stays protected while automation
  replaces the dead server.
- **Invalidation from the commit log** (mcsqueal) instead of from application code, batched to
  reduce packet rates.
- **Regional pools.** Data that is large but rarely read is cached once per region instead of in
  every frontend cluster. That trades a bit of latency for a large memory saving.
- **Cold-cluster warmup.** A new cluster reads misses from a warm cluster's cache instead of the
  database until it fills, with a hold-off to avoid races on deletes.
- **mcrouter** pools connections and routes requests, so thousands of web threads do not each
  open a socket to every cache server.

## Trade-offs

| Decision | Option A | Option B | Choose A when | Choose B when |
|---|---|---|---|---|
| Invalidate vs expire | Explicit delete on write | TTL only | Users notice staleness; writes are identifiable | Data tolerates minutes of staleness; many writers |
| Update vs delete on write | SET new value | DEL key | Value is cheap and you need a warm cache after writes | Default; avoids write-write ordering races |
| Local vs distributed | In-process cache | Redis or Memcached | Hot, small, read-mostly data; second-level staleness OK | Large data; must be consistent across servers |
| Cache objects vs query results | Cache entities by ID | Cache full query/page results | Many queries share entities; easy invalidation | Expensive aggregations; staleness acceptable |
| Hit ratio vs memory cost | Bigger cache | Smaller cache + DB headroom | Miss cost is high; DB is the bottleneck | Data is uniformly accessed (low skew) |
| Fail open vs closed | On cache outage, go to DB | On cache outage, shed load | DB can absorb the miss storm | DB would collapse; protect it with load shedding |

## Numbers to remember

- In-process cache read: ~100 ns. Redis/Memcached in the same datacenter: ~0.2–1 ms round trip.
  SSD-backed DB read: ~1–10 ms.
- One Redis shard: roughly 100K–200K simple ops/s without pipelining. Pipelining and I/O threads
  push it much higher: upstream benchmarks of Valkey 9.1 reached 2.1M requests/s on one server with
  9 I/O threads and pipelines of 10
  ([AWS, 2026](https://aws.amazon.com/blogs/database/announcing-valkey-9-1-for-amazon-elasticache/)).
  One Memcached node scales with cores.
- Redis per-key overhead: roughly 50–100 bytes beyond the value.
- Hit ratio 90% → 99% = **10× less database load**.
- TTL jitter: ±10% at least. A 1-hour TTL spreads over a 12-minute window.
- Stampede size ≈ request rate × recompute time (50K/s × 200 ms = 10K duplicate queries).
- Facebook gutter pool: about 1% of servers. Lease tokens: at most one per key per 10 s.

## Failure modes and gotchas

- **Cold start / cache loss.** After a restart or flush, the hit ratio is 0% and the database
  takes all the traffic. Warm caches before cutover (replay hot keys, read through a warm peer),
  restart shards one at a time, and keep the database provisioned for a realistic worst-case
  miss ratio, not the steady-state one.
- **Cascading failure through rehashing.** A dead node's keys move to its ring neighbor. The
  neighbor now carries double load, slows down, gets marked dead, and the failure moves
  around the ring. Use gutter pools, bounded-load hashing or a fixed slot map.
- **Synchronized expiry.** Bulk loads with identical TTLs expire together. Always add jitter.
- **Inconsistent cache keys.** A key that omits a dimension (locale, tenant, permission set,
  API version) serves one user's data to another. This is a security bug, not just a correctness
  bug. Build keys with one shared function and include a schema version (`v3:user:42`), so a
  deploy that changes the value's format does not read old entries.
- **Large values.** A 5 MB value in Redis blocks the single command thread while it is
  serialized and saturates network links. Keep values small (under ~100 KB), split or compress
  big ones, and alert on big keys.
- **Caching errors.** Caching a timeout or a 500 as if it were data amplifies a transient failure
  into a long one. Only negative-cache real "not found" results.
- **Hidden dependency.** Services start depending on the cache's 99% hit ratio for correctness of
  their SLOs without anyone noticing. Run game days that flush a shard in staging and measure.
- **Memory fragmentation and eviction surprises.** `used_memory` can be well below the RSS. If
  `maxmemory` is set too close to physical RAM, the OS OOM-kills Redis instead of Redis evicting.
  Leave headroom for replication and fork buffers when persistence is on.

## In the real world

- **Facebook** built leases, gutter pools, regional pools and commit-log invalidation around
  memcached:
  [Scaling Memcache at Facebook (NSDI '13)](https://www.usenix.org/conference/nsdi13/technical-sessions/presentation/nishtala).
  TAO later put a graph-aware, write-through cache in front of MySQL:
  [TAO (USENIX ATC '13)](https://www.usenix.org/conference/atc13/technical-sessions/presentation/bronson).
- **Uber**'s CacheFront puts Redis in front of Docstore. In 2024 it served over 40M reads/s with
  CDC-based invalidation and timestamp-deduplicated writes, and reported a 99%+ hit rate on its
  largest use case
  ([Uber, 2024](https://www.uber.com/blog/how-uber-serves-over-40-million-reads-per-second-using-an-integrated-cache/)).
  By 2025 it served over 150M reads/s and had added synchronous invalidation on the write path
  ([Uber, 2025](https://www.uber.com/blog/how-uber-serves-over-150-million-reads/)).
- **Twitter** published traces and analysis of 153 cache clusters. It found that TTLs often
  define the working set and that FIFO is competitive with LRU:
  [OSDI '20](https://www.usenix.org/conference/osdi20/presentation/yang).
- **Amazon** documents the operational traps (cold starts, caches becoming load-bearing,
  negative caching) in
  [Caching challenges and strategies](https://aws.amazon.com/builders-library/caching-challenges-and-strategies/).
  See also [Amazon Builders' Library](../real-world/amazon.md).
- **Vimeo** used Google's consistent hashing with bounded loads in HAProxy, which reduced cache
  bandwidth by almost 8×:
  [Google Research blog](https://research.google/blog/consistent-hashing-with-bounded-loads/).

!!! tip "Principal's lens"
    - **A cache changes your failure model, not just your latency.** Once the hit ratio is 95%, the
      database is sized for 5% of traffic. Write down "what happens when the cache is empty" and
      either provision for it or build the shedding and warmup that make it survivable. This is
      the question to ask in every design review.
    - **Correctness has an owner.** Decide which team owns invalidation for each entity. CDC-driven
      invalidation moves that ownership from "every engineer who writes an UPDATE" to one
      pipeline, which is usually the right organizational move at scale.
    - **Measure miss cost, not hit ratio.** A 99% hit ratio on cheap keys matters less than 80% on
      a key that triggers a 2-second fan-out query. Instrument misses by key prefix and by
      recomputation cost.
    - **Caching is a reversible decision. A bad cache key format is not.** Version your keys and
      value formats from day one, so you can change serialization without a flush.
    - **Before adding a cache, ask if the query is just slow.** A missing index or N+1 query
      behind a cache stays a time bomb. Fix the source, then cache.

## Interview angle

Caching shows up in nearly every design interview: URL shortener redirects, news feed
timelines, product pages, session stores, rate limiters. A mid-level answer says "add Redis".
A strong answer:

- States **what** is cached (entity, query result, rendered fragment), the **key**, the **TTL
  and why**, and the expected **hit ratio** with a rough working-set size.
- Names the **pattern** (cache-aside with delete on write) and the **staleness bound** the
  product accepts.
- Raises the **stampede** and **hot key** problems before the interviewer does, with concrete
  fixes (singleflight, stale-while-revalidate, local L1, key replication).
- Explains what happens on **cache failure**: does the database survive, and what sheds load if
  it would not?
- For multi-region designs, says how invalidation crosses regions.

Sample questions:

1. Design the caching layer for a product catalog with 50M items and 500K reads/s at peak.
2. A celebrity posts and their profile key takes 2M reads/s. What breaks, and what do you do?
3. How do you keep the cache consistent with the database when 30 services write to the same
   tables?
4. Your cache cluster restarted and the database is at 100% CPU. Walk through recovery and
   prevention.
5. Compare write-through and cache-aside for a shopping cart.

Related case studies: [Distributed Cache](../case-studies/distributed-cache.md),
[News Feed](../case-studies/news-feed.md), [URL Shortener](../case-studies/url-shortener.md).

## Check yourself

??? question "Your cache hit ratio drops from 99% to 98%. Why might the on-call engineer get paged for database overload?"
    Database load is proportional to the miss ratio, which went from 1% to 2%. That doubles the
    reads reaching the database. If the database was provisioned with less than 2× headroom over
    the steady miss rate, it saturates. The hit ratio looked like a 1-point change, but the
    miss ratio changed by 100%.

??? question "Describe the stale-set race in cache-aside and two ways to prevent it."
    A reader misses and reads v1 from the database. A writer then commits v2 and deletes the
    key. The delayed reader then sets v1 into the cache, which stays stale until the TTL. Leases
    prevent it: the writer's delete invalidates the reader's lease token, so its later set is
    rejected. Versioned sets also prevent it: the cache keeps a version with the value and
    rejects a set with an older version. CDC-driven invalidation with versioned upserts is a
    third approach.

??? question "A key is read 20K times/s and takes 500 ms to recompute. Estimate the stampede, then name three mitigations."
    20,000 × 0.5 s ≈ 10,000 concurrent misses go to the database at expiry. Mitigations:
    singleflight per process, which reduces it to one recompute per app server; a distributed
    lock or lease, which gets it to about one globally; probabilistic early refresh (XFetch) or
    serving stale while one request revalidates, so the key never goes cold.

??? question "Why does Facebook route requests for a dead memcached server to a gutter pool instead of rehashing them?"
    Rehashing moves the dead server's whole key range, including its hot keys, onto other live
    servers. That can overload them and cascade. A small dedicated gutter pool with short TTLs
    absorbs the misses, protects the database, and leaves the rest of the cluster's load
    unchanged until the server is replaced.

??? question "When is W-TinyLFU better than LRU, and why does it have a small LRU window?"
    It is better when a scan or a burst of one-hit items would flush LRU's hot set. TinyLFU only
    admits a newcomer if its estimated frequency beats the eviction victim's. Pure frequency
    admission would reject new items before they can build a count, which hurts bursty
    workloads where a new item becomes hot quickly. The small LRU window gives new items a short
    probation to earn frequency first.

??? question "You add negative caching for missing users and now newly registered users see 'not found' for a minute. What went wrong and how do you fix it?"
    The create path does not invalidate the negative entry, so the earlier `NOT_FOUND` survives
    until its TTL. Delete or overwrite the key on create, and keep negative TTLs shorter than
    positive ones. For high-volume misses, consider a Bloom filter of existing IDs instead of
    one negative entry per key.

??? question "A scraper requests millions of random product IDs. Negative caching did not help. Why, and what does?"
    This is cache penetration with random keys. Every key is new, so every request misses the
    negative cache too, and the negative entries only waste memory. Validate the ID format first,
    then put a Bloom filter of existing IDs in front of the cache: "definitely absent" returns 404
    with no database read, at about 9.6 bits per key for 1% false positives. Add a per-client
    limit on not-found responses to cut off the scraper itself.

??? question "Distinguish cache breakdown from cache avalanche, and give the fix that is specific to each."
    Breakdown is one hot key expiring, which causes a burst of identical queries. Fix it with
    single-flight or a lock on the rebuild, logical expiry that serves the old value while one
    caller refreshes, or XFetch early refresh. Avalanche is many keys disappearing at once,
    through synchronized TTLs or loss of a cache node or cluster. Fix it with TTL jitter, replicas
    across zones, L1 caches, and a circuit breaker and concurrency limit that keep the database
    alive while the cache recovers.

??? question "Why is `noeviction` the wrong `maxmemory-policy` for a Redis cache, and what would you choose?"
    With `noeviction`, Redis returns errors on writes once memory is full, so the cache stops
    accepting new entries and the application sees failures instead of evictions. Use
    `allkeys-lru` for typical skewed access, or `allkeys-lfu` when popularity is stable. Use
    `volatile-*` only if the instance must also hold keys that may never be evicted, and prefer
    separate instances in that case. Check managed defaults too: ElastiCache uses `volatile-lru`,
    which evicts nothing if your cache keys have no TTL.

## Further reading

- [Scaling Memcache at Facebook — Nishtala et al., NSDI '13](https://www.usenix.org/conference/nsdi13/technical-sessions/presentation/nishtala)
- [Caching challenges and strategies — Amazon Builders' Library](https://aws.amazon.com/builders-library/caching-challenges-and-strategies/)
- [Optimal Probabilistic Cache Stampede Prevention — Vattani, Chierichetti, Lowenstein, VLDB 2015](https://www.vldb.org/pvldb/vol8/p886-vattani.pdf)
- [TinyLFU: A Highly Efficient Cache Admission Policy — Einziger, Friedman, Manes](https://arxiv.org/abs/1512.00727)
- [ARC: A Self-Tuning, Low Overhead Replacement Cache — Megiddo and Modha, FAST '03](https://www.usenix.org/conference/fast-03/arc-self-tuning-low-overhead-replacement-cache)
- [A large scale analysis of hundreds of in-memory cache clusters at Twitter — OSDI '20](https://www.usenix.org/conference/osdi20/presentation/yang)
- [Redis key eviction documentation](https://redis.io/docs/latest/develop/reference/eviction/)
- [Redis replication](https://redis.io/docs/latest/operate/oss_and_stack/management/replication/) and the
  [Redis Cluster specification](https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/)
- [How Uber serves over 40 million reads per second with an integrated cache](https://www.uber.com/blog/how-uber-serves-over-40-million-reads-per-second-using-an-integrated-cache/)
