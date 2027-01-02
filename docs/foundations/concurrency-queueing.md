# Concurrency & Queueing Theory

!!! abstract "In one minute"
    Every server is a queue: requests arrive, wait, get served and leave. Three laws explain most
    performance behavior you will ever see. **Little's Law** (\( L = \lambda W \)) tells you how
    much concurrency you need. **Queueing theory** shows that latency explodes non-linearly as
    utilization approaches 100%, which is why healthy fleets run at 50–70%. **Amdahl's Law and the
    Universal Scalability Law** show why adding threads or nodes eventually stops helping and can
    make things worse. On top of that, fan-out turns rare slow requests into common ones (the tail
    at scale), so large systems must be engineered for tail latency, not average latency.

## Why it matters

Performance discussions without queueing theory turn into folklore: "add more threads", "the
database is slow", "just autoscale". Queueing theory turns them into arithmetic. It tells you that
a service at 95% CPU is not "fine, 5% headroom left" but 10× slower than at 50%. It tells you how many
database connections a pool needs, why a 1% slow-request rate becomes a 63% slow-*page* rate when a
page fans out to 100 backends, and why your load test reported a great p99 while production users
saw ten-second stalls.

Concurrency models (threads, event loops, async, green threads) determine how cheaply a server
can *hold* in-flight work. Little's Law tells you how much in-flight work you will have. Put
together, they explain why a chat gateway with 1M mostly idle connections needs an event-driven
design while a CPU-heavy image service does not.

## Core ideas

### Processes, threads, green threads and async

| Model | Unit of concurrency | Memory per unit | Switch cost | Isolation | Examples |
|---|---|---|---|---|---|
| Processes | OS process | MBs (separate address space) | Highest (TLB flush, kernel) | Strong. A crash kills one process | Pre-fork Apache, PostgreSQL backends, Python multiprocessing |
| OS threads | Kernel thread | Stack reserved up to ~1–8 MB virtual (Java defaults to 1 MB, Linux `ulimit -s` 8 MB) | ~1–5 µs kernel context switch plus cache effects | Shared memory, so one bad thread can corrupt all | Classic Java servlet containers, C++ servers |
| Green threads / virtual threads | Runtime-scheduled task on a few OS threads | KBs (Go goroutines start at a few KB and grow) | Sub-microsecond, user space | Shared memory | Go goroutines, Erlang processes, Java virtual threads (JDK 21+) |
| Async / event loop | Callback, future or coroutine on one thread per core | Bytes to KBs (the state machine) | Function call | Shared memory. One blocking call stalls everyone on that loop | Node.js, NGINX, Netty, Python asyncio, Rust tokio |

The key question is **what does it cost to hold one waiting request?** If requests spend most
of their life waiting on I/O (database, downstream RPC, slow client), holding them must be cheap.
That favors async or green threads. If requests spend their life on CPU (image resizing, ML
inference, compression), the unit of concurrency barely matters. You are bounded by cores, and a
thread per core is ideal.

### Blocking vs non-blocking I/O

- **Blocking I/O:** `read()` puts the thread to sleep until data arrives. Simple, sequential code.
  Concurrency equals thread count.
- **Non-blocking I/O + readiness notification:** sockets are set non-blocking, and the program
  asks the kernel "which of these 50,000 sockets are ready?". `select`/`poll` scan the whole list on
  every call (O(n)). **`epoll`** (Linux) and **`kqueue`** (BSD, macOS) register interest once and
  return only ready descriptors (O(ready)). This is what solved C10K.
