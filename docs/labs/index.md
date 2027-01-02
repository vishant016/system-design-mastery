# Interactive Labs

!!! abstract "In one minute"
    Reading that "utilization above 80% hurts latency" is one thing; dragging a slider and watching p99
    go from 50 ms to 500 ms is another. These twenty-three labs are small, deterministic browser simulations of
    the mechanisms that come up again and again in system design: placement, capacity, availability,
    queueing, routing, admission control, caching, replication, consensus, probabilistic membership,
    overload recovery, geospatial indexing, causal ordering, tail latency, hot keys, autoscaling,
    storage-engine compaction, failure detection, conflict-free merging, replication lag, atomic commit,
    message retries and vector search.
    Each one runs entirely in your browser, needs no setup, and comes with guided experiments that
    show you what to notice and why it matters in production.

## Why simulations

Most system design intuition is about **non-linear behavior**: latency that explodes near saturation,
availability that multiplies down across dependencies, a cluster that reshuffles everything when one
node joins, a vote that cannot complete after one partition. These effects are easy to state and easy
to underestimate. You build a feel for them by changing one parameter and watching the system respond.

The labs share a few principles:

- **Same inputs, different mechanism.** Where a lab compares algorithms, every algorithm sees the
  identical seeded workload, so differences are caused by the algorithm, not by luck.
- **Analytic answer next to simulation.** Where a closed-form result exists (M/M/c queues, Bloom filter
  false-positive rate, consistent-hashing remap fraction), the lab shows the formula's answer next to
  the simulated one so you can see when the math holds and when it does not.
- **Reseedable randomness.** Randomness comes from a seeded generator. Press *Reseed* to see how much
  of a result is noise; if a conclusion flips under a new seed, it was not a conclusion.
- **Failure on purpose.** Each lab includes experiments that break the system: overload, slow
  servers, network partitions, stale information. The point is to see the failure mode before you
  meet it in production.

## How to use them

1. Read the short explanation at the top of the lab page and write down what you **predict** will
   happen before you touch anything.
2. Work through the numbered experiments ("Experiments to try" or "Things to try") in order. Each one names the setting to change, what you should
   observe and the reason.
3. Finish with "What this teaches" (or "What to notice") and follow the links to the concept page and
   the case studies that depend on the mechanism.
4. In an interview, use the numbers you saw here as anchors: "at 90% utilization M/M/1 latency is 10×
   service time", "two choices instead of one collapses the queue tail", "10 dependencies at three
   nines is two nines".

## The labs

<div class="grid cards" markdown>

-   :material-chart-donut:{ .lg .middle } **Consistent Hashing**

    ---

    Hash ring with virtual nodes. See load balance improve as virtual nodes grow, and compare keys moved
    on a membership change with naive `hash mod N`.

    [:octicons-arrow-right-24: Open lab](consistent-hashing.md)

-   :material-calculator-variant:{ .lg .middle } **Estimation Calculator**

    ---

    Back-of-the-envelope QPS, storage, bandwidth, cache and fleet size, with every formula shown.
    Presets for a social feed, chat, video and a URL shortener.

    [:octicons-arrow-right-24: Open lab](estimation-calculator.md)

-   :material-shield-check:{ .lg .middle } **Availability Calculator**

    ---

    Compose series, parallel and k-of-n stages into nines and downtime. Includes a quick dependency
    fan-out calculator and an SLO error-budget and burn-rate calculator.

    [:octicons-arrow-right-24: Open lab](availability.md)

-   :material-timer-sand:{ .lg .middle } **Queueing & Latency**

    ---

    M/M/1 and M/M/c with Erlang C and Little's law, the latency hockey stick, and a seeded simulation
    that checks p50/p95/p99 against the analytic model.

    [:octicons-arrow-right-24: Open lab](queueing.md)

-   :material-scale-balance:{ .lg .middle } **Load Balancer Algorithms**

    ---

    Random, round robin, least connections and power of two choices on the same request stream, with
    slow servers and stale load information.

    [:octicons-arrow-right-24: Open lab](load-balancer.md)

-   :material-speedometer:{ .lg .middle } **Rate Limiter Algorithms**

    ---

    Compare rate-limiting algorithms such as token bucket and window-based counters on bursty traffic:
    what each one admits, rejects and lets through at window edges.

    [:octicons-arrow-right-24: Open lab](rate-limiter.md)

-   :material-cached:{ .lg .middle } **Cache Eviction**

    ---

    Run eviction policies such as LRU and LFU against skewed and scanning workloads and watch the hit
    rate change with cache size.

    [:octicons-arrow-right-24: Open lab](cache-eviction.md)

