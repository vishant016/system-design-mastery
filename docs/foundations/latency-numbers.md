# Latency Numbers Every Engineer Should Know

!!! abstract "In one minute"
    Every design decision is a bet on where time goes. A memory reference costs about 100 ns, an
    NVMe random read about 20–100 µs, a round trip inside a datacenter about 0.5 ms, and a round
    trip across a continent 70–150 ms: each step is roughly **10–1,000x** the one before it. These
    ratios, not the exact values, explain why we cache, batch, colocate, replicate asynchronously
    across regions and avoid chatty protocols. Memorize the orders of magnitude, know which ones
    changed in the last fifteen years (SSDs, networks) and which ones never will (the speed of light).

## Why it matters

A design that looks fine on a whiteboard can be off by three orders of magnitude in practice. "We'll
look up the user's permissions for each item in the feed" is harmless when the lookup is an in-process
hash map (~100 ns × 50 items = 5 µs) and fatal when each lookup is a sequential network call to another
service (~1 ms × 50 = 50 ms, before any tail latency). The words are identical; the physics is not.

Latency numbers let you:

- **Reject designs in seconds.** A synchronous cross-region write on every request adds 70+ ms; if
  your p99 budget is 100 ms, that design is dead before you draw the second box.
- **Pick the right tier.** Should this data live in process memory, Redis, an SSD-backed database, or
  object storage? Latency and throughput per tier answer it.
- **Size fleets.** Throughput numbers (how many GB/s a NIC or NVMe drive moves) bound how many
  machines you need, which is the bridge from latency to [estimation](estimation.md) and
  [cost](../operations/capacity-cost.md).
- **Spot nonsense.** When someone claims a design serves 1M RPS from one database, you can tell
  whether that is plausible.

The original list was popularized by Jeff Dean (Google) in talks around 2009–2010 and by Peter
Norvig's essay *Teach Yourself Programming in Ten Years*. Hardware has moved since — spinning disks
gave way to NVMe, 1 GbE gave way to 25/100 GbE — so this page presents a modernized version with
ranges.

!!! warning "These numbers are approximate"
    Real values depend on CPU generation, NUMA topology, kernel versions, cloud provider, instance
    type, contention and payload size. Treat every number here as an **order of magnitude with a
    range**, good for design reasoning, not for benchmarking claims. Measure your own system before
    you commit to a hard SLO.

## Core ideas

### The table

| Operation | Approximate latency | Notes |
|---|---|---|
| L1 cache reference | ~1 ns | A few CPU cycles |
| Branch mispredict | ~3–5 ns | ~15–20 cycles of wasted pipeline work |
| L2 cache reference | ~3–5 ns | |
| L3 cache reference | ~10–20 ns | Shared across cores; slower on large sockets |
| Uncontended mutex lock/unlock | ~15–25 ns | Contended locks cost microseconds (context switches) |
| Main memory (DRAM) reference | ~80–120 ns | Cross-NUMA access adds ~30–60% |
| System call (simple) | ~0.1–1 µs | Higher with speculative-execution mitigations |
| Compress 1 KB with a fast codec (LZ4/Snappy) | ~1–3 µs | Decompression is several times faster |
| Send 1 KB over a 10 Gbps link (serialization only) | ~1 µs | 1 Gbps: ~10 µs; 100 Gbps: ~0.1 µs |
| Thread context switch | ~1–5 µs | Plus cache pollution afterward |
| Read 4 KB randomly from NVMe SSD | ~20–100 µs | Cloud network-attached block storage: under 0.5 ms average on the premium tier, ~0.5–2 ms on general-purpose volumes |
| Read 1 MB sequentially from memory | ~30–100 µs | Single core at ~10–30 GB/s; depends on memory bandwidth |
| Round trip within a rack (kernel TCP) | ~10–50 µs | RDMA/kernel-bypass: a few µs |
| Round trip within a datacenter / zone | ~0.2–0.5 ms | Use **0.5 ms** in estimates |
| Read 1 MB sequentially from NVMe SSD | ~0.07–0.3 ms | At ~3–14 GB/s (PCIe 4.0 to 5.0) |
| Read 1 MB sequentially from SATA SSD | ~2 ms | At ~500 MB/s |
| Round trip between zones in one region | ~0.5–2 ms | Zones are kilometers apart |
| HDD seek | ~2–10 ms | Physics: platter rotation plus head movement |
| Read 1 MB sequentially from HDD | ~5–10 ms | At ~100–250 MB/s, after the seek |
| fsync to durable storage | ~0.05–10 ms | Fast on drives with power-loss-protected cache; slow otherwise |
| TLS handshake on a new connection | 1–2 extra round trips | TLS 1.3 needs 1 RTT; resumption can use 0 |
| Round trip, same continent (e.g., US East ↔ US West) | ~60–80 ms | |
| Round trip, cross-continent (e.g., US ↔ Europe) | ~70–150 ms | Use **~100 ms** in estimates |
| Round trip, far side of the planet (e.g., US ↔ Southeast Asia/Australia) | ~150–250 ms | |
| Process/container restart, JVM warm-up | seconds | Why rolling deploys need connection draining |
| Leader failover in a consensus group | ~1–10 s | Election timeouts plus detection |

