# Design a Unique ID Generator

!!! abstract "The problem in one minute"
    Every row, message, order and event in a distributed system needs an identifier. The requirement
    here is specific: IDs must fit in 64 bits, be roughly sortable by creation time, be generated at
    10,000+ per second per node, and need **no coordination on the hot path**, because a network call
    per ID would put a shared dependency in front of every write in the company. The standard answer is
    a Snowflake-style layout (timestamp, worker ID, sequence). The parts that separate a strong answer
    are what candidates skip: how a node gets a worker ID that no other live node holds, what happens
    when the clock jumps backwards, how IDs survive multi-region deployments, and how you test
    something whose failure is a silent duplicate.

Background on the families of ID schemes lives in [unique ID generation](../building-blocks/id-generation.md),
and the clock theory in [time, clocks and ordering](../distributed/time-clocks.md).

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
|---|---|---|
| Size? | 64-bit signed integer (fits `BIGINT`, primary keys, compact indexes) | Rules out 128-bit UUIDs |
| Ordering? | Roughly time-ordered: IDs from the same node strictly increase; across nodes ordered within clock skew | Enables time-sorted indexes, pagination by ID |
| Throughput? | 10K+ IDs/s per node sustained; bursts much higher; ~1M IDs/s fleet-wide | Sequence bits |
| How many generators? | Up to ~100 concurrent processes per region, 3 regions today, room for a few more regions (well under 1,000 in total) | Worker ID bits |
| Lifetime? | At least 50 years | Timestamp bits and epoch |
| Must IDs be unguessable? | No; they are internal keys. Public-facing tokens use a different scheme | Allows a predictable structure |
| Strictly sequential (no gaps)? | No; gaps are fine | Rules out a single counter |
| Deployment? | Embedded library in services; a small RPC service for clients that cannot embed it | Coordination model |

## 2. Requirements

**Functional**

- `next_id()` returns a 64-bit integer unique across the whole company, forever.
- Batch API `next_ids(n)` for bulk inserts.
- Decode an ID into its timestamp, region and worker for debugging.

**Non-functional**

- No network call per ID. Generation in well under a microsecond in-process.
- Uniqueness is absolute: a duplicate is a correctness bug (two orders with the same key), not a
  degraded mode.
- Availability: a node keeps generating IDs while the coordination service is briefly down.
- Monotonic per node, even across restarts and clock adjustments.

**Out of scope**

- Gapless sequences (invoice numbers with legal requirements need a separate, transactional counter).
- Secret or unguessable tokens (use 128 random bits from a CSPRNG).

## 3. Back-of-the-envelope estimates

**Timestamp bits.** Millisecond precision for 50+ years:

$$
2^{41} \text{ ms} = 2.2 \times 10^{12} \text{ ms} \div (1000 \times 86{,}400 \times 365) \approx 69.7 \text{ years}
$$

41 bits gives ~70 years from a custom epoch (for example, the launch date of the system, not 1970,
which would waste 56 years of range).

**Worker bits.** Up to ~1,000 generators in total fits in \( 2^{10} = 1{,}024 \) workers. If you also encode
the region, split it as 3 region bits + 7 worker bits (8 regions x 128 workers), or 2 + 8 (4 regions x
256 workers). The binding limit is then per region: 3 + 7 caps each region at 128 concurrent generators,
which covers today's ~100 with modest headroom. This design uses 3 + 7 and alerts on headroom
(section 9).

**Sequence bits.** The remaining bits: \( 64 - 1 \text{ (sign)} - 41 - 10 = 12 \), so 4,096 IDs per
millisecond per worker:

$$
4{,}096 \times 1{,}000 = 4.1 \times 10^6 \text{ IDs/s per worker}
$$

That is 400x the 10K/s requirement. Fleet-wide ceiling: \( 1{,}024 \times 4.1\text{M} \approx 4 \times 10^9 \)
IDs/s, far beyond need.

**Coordination traffic.** ~300 processes each renewing a lease and writing their last timestamp every
~3 seconds: ~100 keepalives/s plus ~100 small writes/s to the coordination store. Trivial for etcd or ZooKeeper, but worth noting because those systems are
sized for small, steady loads.

