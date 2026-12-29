# Interactive Labs

!!! abstract "In one minute"
    Reading that "utilization above 80% hurts latency" is one thing; dragging a slider and watching p99
    go from 50 ms to 500 ms is another. These thirteen labs are small, deterministic browser simulations of
    the mechanisms that come up again and again in system design: placement, capacity, availability,
    queueing, routing, admission control, caching, replication, consensus, probabilistic membership,
    overload recovery, geospatial indexing and causal ordering.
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
2. Work through "Experiments to try" in order. Each one names the setting to change, what you should
   observe and the reason.
3. Finish with "What this teaches about real systems" and follow the links to the concept page and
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

## Suggested order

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

!!! tip "Principal's lens"
    Simulations are also a design tool, not just a teaching aid. Before committing to an algorithm
    change in production (a new balancer policy, a different eviction policy, a quorum change), a
    principal engineer often writes a 200-line simulation like these against a replayed trace of real
    traffic. It is cheap, it surfaces non-obvious failure modes, and it turns a debate about opinions
    into a debate about numbers.