-   :material-vote:{ .lg .middle } **Quorum Explorer**

    ---

    Choose N, R and W for a replicated store and see when reads are guaranteed to observe the latest
    write, and what failures each setting tolerates.

    [:octicons-arrow-right-24: Open lab](quorum.md)

-   :material-crown:{ .lg .middle } **Raft Leader Election**

    ---

    Watch nodes time out, campaign, vote and elect a leader; crash the leader or partition the cluster
    and see why a majority is required.

    [:octicons-arrow-right-24: Open lab](raft.md)

-   :material-filter:{ .lg .middle } **Bloom Filter**

    ---

    Insert keys into a bit array with k hash functions and compare the measured false-positive rate
    with the formula as the filter fills up.

    [:octicons-arrow-right-24: Open lab](bloom-filter.md)

-   :material-weather-lightning:{ .lg .middle } **Retry Storms & Circuit Breakers**

    ---

    Trigger a short slowdown and watch immediate retries turn it into a metastable outage, while retry
    budgets and circuit breakers recover on the same seeded workload.

    [:octicons-arrow-right-24: Open lab](retry-storm.md)

-   :material-map-marker-radius:{ .lg .middle } **Geohash Explorer**

    ---

    Encode points at precision 1–9, see cells, neighbors and interleaved bits, and run radius queries that
    show coverage and false-positive area.

    [:octicons-arrow-right-24: Open lab](geohash.md)

-   :material-timeline-clock-outline:{ .lg .middle } **Logical Clocks**

    ---

    Build a space-time diagram with Lamport and vector clocks, test happens-before versus concurrency, and
    lose an update with last-writer-wins on skewed wall clocks.

    [:octicons-arrow-right-24: Open lab](logical-clocks.md)

-   :material-timer-alert-outline:{ .lg .middle } **Tail Latency & Hedging**

    ---

    Fan out to N leaves and watch rare slow leaves become the common case, then compare hedged requests,
    tied requests and partial results on the same draws.

    [:octicons-arrow-right-24: Open lab](tail-latency.md)

-   :material-fire:{ .lg .middle } **Sharding & Hot Keys**

    ---

    Place a Zipf workload on N nodes with `mod N`, consistent hashing, ranges and fixed partitions, then
    fix hot keys with caching, salting and range splits.

    [:octicons-arrow-right-24: Open lab](sharding.md)

-   :material-chart-areaspline:{ .lg .middle } **Autoscaling**

    ---

    Run a day of traffic against a target-tracking autoscaler: flapping, slow boots under a spike, the cost
    of headroom, and predictive scaling for the morning ramp.

    [:octicons-arrow-right-24: Open lab](autoscaling.md)

-   :material-layers-triple:{ .lg .middle } **LSM-Tree & Compaction**

    ---

    Push the same writes through leveled and size-tiered compaction and measure write, read and space
    amplification, with Bloom filters and tombstones.

    [:octicons-arrow-right-24: Open lab](lsm-tree.md)

-   :material-access-point-network:{ .lg .middle } **Gossip & Failure Detection**

    ---

    Spread a rumor with push, pull and push-pull gossip, then trade detection speed against false
    suspicions with fixed timeouts, phi accrual and SWIM.

    [:octicons-arrow-right-24: Open lab](gossip.md)

-   :material-set-merge:{ .lg .middle } **CRDT Playground**

    ---

    Three replicas, partitions and syncs: G-Counter, PN-Counter, LWW-Register, OR-Set and 2P-Set next to
    a naive counter that converges by losing updates.

    [:octicons-arrow-right-24: Open lab](crdt.md)

-   :material-database-sync:{ .lg .middle } **Replication Lag & Read-Your-Writes**

    ---

    A leader and lagging followers. Compare six read-routing policies (any follower, leader only, sticky, read-your-writes token, monotonic token, session token) on stale reads, session-guarantee violations and leader load, then fail the leader and lose acknowledged writes.

    [:octicons-arrow-right-24: Open lab](replication-lag.md)

-   :material-handshake:{ .lg .middle } **Two-Phase Commit vs Sagas**

    ---

    One order across three services. Inject a no vote, a crashed participant or a crashed coordinator and watch 2PC block with locks held; then run it as a saga with compensations.

    [:octicons-arrow-right-24: Open lab](two-phase-commit.md)

-   :material-email-alert-outline:{ .lg .middle } **Message Retries & Dead Letters**

    ---

    One log partition under poison messages, flaky calls and an outage. Compare retry in place, retry topics, a circuit breaker and key parking on lag, dead letters, dependency calls and per-key order.

    [:octicons-arrow-right-24: Open lab](message-retries.md)