## 4. API design

In-process library (the main path):

```java
interface IdGenerator {
    long nextId();                      // blocks at most a few ms on sequence exhaustion
    long[] nextIds(int n);              // reserves a contiguous run when possible
    IdParts decode(long id);            // {timestampMs, region, worker, sequence}
}
```

RPC service for languages or environments that cannot run the library (for example, serverless
functions with no stable identity):

```http
POST /v1/ids?count=100
200 OK
{ "ids": ["130175082102161408", "130175082102161409", ...] }
```

!!! warning "Serialize 64-bit IDs as strings in JSON"
    JavaScript numbers are IEEE 754 doubles and represent integers exactly only up to \( 2^{53} \).
    With 22 bits below the timestamp, every Snowflake ID minted more than \( 2^{31} \) ms (about 25
    days) after the epoch exceeds \( 2^{53} \) and silently loses its low bits when parsed by a browser, so two
    different IDs become the same number on the client. Always send IDs as strings in JSON APIs, even
    though they are integers in storage.

## 5. Data model

The ID layout (most significant bit first):

| Bits | Field | Range | Notes |
|---|---|---|---|
| 1 | Sign | Always 0 | Keeps IDs positive in signed 64-bit types |
| 41 | Timestamp | ms since custom epoch | ~70 years |
| 3 | Region | 0–7 | Optional; part of the worker ID space |
| 7 | Worker | 0–127 per region | Leased from the coordination service |
| 12 | Sequence | 0–4,095 | Resets each millisecond |

Because the timestamp occupies the top bits, numeric order approximates creation order: sorting by ID
sorts by time within clock skew. This is why these IDs make good primary keys in B-tree indexes (new
rows append near the right edge of the index) and good cursors for pagination.

Coordination state (in etcd or ZooKeeper):

| Key | Value | Lifetime |
|---|---|---|
| `/idgen/{region}/workers/{worker_id}` | holder identity (host, pid, start time) | Bound to a lease with a 10 s TTL |
| `/idgen/{region}/last_ts/{worker_id}` | last timestamp reported by the holder | Persistent; updated every few seconds |

## 6. High-level design

```mermaid
flowchart LR
    subgraph SVC["Service process"]
        APP["Application code"] --> LIB["ID library<br/>timestamp, worker, sequence"]
        LIB --> CLK["Clock guard<br/>monotonic anchor"]
        LIB --> LEASE["Lease keeper<br/>renews worker ID"]
    end
    LEASE <-->|"lease grant, keepalive"| COORD[("etcd or ZooKeeper<br/>per region")]
    LEASE -->|"report last timestamp"| COORD
    NTP["Time sync<br/>NTP or PTP"] -.-> CLK
    EXT["Clients that cannot embed"] --> IDSVC["ID RPC service<br/>runs the same library"]
    IDSVC <-->|"lease"| COORD
    LIB --> MET["Metrics<br/>clock regressions, waits, lease age"]
```

**Startup.** The lease keeper picks a free worker ID, claims it atomically in the coordination service
under a TTL lease, checks the last timestamp recorded for that worker, and only then enables
generation.

**Hot path.** `next_id()` reads the clock, compares with the last timestamp, increments the sequence
or resets it, and composes the bits. No I/O, no locks beyond a compare-and-swap on a single 64-bit word
of state.

**Background.** The lease keeper renews the lease every few seconds and writes the latest timestamp so
the next holder of this worker ID knows where it left off.

## 7. Deep dives

### 7.1 Options compared

