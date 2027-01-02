# Distributed Systems Theory

!!! abstract "In one minute"
    Everything else on this site rests on a few hard facts: messages can be lost or delayed without
    bound, machines fail independently and partially, and there is no shared clock. This section turns
    those facts into the vocabulary that separates senior from principal answers: what "consistent"
    actually promises, why consensus needs a majority, how to order events without trusting clocks,
    how to commit across services without a global lock, and how systems fail in ways that are not
    "up" or "down". Read it once for the ideas, then come back every time a case study says
    "strongly consistent" or "exactly once" and ask what it really costs.

## Why this section matters

In a design review, most mistakes that cause real outages are not about picking the wrong database.
They are about an unstated assumption: that a timeout means the other side failed, that two clocks
agree, that a retry is harmless, that a lock is still held, that "the cache is eventually consistent"
means "the cache is consistent soon". At senior levels, interviewers probe exactly these assumptions.
A candidate who can say "this read can be stale by up to the replication lag, which is fine for a
feed but not for a balance check, so balance reads go to the leader" is demonstrating the skill this
section teaches.

## The eight fallacies of distributed computing

Peter Deutsch and colleagues at Sun Microsystems listed the assumptions that newcomers make and that
eventually break every naive distributed program. Each one maps to a concrete design habit.

| Fallacy | What actually happens | Design habit it forces |
|---|---|---|
| The network is reliable | Packets drop, links flap, switches reboot, a NIC silently corrupts frames | Retries with idempotency keys; timeouts on every call |
| Latency is zero | Same-datacenter RTT ~0.5 ms, cross-continent ~70–150 ms, and the tail is far worse | Batch, cache, colocate; never put a cross-region call in a hot loop |
| Bandwidth is infinite | A 10 Gbit/s link moves ~1.2 GB/s; a 1 TB re-replication takes ~15 minutes at full line rate | Compress, move compute to data, throttle rebuilds |
| The network is secure | Anything on the path can read or forge traffic | mTLS everywhere, zero-trust, signed messages |
| Topology does not change | Autoscaling, failovers and deploys change addresses every minute | Service discovery, no hard-coded IPs, tolerate churn |
| There is one administrator | Different teams, clouds and vendors change things independently | Versioned contracts, backward compatibility, change management |
| Transport cost is zero | Serialization burns CPU; cross-AZ and egress traffic is billed per GB | Efficient encodings, locality-aware routing, cost in the design doc |
| The network is homogeneous | Mixed hardware, kernels, MTUs, proxies and protocol versions | Defensive parsing, conservative defaults, canaries |

## Why distributed systems are hard

Three properties make distributed programming different in kind, not just in degree, from writing a
program on one machine.

**Partial failure.** On one machine, a crash usually takes everything with it, so state is either
there or not. In a cluster, one node can be dead while the rest run, or worse, one node can be *slow*
or can see some peers but not others. Your code has to make progress while not knowing which parts
of the system are alive. See [Failure Modes & Detection](failure-modes.md).

**Unbounded delay.** Real networks are *asynchronous*: there is no upper bound on how long a message
takes. When a request times out you cannot tell whether the request was lost, the server crashed
before processing it, the server processed it and the reply was lost, or the reply is simply still
on its way. This single ambiguity is why idempotency, fencing tokens and consensus exist. It is also
the root of the FLP impossibility result covered in [Consensus](consensus.md).

**No global clock.** Each machine has its own quartz oscillator drifting at tens of parts per million,
corrected by NTP to within a few milliseconds on a good day. You cannot use wall-clock timestamps to
decide which of two writes on different machines came first. Ordering must come from logical clocks,
from a single sequencer, or from clocks with explicit error bounds, as in Spanner. See
[Time, Clocks & Ordering](time-clocks.md).

```mermaid
flowchart LR
    A["Partial failure"] --> D["You cannot know<br/>the global state"]
    B["Unbounded message delay"] --> D
    C["No global clock"] --> D
    D --> E["Timeouts are guesses"]
    D --> F["Ordering must be built"]
    D --> G["Agreement needs quorums"]
    E --> H["Idempotency and fencing"]
    F --> I["Logical clocks, sequencers, TrueTime"]
    G --> J["Consensus, replication, transactions"]
```

Every technique in this section is an answer to one of the boxes on the right.

## Suggested reading order

