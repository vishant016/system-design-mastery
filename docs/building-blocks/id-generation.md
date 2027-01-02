# Unique ID Generation

!!! abstract "In one minute"
    Every entity needs an identifier that is unique across the whole system, and at scale you want
    to mint it **without a round trip to a central coordinator**. The options span a spectrum:
    database auto-increment (simple, ordered, centralized), random UUIDv4 (coordination-free, but
    128 bits and terrible B-tree locality), time-ordered IDs (UUIDv7, ULID, Snowflake) that are
    coordination-free *and* roughly sortable, and range/segment allocation that hands each server
    a block of numbers. The main trade-offs are size, ordering, coordination, clock dependence and
    what the ID leaks. A good default today: **UUIDv7** for general entity keys, **Snowflake-style
    64-bit IDs** when you need compact sortable integers, and never expose sequential IDs publicly.

## Why it matters

IDs look trivial until you shard a database: two shards both emit `order_id = 1001`. They also show
up in performance (a random primary key can halve insert throughput on a large B-tree), in storage
(an extra 8 bytes per ID per index per row across billions of rows), in correctness (ordering events
by ID), and in security (sequential IDs let attackers count your customers or walk through other
users' resources). Interviews use ID generation both as a standalone problem
([unique ID generator](../case-studies/unique-id-generator.md)) and as a sub-problem of URL
shorteners, chat message ordering and feeds.

## Core ideas

### Requirements to clarify

| Requirement | Question to ask | Why it changes the design |
|---|---|---|
| Uniqueness scope | Global, per tenant, per table? | Per-tenant scope allows much smaller IDs |
| Ordering | None, roughly time-ordered (k-sortable), or strictly monotonic? | Strict global order requires coordination |
| Size | 64-bit integer, 128-bit, or short human-facing string? | 64-bit fits in a `BIGINT` and in JavaScript only up to 2⁵³ safely |
| Throughput | IDs per second per node and globally? | Determines sequence bits or segment size |
| Coordination | Can generation depend on a central service? | Availability: a central service is a dependency on every write |
| Exposure | Is the ID visible to users or in URLs? | Visible IDs must not leak counts or be enumerable |
| Lifetime | How many years must the scheme last? | Determines timestamp bits |

### Auto-increment and its limits

A single database sequence is ordered, dense, compact (64-bit) and trivially unique. Its limits:

- **Single point of coordination**: every insert in every service waits on one primary; failover can
  skip or (with async replication and a bad failover) even reuse values.
- **Sharding breaks it**: each shard has its own sequence. Workarounds are offsets (shard k uses
  k, k+N, k+2N...) which make resharding painful.
- **Information leak**: `/invoice/100234` today and `/invoice/100734` next week tells a competitor you
  issue about 500 invoices a week, and invites enumeration of `/invoice/100235`.
- **Client-side creation is impossible**: an offline mobile client cannot know its ID until the server
  inserts the row, which complicates idempotent retries and offline sync.

Auto-increment remains a fine choice for an internal, single-database table.

### UUIDv4, UUIDv7 and ULID

[RFC 9562](https://www.rfc-editor.org/rfc/rfc9562) (May 2024) replaced RFC 4122 and standardized new
time-ordered versions, most importantly **UUIDv7**.

| | UUIDv4 | UUIDv7 | ULID |
|---|---|---|---|
| Size | 128 bits | 128 bits | 128 bits |
| Layout | 122 random bits + version/variant | 48-bit Unix ms timestamp + 74 random (or counter) bits + version/variant | 48-bit Unix ms timestamp + 80 random bits |
| Sortable by time | No | Yes (ms precision) | Yes (ms precision) |
| Text form | 36 chars hex with dashes | 36 chars hex with dashes | 26 chars Crockford base32 |
| Standard | RFC 9562 | RFC 9562 | Community spec |
| Leaks | Nothing | Creation time | Creation time |
| B-tree locality | Poor (random inserts) | Good (append-mostly) | Good |
| DB support | Native `uuid` type, or `BINARY(16)` in MySQL | Fits any `uuid` column; generated natively by PostgreSQL 18+ (`uuidv7()`) and MariaDB (`UUID_v7()`) | Usually stored as `uuid`/binary or text |

Standard libraries now generate UUIDv7 too, including Python 3.14 (`uuid.uuid7()`) and .NET 9
(`Guid.CreateVersion7()`). MySQL's `UUID()` is still version 1, so generate UUIDv7 in the application
there.

Collision math for random bits uses the **birthday bound**: with \( n \) IDs drawn from \( N = 2^b \)
values,

$$
P(\text{collision}) \approx 1 - e^{-n^2 / 2N} \approx \frac{n^2}{2N} \text{ for small values}
$$

For UUIDv4, \( N = 2^{122} \approx 5.3 \times 10^{36} \). Generating a billion IDs per second for
100 years gives \( n \approx 3 \times 10^{18} \) and \( n^2/2N \approx 0.85 \), so you would need on
the order of that much volume to make collisions likely. In practice the risk is not the math but a
**bad random source** (a VM snapshot cloned with the same PRNG state, a non-cryptographic generator),
which is why you use the OS CSPRNG.

UUIDv7's 74 random bits are spread across each millisecond, so collisions within one ms are
negligible at any realistic rate; RFC 9562 also allows using some of those bits as a counter for
strict monotonicity within a generator.

### Twitter Snowflake: 64-bit, time-ordered, coordination-free

```mermaid
flowchart LR
    S["1 bit<br/>sign, always 0"] --- T["41 bits<br/>ms since custom epoch"]
    T --- M["10 bits<br/>machine id<br/>5 dc + 5 worker"]
    M --- Q["12 bits<br/>sequence within ms"]
```

Each generator combines its clock, its assigned machine ID and a per-millisecond counter.

$$
\text{id} = (t - \text{epoch}) \ll 22 \;\;|\;\; \text{machine} \ll 12 \;\;|\;\; \text{seq}
$$

Capacity math:

- **Lifetime**: \( 2^{41} \) ms \( \approx 2.2 \times 10^{12} \) ms \( \approx 69.7 \) years from the
  custom epoch. Choosing a recent epoch (not 1970) is what makes 41 bits last.
- **Per-generator rate**: \( 2^{12} = 4{,}096 \) IDs per ms \( \approx 4.1 \) million IDs/s. If the
  sequence overflows within a millisecond, the generator spins until the next ms.
- **Generators**: \( 2^{10} = 1{,}024 \) machine IDs.
- **Global ceiling**: \( 1{,}024 \times 4.1\text{M} \approx 4.2 \) billion IDs/s.

Properties: fits in a signed 64-bit integer, sorts by time (k-sortable: IDs from different machines
within the same ms are not ordered relative to each other, and clock skew between machines blurs
order by a few ms), and needs coordination only once, to assign machine IDs.

Variants reallocate bits for their needs. Instagram generated IDs inside PostgreSQL with 41 bits of
time, **13 bits of logical shard ID** and 10 bits of sequence, so the ID itself tells you which shard
holds the row. Sony's Sonyflake uses 39 bits of time in 10 ms units (about 174 years), 8 bits of
sequence and 16 bits of machine ID, trading per-machine throughput for lifetime and machine count.

!!! warning "JavaScript and 64-bit IDs"
    JavaScript numbers are IEEE-754 doubles and represent integers exactly only up to
    \( 2^{53} - 1 \). A Snowflake ID parsed by `JSON.parse` silently loses its low bits. APIs that
    expose 64-bit IDs send them as strings too (Twitter's `id_str`, Discord's string snowflakes).

**Assigning machine IDs**: static config (fragile in autoscaling), a coordination service
(ZooKeeper/etcd sequential nodes or leases), or deriving from something unique like a StatefulSet
ordinal. With ephemeral containers, use leases with TTLs and never reuse a machine ID until its
lease has expired and its last timestamp has passed, or two generators can emit identical IDs.

### Clock rollback

Snowflake trusts the wall clock. NTP corrections, leap-second smearing, VM migrations or a manual
clock change can move time **backwards**, and if a generator emits IDs at a timestamp it has already
used, it can duplicate IDs. Defenses, in order of preference:

1. **Track `last_ts` and refuse to go backwards.** If `now < last_ts` by a small amount (a few ms),
   wait until the clock catches up. If by a lot, stop issuing IDs, mark the node unhealthy and alert.
2. **Borrow from the future.** Use `ts = max(now, last_ts)` and keep incrementing the sequence (and
   the timestamp when the sequence overflows). This keeps IDs unique and monotonic at the cost of
   timestamps temporarily running ahead of the real clock.
3. **Persist `last_ts`** periodically (Meituan's Leaf writes it to ZooKeeper) so a restarted node with
   a wrong clock detects the regression at startup instead of reissuing old IDs.
4. **Run time sync in slew mode** so corrections speed up or slow down the clock rather than step it.

### Flickr ticket servers

Flickr's trick (2010): a MySQL table with one row and an auto-increment column; each request does
`REPLACE INTO Tickets64 (stub) VALUES ('a'); SELECT LAST_INSERT_ID();`. For availability, run two
ticket servers, one issuing odd and one even numbers (`auto_increment_increment = 2` with offsets 1
and 2), with load balanced between them. Pros: compact 64-bit integers, dead simple. Cons: every ID is
a network round trip to a database; IDs from the two servers drift apart so ordering is only rough;
adding a third server means reconfiguring the increments.

### Segment (range) allocation

Instead of asking a database for every ID, each application server asks for a **block** (a segment)
and serves IDs from memory. Meituan's open-source Leaf popularized the details.

```mermaid
sequenceDiagram
    participant App as App server
    participant Gen as ID service node
    participant DB as Segment table
    App->>Gen: next id for tag order
    Note over Gen: current segment 1001..2000 in memory
    Gen-->>App: 1534
    Note over Gen: 10 to 20 percent consumed, prefetch next segment
    Gen->>DB: UPDATE seg SET max_id = max_id + step WHERE tag = order
    DB-->>Gen: new max_id 3000, so segment 2001..3000
    Note over Gen: switch buffers when current segment is exhausted
```

- The table holds `(biz_tag, max_id, step)`. A single atomic `UPDATE ... SET max_id = max_id + step`
  allocates a range; the database is touched once per `step` IDs.
- **Double buffering**: load the next segment in the background before the current one runs out, so
  the database's latency and even short outages are invisible.
- **Adaptive step**: size the step so a segment lasts a few minutes at current traffic.
- IDs are **unique and roughly increasing** but not strictly ordered across nodes, and a node crash
  wastes the rest of its segment (gaps are fine; IDs need not be dense).

Capacity example: 50,000 IDs/s with `step = 100,000` costs **one database write every 2 seconds**.
That step only buffers about 2 seconds of traffic, though: surviving a 10-minute database outage
needs about \( 50{,}000 \times 600 = 3 \times 10^7 \) IDs already in hand across the nodes, so raise
the step (which is why adaptive steps aim for segments that last minutes).

### K-sortable IDs and B-tree index locality

In a B-tree (InnoDB, PostgreSQL indexes), the primary key determines where a row is inserted.

- **Monotonic keys** (auto-increment, Snowflake, UUIDv7) always insert at the right edge: the hot
  page stays in memory, pages fill completely, and splits are cheap.
- **Random keys** (UUIDv4) insert anywhere: every insert may touch a cold leaf page (a disk read
  when the index exceeds memory), pages split in the middle and end up roughly half to
  three-quarters full, and write-ahead log volume grows with full-page writes. Once the index no
  longer fits in the buffer pool, insert throughput can drop by several times.

In InnoDB the effect is doubled, because the clustered primary key is also stored in every secondary
index, so a 16-byte UUID costs 16 bytes in each one versus 8 for a `BIGINT`.

!!! note "Distributed databases want the opposite"
    In range-partitioned distributed stores (Spanner, Bigtable, HBase, CockroachDB), a monotonically
    increasing key sends **all** inserts to the last range: one server becomes the hotspot. There you
    want writes spread out: UUIDv4, a hash prefix, or bit-reversed sequences (which Spanner offers).
    "Sequential good, random bad" is true for single-node B-trees and false for range-sharded systems.

### Short codes (URL shorteners, invite codes)

Human-facing IDs use **base62** (`0-9a-zA-Z`) for compactness:

| Length | Space \( 62^L \) |
|---|---|
| 6 | \( 5.7 \times 10^{10} \) (57 billion) |
| 7 | \( 3.5 \times 10^{12} \) (3.5 trillion) |
| 8 | \( 2.2 \times 10^{14} \) |

Two ways to produce them:

1. **Encode a unique integer** (from a sequence, segment allocator or Snowflake) in base62. No
   collisions by construction. A 64-bit Snowflake encodes to 11 base62 characters; a segment-allocated
   counter under 3.5 trillion fits in 7. Downside: sequential codes are enumerable, so shuffle them
   with a keyed permutation (for example a small block cipher over the integer space) before encoding.
2. **Random codes** with a uniqueness check on insert. Birthday math for 7 characters
   (\( N = 3.5 \times 10^{12} \)): a 50% chance of *some* collision arrives after only about
   \( 1.18\sqrt{N} \approx 2.2 \) million codes. That is fine as long as inserts use a unique
   constraint and retry; the per-insert collision probability once 1 billion codes exist is
   \( 10^9 / 3.5 \times 10^{12} \approx 0.03\% \).

See the [URL shortener case study](../case-studies/url-shortener.md) for the full design.

### Security: what IDs leak

- **Counts and growth rate.** Sequential IDs reveal volume (the "German tank problem": from a few
  observed serial numbers you can estimate the total). Even Snowflake reveals creation time to the
  millisecond and roughly how busy a generator is.
- **Enumerability.** If `/files/1234` exists, an attacker tries `/files/1235`. Authorization must
  be checked on every access regardless of ID format (insecure direct object reference is an
  authorization bug, not an ID bug), but unguessable IDs remove the easy path.
- **Timing.** UUIDv7 and ULID expose creation time; RFC 9562 notes this in its security
  considerations. If creation time is sensitive (for example, account age), do not use them in
  public URLs.
- **Not secrets.** No ID format, including UUIDv4, should be used as an access token. Use a separate,
  high-entropy, revocable token for share links.

A common production pattern is **two IDs**: an internal compact, sortable `BIGINT` for joins and
indexes, and an external opaque ID (UUIDv4, or an encrypted form of the internal one) in APIs and
URLs.

## Trade-offs

| Scheme | Size | Order | Coordination | Throughput | Main risk | Choose when |
|---|---|---|---|---|---|---|
| DB auto-increment | 64-bit | Strict (single DB) | Every insert | One primary's write rate | SPOF, leaks counts | Single internal DB |
| Ticket server | 64-bit | Rough | Every ID (network) | Thousands to tens of thousands/s per server | Extra hop and dependency | Simple multi-shard setup |
| Segment allocation | 64-bit | Rough, gaps | Once per segment | Millions/s | Lost ranges on crash (harmless) | High throughput integer IDs |
| Snowflake | 64-bit | K-sortable | Only machine ID assignment | ~4M/s per node | Clock rollback, machine ID reuse | Compact sortable IDs at scale |
| UUIDv4 | 128-bit | None | None | Unlimited | Index locality, size | Opaque public IDs, range-sharded stores |
| UUIDv7 | 128-bit | K-sortable | None | Unlimited | Leaks creation time | Default entity key in new systems |
| ULID | 128-bit | K-sortable | None | Unlimited | Non-standard, leaks time | When you want compact sortable text |

## Numbers to remember

- Snowflake: **41 / 10 / 12** bits, **about 69.7 years**, **4,096 IDs/ms** per node, **1,024** nodes.
- \( 2^{53} \approx 9 \times 10^{15} \): the largest integer JavaScript represents exactly.
- UUIDv4 random bits: **122**; UUIDv7: **48-bit ms timestamp + 74 random bits**; ULID: **48 + 80**.
- Base62: 6 chars about **57 billion**, 7 chars about **3.5 trillion**.
- Birthday bound: 50% collision chance at about **\( 1.18\sqrt{N} \)** draws.

## Failure modes and gotchas

- **Duplicate machine IDs** after autoscaling or container restarts: two nodes produce identical IDs.
  Use leased IDs and fail startup if the lease cannot be obtained.
- **Clock jumps backwards** after NTP step or VM migration: refuse or borrow from the future, and
  alert.
- **Sequence overflow** in a burst: the generator stalls for the rest of the millisecond; monitor it.
- **Truncation in JavaScript** or in spreadsheets (Excel keeps 15 significant digits).
- **Assuming IDs give total order** across generators: they do not; use a logical clock or a single
  sequencer per ordering domain (for example per chat channel) when order matters.
- **Exhausting the epoch**: a 41-bit ms timestamp from 2010 runs out around 2079; document the epoch.

## In the real world

- **Twitter**: [Announcing Snowflake](https://blog.x.com/engineering/en_us/a/2010/announcing-snowflake)
  and the [original code](https://github.com/twitter-archive/snowflake).
- **Flickr**: [Ticket Servers: Distributed Unique Primary Keys on the Cheap](https://code.flickr.net/2010/02/08/ticket-servers-distributed-unique-primary-keys-on-the-cheap/).
- **Instagram**: [Sharding & IDs at Instagram](https://medium.com/instagram-engineering/sharding-ids-at-instagram-1cf5a71e5a5c).
- **Discord**: [Snowflake IDs in the API reference](https://discord.com/developers/docs/reference#snowflakes),
  sent as strings.
- **Meituan Leaf**: [segment and Snowflake modes](https://github.com/Meituan-Dianping/Leaf).
- **IETF**: [RFC 9562, Universally Unique IDentifiers](https://www.rfc-editor.org/rfc/rfc9562).

!!! tip "Principal's lens"
    ID formats are close to irreversible: they leak into URLs, partner integrations, analytics
    pipelines, log searches and customer spreadsheets, so changing one later is a multi-year
    migration. Decide deliberately and early: internal versus external ID, integer versus UUID,
    whether time-ordering is a feature or a leak. Prefer schemes with **no runtime coordination**
    (UUIDv7, Snowflake with leased worker IDs) because an ID service in the write path is a
    dependency of every write in the company, and its outage is an outage of everything. Finally,
    remember that "sorted by ID" is not the same as "ordered by happened-before": use IDs for index
    locality and rough ordering, and use explicit sequence numbers per entity where correctness
    depends on order.

## Interview angle

Strong answers clarify requirements first (sortability, size, throughput, exposure), compare at
least three approaches, do the Snowflake bit math, and address clock rollback and machine ID
assignment. Mention B-tree locality for UUIDv4 versus v7, and the hotspot risk of monotonic keys in
range-sharded stores.

Sample questions:

1. Design a service that generates 1M unique, roughly time-ordered 64-bit IDs per second across
   three regions.
2. Why might switching primary keys from UUIDv4 to UUIDv7 speed up inserts?
3. How would you generate 7-character codes for a URL shortener without collisions?
4. What happens to Snowflake when NTP moves the clock back 2 seconds?
5. Your public API exposes auto-increment IDs. What are the risks and how do you migrate?

## Check yourself

??? question "How long does a 41-bit millisecond timestamp last, and why use a custom epoch?"
    \( 2^{41} \) ms is about \( 2.2 \times 10^{12} \) ms, roughly 69.7 years. Counting from 1970 would
    already have used over 55 of those years; a custom epoch near the system's launch gives the full
    range.

??? question "A Snowflake node needs 10 million IDs per second. What breaks and how do you fix it?"
    12 sequence bits give 4,096 per ms, about 4.1M/s, so the node stalls waiting for the next
    millisecond. Run multiple generator instances with distinct machine IDs (in-process sharding),
    or reallocate bits (fewer machine bits, more sequence bits), accepting the trade-off.

??? question "Why does UUIDv4 hurt insert performance in PostgreSQL or MySQL but help in Spanner?"
    In a single-node B-tree, random keys scatter inserts across all leaf pages, causing cache misses,
    page splits and poor fill factor. In range-partitioned distributed stores, monotonic keys send
    every insert to the last range's server, creating a hotspot; random keys spread writes evenly
    across servers.

??? question "How many random 7-character base62 codes can you issue before a collision is likely?"
    About \( 1.18\sqrt{3.5 \times 10^{12}} \approx 2.2 \) million for a 50% chance of at least one
    collision. That is why random codes need a uniqueness check and retry, or you encode a unique
    counter instead.

??? question "What is the risk of segment allocation if a node crashes, and does it matter?"
    The unused remainder of its segment is lost, creating gaps. Uniqueness is preserved because the
    database never re-issues a range. Gaps matter only if IDs must be dense (invoice numbering in some
    jurisdictions), in which case you need a different, strictly sequential mechanism for that
    entity.

## Further reading

- [RFC 9562: Universally Unique IDentifiers (UUIDs)](https://www.rfc-editor.org/rfc/rfc9562)
- [ULID specification](https://github.com/ulid/spec)
- [Twitter: Announcing Snowflake](https://blog.x.com/engineering/en_us/a/2010/announcing-snowflake)
- [Flickr: Ticket Servers](https://code.flickr.net/2010/02/08/ticket-servers-distributed-unique-primary-keys-on-the-cheap/)
- [Instagram: Sharding & IDs at Instagram](https://medium.com/instagram-engineering/sharding-ids-at-instagram-1cf5a71e5a5c)
- [Meituan Leaf](https://github.com/Meituan-Dianping/Leaf)
- Related: [Unique ID Generator case study](../case-studies/unique-id-generator.md),
  [Time, Clocks & Ordering](../distributed/time-clocks.md),
  [Partitioning & Consistent Hashing](partitioning.md)