The bold values are the site-wide estimation constants used on every page (see
[estimation](estimation.md)) — same-datacenter round trip ~0.5 ms, main memory ~100 ns, SSD random read ~20–100 µs, cross-continent
round trip ~70–150 ms, disk seek ~2–10 ms — so numbers agree across every page.

### Throughput numbers

Latency tells you how long one operation takes; throughput tells you how many fit in a second. Both
matter, and they are not reciprocals once you add parallelism.

| Resource | Approximate throughput | What it means |
|---|---|---|
| Memory bandwidth, one core | ~10–30 GB/s | Scanning 1 GB in memory takes ~35–100 ms on one core |
| Memory bandwidth, whole socket (DDR5) | ~150–400 GB/s | Shared by all cores; memory-bound code stops scaling |
| NVMe SSD sequential read (PCIe 4.0/5.0) | ~3–14 GB/s per drive | One or two drives saturate a 100 GbE NIC. The first PCIe 6.0 data center drives (2026) are [rated up to 28 GB/s](https://www.storagereview.com/review/micron-9650-pro-first-look) |
| NVMe SSD random 4 KB reads | ~500K–3M IOPS per drive (at high queue depth) | At queue depth 1, ~10K–50K IOPS: latency-bound |
| SATA SSD | ~500 MB/s, ~50K–100K IOPS | Interface-limited |
| HDD | ~100–250 MB/s sequential, **~100–200 IOPS random** | Random I/O on HDD is 1,000x+ worse than SSD |
| Cloud network block storage volume | ~125 MB/s to 4 GB/s, 3K to 256K IOPS | Provisioned; you pay for IOPS. As of January 2027, AWS [gp3](https://docs.aws.amazon.com/ebs/latest/userguide/general-purpose.html) tops out at 80K IOPS and 2,000 MiB/s, [io2](https://docs.aws.amazon.com/ebs/latest/userguide/provisioned-iops.html) at 256K IOPS and 4,000 MiB/s |
| 1 GbE | 125 MB/s | Old office networks |
| 10 GbE | ~1.25 GB/s | |
| 25 GbE | ~3.1 GB/s | Planning value for a mid-size cloud instance |
| 100 GbE | ~12.5 GB/s | Large instances and storage nodes; ML nodes and spines use 400 GbE and up |
| LZ4 / Snappy | ~0.5–1 GB/s compress, 2–5 GB/s decompress per core | Cheap enough to use almost everywhere |
| zstd (low levels) | ~200–500 MB/s compress, ~1 GB/s+ decompress per core | Better ratio, still cheap |
| gzip (default level) | ~20–100 MB/s compress per core | Expensive on hot paths |
| JSON parse/serialize (typical libraries) | ~100–500 MB/s per core | Often the real CPU hog in microservices |
| AES-GCM with hardware acceleration | several GB/s per core | TLS encryption is rarely the bottleneck now |

Remember the bits-versus-bytes trap: network gear is rated in **bits** per second, storage in
**bytes** per second. Divide link speed by 8 to compare: a 25 Gbps NIC moves about 3 GB/s.

### Rule-of-thumb capacities

Single-component capacity ranges for a reasonably modern server (16–64 cores, 64–512 GB RAM,
NVMe, 25 GbE). These are planning numbers; your workload decides where in the range you land.

| Component | Rough capacity per node | What decides the range |
|---|---|---|
| Stateless app server (JSON API with real business logic) | ~1K–10K RPS | Language runtime, work per request, downstream calls |
| Reverse proxy / L7 load balancer (NGINX, Envoy) | ~10K–100K+ RPS | TLS termination, request size, connection reuse |
| Cached key-value serving (in-memory, simple gets) | ~10K–100K RPS (site constant) | Up to ~1M with pipelining and multithreading |
| Redis or Valkey, single shard | ~100K ops/s without pipelining; ~1M+ with pipelining or I/O threads | Commands execute on one thread, so one slow command blocks the shard. I/O threads offload network work: Valkey 8.0 [reported 1.19M RPS](https://valkey.io/blog/unlock-one-million-rps-part2/) with 8 of them |
| Relational primary (Postgres/MySQL), well indexed | ~5K–20K writes/s, tens of thousands of simple reads/s (site constant) | Row size, indexes, fsync policy, lock contention |
| Relational DB connections | hundreds to a few thousand | Per-connection memory; use a pooler |
| Wide-column/LSM store node (Cassandra-like) | thousands to tens of thousands of writes/s | Compaction, consistency level, row size |
| Kafka broker | ~tens to hundreds of MB/s of produce | Disk and NIC bound; replication multiplies traffic |
| Long-lived connections (WebSockets) per server | ~100K–1M with kernel tuning | Memory per connection (~10–50 KB), heartbeat rate |
| Object storage single prefix/key | thousands of requests/s per prefix; huge aggregate | Partitioning of the key space |

LinkedIn's well-known 2014 benchmark showed Kafka sustaining
[2 million writes per second on three commodity machines](https://engineering.linkedin.com/kafka/benchmarking-apache-kafka-2-million-writes-second-three-cheap-machines)
with small messages — a reminder that sequential, batched I/O on an append-only log is extremely
fast compared to random I/O.

### Feel the scale: nanoseconds as human time

Multiply every latency by one billion, so 1 ns becomes 1 second. Now the gaps become visceral:

| Operation | Real latency | Scaled to "human" time |
|---|---|---|
| L1 cache reference | 1 ns | 1 second — a heartbeat |
| Branch mispredict | ~4 ns | 4 seconds |
| L3 cache reference | ~15 ns | 15 seconds |
| Main memory reference | ~100 ns | ~1.7 minutes — make a coffee |
| Compress 1 KB with LZ4 | ~2 µs | ~33 minutes |
| Context switch | ~3 µs | ~50 minutes — a meeting |
| NVMe random read | ~50 µs | ~14 hours — sleep on it |
| Round trip in a datacenter | 0.5 ms | ~5.8 days — a vacation |
| HDD seek | ~5 ms | ~2 months |
| Round trip US East ↔ US West | ~70 ms | ~2.2 years — a degree program |
| Round trip US ↔ Europe | ~100 ms | ~3.2 years |
| Round trip US ↔ Australia | ~200 ms | ~6.3 years |
| Process restart / JVM warm-up | ~5 s | ~160 years — longer than a lifetime |

If the CPU waited 5.8 days for every in-datacenter RPC, you would never make one inside a tight loop.
That intuition is what the table should give you.

```mermaid
flowchart LR
    CPU["CPU registers + L1<br/>~1 ns"] --> L3["L2/L3 cache<br/>~4-20 ns"]
    L3 --> RAM["DRAM<br/>~100 ns"]
    RAM --> NVME["Local NVMe<br/>~20-100 us"]
    NVME --> DC["Another machine, same DC<br/>~0.5 ms RTT"]
    DC --> AZ["Another zone<br/>~0.5-2 ms RTT"]
    AZ --> HDD["HDD seek<br/>~2-10 ms"]
    HDD --> WAN["Another continent<br/>~70-150 ms RTT"]
```

The big jumps (cache → DRAM → NVMe → datacenter → another continent) are each roughly 10x–1,000x;
the zone and HDD steps sit within a few x of the datacenter round trip. Good designs keep the hot path on the left side of this
chain and push work rightward only when they must.

## How it works under the hood

### Why memory is slow relative to the CPU

A 4 GHz core executes a cycle every 0.25 ns and can retire several instructions per cycle. DRAM
access takes ~100 ns, so a cache miss stalls the core for ~400 cycles — the equivalent of
hundreds to a thousand instructions not executed. Caches exist because programs have **locality**:
recently used data (temporal) and nearby data (spatial, 64-byte cache lines) tend to be used next.
Data structures that chase pointers (linked lists, trees of small nodes) defeat locality; arrays and
columnar layouts exploit it. This is the same reason analytic databases store data by column and why
LSM-trees and B-trees are designed around block-sized reads.

### Why SSDs changed system design

An HDD must physically move a head and wait for the platter to rotate: ~2–10 ms per random access,
so ~100–200 random IOPS per drive no matter how much you pay. An NVMe SSD has no moving parts and
deep internal parallelism: tens of microseconds per read and hundreds of thousands of IOPS. That
**1,000x improvement in random I/O** is why:

- B-tree databases on SSDs serve random point reads that once required RAM caches.
- Sequential-only designs (log-structured everything) are less mandatory than in the HDD era, though
  still valuable because SSDs prefer large sequential writes (write amplification, erase blocks).
- "Just add RAM" is no longer the only answer to a working set that does not fit in memory.

What did not change: **writes that must be durable require an fsync**, and fsync latency varies wildly
by device. Enterprise drives with power-loss protection acknowledge in tens of microseconds; others
take milliseconds. Databases batch commits (group commit) to amortize it.

### Why networks inside a datacenter are fast, but not free

Serialization on a 10 Gbps link is ~1 µs per KB, and propagation inside a building is a few hundred
nanoseconds. Most of the ~0.5 ms datacenter round trip you observe is **software**: kernel network
stacks, interrupts, TLS, RPC framework serialization, load balancer hops, and queueing in each. That
is why kernel-bypass and RDMA can get round trips to a few microseconds, and why a service mesh
sidecar adds a measurable fraction of a millisecond per hop.

### Why cross-region latency will never get much better

Light in optical fiber travels at about two-thirds of its vacuum speed: ~200,000 km/s, or **~5 µs per
km**. Fiber paths are longer than great-circle distance. So:

$$
\text{RTT}_{\min} \approx 2 \times \frac{\text{fiber distance}}{200{,}000 \text{ km/s}}
$$

New York to London is ~5,600 km in a straight line; with ~6,500 km of fiber the floor is
\( 2 \times 6{,}500 / 200{,}000 \approx 65 \) ms, and observed RTTs are typically 70–80 ms. No
amount of engineering removes that floor. Any protocol needing multiple sequential round trips across
an ocean (a TCP handshake, then a TLS handshake, then a request, then a synchronous replication
acknowledgment) pays this floor each time.

## Trade-offs

What the numbers imply for design, side by side:

| Observation | Implication | Design response | Cost of the response |
|---|---|---|---|
| Memory (~100 ns) is ~200–1,000x faster than an NVMe read and ~5,000x faster than a DC round trip | Hot data should be in memory, close to the code | [Caching](../building-blocks/caching.md) at process, host, and cluster level | Staleness, invalidation complexity, memory cost |
| A DC round trip (~0.5 ms) dwarfs the per-item work of most operations | N sequential calls cost N × 0.5 ms plus tail risk | **Batch** (multi-get), **parallelize** fan-out, avoid N+1 queries | Larger payloads, more complex error handling, head-of-line effects |
| fsync costs 0.05–10 ms | Durable writes per request are expensive | Group commit, write-ahead logs, batched flushes | Small window of acknowledged-but-at-risk data if you relax it |
| Sequential I/O is far faster than random I/O on any medium | Append-only structures win for writes | Logs, LSM-trees, [Kafka-style logs](../building-blocks/messaging.md) | Compaction, read amplification |
| Cross-region RTT is 70–150 ms | Synchronous cross-region replication adds ≥1 RTT to every write | Async replication, region-local writes, or consensus only where truly needed | Possible data loss on regional failure (RPO > 0), conflicts |
| Bandwidth is cheap inside a DC, expensive across regions and to the internet | Egress dominates many cloud bills | CDNs, compression, regional data locality | Cache-control complexity, CPU for compression |
| Compression costs ~µs per KB, network costs ~µs per KB at 10 Gbps but ms across WAN | Compress anything going over a WAN or to disk | LZ4/zstd on the wire and at rest | CPU, debuggability |

### Batching: the most valuable trick the table teaches

Suppose a request needs 100 small records stored in a remote cache.

- **One call per record, sequential:** 100 × 0.5 ms = **50 ms**.
- **Parallel calls (fan-out of 100):** ~0.5 ms plus the tail of the slowest of 100 calls. If each call
  has a 1% chance of taking 10 ms, the chance at least one of 100 is slow is
  \( 1 - 0.99^{100} \approx 63\% \). Your p50 is now roughly someone else's p99.
- **One batched multi-get:** ~0.5 ms + transfer time for 100 records. With 1 KB records, 100 KB on
  10 GbE takes ~80 µs. Total **under 1 ms**.

Batching turns per-item network cost into per-batch cost. It is the reason database drivers
pipeline, Kafka producers buffer for a few milliseconds (`linger.ms`), and GraphQL servers use
dataloaders.

## Numbers to remember

- **1 ns** L1, **~100 ns** DRAM, **~20–100 µs** NVMe random read, **~0.5 ms** datacenter round
  trip, **~2–10 ms** HDD seek, **~100 ms** cross-continent round trip.
- **5 µs per km** of fiber, one way. RTT floor ≈ distance in km / 100,000 seconds.
- **~10 GB/s** memory per core; **~3–14 GB/s** per NVMe drive; **~3 GB/s** per 25 GbE NIC.
- **~100–200 IOPS** per HDD vs **~500K+** per NVMe drive.
- **1–10K RPS** per stateless app server; **10–100K RPS** per in-memory KV node; **5–20K writes/s** per
  relational primary.
- The **ratio** between adjacent tiers is 10–1,000x. If two options are in the same tier, other
  factors (cost, operability) decide. If they differ by a tier, latency usually decides.

## Failure modes and gotchas

- **Averages hide tails.** A DC round trip is ~0.5 ms at p50, but p99 can be 5–10 ms during GC pauses,
  noisy neighbors, retransmits, or a hot switch. Design budgets around p99, and see
  [concurrency and queueing](concurrency-queueing.md) for why utilization makes tails explode.
- **Fan-out amplifies tails.** Latency of a request that waits for N parallel calls is the max of N
  samples. At N = 100, the request p50 approximates each backend's p99. Mitigations: hedged requests,
  partial results, smaller fan-out (see [resilience patterns](../patterns/resilience.md)).
- **Cloud disks are network disks.** A "SSD" volume on a cloud VM is usually network-attached block
  storage: ~0.5–2 ms per I/O, not 50 µs, with provisioned IOPS limits. AWS documents
  "single-digit millisecond" latency for gp3 and an average under 500 µs for io2. Instance-local
  NVMe is fast but ephemeral.
- **Cross-AZ is not free.** Zones are kilometers apart: ~0.5–2 ms RTT and, on most clouds, a per-GB
  data transfer charge. A chatty service spread across three zones pays both.
- **Cold starts and cold caches.** After a deploy or failover, caches are empty, JIT compilers have not
  warmed, connection pools are cold. Latency can be 10x worse for minutes; staged rollouts and cache
  warming exist for this reason.
- **DNS and TLS on new connections.** A fresh HTTPS connection across an ocean can cost 3–4 RTTs
  (DNS, TCP, TLS, request) = 300–500 ms before the first byte. Connection reuse, TLS 1.3, HTTP/2 and
  HTTP/3 attack exactly this (see [networking](networking.md)).
- **Contended locks.** An uncontended mutex is ~20 ns; a contended one triggers context switches
  (~µs each) and can collapse throughput. Sharded locks and lock-free structures exist for this.
- **Garbage collection pauses** in managed runtimes can add 10–100+ ms to individual requests unless
  tuned; they show up only in tail percentiles.

## In the real world

- Jeff Dean's LADIS 2009 keynote,
  [Designs, Lessons and Advice from Building Large Distributed Systems](https://research.cs.cornell.edu/ladis2009/talks/dean-keynote-ladis2009.pdf),
  includes the "numbers everyone should know" slide and the advice to do back-of-the-envelope
  calculations before building.
- Peter Norvig's essay [Teach Yourself Programming in Ten Years](https://norvig.com/21-days.html)
  contains the "approximate timing for various operations on a typical PC" table that many later
  versions derive from.
- Colin Scott's [interactive latency chart](https://colin-scott.github.io/personal_website/research/interactive_latency.html)
  extrapolates the numbers year by year; useful for seeing which numbers moved (disk, network) and
  which did not (memory latency, speed of light).
- Simon Eskildsen's [napkin-math](https://github.com/sirupsen/napkin-math) repository publishes
  measured, modern throughput and latency figures with the benchmark code to reproduce them.
- Google's [The Tail at Scale](https://research.google/pubs/the-tail-at-scale/) (Dean and Barroso)
  explains why fan-out turns rare slow responses into common slow requests, and the hedging
  techniques used to fight it.

!!! tip "Principal's lens"
    Senior engineers memorize the numbers; principal engineers use them to **set budgets and to say
    no early**. Before a project starts, write the latency budget: "p99 200 ms = 20 ms edge + 30 ms
    gateway/auth + 100 ms service work + 50 ms headroom," then check each proposed hop against it.
    Also watch the numbers that are really **cost** numbers in disguise: cross-AZ and internet
    egress, IOPS on provisioned volumes, and memory per connection. The architecture that wins
    is usually the one that keeps data and compute in the same tier and region, and the hardest
    migrations are the ones that undo an early choice to put a synchronous WAN hop on the hot path.
    Finally, re-measure every couple of years: the numbers that shift (SSD, NIC speeds, instance
    types) can quietly invalidate the design rationale your team still repeats.

## Interview angle

Interviewers rarely ask you to recite the list. They notice whether your design **respects** it:

- Do you put a cache in front of a database and say why (DRAM ~100 ns vs a DB query ~1 ms)?
- Do you avoid N+1 network calls, and batch or denormalize instead?
- When you propose multi-region, do you acknowledge 70–150 ms RTTs and choose async replication or
  per-region ownership deliberately?
- Can you translate "1 billion reads/day" into "~10K RPS average, ~30K peak, so a handful of cache
  nodes" without hesitating?

Sample questions:

1. Your API calls three services sequentially, each p99 30 ms. What is the p99 floor, and how would
   you cut it?
2. Why does synchronous replication between Virginia and Frankfurt make every write at least ~90 ms?
3. A teammate wants to move a 50 GB lookup table from local memory to a remote cache "to save RAM."
   What does that cost per lookup, and when is it worth it?
4. Why are append-only logs fast even on SSDs, which have fast random reads?
5. How many HDDs would you need to serve 50K random reads/s? How many NVMe drives?

## Check yourself

??? question "Roughly how much slower is a same-datacenter round trip than a DRAM reference?"
    About 5,000x: 0.5 ms / 100 ns = 500,000 ns / 100 ns = 5,000. That is why an in-process cache hit
    and a remote cache hit are not "both caching" in the same sense — one is ~100 ns, the other ~0.5 ms.

??? question "What is the theoretical minimum RTT between two cities 4,000 km apart by fiber path?"
    Light in fiber covers ~200,000 km/s, so one way takes 4,000 / 200,000 = 20 ms and a round trip
    40 ms. Real routes are longer and add switching delay, so expect ~45–60 ms.

??? question "You need 50K random 4 KB reads per second from disk. HDD or NVMe?"
    HDD gives ~100–200 random IOPS per drive: you would need 250–500 drives (more with replicas).
    One NVMe drive delivers hundreds of thousands of IOPS, so a single drive (two for redundancy)
    suffices. The 1,000x gap in random I/O is the key number.

??? question "A request fans out to 50 backends in parallel; each has a 1% chance of a slow (>50 ms) response. How often is the request slow?"
    \( 1 - 0.99^{50} \approx 39\% \). Fan-out turns each backend's tail into the request's typical
    case. Mitigate with hedged or backup requests, returning partial results, or reducing fan-out.

??? question "Why does batching help even when the network has plenty of bandwidth?"
    Because the cost of a small request is dominated by per-request overhead and round-trip latency
    (~0.5 ms in a DC), not by bytes (~1 µs per KB on 10 GbE). Batching pays the fixed cost once per
    batch instead of once per item.

??? question "Your cloud VM's 'SSD' shows 1 ms reads, not 50 µs. Why?"
    It is most likely network-attached block storage: every I/O is a network round trip to a storage
    service plus that service's own work. Instance-local NVMe gives tens of microseconds but is lost
    when the instance stops; choose based on whether the data is replicated elsewhere.

## Further reading

- [Designs, Lessons and Advice from Building Large Distributed Systems](https://research.cs.cornell.edu/ladis2009/talks/dean-keynote-ladis2009.pdf) — Jeff Dean, LADIS 2009 keynote slides.
- [Teach Yourself Programming in Ten Years](https://norvig.com/21-days.html) — Peter Norvig; includes the original timing table.
- [Latency numbers every programmer should know (gist)](https://gist.github.com/jboner/2841832) — the widely shared text version.
- [Interactive latency chart](https://colin-scott.github.io/personal_website/research/interactive_latency.html) — Colin Scott.
- [napkin-math](https://github.com/sirupsen/napkin-math) — Simon Eskildsen's measured modern numbers.
- [The Tail at Scale](https://research.google/pubs/the-tail-at-scale/) — Dean and Barroso, CACM 2013.
- Next: turn these numbers into capacity plans in [Back-of-the-Envelope Estimation](estimation.md).