- **Completion-based I/O:** instead of "tell me when I can read", you say "read into this buffer and
  tell me when done". Windows IOCP works this way. Linux **`io_uring`** (kernel 5.1+) uses two shared ring
  buffers (submission and completion queues) between user space and the kernel, so a program can
  submit and reap many operations with few or no system calls, and it covers file I/O, which epoll
  cannot make asynchronous. PostgreSQL 18 added asynchronous reads with `io_uring` as an
  [optional method](https://www.postgresql.org/docs/current/runtime-config-resource.html); its default
  is a pool of worker processes. Some hardened container platforms disable `io_uring`, so check first.

### Event loop vs thread-per-request

```mermaid
flowchart LR
    subgraph TPR["Thread-per-request"]
        A1["Accept"] --> T1["Thread 1<br/>blocks on DB"]
        A1 --> T2["Thread 2<br/>blocks on RPC"]
        A1 --> T3["Thread N<br/>blocks on client"]
    end
    subgraph EVL["Event loop (one per core)"]
        EP["epoll_wait:<br/>ready sockets"] --> H["Run handler until<br/>it would block"]
        H --> REG["Register interest,<br/>save state"]
        REG --> EP
    end
```

| | Thread-per-request | Event loop |
|---|---|---|
| Programming model | Sequential, easy to read and debug, real stack traces | Callbacks, futures or async/await. Harder to debug, "function coloring" |
| Concurrency ceiling | Thousands (memory and scheduler bound) | Hundreds of thousands to millions of connections |
| CPU-heavy work | Fine, the OS preempts | **Dangerous**: one slow handler stalls every connection on that loop. Offload to a worker pool |
| Accidental blocking | Costs one thread | Costs the whole loop: a blocking DNS lookup or a sync log write freezes thousands of requests |
| Best for | CPU-bound or moderate-concurrency services, teams that value simplicity | Proxies, gateways, chat and push servers, I/O-heavy fan-out |

Green threads (Go, Java virtual threads, Erlang) aim to give you both: sequential code on top of an
event-loop-style runtime that parks a task when it would block. They narrow the gap, though pinning
can still starve the carrier threads: a Java virtual thread that blocks inside native code holds its
OS thread. Before JDK 24, blocking inside a `synchronized` block pinned it too
([JEP 491](https://openjdk.org/jeps/491) removed that), so on JDK 21 check your drivers for it.

### Little's Law

For any stable system, averaged over a long enough period:

$$
L = \lambda W
$$

where \( L \) is the average number of items in the system, \( \lambda \) the arrival rate and
\( W \) the average time each item spends inside. It holds regardless of arrival distribution or
scheduling order, which is what makes it so useful.

**Example 1: in-flight requests.** A service handles 2,000 RPS at an average latency of 50 ms.
\( L = 2000 \times 0.05 = 100 \) requests are in flight on average. With 10 instances, that is ~10
per instance. If you run 8 worker threads per instance with blocking I/O, you are already
queueing.

**Example 2: connection pool size.** Each request holds a DB connection for 4 ms on average, at
3,000 queries/s per instance: \( 3000 \times 0.004 = 12 \) connections busy on average. Size the pool
for bursts (say 2× → 24), and check the fleet total. 50 instances × 24 = 1,200 connections, which
exceeds a typical PostgreSQL `max_connections`. So you need a pooler (PgBouncer) or fewer, larger
instances.

**Example 3: latency spike → concurrency spike.** When the database slows from 4 ms to 40 ms,
the same 3,000 QPS now needs \( 3000 \times 0.04 = 120 \) connections. The pool (24) saturates, requests
queue in the app, threads block, and upstream callers time out and retry, adding *more* arrivals.
Little's Law is why a slow dependency exhausts your resources even when traffic is flat.

### Thread pool sizing

For a pool doing a mix of compute and waiting, a widely used rule (popularized by *Java Concurrency in
Practice*) is:

$$
N_{threads} = N_{cores} \times U_{target} \times \left(1 + \frac{W}{C}\right)
$$

where \( W/C \) is the ratio of wait time to compute time. With 8 cores, 80% target utilization,
and requests that spend 5 ms on CPU and 45 ms waiting: \( 8 \times 0.8 \times (1 + 9) = 64 \) threads.

Cross-check with Little's Law: 64 threads ÷ 0.05 s per request = 1,280 RPS maximum throughput, and the
CPU limit is \( 8 \times 0.8 / 0.005 = 1{,}280 \) RPS. Same answer. Two practical rules:

- **Purely CPU-bound pools: about one thread per core.** More threads only add context switches.
- **Separate pools per dependency (bulkheads)**, each bounded, so one slow dependency cannot take
  every thread. Bounded queues in front of pools, with rejection when full, beat unbounded queues
  that turn overload into unbounded latency. See [Resilience Patterns](../patterns/resilience.md).

### Utilization vs latency: the hockey stick

The simplest queueing model, **M/M/1** (random Poisson arrivals at rate \( \lambda \), exponential
service times at rate \( \mu \), one server), gives the average time in system:

$$
W = \frac{1}{\mu - \lambda} = \frac{S}{1 - \rho}, \qquad \rho = \frac{\lambda}{\mu}, \quad S = \frac{1}{\mu}
$$

The average number in the system is \( L = \rho / (1 - \rho) \). In M/M/1 the response time is itself
exponentially distributed, so its p99 is \( \ln(100) \times W \approx 4.6\,W \). With a 10 ms service time:

| Utilization \( \rho \) | Avg latency \( W \) | Multiple of service time | Avg in system \( L \) | p99 latency (≈4.6 W) |
|---|---|---|---|---|
| 50% | 20 ms | 2× | 1 | 92 ms |
| 80% | 50 ms | 5× | 4 | 230 ms |
| 90% | 100 ms | 10× | 9 | 460 ms |
| 95% | 200 ms | 20× | 19 | 920 ms |
| 99% | 1,000 ms | 100× | 99 | 4.6 s |

Going from 50% to 90% utilization (1.8× more throughput) costs 5× the latency. Going from 90% to
99% (10% more throughput) costs another 10×. Real servers have multiple cores (M/M/c), which flattens
the curve somewhat, but real traffic is burstier than Poisson, which steepens it. The shape holds.
Try it in the [Queueing & Latency lab](../labs/queueing.md).

### Why you run servers at 50–70% utilization

1. **The hockey stick.** Beyond ~70–80%, small load increases cause large latency increases, and
   your p99 SLO breaks first.
2. **Failure headroom (N+1).** With three zones each at 66%, losing one zone pushes the other two to
   ~100%. To survive a zone loss, each zone must run at or below \( (N-1)/N \) of safe capacity.
3. **Bursts.** Per-second peaks are often 2–3× the per-minute average your dashboard shows.
4. **Hidden capacity losses.** Deploys take instances out of rotation, GC pauses, noisy neighbors,
   cache flushes and cold JITs all happen together on bad days.
5. **Autoscaling lag.** New capacity takes minutes to arrive. Headroom absorbs the gap.

The cost is real: running at 50% instead of 80% means ~60% more machines. That is why principal
engineers push for *better* utilization through load shedding, priority classes, and filling
headroom with preemptible batch work, rather than by running latency-sensitive serving hotter.
See [Capacity, Performance & Cost](../operations/capacity-cost.md).

### Tail latency at scale

Dean and Barroso's *The Tail at Scale* (CACM 2013) makes a simple observation with huge
consequences: when one user request fans out to many servers in parallel, its latency is the
**maximum** of their latencies.

If each server is slow (above its p99) 1% of the time, independently, and a request touches
\( n \) servers:

$$
P(\text{request is slow}) = 1 - 0.99^{n}
$$

| Fan-out \( n \) | P(at least one leg above its p99) | P(at least one leg above its p99.9) |
|---|---|---|
| 1 | 1% | 0.1% |
| 10 | 9.6% | 1.0% |
| 100 | 63.4% | 9.5% |
| 1,000 | ~100% (1 − 4×10⁻⁵) | 63.2% |

At fan-out 100, a backend's p99 becomes the *median* user experience. So at scale you must care
about each component's **p99.9 and p99.99**, not its average. Sources of tail latency: GC pauses,
queueing behind a large request, background compaction, CPU throttling, noisy neighbors, cache
misses, retransmits after packet loss.

### Hedged and tied requests

**Hedged requests:** send the request to one replica. If no response arrives within, say, the p95
latency, send the same request to a second replica and use whichever answers first. Because only
~5% of requests trigger a hedge, the extra load is ~5%, and the tail collapses. The paper reports a
Bigtable benchmark where hedging after a 10 ms delay cut 99.9th-percentile latency for a 1,000-key
fan-out read from 1,800 ms to 74 ms while sending only about 2% more requests.

**Tied requests:** enqueue the request on two servers at once, each tagged with the other's
identity. When one *starts* executing, it tells the other to cancel. You get the benefit of
hedging without waiting for a delay, at the cost of a little coordination traffic.

```mermaid
sequenceDiagram
    participant C as Client
    participant R1 as Replica 1
    participant R2 as Replica 2
    C->>R1: GET key
    Note over C: wait p95 (e.g. 10 ms), no reply
    C->>R2: hedge GET key
    R2-->>C: value (fast)
    C->>R1: cancel
    Note over C: use first response, drop the other
```

Hedging is **only safe for idempotent reads** (or writes protected by
[idempotency keys](api-design.md)), and it must be bounded. Hedge only after the p95 delay, cap
hedges at a few percent of traffic, and disable them when the system is overloaded. Otherwise
hedging becomes a retry storm.

### Coordinated omission in load testing

Most simple load generators are **closed-loop**: each virtual user sends a request, waits for the
response, then sends the next. When the server stalls, the generator *stops sending*, so it never
measures the requests that real users would have sent during the stall. Gil Tene named this
**coordinated omission**: the tester coordinates with the system under test to omit bad samples.

Worked example: the target is 100 RPS for 200 s (20,000 requests). The server answers in 1 ms
for 100 s, then freezes completely for 100 s.

- **Closed-loop tester records:** 10,000 samples at 1 ms plus *one* sample at 100 s. Its p99 and even
  p99.99 read as **1 ms**.
- **What users experienced:** 10,000 requests arrived during the freeze and waited between 0 and
  100 s (50 s on average). Half of all requests were stuck, so the real p75 is ~50 s and the p99 is ~98 s.

Fixes: use **open-loop** (constant-arrival-rate) load generators that send on schedule regardless
of responses (`wrk2`, k6's constant-arrival-rate executors, Gatling's open models), measure latency
from the *intended* send time, and record full histograms (HdrHistogram) rather than averages.

### Amdahl's Law

If a fraction \( p \) of the work can run in parallel on \( N \) processors:

$$
S(N) = \frac{1}{(1 - p) + \dfrac{p}{N}}
$$

With \( p = 0.95 \): 16 cores give \( 1 / (0.05 + 0.059) \approx 9.1\times \), and infinitely many
cores give at most \( 1/0.05 = 20\times \). The serial 5% (a global lock, a single coordinator, a
leader that sequences every write) caps the whole system.

### Universal Scalability Law

Neil Gunther's USL adds a second penalty, **coherency**: the cost of keeping shared state
consistent, which grows with the number of *pairs* of workers:

$$
C(N) = \frac{N}{1 + \alpha (N - 1) + \beta N (N - 1)}
$$

\( \alpha \) is contention (serialization, as in Amdahl) and \( \beta \) is coherency (cross-talk:
cache-line bouncing, distributed lock chatter, gossip). Throughput peaks at
\( N^* = \sqrt{(1 - \alpha)/\beta} \) and then **declines**. With \( \alpha = 0.05 \), \( \beta = 0.001 \):

| N (nodes or threads) | Relative throughput \( C(N) \) |
|---|---|
| 1 | 1.0 |
| 8 | 5.7 |
| 16 | 8.0 |
| 31 (peak, \( N^* \approx 30.8 \)) | 9.0 |
| 64 | 7.8 |

Doubling from 31 to 64 nodes *loses* throughput. Seen in real life: adding database read replicas
that all invalidate a shared cache, adding threads that contend on one lock, adding nodes to a
cluster whose membership protocol is all-to-all. The design response is to reduce \( \beta \):
partition state so workers don't talk to each other (shared-nothing). See
[Partitioning & Consistent Hashing](../building-blocks/partitioning.md).

You can fit \( \alpha \) and \( \beta \) from a handful of load-test measurements at different N and
predict where scaling stops *before* you buy the hardware.

### Locks, contention and lock-free basics

- **Uncontended locks are cheap** (tens of nanoseconds, an atomic instruction). **Contended locks
  are expensive**: threads park and wake through the kernel (microseconds), and the lock's cache
  line bounces between cores.
- **Reduce the critical section**: compute outside the lock, publish inside it.
- **Shard the lock** (lock striping): 64 locks over hash buckets instead of one global lock.
  Java's `ConcurrentHashMap` and `LongAdder` (per-cell counters summed on read) use this idea.
- **Read-mostly data**: reader-writer locks, or better, copy-on-write / RCU (readers never block,
  and writers publish a new version atomically).
- **Lock-free structures** use compare-and-swap (CAS) loops. No thread can block others
  indefinitely, but under heavy contention CAS retries burn CPU, and correctness is subtle (the ABA
  problem, memory ordering). Use proven libraries, such as the LMAX Disruptor ring buffer, rather than
  writing your own.
- **False sharing**: two independent variables on the same 64-byte cache line cause cores to
  invalidate each other's caches. Pad hot per-thread counters.
- **Deadlock** needs a cycle of lock waits. Prevent it with a global lock-acquisition order and
  timeouts on lock acquisition.
- **The distributed version is worse**: a distributed lock adds network RTTs and failure modes
  (lease expiry while the holder is paused). Prefer designs that partition ownership so no lock is
  needed. See [Consensus](../distributed/consensus.md).

## How it works under the hood

**What happens when a queue forms.** At 90% utilization the server is idle 10% of the time, yet
requests still wait. Arrivals are random: sometimes three arrive within one service time and two must
wait, and the idle time that comes later can't be used to serve requests that haven't arrived yet.
Variability is the enemy. Kingman's approximation for a single server with general distributions
makes this explicit:

$$
W_q \approx \left(\frac{\rho}{1-\rho}\right) \left(\frac{c_a^2 + c_s^2}{2}\right) S
$$

where \( c_a \) and \( c_s \) are the coefficients of variation of inter-arrival and service times.
Waiting time is *utilization factor × variability factor × service time*. Halve the variability
(no giant requests mixed with tiny ones, no GC pauses) and you halve the queueing delay at the same
utilization. That is why separating large and small requests into different pools or queues is
so effective.

**Why queues should be bounded.** An unbounded queue under sustained overload (\( \lambda > \mu \))
grows without limit. Every request eventually times out, but only after consuming memory and
queue time, so goodput falls to zero while the server is 100% busy. A bounded queue plus fast
rejection (`503`/`429`) keeps latency for accepted requests sane and lets clients back off. Better
still: **adaptive concurrency limits** that watch latency and shrink the allowed in-flight count
when it rises, like TCP congestion control applied to RPCs (Netflix's `concurrency-limits` library
does this). Some systems also serve the queue **LIFO under overload**, because the oldest requests'
clients have probably given up already.

**Metastable failures.** A system can have two stable states at the same load: healthy, and
overloaded-with-retries. A brief trigger (a deploy, a cache flush) pushes it into the bad state, and
retries plus timeouts keep it there even after the trigger is gone. Escaping it requires shedding
load, not just waiting. This is queueing theory plus retry amplification. See
[Failure Modes & Detection](../distributed/failure-modes.md).

## Trade-offs

| Decision | Option A | Option B | Choose A when | Choose B when |
|---|---|---|---|---|
| Concurrency model | Thread-per-request | Event loop / async | CPU-heavy or modest concurrency, team values debuggability | Many slow or idle connections, proxies, fan-out aggregators |
| Green threads | Async/await | Virtual threads / goroutines | Ecosystem is already async (Node, Rust) | You want sequential code at high concurrency (Go, Java 21+) |
| Queue policy | Unbounded FIFO | Bounded + reject (or LIFO under overload) | Never for online serving | Always for online serving. Unbounded only for durable batch backlogs |
| Target utilization | High (80–90%) | Moderate (50–70%) | Batch, throughput-oriented, latency-insensitive | Latency SLOs, failover headroom required |
| Tail mitigation | Overprovision | Hedged/tied requests, micro-partitioning | Small fan-out, cheap capacity | Large fan-out reads, idempotent requests |
| Shared state | Locks | Partitioned ownership / lock-free | Low contention, simple invariants | High contention, many cores, distributed systems |

## Numbers to remember

| Quantity | Value |
|---|---|
| Little's Law | \( L = \lambda W \): 1,000 RPS × 100 ms = 100 in flight |
| M/M/1 latency multiplier | \( 1/(1-\rho) \): 2× at 50%, 5× at 80%, 10× at 90%, 20× at 95%, 100× at 99% |
| Healthy serving utilization | ~50–70% of tested safe capacity |
| Fan-out 100, per-call p99 | 63% of requests see at least one p99-slow leg |
| Hedging cost | ~2–5% extra requests for a large tail reduction |
| Mutex lock/unlock, uncontended | ~20–25 ns |
| Thread context switch | ~1–5 µs direct, more with cache pollution |
| OS thread stack | 1–8 MB reserved virtual memory |
| Goroutine initial stack | A few KB |
| Amdahl ceiling with 5% serial | 20× maximum speedup |
| Cache line | 64 bytes (watch for false sharing) |

## Failure modes and gotchas

- **Blocking call on an event loop** (synchronous logging, DNS, a CPU-heavy JSON parse) stalls every
  connection on that core. Symptom: latency spikes across unrelated endpoints at once.
- **Thread pool exhaustion from one slow dependency**: Little's Law at work. Fix with per-dependency
  bulkheads and timeouts shorter than the caller's.
- **Unbounded queues** hide overload until memory runs out or every request times out.
- **Retry amplification** turns a latency blip into a metastable outage.
- **Averages hide everything.** A dashboard showing mean latency of 40 ms can hide a p99 of 3 s.
  Always plot percentiles from histograms, and don't average percentiles across hosts.
- **Load tests that lie** because of coordinated omission, warm caches, unrealistic key
  distributions (no hot keys), or testing one instance and extrapolating linearly (USL says no).
- **Connection pool math ignored across the fleet**: 300 pods × 20 connections = 6,000 connections
  against a database tuned for 500.
- **Lock convoys and priority inversion** under contention: throughput collapses even though CPU looks idle.

## In the real world

- **Google** coined the vocabulary for tail-tolerant systems in
  [The Tail at Scale](https://research.google/pubs/the-tail-at-scale/) (Dean and Barroso), with
  hedged and tied requests, micro-partitioning and selective replication.
- **Netflix** open-sourced adaptive concurrency limiting based on measured latency:
  [Netflix/concurrency-limits](https://github.com/Netflix/concurrency-limits).
- **Amazon** describes queue-based overload protection and load shedding in
  [Using load shedding to avoid overload](https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/).
- **LMAX** showed how far careful single-threaded, lock-free design goes for a trading exchange in the
  [Disruptor](https://lmax-exchange.github.io/disruptor/) documentation and paper.
- **Gil Tene** explains coordinated omission in his talk
  [How NOT to Measure Latency](https://www.infoq.com/presentations/latency-response-time/) and built
  [wrk2](https://github.com/giltene/wrk2) and HdrHistogram to avoid it.
- **Linux io_uring**'s design is documented by its author in
  [Efficient IO with io_uring](https://kernel.dk/io_uring.pdf).

!!! tip "Principal's lens"
    - **Capacity planning is queueing theory with a budget.** The question is never "how many
      servers handle the load" but "how many servers keep p99 within SLO with one zone down during a
      deploy on peak day". Write the formula down and make the assumptions explicit.
    - **Variability is a design input.** Mixing 2 ms and 2 s requests in one pool makes everyone wait
      for the 2 s ones. Separate them by class (interactive vs batch, small vs large) before you add
      capacity.
    - **Overload behavior is a feature you design.** Decide what gets shed first (priority classes,
      per-tenant quotas), where queues are bounded, and how retries are budgeted. The default
      behavior of most stacks under overload is collapse.
    - **USL turns scaling debates into data.** Five load-test points let you fit α and β and show
      leadership where scaling a design stops. That is a better argument for re-architecture
      (partitioning) than intuition.
    - **Tail latency is an organizational problem too.** At fan-out 100, every backend team's p99
      is your median. Set SLOs on p99.9 for leaf services, and make the cost of a slow leaf visible
      to the team that owns it.

## Interview angle

Interviewers rarely ask "explain Little's Law" directly. They look for it in your estimates: how many
servers, connections, threads or partitions you need, and whether you leave headroom. Strong
candidates say "at 70% target utilization", size pools with \( L = \lambda W \), mention p99 rather
than averages, and bring up fan-out tail amplification and hedging when a design scatters reads
across many shards.

Sample questions:

1. A service does 5,000 RPS with 80 ms average latency. How many concurrent requests are in flight, and how would you size its thread and connection pools?
2. Why does latency degrade sharply as a system approaches full utilization? What utilization would you target and why?
3. A search query fans out to 200 shards. How do you keep p99 user latency low?
4. Your load test shows p99 = 20 ms, but production p99 is 2 s at the same throughput. What could explain the difference?
5. Adding nodes to a cluster stopped increasing throughput after 24 nodes and decreased it after 40. What is happening and what would you change?

## Check yourself

??? question "A service runs at 60% CPU with 25 ms p50 latency. Traffic grows 40%. Predict roughly what happens to latency."
    Utilization goes from 0.6 to 0.84. Under M/M/1 intuition, the latency multiplier goes from
    1/(1−0.6) = 2.5× service time to 1/(1−0.84) = 6.25×. That is about 2.5× worse, so p50 ≈ 60 ms,
    and the tail gets much worse. Traffic grew 40%, latency grew 150%. Add capacity before you get
    there, or reduce variability and shed lower-priority work.

??? question "Using Little's Law, why does a slow database exhaust your API servers' threads even when traffic is constant?"
    Threads in use L = λ × W. If λ stays at 1,000 RPS and the time a request holds a thread rises from
    20 ms to 500 ms because the DB is slow, threads in use go from 20 to 500. Once the pool is full,
    new requests queue, their latency rises, upstream callers time out and retry (λ goes up), and the
    service fails even though the "real" load never changed. Timeouts, bulkheads and load shedding
    cut this loop.

??? question "What is the probability a request fanning out to 50 servers sees at least one response slower than the per-server p99? What would you do about it?"
    1 − 0.99⁵⁰ ≈ 1 − 0.605 = 39.5%. Mitigations: hedged or tied requests for idempotent reads (cheap,
    since only ~1–5% of calls hedge), reducing per-leaf variability (GC tuning, isolation from batch
    work), returning partial results when a leaf misses its deadline, and tracking leaf p99.9 instead
    of p99.

??? question "Why does a closed-loop load generator under-report tail latency?"
    Each virtual user waits for a response before sending the next request. When the server stalls,
    the generator stops sending, so the requests real users would have sent during the stall, which
    would all have experienced long waits, are never issued or measured. The result is a handful of
    slow samples among many fast ones. Open-loop, constant-rate generators that measure from the
    intended send time fix it.

??? question "Under the USL with α = 0.02 and β = 0.0005, where does throughput peak?"
    N* = sqrt((1 − α)/β) = sqrt(0.98 / 0.0005) = sqrt(1960) ≈ 44. Past ~44 nodes or threads,
    throughput falls. To go further you must reduce β (less cross-node coherency traffic, e.g. by
    partitioning state) or α (remove serialization points).

??? question "When is an event loop the wrong choice?"
    When work is CPU-heavy or uses libraries that block. A single long computation or blocking call
    freezes every connection on that loop. For CPU-bound services, a thread or process per core with
    a bounded queue is simpler and just as fast. Event loops shine when most of a request's time is
    spent waiting on I/O.

## Further reading

- [The Tail at Scale](https://research.google/pubs/the-tail-at-scale/), Jeffrey Dean and Luiz André Barroso (CACM 2013)
- [How NOT to Measure Latency](https://www.infoq.com/presentations/latency-response-time/), Gil Tene
- [Universal Scalability Law](http://www.perfdynamics.com/Manifesto/USLscalability.html), Neil Gunther
- [Efficient IO with io_uring](https://kernel.dk/io_uring.pdf), Jens Axboe
- [The C10K problem](http://www.kegel.com/c10k.html), Dan Kegel
- [Google SRE book: Handling Overload](https://sre.google/sre-book/handling-overload/)
- [Metastable failures in distributed systems](https://brooker.co.za/blog/2021/05/24/metastable.html), Marc Brooker
- [Amazon Builders' Library: Using load shedding to avoid overload](https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/)
