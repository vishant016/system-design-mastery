# Time, Clocks & Ordering

!!! abstract "In one minute"
    Every machine's clock drifts, NTP corrects it only to within milliseconds (sometimes far worse),
    and clocks can jump backwards. So you cannot order events on different machines by comparing
    wall-clock timestamps without risking silent data loss. Distributed systems instead build order:
    **Lamport clocks** give a total order consistent with causality; **vector clocks** detect whether
    two events are concurrent; **hybrid logical clocks** combine causality with timestamps close to
    physical time; and **TrueTime** exposes clock uncertainty explicitly so Spanner can wait it out.
    When correctness depends on "who holds the lease now", use **fencing tokens**, not clocks.

## Why it matters

Ordering is at the heart of every replicated system: which write wins, whether a read is stale,
whether a lock holder is still the holder, which event in a log came first. Engineers tend to reach
for `now()` because it is right there. In production that choice produces lost updates during clock
skew, negative durations when NTP steps the clock, expired leases that are still acted on after a GC
pause, and the occasional global outage when a leap second hits. Interviewers use clock questions to
separate candidates who have only used distributed systems from those who understand them.

## Core ideas

### Physical clocks and why they disagree

A server's clock is a quartz oscillator plus a counter. Oscillators drift with temperature and age,
typically by tens of parts per million (ppm). One ppm is about 86 ms per day, so an uncorrected clock
at 50 ppm wanders roughly 4 seconds a day.

**NTP** periodically measures the offset to time servers and slews (gradually speeds up or slows)
the local clock. In practice:

- Within a well-run datacenter with nearby time servers, offsets are commonly well under a
  millisecond.
- Over the public internet, offsets of several to tens of milliseconds are normal.
- NTP estimates offset assuming symmetric network delay; an asymmetric route (say 5 ms out, 45 ms
  back) introduces an error up to half the difference (here about 20 ms) that NTP cannot detect.
- When the offset is large, NTP daemons may **step** the clock instead of slewing, which can move
  wall-clock time backwards.
- A misconfigured, firewalled or overloaded node can drift for hours before anyone notices.