| Scheme | Size | Time-ordered | Hot-path coordination | Throughput | Main drawback |
|---|---|---|---|---|---|
| Database auto-increment | 64 bits | Yes | Every ID hits one DB | Thousands/s | Single point of failure and bottleneck |
| Multiple DBs with offset/step (`id % k`) | 64 bits | Roughly | Every ID hits a DB | k x one DB | Cannot add servers without re-planning steps |
| Ticket server (one DB row per sequence, as Flickr described) | 64 bits | Yes | Every ID, or every batch | Thousands/s | Still a central dependency |
| Range/segment allocation (lease blocks of 1,000 IDs) | 64 bits | Within a block only | One call per block | Very high | Ordering across nodes is poor; wasted ranges on crash |
| UUIDv4 | 128 bits | No | None | Very high | Random inserts fragment B-tree indexes; 2x size |
| [UUIDv7](https://www.rfc-editor.org/rfc/rfc9562) / [ULID](https://github.com/ulid/spec) | 128 bits | Yes (ms) | None | Very high | 128 bits, which the requirements rule out |
| [MongoDB ObjectId](https://www.mongodb.com/docs/manual/reference/method/ObjectId/) | 96 bits | Seconds | None | High | Not 64-bit; second granularity |
| Snowflake (41/10/12) | 64 bits | Yes (ms, k-sorted) | Only at startup (worker ID) | 4M/s per worker | Clock dependency; worker ID management |
| [Sonyflake](https://github.com/sony/sonyflake) (39-bit time in 10 ms units, 8-bit sequence, 16-bit machine) | 64 bits | Yes (10 ms) | Startup only | ~25.6K/s per worker | Lower per-worker rate, more workers |
| [Instagram style](https://medium.com/instagram-engineering/sharding-ids-at-instagram-1cf5a71e5a5c) (time + logical shard + sequence, generated in the database) | 64 bits | Yes | None beyond the DB write itself | Per shard | Ties IDs to the database's logical shard |

**Decision: Snowflake layout as an embedded library**, because it is the only option meeting all four
requirements (64-bit, time-ordered, 10K+/s per node, no hot-path coordination). The UUIDv7 family is the
better default when 128 bits are acceptable: it needs no worker IDs at all, which removes the hardest
operational part of this design.

### 7.2 Generating an ID

```java
final class Snowflake {
    private static final long EPOCH = 1767225600000L;      // 2026-01-01T00:00:00Z
    private final long workerBits;                          // region << 7 | worker
    private long lastTs = -1, seq = 0;

    synchronized long nextId() {
        long ts = clock.nowMillis();                        // monotonic-anchored, see 7.4
        if (ts < lastTs) ts = handleRegression(ts);         // wait or fail, never reuse
        if (ts == lastTs) {
            seq = (seq + 1) & 0xFFF;
            if (seq == 0) ts = waitUntilAfter(lastTs);      // 4,096 used this ms: spin to next ms
        } else {
            seq = 0;                                        // consider a random start to spread low bits
        }
        lastTs = ts;
        return ((ts - EPOCH) << 22) | (workerBits << 12) | seq;
    }
}
```

Details worth mentioning:

- **Sequence exhaustion** waits for the next millisecond; at 4,096 per ms this happens only under extreme
  bursts and costs under 1 ms.
- **Sequence start.** Resetting to 0 each millisecond means low-traffic services produce IDs whose low
  bits are almost always zero. If anything downstream shards by `id % k`, every ID lands on the same
  shard. Either start each millisecond at a small random value or shard by a hash of the ID.
- **Lock contention.** A `synchronized` method handles millions of calls per second on one core. For
  very hot paths, pack `lastTs` and `seq` into one `AtomicLong` and use compare-and-swap.

### 7.3 Worker ID assignment with leases

Two live processes with the same worker ID will produce duplicate IDs whenever they generate in the same
millisecond with the same sequence. Static configuration (worker ID in a config file or derived from the
host name) works until someone clones a VM, scales a deployment, or reuses a host name. Use a
coordination service that offers leases and atomic creates, such as etcd (see its
[API concepts](https://etcd.io/docs/v3.7/learning/api/)) or ZooKeeper ephemeral nodes; background in
[Chubby and ZooKeeper](../papers/chubby-zookeeper.md) and [consensus](../distributed/consensus.md).

```mermaid
sequenceDiagram
    participant P as Service process
    participant E as etcd (region)
    P->>E: grant lease (TTL 10 s)
    E-->>P: lease L
    loop try worker IDs starting at a random offset
        P->>E: txn: if workers/42 absent then create workers/42 with lease L
        E-->>P: success
    end
    P->>E: get last_ts/42
    E-->>P: 1767301234567
    P->>P: wait until local clock is past last_ts/42 plus TTL
    P->>P: enable generation with worker 42
    loop every 3 s
        P->>E: keepalive lease L
        E-->>P: ok, TTL refreshed
        P->>E: put last_ts/42 = current timestamp
    end
    Note over P,E: If keepalives fail for 7 s, stop generating before TTL can expire
```

Rules that make this safe:

1. **Atomic claim.** Use a transaction ("create if absent") bound to the lease, so two processes cannot
   both claim worker 42.
2. **Self-fencing.** The process tracks when it last successfully renewed. If it cannot renew for longer
   than `TTL - safety margin` (for example, 7 s of a 10 s TTL), it stops issuing IDs *before* the server
   could expire the lease and hand worker 42 to someone else. Local time for this check must come from a
   monotonic clock. Brief coordination outages therefore pause ID generation only after several seconds;
   pick the TTL to balance outage tolerance against how long a crashed worker's ID stays unavailable.
3. **Last-timestamp handoff.** A new holder of worker 42 must not generate IDs with a timestamp at or
   below what the previous holder used. The previous holder may have kept generating for up to the
   self-fence window after its last `last_ts` write, so read `last_ts/42` and wait until the local clock
   is past `last_ts + TTL` (10 s here). That holds even if the new host's clock is behind the old
   host's. For the bound to be true, the self-fence must run from the last successful `last_ts` write as
   well as the last keepalive; otherwise a holder whose keepalives succeed while its writes fail can run
   past it. With a 7 s fence and a logical clock allowed 1 s ahead (section 7.4), 10 s leaves 2 s of margin.
4. **Random starting offset** when scanning for free IDs avoids a thundering herd of a hundred pods all trying
   worker 0 at deploy time.

### 7.4 Clock skew and rollback

The design depends on the wall clock never going backwards on a given worker. It does go backwards:
NTP can step the clock after a large correction, VMs can be paused and resumed, an operator can set the
time, and leap seconds may be handled by stepping. See [time, clocks and ordering](../distributed/time-clocks.md).

| Situation | Risk | Handling |
|---|---|---|
| Small regression during process life (a few ms) | Reusing a timestamp-sequence pair | Wait until the clock catches up to `lastTs`, then continue |
| Large regression during process life (seconds) | Long stall or duplicates | Refuse to generate, raise an alert, drain the instance; or keep issuing from a logical clock (see below) |
| Clock behind at startup vs previous holder | Duplicates with IDs issued before restart | Persisted `last_ts` per worker; wait or fail fast at startup |
| Clock far ahead (bad NTP source) | IDs from the future; later IDs from correct nodes sort "before" them | Refuse to start if local time differs from a trusted reference by more than a threshold |

**Monotonic anchoring** removes most in-process regressions: at startup record `wall0 = wall clock` and
`mono0 = monotonic clock`; afterwards compute `now = wall0 + (monotonic_now - mono0)`. The monotonic clock
never goes backwards, so NTP steps cannot cause regressions while the process runs. The cost is drift:
if the hardware oscillator is off, the anchored time diverges from true time over days. Re-anchor
periodically, but only forward (if the new anchor would be behind, keep the old one until real time
catches up).

**Logical-clock fallback.** Some implementations, on regression, simply keep using `lastTs` and
increment the sequence, borrowing from the future (if the sequence overflows, advance `lastTs` by one
millisecond logically). IDs stay unique and monotonic; their embedded timestamp becomes slightly wrong.
This is a good choice when availability matters more than timestamp accuracy; bound how far ahead you
allow the logical clock to run (for example, 1 s) before failing.

**Decision:** monotonic anchoring plus logical-clock fallback for regressions under 1 s, fail and alert
above that, persisted `last_ts` at startup, and a startup check against trusted time.

### 7.5 Multi-region

- Give each region its own coordination cluster and its own slice of worker IDs (3 region bits). Regions
  never coordinate with each other, so a cross-region network partition does not affect ID generation.
- Cross-region ordering is only as good as clock synchronization between regions, typically within a few
  milliseconds with well-run NTP, and much tighter with PTP or cloud time services. Make it clear to
  consumers that IDs are **k-sorted**: two IDs created a few milliseconds apart on different nodes may
  compare in either order. If a consumer needs a true causal order (for example, per conversation), it
  needs a per-key sequence from a single owner, not a global ID. The [chat system](chat-system.md)
  case study uses exactly that.
- Disaster recovery: if a region is lost, its worker IDs are simply not used. Never move a region's ID
  slice to another region without carrying over `last_ts`.

### 7.6 Testing a generator whose failure is silent

Duplicates rarely show up in unit tests; they appear at 3 a.m. under a clock step on a cloned VM. Test
the conditions, not just the happy path:

- **Injectable clock** for every test: step backwards by 1 ms, 10 ms, 5 s; freeze time; jump forward.
- **Property tests**: for random sequences of clock readings and call patterns, IDs are strictly
  increasing per instance and unique across instances with distinct workers.
- **Exhaustion test**: request 10,000 IDs within one frozen millisecond and assert the generator waits
  rather than wraps.
- **Lease chaos**: partition the process from etcd and assert it stops generating before TTL expiry;
  start a second process that claims the same worker ID only after expiry; assert no overlap in issued
  `(timestamp, sequence)` ranges.
- **Production canary**: a sampled stream of generated IDs into a uniqueness checker (a Bloom filter
  over recent IDs with an exact confirm on hits) that alerts on duplicates. The best test of a
  never-duplicate system is a detector in production.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks next |
|---|---|---|---|
| v1 | One database | `BIGSERIAL` / auto-increment | Sharding: IDs collide across shards |
| v2 | A few shards | Per-shard sequences with offset and step, or IDs generated in the database with a shard component | Adding shards; IDs encode the shard |
| v3 | Hundreds of services | Snowflake library with static worker IDs from config | Autoscaling and cloned VMs produce duplicate worker IDs |
| v4 | Hundreds of generator pods, 3 regions | Leased worker IDs, region bits, clock guards, production duplicate detector | Running out of 41-bit time in ~70 years (a problem for your successors, documented) |

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Two processes share a worker ID | Silent duplicates | Production duplicate detector; lease audit | Atomic lease claim, self-fencing before TTL expiry |
| Clock steps backward | Possible duplicates or stall | Regression counter metric | Monotonic anchoring, logical fallback, fail above threshold |
| Clock far ahead on one node | IDs out of order across nodes; future timestamps | Startup check against trusted time; clock offset metric | Refuse to start; alert |
| Coordination service down | New processes cannot start generating; running ones continue until self-fence deadline | Lease renewal errors | Generous TTL, multiple-AZ etcd cluster, existing workers keep going for the TTL window |
| Sequence exhaustion in a hot loop | Waits of under 1 ms | Wait counter | Batch API, more workers |
| Worker ID space exhausted (more than 128 pods in a region) | New pods cannot start | Free worker ID gauge | Monitor headroom; rebalance bits before you need them (a one-way door, so plan early) |
| IDs parsed as doubles in clients | Two IDs collapse into one on the client | Client bug reports | Strings in JSON; API linting |
| Downstream sharding by `id % k` | Hot shard because low bits are mostly zero | Shard skew | Randomized sequence start or hash-based sharding |

## 10. Trade-offs and alternatives

- **64-bit Snowflake vs 128-bit UUIDv7:** Snowflake is half the size (smaller indexes, faster joins) but
  requires worker ID management and is sensitive to clocks; UUIDv7 needs no coordination at all. If the
  64-bit constraint is negotiable, UUIDv7 is the lower-risk default for new systems.
- **Embedded library vs central service:** the library has no network hop and no shared dependency; the
  service is easier to adopt across languages and centralizes clock and lease logic. Offer the library
  as the default and the service as a fallback.
- **Time-ordered vs random:** time ordering gives index locality and easy pagination, but leaks creation
  time and volume to anyone who sees IDs. Do not expose these IDs where that matters; map them to opaque
  public IDs.
- **Bit allocation:** more worker bits means fewer sequence bits. 10/12 suits most companies; a company
  with tens of thousands of generators might choose 13 worker bits and 9 sequence bits (512 per ms per
  worker, still ample).

!!! tip "Principal's lens"
    - **The bit layout is a one-way door.** Every stored ID depends on it, and changing it later means
      either a new ID space or decoding two formats forever. Reserve a version bit or spare region bits
      if there is any doubt.
    - **Prefer designs that make duplicates impossible over designs that make them unlikely.** Leases
      with self-fencing and persisted timestamps convert a probabilistic failure into a deterministic
      stall, which is a much better failure mode.
    - **Know who consumes the "time-ordered" property.** Many teams quietly start depending on IDs for
      ordering semantics they were never promised. Document the k-sorted guarantee and the skew bound.
    - **IDs leak information.** Competitors can estimate your order volume from consecutive order IDs.
      Internal ordered IDs plus opaque external IDs is the mature pattern.
    - **The simplest correct answer may be not to build this.** If the database can generate keys or
      if 128 bits are acceptable, eliminating a fleet-wide coordination dependency is worth a lot.

## 11. Interview follow-ups

??? question "Why not use UUIDv4 everywhere?"
    128 bits doubles key size in every index and foreign key, and random UUIDs insert at random positions
    in B-tree indexes, causing page splits and poor cache locality on write-heavy tables. They also do not
    sort by time, so you cannot paginate by ID. UUIDv7 fixes the ordering issue but not the size.

??? question "How many IDs per second can a single worker produce, and what happens beyond that?"
    4,096 per millisecond, about 4.1 million per second. Beyond that, the generator waits for the next
    millisecond, so throughput caps rather than duplicating.

??? question "A VM is paused for 30 seconds and resumed. What happens?"
    The wall clock jumps forward when it resyncs, which is harmless for uniqueness. The danger is the
    lease: during the pause, keepalives stopped, so the lease may have expired and another process may
    hold the worker ID. On resume, the process must check its monotonic time since last successful renewal
    and stop generating if it exceeds the self-fence threshold, then reacquire a (possibly different)
    worker ID.

??? question "How do you guarantee IDs are increasing across restarts on the same host?"
    Persist the last timestamp per worker ID in the coordination store every few seconds and, at startup,
    wait until the clock is past it plus a margin covering how long the process could have kept
    generating after its last write (the lease TTL is a safe bound). Monotonic anchoring does not
    survive restarts, so persistence is needed.

??? question "Can I use these IDs to order messages in a chat conversation?"
    Only approximately. Two messages sent a few milliseconds apart through different servers can get IDs
    in the wrong order because of clock skew. For per-conversation ordering, assign sequence numbers at
    the conversation's single owner (a partition leader), and use Snowflake IDs only as unique keys.

??? question "How would you generate IDs that are 64-bit but not guessable?"
    Generate a Snowflake ID internally and expose a keyed permutation of it (for example, a small block
    cipher over 64 bits), which is reversible with the key and still unique. Or store an extra random
    public ID column.

## References

- [Twitter Snowflake (archived repository)](https://github.com/twitter-archive/snowflake) and the original
  [announcement post](https://blog.twitter.com/engineering/en_us/a/2010/announcing-snowflake).
- [Instagram Engineering: Sharding & IDs at Instagram](https://medium.com/instagram-engineering/sharding-ids-at-instagram-1cf5a71e5a5c)
  — 64-bit IDs generated in PostgreSQL with a logical shard component.
- [Sonyflake](https://github.com/sony/sonyflake) — a Snowflake variant with a different bit allocation.
- [RFC 9562: Universally Unique IDentifiers (UUIDs)](https://www.rfc-editor.org/rfc/rfc9562) — defines
  UUIDv7, the time-ordered 128-bit alternative.
- [ULID specification](https://github.com/ulid/spec).
- [etcd API concepts: leases and transactions](https://etcd.io/docs/v3.7/learning/api/).
- Lamport, [Time, Clocks, and the Ordering of Events in a Distributed System](https://lamport.azurewebsites.net/pubs/time-clocks.pdf) (1978).
- Related pages: [unique ID generation](../building-blocks/id-generation.md),
  [time, clocks and ordering](../distributed/time-clocks.md), [consensus](../distributed/consensus.md),
  [Chubby and ZooKeeper](../papers/chubby-zookeeper.md), [URL shortener](url-shortener.md).