1. **[CAP & PACELC](cap-pacelc.md)** first, because it frames the whole space: under a network
   partition you choose between consistency and availability, and the rest of the time you trade
   consistency against latency.
2. **[Consistency Models](consistency-models.md)** next, so "consistent" stops being one word and becomes
   a precise menu: linearizable, sequential, causal, session guarantees, serializable, snapshot isolation.
3. **[Time, Clocks & Ordering](time-clocks.md)** explains how systems implement those models without a
   shared clock.
4. **[Consensus](consensus.md)** is the engine behind every strongly consistent system: Paxos, Raft,
   leases, and when not to use them.
5. **[Distributed Transactions](distributed-transactions.md)** applies consensus and ordering to
   multi-shard and multi-service writes: 2PC, Percolator, Spanner, sagas, outbox, idempotency.
6. **[Failure Modes & Detection](failure-modes.md)** covers how real systems break: gray failure,
   metastability, retry storms, split brain.
7. **[CRDTs & Conflict Resolution](crdts.md)** is the other path: give up coordination and design data
   types that merge automatically.

If you are short on time before an interview, read pages 1, 2, 4 and 5, then do the
[Raft lab](../labs/raft.md) and the [Quorum Explorer](../labs/quorum.md).

## Pages in this section

<div class="grid cards" markdown>

-   :material-scale-balance:{ .lg .middle } **CAP & PACELC**

    ---

    CAP stated precisely, what it does not say, PACELC, harvest and yield, and how to classify real
    databases honestly.

    [:octicons-arrow-right-24: Read](cap-pacelc.md)

-   :material-stairs:{ .lg .middle } **Consistency Models**

    ---

    Linearizability, sequential, causal, session guarantees, serializability vs strict
    serializability, snapshot isolation and write skew.

    [:octicons-arrow-right-24: Read](consistency-models.md)

-   :material-clock-outline:{ .lg .middle } **Time, Clocks & Ordering**

    ---

    NTP and drift, leap seconds, Lamport and vector clocks, hybrid logical clocks, TrueTime, fencing
    tokens.

    [:octicons-arrow-right-24: Read](time-clocks.md)

-   :material-vote:{ .lg .middle } **Consensus (Paxos, Raft)**

    ---

    FLP, majority quorums, Paxos, Multi-Paxos, Raft in depth, read paths, ZAB, and when not to use
    consensus.

    [:octicons-arrow-right-24: Read](consensus.md)

-   :material-swap-horizontal:{ .lg .middle } **Distributed Transactions**

    ---

    2PC and its blocking problem, Percolator, Spanner, sagas, TCC, outbox, idempotency keys and the
    truth about exactly-once.

    [:octicons-arrow-right-24: Read](distributed-transactions.md)

-   :material-alert-octagon:{ .lg .middle } **Failure Modes & Detection**

    ---

    Failure taxonomy, gray failure, phi-accrual and SWIM, split brain, metastable failures, cascading
    and correlated failures.

    [:octicons-arrow-right-24: Read](failure-modes.md)

-   :material-merge:{ .lg .middle } **CRDTs & Conflict Resolution**

    ---

    LWW, siblings, OT and CRDTs: counters, sets, registers, sequences, and the invariants they cannot
    protect.

    [:octicons-arrow-right-24: Read](crdts.md)

</div>

!!! tip "Principal's lens"
    Theory pays off when you use it to *name the guarantee each part of the system actually needs*.
    Most products need strong consistency in a few narrow places (money, inventory, uniqueness,
    permissions) and can be relaxed everywhere else. The principal move is to draw that boundary
    explicitly, put coordination only inside it, and make everything outside it idempotent and
    tolerant of reordering. That keeps both latency and the blast radius of coordination failures small.

## Further reading

- [Fallacies of distributed computing (overview and history)](https://en.wikipedia.org/wiki/Fallacies_of_distributed_computing)
- [Designing Data-Intensive Applications, Martin Kleppmann](https://dataintensive.net/) — in the second edition (2026), chapters 6 and 8–10 cover this section in book form (5, 7, 8 and 9 in the first edition)
- [Jepsen analyses](https://jepsen.io/analyses) — real databases tested against their consistency claims
- [The Network is Reliable, Bailis and Kingsbury, ACM Queue](https://queue.acm.org/detail.cfm?id=2655736) — field evidence that network partitions happen