**PTP** (Precision Time Protocol) with hardware timestamping in NICs and switches reaches
sub-microsecond accuracy, and cloud providers now offer microsecond-class time services with explicit
error bounds (for example AWS's ClockBound library reports an interval rather than a point).

Spanner's TrueTime design assumed a worst-case drift of 200 µs per second between synchronizations.
With a 30-second poll interval that is up to 6 ms of accumulated uncertainty, which is why its
uncertainty bound follows a sawtooth of a few milliseconds.

$$
\epsilon_{\text{drift}} = 200 \times 10^{-6} \times 30\ \text{s} = 6\ \text{ms}
$$

### Leap seconds and smearing

From 1972 UTC has occasionally inserted a leap second so that it tracks Earth's rotation, most
recently at the end of 2016. A minute with 61 seconds,
or a clock that repeats 23:59:59, breaks code that assumes time is monotonic and every minute has 60
seconds. The June 2012 leap second triggered a Linux kernel bug that sent many Java and MySQL processes
into high CPU loops across the industry. On 1 January 2017, Cloudflare's DNS service failed partially
because code computing a duration observed time going backwards and produced a negative value.

The standard mitigation is **leap smearing**: instead of inserting a discrete second, time servers
run slightly slow over a window. Google smears over 24 hours, from noon to noon, so each second is
about 11.6 µs longer. The catch: every server in a system must follow the same smear, because mixing
smeared and non-smeared time sources creates up to 0.5 s of skew.

**Leap seconds are ending.** In October 2026 the General Conference on Weights and Measures adopted
[Resolution 5](https://www.bipm.org/en/cgpm-2026/resolution-5): UTC becomes continuous on 20 May 2027,
and the allowed gap between UTC and Earth's rotation grows from 0.9 seconds to one hour. (The 2022
conference had only asked for the change by 2035.) No leap second was scheduled for the end of 2026.
You can stop designing new smearing schemes, but keep the two lessons: wall clocks still step for other
reasons (NTP corrections, VM resume, operator error), and historical timestamps still contain the 27
leap seconds already inserted.

### Why wall-clock ordering loses data

Last-writer-wins (LWW) conflict resolution keeps the write with the highest timestamp. With skewed
clocks, the "last" writer by timestamp is not the last in reality.

```mermaid
sequenceDiagram
    participant C1 as Client 1
    participant A as Replica A (clock +80 ms fast)
    participant B as Replica B (clock correct)
    participant C2 as Client 2
    C1->>A: set x = "red" at real 10:00:00.000
    Note over A: stamped 10:00:00.080
    A->>B: replicate x = red, ts .080
    C2->>B: set x = "blue" at real 10:00:00.050
    Note over B: stamped 10:00:00.050
    B->>A: replicate x = blue, ts .050
    Note over A,B: Both keep "red" because .080 beats .050. The later write "blue" is silently discarded.
```

Client 2 received an acknowledgment, yet its write vanished, with no error anywhere. Any write that
lands within the skew window after another write can be lost this way. If the fast clock is minutes
ahead, *every* write from other nodes for minutes is lost. LWW is acceptable only when losing
concurrent writes is acceptable (caches, presence, "last seen"), or when timestamps come from a
source that is guaranteed monotonic and comparable (a single sequencer, TrueTime, HLC with bounded
skew and conflict checks).

### The happens-before relation

Lamport (1978) defined causality without clocks. Event *a* **happens before** *b* (written
\( a \rightarrow b \)) if:

1. *a* and *b* are on the same process and *a* comes first, or
2. *a* is sending a message and *b* is receiving that message, or
3. there is some *c* with \( a \rightarrow c \) and \( c \rightarrow b \) (transitivity).

If neither \( a \rightarrow b \) nor \( b \rightarrow a \), the events are **concurrent**: neither
could have influenced the other. Concurrency here is about information flow, not about wall-clock
overlap.

### Lamport clocks

Each process keeps an integer counter.

```python
class LamportClock:
    def __init__(self):
        self.t = 0

    def local_event(self):          # also used before sending
        self.t += 1
        return self.t

    def send(self):
        return self.local_event()   # attach this timestamp to the message

    def receive(self, msg_ts):
        self.t = max(self.t, msg_ts) + 1
        return self.t
```

**What they give:** if \( a \rightarrow b \) then \( L(a) < L(b) \). Breaking ties by process id
gives a **total order** consistent with causality, which is enough for, say, a mutual exclusion
algorithm or a deterministic replay order.

**What they do not give:** the converse. \( L(a) < L(b) \) does *not* imply \( a \rightarrow b \);
the events may be concurrent. So Lamport clocks cannot detect conflicts. They also have no relation to
physical time, so you cannot ask "what happened before 10:00?".

### Vector clocks and version vectors

A vector clock keeps one counter per process. Process *i*:

- On a local event or send: `V[i] += 1`, attach `V` to the message.
- On receive of `W`: `V[k] = max(V[k], W[k])` for every *k*, then `V[i] += 1`.

Comparison: \( V \le W \) if every entry of V is ≤ the matching entry of W. Then:

- \( V < W \) (≤ and not equal): V happened before W, so W can overwrite V.
- \( W < V \): the reverse.
- Neither: the events are **concurrent**, a genuine conflict.

That is exactly what Lamport clocks lack. In storage systems the per-object variant is called a
**version vector**: one entry per *replica* that has coordinated a write to that object. When a read
finds two versions with incomparable vectors, the store returns both as **siblings** and lets the
application merge them (the Dynamo shopping cart unions the items) or applies a CRDT merge.

```mermaid
sequenceDiagram
    participant X as Replica X
    participant Y as Replica Y
    Note over X,Y: cart = [book], version X1
    X->>X: add pen, version X2
    Y->>Y: add mug (based on X1), version X1 Y1
    X->>Y: sync X2
    Note over Y: X2 vs X1-Y1 are incomparable, keep both as siblings
    Y->>Y: client reads siblings, merges to [book, pen, mug], version X2 Y2
```

**Costs and fixes:**

- **Size grows with the number of writers.** If clients act as vector entries, vectors become huge.
  Version vectors keyed by server replica keep them bounded by the replication factor.
- **Pruning** old entries to cap size can wrongly make concurrent writes look ordered, which loses
  data. Dynamo truncated at a threshold and accepted that risk.
- **Sibling explosion.** When many clients write through the same replica concurrently, per-replica
  version vectors cannot tell their writes apart and either lose updates or produce false conflicts.
  **Dotted version vectors** (Preguiça et al.) add a single "dot" (replica, counter) identifying the
  exact write event, which keeps vectors small and siblings accurate. Riak adopted them.

### Hybrid logical clocks (HLC)

HLC (Kulkarni et al., 2014) keeps a timestamp `(l, c)`: `l` is the largest physical time seen so far,
`c` a logical counter for events within the same `l`. It preserves the Lamport property
(\( a \rightarrow b \Rightarrow hlc(a) < hlc(b) \)) while staying within the clock-skew bound of real
time, and fits in a 64-bit integer like a normal timestamp.

```python
def send_or_local(state, pt):          # pt = physical clock now
    l_old = state.l
    state.l = max(l_old, pt)
    state.c = state.c + 1 if state.l == l_old else 0
    return (state.l, state.c)

def receive(state, pt, l_msg, c_msg):
    l_old = state.l
    state.l = max(l_old, l_msg, pt)
    if state.l == l_old == l_msg:
        state.c = max(state.c, c_msg) + 1
    elif state.l == l_old:
        state.c += 1
    elif state.l == l_msg:
        state.c = c_msg + 1
    else:
        state.c = 0
    return (state.l, state.c)
```

**CockroachDB** uses HLC timestamps for MVCC versions and transaction ordering. Because HLC alone
cannot prove that a value with a slightly higher timestamp was written *before* a read began, each
read carries an **uncertainty interval** of `[read_ts, read_ts + max_offset]`. If it encounters a
value inside that window, it cannot tell whether that write happened first, so it restarts at a
higher timestamp. The default maximum clock offset is 500 ms, and nodes that detect their clock is too
far from their peers' shut themselves down rather than risk violating consistency. The design trades
occasional read restarts for not needing atomic clocks.

### TrueTime and commit wait

Spanner's TrueTime API returns an interval instead of a point: `TT.now()` yields
`[earliest, latest]`, and the true absolute time is guaranteed to lie inside. GPS receivers and
atomic clocks in each datacenter keep the interval width (2ε) small: the 2012 paper reports ε between
about 1 and 7 ms, 4 ms most of the time.

To commit a read-write transaction, the leader:

1. Acquires locks and picks commit timestamp `s = TT.now().latest`.
2. **Commit wait:** waits until `TT.now().earliest > s`, that is, until `s` is guaranteed to be in
   the past everywhere. This takes about 2ε on average.
3. Releases locks and makes the write visible.

```mermaid
sequenceDiagram
    participant L as Spanner leader
    participant TT as TrueTime
    participant C as Client
    L->>TT: now()
    TT-->>L: [earliest, latest]
    Note over L: pick s = latest, replicate via Paxos in parallel
    loop until earliest > s
        L->>TT: now()
    end
    L-->>C: commit ok with timestamp s
    Note over L,C: Any transaction starting after this ack gets a timestamp greater than s
```

Because any later transaction anywhere picks a timestamp after `s` has definitely passed, timestamp
order matches real-time order. That is **external consistency** (strict serializability), and it lets
Spanner serve lock-free consistent snapshot reads at any timestamp. The cost: write latency includes
the commit wait, so the whole design depends on keeping ε small. Much of the wait overlaps with Paxos
replication, which is itself several milliseconds. See [our Spanner page](../papers/spanner.md).

### Fencing tokens: leases without trusting clocks

A lease ("you own this resource for 10 s") is a lock with a timeout. It is unsafe on its own, because
the holder can be paused (GC, VM migration, page faults, a slow disk) longer than the lease without
knowing it.

```mermaid
sequenceDiagram
    participant C1 as Client 1
    participant LS as Lock service
    participant C2 as Client 2
    participant S as Storage
    C1->>LS: acquire lease
    LS-->>C1: granted, token 33
    Note over C1: Long GC pause, lease expires
    C2->>LS: acquire lease
    LS-->>C2: granted, token 34
    C2->>S: write with token 34
    S-->>C2: ok, highest token is now 34
    C1->>S: write with token 33 (wakes up, thinks it still holds lease)
    S-->>C1: rejected, 33 is lower than 34
```

The lock service issues a **monotonically increasing token** with every grant (ZooKeeper's `zxid` or
sequential-node number, an etcd revision, a Raft term; not a znode's version, which resets when the
node is deleted and recreated). The *resource* remembers the highest token it has
accepted and rejects lower ones. Safety now depends only on the resource checking tokens, not on
anyone's clock. Martin Kleppmann's essay on distributed locking uses this argument to explain why a
lock built only from timeouts on independent Redis nodes (Redlock) is unsafe for correctness-critical
locking without fencing. When the resource cannot check tokens (for example, an external API), you
cannot make the lock fully safe; design the operation to be idempotent instead.

### Monotonic versus wall clocks in code

Every OS exposes two kinds of clock. Using the wrong one is a classic production bug.

| Purpose | Use | Examples |
|---|---|---|
| Measure elapsed time, timeouts, rate limits, lease durations | Monotonic clock: never goes backwards, unrelated to calendar time | Linux `CLOCK_MONOTONIC`, Java `System.nanoTime()`, Python `time.monotonic()`, Go `time.Since` (uses the monotonic reading in `time.Time`) |
| Timestamps shown to humans, log correlation, expiry dates | Wall clock (realtime): can jump forwards or backwards | Linux `CLOCK_REALTIME`, Java `System.currentTimeMillis()`, Python `time.time()` |
| Ordering events across machines | Neither alone: use logical clocks, HLC, a sequencer, or bounded-uncertainty time | Lamport/vector clocks, HLC, TrueTime |

```python
import time

deadline = time.monotonic() + 2.0            # correct: immune to NTP steps
while time.monotonic() < deadline:
    if try_acquire():
        break

started_at = time.time()                     # fine for logging a calendar time
elapsed = time.time() - started_at           # BUG: can be negative after a clock step
```

Note that monotonic clocks are local: comparing `CLOCK_MONOTONIC` values from two machines is
meaningless, and a monotonic clock may still not advance during a VM suspend.

## How it works under the hood

| Mechanism | Detects concurrency? | Relates to real time? | Size | Used by |
|---|---|---|---|---|
| Wall clock (NTP) | No | Yes, within skew | 8 bytes | Logs, LWW in Cassandra, TTLs |
| Lamport clock | No | No | 8 bytes | Total ordering, some consensus and replication protocols |
| Vector clock / version vector | Yes | No | O(replicas) | Dynamo, Riak, causal stores |
| Dotted version vector | Yes, precisely | No | O(replicas) + 1 dot | Riak |
| Hybrid logical clock | No (alone) | Yes, within skew | 8–12 bytes | CockroachDB, YugabyteDB, MongoDB cluster time |
| TrueTime interval | Via timestamps plus commit wait | Yes, with explicit bound | 16 bytes | Spanner |
| Central sequencer / oracle | Total order | Optional | 8 bytes | Percolator/TiDB timestamp oracle, Kafka partition offsets |

## Trade-offs

| Approach | Strength | Cost | Choose when |
|---|---|---|---|
| Wall-clock LWW | Trivial, compact | Silent loss of concurrent writes | Losing a concurrent update is harmless |
| Single sequencer (timestamp oracle) | Simple total order, real-time ordering possible | Extra RTT per transaction; throughput and availability bottleneck; cross-region latency | One region, moderate transaction rate (an oracle can batch millions of timestamps per second) |
| Vector clocks + siblings | No silent loss | Metadata growth; application must merge | Multi-leader or offline writes with mergeable data |
| HLC + uncertainty | Commodity hardware, near-real-time timestamps | Read restarts; correctness depends on max-offset being respected | Geo-distributed SQL without special hardware |
| TrueTime | External consistency, lock-free snapshot reads | Atomic clocks and GPS; commit wait on every write | You use Spanner. Self-managed [Spanner Omni](https://docs.cloud.google.com/spanner-omni/true-time-external-consistency) uses a software TrueTime without that hardware, so its commit wait depends on your network and clocks |

## Numbers to remember

- 1 ppm drift ≈ 86 ms/day. Typical quartz: tens of ppm without correction.
- NTP: sub-millisecond inside a good datacenter; several to tens of ms over the internet; unbounded
  if misconfigured.
- Spanner (2012 paper): drift assumption 200 µs/s; TrueTime uncertainty a few ms; commit wait ≈ 2ε.
- CockroachDB: default maximum clock offset 500 ms; its docs recommend 250 ms for new multi-region
  clusters.
- Google's leap smear: 24 hours, each second stretched by about 11.6 µs (1 s / 86,400).
- GC or VM pauses of seconds happen in practice; any lease shorter than your worst pause is unsafe
  without fencing.

## Failure modes and gotchas

- **Negative durations** from subtracting wall-clock readings across an NTP step or leap second.
  Use monotonic clocks for intervals.
- **LWW silently drops writes** when a node's clock is ahead. Monitor clock offset as a first-class
  SLI and alert well below the skew your design tolerates.
- **Mixed smeared and unsmeared time sources** in one fleet produced up to half a second of skew during
  leap events; the same class of bug returns whenever nodes follow different time sources.
- **Lease expiry without fencing.** A paused process resumes and writes as if it still held the lock.
- **Snowflake-style IDs going backwards** after a clock step, producing duplicate or out-of-order
  IDs; generators must refuse to issue IDs when the clock regresses (see
  [Unique ID Generation](../building-blocks/id-generation.md)).
- **Trusting `max_offset`.** HLC-based databases rely on an assumed skew bound; a node that exceeds
  it without being detected can serve stale reads.
- **Vector clock pruning** that discards entries can turn concurrent writes into "ordered" ones, which
  loses one of them.

## In the real world

- **Google** documents its [leap smear](https://developers.google.com/time/smear) and offers it
  through public NTP.
- **Cloudflare** wrote up [how the 2017 leap second affected its DNS](https://blog.cloudflare.com/how-and-why-the-leap-second-affected-cloudflare-dns/).
- **CockroachDB** explains HLC and uncertainty intervals in
  [Living without atomic clocks](https://www.cockroachlabs.com/blog/living-without-atomic-clocks/).
- **Spanner** describes TrueTime and commit wait in the [OSDI 2012 paper](https://www.usenix.org/conference/osdi12/technical-sessions/presentation/corbett)
  and in [TrueTime and external consistency](https://docs.cloud.google.com/spanner/docs/true-time-external-consistency).
- **AWS** publishes [ClockBound](https://github.com/aws/clock-bound), which exposes clock error bounds
  to applications, a TrueTime-like interface on commodity infrastructure.
- **Riak** used dotted version vectors to fix sibling explosion; see the
  [Dotted Version Vectors paper](https://arxiv.org/abs/1011.5808).

!!! tip "Principal's lens"
    Treat time as a dependency with an SLO. Clock offset should be monitored, alerted and owned like
    any other service, because several correctness properties (LWW, leases, HLC uncertainty, TTLs,
    certificate validity) silently degrade when it drifts. When reviewing a design, search it for the
    words "timestamp", "TTL", "expires" and "lease" and ask for each one: what happens if this node's
    clock is 1 second fast, or if this process pauses for 10 seconds? Prefer designs whose safety
    depends on monotonic counters (log positions, terms, fencing tokens) and whose *liveness* depends
    on clocks. That way a clock problem slows the system down instead of corrupting it.

## Interview angle

Clock questions come up in ID generation, distributed locks, conflict resolution, rate limiting and
any multi-region write path. Strong answers avoid comparing timestamps across machines for
correctness, name the right mechanism, and quantify skew.

1. Two users edit the same document field in different regions at nearly the same moment. How do you
   decide the winner, and what can go wrong with timestamps?
2. Design a distributed lock for a job that writes to object storage. How do you prevent a paused
   worker from corrupting output?
3. What does a vector clock tell you that a Lamport clock does not?
4. How does Spanner achieve external consistency, and what does it cost per write?
5. Your Snowflake ID generator's host clock jumps back 2 seconds. What happens and how do you handle it?

## Check yourself

??? question "If L(a) < L(b) for Lamport timestamps, did a happen before b?"
    Not necessarily. Lamport clocks guarantee only the forward direction: a → b implies L(a) < L(b).
    Concurrent events can have any relative timestamps. To detect concurrency you need vector clocks.

??? question "Compare vector clocks [2,1,0] and [1,2,0]. What should the store do?"
    Neither is ≤ the other (first entry favors the first, second entry favors the second), so the
    writes are concurrent. The store must keep both as siblings (or apply a deterministic merge such
    as a CRDT) rather than overwrite one.

??? question "Why does Spanner wait before acknowledging a commit, and roughly how long?"
    To guarantee that the commit timestamp s is in the past on every node before anyone can observe
    the commit, so any later transaction gets a larger timestamp. It waits until TT.now().earliest > s,
    about twice the clock uncertainty ε, a few milliseconds.

??? question "A client holds a 10-second lease and then has a 15-second GC pause. What prevents corruption?"
    Only a fencing token checked by the resource: the lock service issued a higher token to the next
    holder, and the storage rejects writes with lower tokens. Checking the lease's expiry on the
    client does not help, because the pause can happen between the check and the write.

??? question "Why measure timeouts with a monotonic clock?"
    Wall clocks can be stepped by NTP or affected by leap seconds, so elapsed time computed from them
    can be negative or wildly large, causing premature or never-firing timeouts. A monotonic clock
    only moves forward at a steady rate.

??? question "What does HLC give you that a pure Lamport clock does not?"
    Timestamps that stay within the clock-skew bound of physical time, so you can do snapshot reads
    "as of 10:00:00", expire data by time and compare with human time, while still preserving the
    causality property of Lamport clocks.

## Further reading

- [Time, Clocks, and the Ordering of Events in a Distributed System (Lamport, 1978)](https://lamport.azurewebsites.net/pubs/time-clocks.pdf)
- [How to do distributed locking (Kleppmann)](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)
- [Logical Physical Clocks and Consistent Snapshots in Globally Distributed Databases (Kulkarni et al., HLC)](https://cse.buffalo.edu/tech-reports/2014-04.pdf)
- [Spanner: Google's Globally-Distributed Database (OSDI 2012)](https://www.usenix.org/conference/osdi12/technical-sessions/presentation/corbett)
- [Living without atomic clocks (Cockroach Labs)](https://www.cockroachlabs.com/blog/living-without-atomic-clocks/)
- [Dotted Version Vectors: Logical Clocks for Optimistic Replication](https://arxiv.org/abs/1011.5808)
- [Google Public NTP leap smear](https://developers.google.com/time/smear)