-   :material-vector-polyline:{ .lg .middle } **Vector Search (HNSW)**

    ---

    Build an HNSW graph in the browser, watch a query descend the layers, and measure recall@k and distance computations against brute force, including why a selective post-filter returns too few results.

    [:octicons-arrow-right-24: Open lab](vector-search.md)

</div>

## What each lab teaches

| Lab | Core concept | Where it shows up |
|---|---|---|
| [Consistent Hashing](consistent-hashing.md) | Minimal data movement on membership change; virtual nodes for balance | [Partitioning](../building-blocks/partitioning.md), [Dynamo](../papers/dynamo.md), [Distributed Cache](../case-studies/distributed-cache.md) |
| [Estimation Calculator](estimation-calculator.md) | Turning requirements into QPS, bytes and machines | [Estimation](../foundations/estimation.md), every [case study](../case-studies/index.md) |
| [Availability Calculator](availability.md) | Series multiplies down, redundancy multiplies unavailability; error budgets | [Availability & SLOs](../foundations/availability-slos.md), [SRE Practices](../operations/sre.md) |
| [Queueing & Latency](queueing.md) | Latency vs utilization, Erlang C, Little's law, pooling | [Concurrency & Queueing](../foundations/concurrency-queueing.md), [Capacity & Cost](../operations/capacity-cost.md) |
| [Load Balancer Algorithms](load-balancer.md) | Load-aware routing, power of two choices, herding on stale data | [Load Balancing](../building-blocks/load-balancing.md), [Gateway & Mesh](../building-blocks/gateway-discovery.md) |
| [Rate Limiter Algorithms](rate-limiter.md) | Burst tolerance vs precision vs memory | [Rate Limiting](../building-blocks/rate-limiting.md), [Distributed Rate Limiter](../case-studies/rate-limiter.md) |
| [Cache Eviction](cache-eviction.md) | Hit rate depends on workload shape, not just cache size | [Caching](../building-blocks/caching.md), [Distributed Cache](../case-studies/distributed-cache.md) |
| [Quorum Explorer](quorum.md) | Overlapping read and write quorums; consistency vs availability vs latency | [Replication](../building-blocks/replication.md), [Consistency Models](../distributed/consistency-models.md) |
| [Raft Leader Election](raft.md) | Terms, randomized timeouts, majority votes, split votes | [Consensus](../distributed/consensus.md), [Chubby & ZooKeeper](../papers/chubby-zookeeper.md) |
| [Bloom Filter](bloom-filter.md) | Space-efficient membership with tunable false positives | [Probabilistic Data Structures](../building-blocks/probabilistic.md), [Bigtable](../papers/bigtable.md) |
| [Retry Storms & Circuit Breakers](retry-storm.md) | Retry amplification, metastable failure, retry budgets and breakers | [Resilience Patterns](../patterns/resilience.md), [Failure Modes & Detection](../distributed/failure-modes.md) |
| [Geohash Explorer](geohash.md) | Z-order cells, prefix search, neighbor lookup and false positives | [Geospatial Indexing](../building-blocks/geospatial.md), [Proximity Service](../case-studies/proximity-service.md) |
| [Logical Clocks](logical-clocks.md) | Happens-before, Lamport vs vector clocks, LWW data loss under clock skew | [Time, Clocks & Ordering](../distributed/time-clocks.md), [CRDTs](../distributed/crdts.md) |
| [Tail Latency & Hedging](tail-latency.md) | Fan-out turns a leaf's rare tail into the user's median; hedged and tied requests, partial results | [Concurrency & Queueing](../foundations/concurrency-queueing.md), [Search Engine](../case-studies/search-engine.md) |
| [Sharding & Hot Keys](sharding.md) | Partitioning balances keys, not traffic; caching read-hot keys, salting write-hot keys, what moves on resize | [Partitioning](../building-blocks/partitioning.md), [Distributed Cache](../case-studies/distributed-cache.md), [Comments & Voting](../case-studies/comments-voting.md) |
| [Autoscaling](autoscaling.md) | A control loop with lag: metric delay, warm-up, cooldown, target utilization, predictive scaling | [Capacity & Cost](../operations/capacity-cost.md), [Container Orchestrator](../case-studies/container-orchestrator.md) |
| [LSM-Tree & Compaction](lsm-tree.md) | Leveled vs size-tiered compaction; write, read and space amplification; tombstones | [NoSQL Databases](../building-blocks/databases-nosql.md), [Key-Value Store](../case-studies/key-value-store.md) |
| [Gossip & Failure Detection](gossip.md) | Push vs pull vs push-pull spread in O(log N) rounds; detection speed vs false suspicion; phi accrual, SWIM | [Failure Modes & Detection](../distributed/failure-modes.md), [Cassandra](../papers/cassandra.md) |
| [CRDT Playground](crdt.md) | Merges that are joins converge under any delivery order; convergence is not the same as keeping every update | [CRDTs](../distributed/crdts.md), [Collaborative Editor](../case-studies/collaborative-editor.md) |
| [Replication Lag & Read-Your-Writes](replication-lag.md) | Asynchronous replicas serve stale reads; session guarantees (read-your-writes, monotonic reads) come from routing, not from the database; async failover loses acknowledged writes | [Replication](../building-blocks/replication.md), [Consistency Models](../distributed/consistency-models.md) |
| [Two-Phase Commit vs Sagas](two-phase-commit.md) | 2PC is atomic but blocks when the coordinator fails after prepare; sagas never block but expose intermediate states and need compensations | [Distributed Transactions](../distributed/distributed-transactions.md), [Workflow Engine](../case-studies/workflow-engine.md) |
| [Message Retries & Dead Letters](message-retries.md) | Retrying in place blocks the partition; retry tiers keep it moving but reorder keys; a dependency outage should pause consumption, not fill the DLQ | [Queues, Pub/Sub & Logs](../building-blocks/messaging.md#retry-queues-and-delayed-delivery), [Resilience Patterns](../patterns/resilience.md) |
| [Vector Search (HNSW)](vector-search.md) | Greedy graph search trades recall for far fewer distance computations; efSearch tunes it; selective post-filters return too few results | [Search](../building-blocks/search.md), [Vector Database](../case-studies/vector-database.md), [RAG Platform](../case-studies/rag-platform.md) |

## Suggested order

If you follow the [12-week plan](../practice/index.md#the-12-week-plan) or the
[course track](../start/course-track.md), do each lab in the week or module that lists it. Use the order
below if you want to work through the labs on their own.

If you are new to the labs, start with the three that change how you size systems: the
[Estimation Calculator](estimation-calculator.md), then [Queueing & Latency](queueing.md) (why you
never run at 100%), then [Availability](availability.md) (why dependencies are expensive). Next, do
[Load Balancer Algorithms](load-balancer.md), which builds directly on the queueing results. The
data-placement labs ([Consistent Hashing](consistent-hashing.md), [Quorum](quorum.md)) and
[Raft](raft.md) pair well with the [Distributed Systems](../distributed/index.md) section, and the
[Rate Limiter](rate-limiter.md), [Cache Eviction](cache-eviction.md) and
[Bloom Filter](bloom-filter.md) labs pair with the matching [Building Blocks](../building-blocks/index.md).
Do [Retry Storms](retry-storm.md) right after Queueing & Latency (it is the same queue, pushed past
saturation by its own clients), [Logical Clocks](logical-clocks.md) before Quorum and Raft, and the
[Geohash Explorer](geohash.md) alongside the [Proximity Service](../case-studies/proximity-service.md)
case study.

A second group extends those tracks. Do [Tail Latency & Hedging](tail-latency.md) right after
Queueing & Latency (queues create the tail; fan-out multiplies it) and [Autoscaling](autoscaling.md)
after both, since it is the same queue with capacity arriving late. Pair
[Sharding & Hot Keys](sharding.md) with Consistent Hashing, and [LSM-Tree & Compaction](lsm-tree.md)
with the Bloom Filter lab, whose filters are what make LSM reads affordable. Do
[Gossip & Failure Detection](gossip.md) alongside Raft (both are timeout-based failure detectors), and
the [CRDT Playground](crdt.md) right after Logical Clocks, which shows the last-writer-wins loss that
CRDTs are designed to avoid.

The remaining labs follow the data. Do [Replication Lag & Read-Your-Writes](replication-lag.md) with
the Quorum Explorer (both are about which copy a read sees), then
[Two-Phase Commit vs Sagas](two-phase-commit.md) once Raft makes sense, since a replicated coordinator
is the standard fix for 2PC's blocking. Do [Message Retries & Dead Letters](message-retries.md) right
after Retry Storms: the same retry amplification, now inside a log consumer where order also matters.
Pair [Vector Search (HNSW)](vector-search.md) with the [Vector Database](../case-studies/vector-database.md)
case study.

!!! tip "Principal's lens"
    Simulations are also a design tool, not just a teaching aid. Before committing to an algorithm
    change in production (a new balancer policy, a different eviction policy, a quorum change), a
    principal engineer often writes a 200-line simulation like these against a replayed trace of real
    traffic. It is cheap, it surfaces non-obvious failure modes, and it turns a debate about opinions
    into a debate about numbers.
