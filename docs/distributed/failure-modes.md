# Failure Modes & Detection

!!! abstract "In one minute"
    Distributed systems rarely fail cleanly. Nodes crash and come back with stale state, networks drop
    some packets but not others, a disk gets slow instead of dead, and a component looks healthy to
    its monitor while users see errors (*gray failure*). Detection is always a guess based on
    timeouts, so you tune for the trade-off between fast detection and false alarms, often with
    adaptive detectors (phi-accrual) and gossip-based membership (SWIM). The most damaging outages
    are not single failures but *dynamics*: retry storms, cascading overload and metastable states
    that persist after the trigger is gone, plus correlated failures from shared dependencies and bad
    config pushes. Design every component assuming its dependencies will be slow, wrong or absent.

## Why it matters

Most large outages in public postmortems are not "a server died". They are a small trigger amplified
by the system's own behavior: retries multiplying load, failover moving load onto already busy nodes,
a health checker that kills healthy nodes, a config change pushed everywhere at once. Principal
engineers spend much of their design-review time on exactly these dynamics. In interviews, a
candidate who unprompted says "and the client uses capped exponential backoff with jitter and a retry
budget, because otherwise a brownout becomes an outage" is signaling real production experience.

## Core ideas

### Failure taxonomy

The classic models, from most benign to most hostile:

| Model | What the faulty component does | Real-world example | Handled by |
|---|---|---|---|
| Crash-stop (fail-stop) | Stops forever, never comes back | Hardware destroyed, instance terminated | Replication, failover |
| Crash-recovery | Stops, later restarts, possibly having lost in-memory state | Process OOM-killed and restarted; host reboot | Durable logs, fsync discipline, recovery protocols, epochs/terms |
| Omission | Fails to send or receive some messages | Full NIC queue, firewall rule, packet loss | Retries, acknowledgments, timeouts |
| Timing / performance | Responds, but too slowly or with unbounded delay | GC pause, noisy neighbor, slow disk, VM migration | Timeouts, hedging, load shedding, outlier ejection |
| Byzantine (arbitrary) | Sends wrong or contradictory data, maliciously or through corruption | Bit flips, firmware bugs, compromised node | Checksums, signatures, BFT protocols (3f + 1 nodes) |

Most datacenter systems assume **crash-recovery with omission and timing faults** and defend against
*accidental* Byzantine behavior with end-to-end checksums rather than full BFT protocols, which need
\( 3f + 1 \) replicas and much more messaging. Blockchains and some aerospace systems are the main
users of BFT.

### Partial failure and gray failure

In a single process, failures are mostly total. In a distributed system, **partial failure** is the
normal case: some nodes, links or requests fail while others work.

**Gray failure** (Huang et al., HotOS 2017) names a specific, dangerous kind: the component is failing
from the point of view of its users, but healthy from the point of view of the system's failure
detector. The paper calls this *differential observability*. Examples:

- A health check endpoint returns 200 while real requests time out because the thread pool for real
  work is exhausted.
- A NIC or switch port drops 2% of packets: heartbeats get through often enough, but large transfers
  stall on retransmits.
- A disk serves reads at 500 ms instead of 5 ms: the node is "up", but every request that touches it
  breaches its latency SLO.
- A node can reach the coordinator but not the storage tier.

The fix is to make the detector see what users see: health signals derived from real request
success rates and latency (from clients, load balancers or service meshes), peer reports, and
end-to-end probes, rather than liveness pings alone.

### Failure detection

Because networks are asynchronous, a detector cannot be both always accurate and always complete; it
can only suspect. The basic mechanism is a **heartbeat with a timeout**, and the core trade-off:

- **Short timeout:** fast detection, but GC pauses, transient packet loss and load spikes cause false
  positives. A false positive triggers failover, which moves load and may cause the next failure.
- **Long timeout:** fewer false alarms, but users wait longer during real failures.

A simple tuning rule: set the timeout above the observed tail of heartbeat inter-arrival times
(for example p99.9 plus a margin), and require several consecutive misses. If heartbeats are every
1 s and the p99.9 inter-arrival is 1.4 s, a 3 s timeout gives roughly 3 s detection with rare false
positives; then measure how often it fires on healthy nodes.

**Phi-accrual failure detector** (Hayashibara et al., 2004) replaces the binary decision with a
continuous suspicion level. It keeps a sliding window of heartbeat inter-arrival times, models their
distribution, and computes:

$$
\varphi(t) = -\log_{10}\big(P_{\text{later}}(t - t_{\text{last}})\big)
$$

where \( P_{\text{later}} \) is the probability that a heartbeat arrives *later* than the time already
elapsed. \( \varphi = 1 \) means about a 10% chance that suspecting the node is a mistake,
\( \varphi = 2 \) about 1%, \( \varphi = 8 \) about 10⁻⁸. Applications choose a threshold. Because the
distribution is learned, the detector adapts automatically to a network that is normally jittery.
Cassandra and Akka use phi-accrual detectors (Cassandra's `phi_convict_threshold` defaults to 8).

### Membership and gossip: SWIM

All-to-all heartbeating costs \( O(n^2) \) messages and does not scale beyond a few hundred nodes.
**SWIM** (Das, Gupta and Motivala, 2002) separates failure detection from dissemination:

1. Every protocol period, each member pings one random member.
2. If no ack arrives within a short timeout, it asks *k* other random members to ping the target on
   its behalf (`ping-req`). This **indirect probing** avoids false positives caused by a problem on the
   path between just two nodes.
3. If no one gets an ack, the target is marked **suspect** (not dead). A suspected node that is alive
   can refute the suspicion by gossiping a higher incarnation number. After a suspicion timeout it is
   declared dead.
4. Membership updates (joins, suspicions, deaths) are **piggybacked** on ping and ack messages, so they
   spread epidemically, reaching all members in \( O(\log n) \) protocol periods.

```mermaid
sequenceDiagram
    participant A as Member A
    participant B as Member B (target)
    participant C as Member C
    participant D as Member D
    A->>B: ping
    Note over A: no ack within timeout
    par indirect probes
        A->>C: ping-req(B)
        A->>D: ping-req(B)
    end
    C->>B: ping
    B-->>C: ack
    C-->>A: ack via C
    Note over A,D: B is alive, the direct path A to B was the problem. No false positive.
```

Per-member message load is constant regardless of cluster size. HashiCorp's **memberlist** (used by
Consul and Serf) implements SWIM plus *Lifeguard* extensions, which make a node that is itself slow
less likely to wrongly accuse others.

### Split brain and fencing

**Split brain** is two nodes both believing they are the leader (or primary) and both accepting
writes, so data diverges. It is caused by a detector declaring a live node dead: a network partition,
a long pause, or an asymmetric link.

Defenses, all of which you usually need together:

- **Quorum-based leadership:** only a node holding a majority's support can lead (see
  [Consensus](consensus.md)). A two-node cluster cannot do this safely; add a witness or tie-breaker.
- **Fencing tokens:** every leadership grant carries a monotonically increasing epoch, and storage
  rejects writes with older epochs (see [Time, Clocks & Ordering](time-clocks.md)).
- **STONITH** ("shoot the other node in the head"): before promoting a new primary, forcibly power off
  or isolate the old one via an out-of-band channel.
- **Step down on lost quorum:** a leader that cannot hear from a majority stops serving writes.

GitHub's October 2018 incident is a widely cited case: a 43-second loss of connectivity between a US
East Coast network hub and its primary datacenter led the topology manager to promote database
primaries in the West Coast datacenter. Writes had landed on both sides, and restoring consistency
took about a day of degraded service.

### Network partition realities

Real partitions are rarely a clean cut into two halves.

- **Partial partitions:** A can reach B and C, but B cannot reach C. Each node sees a different
  cluster.
- **Asymmetric (one-way) partitions:** packets flow A to B but not back. A leader can send heartbeats
  but never hear acks.
- **Flapping:** links that go up and down every few seconds cause repeated elections and failovers,
  each with its own cost.
- **Partitions inside one machine:** a process that can reach the network but whose dependency
  (DNS resolver, local sidecar, disk) is stuck looks partitioned to its peers.
- **Control-plane versus data-plane partitions:** the management network fails while the data path
  works, or the reverse; automated remediation then acts on wrong information.

### Metastable failures and retry storms

Bronson et al. (HotOS 2021) describe **metastable failures**: the system runs in a *stable* state;
load grows into a *vulnerable* state that is still healthy; then a *trigger* (a brief spike, a cache
flush, a short network blip) pushes it into a *metastable failure* state where a **sustaining
effect** keeps it broken even after the trigger is removed. Only a drastic action, such as shedding
most load, restores it.

```mermaid
stateDiagram-v2
    [*] --> Stable
    Stable --> Vulnerable: load rises past the safe level
    Vulnerable --> Stable: load drops
    Vulnerable --> Metastable: trigger such as spike, cache flush, blip
    Metastable --> Metastable: sustaining loop, retries and timeouts
    Metastable --> Stable: drastic load shedding or capacity
```

Common sustaining effects:

- **Retry amplification.** A request that times out is retried; the server is now doing the original
  (abandoned) work plus the retry. With 3 tries at each of 3 layers, one user request can become
  \( 3^3 = 27 \) backend requests at the worst moment.
- **Cache cold-start.** After a cache flush, the miss rate jumps, the database slows, requests time
  out before refilling the cache, so the miss rate stays high.
- **Work on dead requests.** Queues fill with requests whose clients already gave up; servers spend
  all capacity on work nobody will read (goodput drops to zero while throughput stays high).
- **GC death spiral.** High load causes more allocation, longer GC pauses, more timeouts, more retries.

AWS's [October 2025 us-east-1 event](https://aws.amazon.com/message/101925/) shows the whole pattern. A
race condition in DNS automation emptied the DynamoDB endpoint's record for under three hours. In that
time the EC2 subsystem that leases physical servers lost its leases, and when DynamoDB came back the
backlog was so large that lease work timed out before finishing and was queued again. AWS called it
"congestive collapse". New instance launches did not fully recover until about 11 hours after the
trigger was fixed, and the way out was the one described above: throttle incoming work and restart the
hosts to clear their queues.

The follow-up study *Metastable Failures in the Wild* (OSDI 2022) found such failures across many
public incident reports, often with long recovery times.

### Cascading failures

A cascade is failure spreading through load redistribution. Suppose \( N \) replicas each run at
utilization \( u \). When one fails, survivors run at

$$
u' = u \cdot \frac{N}{N - 1}
$$

With N = 4 at 80% utilization, losing one node gives 107%: the remaining three overload, start
timing out, fail health checks and are removed, and the load concentrates on fewer nodes until all
fail. The same happens across zones and regions: failing a region's traffic over to another doubles
its load unless headroom was reserved. Google's SRE book describes the pattern and its defenses
(load shedding, graceful degradation, limiting retries, capacity planning for N+2).

### Correlated failures

Redundancy assumes independent failures. Many real outages break that assumption:

- **Shared dependencies:** every replica depends on the same DNS, identity provider, config store or
  control plane. When it fails, all replicas fail together.
- **Bad configuration pushes:** a change rolled out globally in minutes. Facebook's October 2021
  outage began with a command during routine maintenance that withdrew its backbone connectivity,
  after which its DNS servers withdrew their own BGP routes; internal tools needed to fix it depended
  on the same network. In November 2025 a database permission change doubled the size of a
  Cloudflare bot-detection file; it was pushed to every machine within minutes, exceeded a hard limit
  in the proxy and [took down traffic worldwide](https://blog.cloudflare.com/18-november-2025-outage/).
  Generated data files need the same staged rollout and validation as code.
- **Same software, same bug:** every node runs the same build and hits the same edge case at the same
  time, as with the 2012 leap second.
- **Resource limits reached together:** AWS's November 2020 Kinesis event began when adding capacity
  to the front-end fleet pushed every server past an operating-system thread limit at once.
- **Common hardware batches** of disks or power supplies with the same defect, and shared physical
  failure domains (rack power, cooling, fiber routes).

Mitigations: staged rollouts (one cell, one zone, one region at a time with bake time), cell-based
architecture (see [Multi-Region & Cell-Based Architecture](../patterns/multi-region-cells.md)),
static stability (keep serving with last-known-good config when the control plane is down), and
diversity where it matters (different DNS providers, out-of-band access paths).

### Clock-related failures

Clock problems produce some of the strangest failures: leases honored after expiry, LWW dropping
writes, certificates "not yet valid", negative durations, TTL caches expiring everything at once,
and HLC databases rejecting a node. See [Time, Clocks & Ordering](time-clocks.md); monitor clock
offset like any other dependency.

## How it works under the hood: designing for failure

The defensive toolkit, each item aimed at a specific dynamic above. Details live in
[Resilience Patterns](../patterns/resilience.md).

- **Timeouts on every remote call, with deadline propagation.** A request entering with a 2 s
  deadline passes the *remaining* budget downstream, so no layer works on a request that has already
  failed upstream.
- **Retries that cannot storm:** retry only idempotent operations (or use idempotency keys), use
  capped exponential backoff with jitter, retry at one layer only, and enforce a **retry budget**
  (for example retries ≤ 10% of requests), so retries vanish exactly when the server is overloaded.
- **Circuit breakers** stop calling a failing dependency and fail fast or degrade.
- **Bounded queues and load shedding:** reject early (HTTP 429/503) when queues exceed what can be
  served within the deadline; prefer dropping new work over serving stale work. Some systems switch
  to LIFO under overload so the freshest requests, whose clients are still waiting, get served.
- **Bulkheads:** separate thread pools, connection pools and quotas per dependency and per tenant, so
  one slow dependency cannot exhaust everything.
- **Outlier ejection and hedged requests** against gray, slow nodes.
- **Idempotency everywhere,** so that retries, redeliveries and replays are safe (see
  [Distributed Transactions](distributed-transactions.md)).
- **Headroom:** plan capacity for losing a zone (N+1 at the zone level) and test it.
- **Game days and fault injection:** you do not know your failure behavior until you have caused it.

## Trade-offs

### Failure detection approaches

| Approach | Detection speed | False positive risk | Scale | Used by |
|---|---|---|---|---|
| Fixed-timeout heartbeats to a central monitor | Configurable | High under jitter | Monitor is bottleneck | Simple primary-replica setups |
| All-to-all heartbeats | Fast | Medium | \( O(n^2) \) messages, hundreds of nodes | Small clusters |
| Phi-accrual | Adaptive | Lower, tunable by threshold | Per pair | Cassandra, Akka |
| SWIM gossip with indirect probes | Constant expected time | Low (indirect probes, suspicion) | Thousands of nodes | Consul, Serf, memberlist |
| Request-based health (outlier detection) | Fast for gray failures | Depends on traffic volume | Per client | Envoy, service meshes, load balancers |
| Consensus-based leases | Bounded by lease length | Low, with fencing safe | Small groups | etcd/ZooKeeper leader election |

### Failure, symptom, mitigation

| Failure | Symptom you see | Mitigation |
|---|---|---|
| Node crash | Connection refused or timeouts to one host | Replication, health checks, fast failover |
| Crash-recovery with lost state | Node rejoins with stale data, serves old values | Durable log, epochs, catch-up before serving |
| Gray failure (slow disk, lossy NIC) | Elevated p99 on a subset of requests, healthy dashboards | Request-based health, outlier ejection, hedging |
| GC or VM pause | Brief spikes, spurious failovers, expired leases | Fencing tokens, tolerant timeouts, pause monitoring |
| Network partition | Errors from one zone, split cluster views | Quorums, step-down on lost quorum, fencing |
| Asymmetric partition | Leader flapping, repeated elections | Pre-vote, check-quorum, bidirectional health |
| Retry storm | Load spikes far above user traffic, mostly retries | Backoff with jitter, retry budgets, single-layer retries |
| Metastable failure | Outage persists after trigger is fixed | Load shedding, admission control, cache warming, stop retries |
| Cascading overload | Nodes fail one after another as load shifts | Headroom, load shedding, circuit breakers, bulkheads |
| Correlated failure via shared dependency | Everything fails at once despite redundancy | Static stability, cells, dependency isolation |
| Bad config push | Simultaneous failure right after a deploy | Staged rollout, automatic rollback, config validation |
| Clock skew or leap second | Lost writes, negative timeouts, cert errors | Monotonic clocks, smearing, offset monitoring, fencing |
| Split brain | Divergent data on two primaries | Quorum leadership, STONITH, fencing tokens |
| Silent data corruption | Wrong results, checksum mismatches | End-to-end checksums, scrubbing, replicas comparison |

## Numbers to remember

- Majority quorums: 2f + 1 nodes tolerate f crash failures; BFT needs 3f + 1.
- Retry amplification: r attempts per layer across L layers gives up to r^L load. 3 attempts × 3
  layers = 27×.
- Losing 1 of N nodes raises survivors' load by N/(N−1): +33% for N = 4, +11% for N = 10.
- Phi-accrual: φ = 8 corresponds to roughly a 10⁻⁸ chance the suspicion is wrong under the learned
  distribution.
- SWIM dissemination: O(log n) protocol periods to reach all members; constant per-member load.
- GC and VM pauses of seconds are realistic; detection timeouts below that cause false positives.

## Failure modes and gotchas

- **Health checks that check nothing.** A `/health` returning 200 from a separate thread proves only
  that the process exists. Conversely, deep health checks that fail when a shared dependency is down
  make the load balancer eject *every* node at once. Check local health for ejection; alert on
  dependency health.
- **Automation amplifying failure.** Auto-remediation that restarts "unhealthy" nodes can restart the
  whole fleet during a dependency outage. Rate-limit automated actions and require a quorum of
  evidence.
- **Failover to a cold standby.** The standby has a cold cache and less capacity; failing over during
  peak creates a second outage.
- **Timeouts longer than the caller's.** A downstream timeout of 10 s under an upstream timeout of
  2 s means work continues after the user has gone.
- **Retry at every layer.** Clients, gateway, service mesh and application code all retrying turns a
  brownout into an outage.
- **Recovery thundering herd.** When a dependency comes back, every client reconnects and refills
  caches simultaneously. Add jitter to reconnects and warm caches gradually.

## In the real world

- **Gray failure** is defined in Huang et al.'s HotOS 2017 paper
  [Gray Failure: The Achilles' Heel of Cloud-Scale Systems](https://dl.acm.org/doi/10.1145/3102980.3103005).
- **Metastable failures** are described in Bronson et al.'s
  [Metastable Failures in Distributed Systems (HotOS 2021)](https://sigops.org/s/conferences/hotos/2021/papers/hotos21-s11-bronson.pdf)
  and studied across real incidents in [Metastable Failures in the Wild (OSDI 2022)](https://www.usenix.org/conference/osdi22/presentation/huang-lexiang).
  Marc Brooker's [blog post](https://brooker.co.za/blog/2021/05/24/metastable.html) is an accessible
  summary.
- **AWS** documents an early large-scale re-mirroring storm in its
  [April 2011 EBS summary](https://aws.amazon.com/message/65648/) and a correlated resource-limit
  failure in the [November 2020 Kinesis summary](https://aws.amazon.com/message/11201/), and a DNS
  automation race followed by a metastable EC2 failure in the
  [October 2025 DynamoDB summary](https://aws.amazon.com/message/101925/).
- **Facebook** explained its [October 2021 outage](https://engineering.fb.com/2021/10/05/networking-traffic/outage-details/).
- **GitHub** published a detailed [October 2018 post-incident analysis](https://github.blog/news-insights/company-news/oct21-post-incident-analysis/)
  of a cross-datacenter failover after a 43-second partition.
- **Amazon Builders' Library** covers [timeouts, retries and backoff with jitter](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/)
  and [avoiding insurmountable queue backlogs](https://aws.amazon.com/builders-library/avoiding-insurmountable-queue-backlogs/).
  See also [our Amazon page](../real-world/amazon.md).

!!! tip "Principal's lens"
    Mid-level engineers design for the failure of a component; principals design for the *behavior
    of the system* while components fail. That means asking, for every mechanism that reacts to
    failure (retries, failover, autoscaling, health-check ejection, cache refill), whether it adds
    load or removes it at the worst moment, and capping it if it adds. It means counting shared
    dependencies as single points of failure no matter how many replicas sit behind them, and
    shipping every change, especially config, in stages small enough that a mistake hurts one cell.
    And it means treating detection as part of the design: if users can see a failure your monitors
    cannot, you have a gray failure waiting to happen. See [SRE Practices](../operations/sre.md) and
    [Observability](../operations/observability.md).

## Interview angle

Failure questions follow every design: "What happens when this node, zone or dependency fails?"
Strong answers name the failure model, describe detection and its timeout trade-off, explain how
load moves, and show how retries and failover are bounded.

1. A dependency's p99 goes from 50 ms to 2 s. Walk through what happens to your service and how you
   prevent a cascade.
2. How would you detect a node that responds to health checks but fails 5% of real requests?
3. Why do retries make outages worse, and how do you retry safely?
4. How do you prevent split brain in a primary-replica database with automatic failover?
5. Your system stays down after the triggering bug was rolled back. What is going on and what do you do?

## Check yourself

??? question "What makes a failure 'gray', and how do you detect one?"
    Differential observability: users or clients experience failure while the system's failure
    detector reports healthy. Detect it by deriving health from real traffic (error rates and
    latency observed by clients, load balancers, or peers) and using outlier detection, not only
    liveness probes.

??? question "Why does SWIM use indirect probes before suspecting a node?"
    A missing ack may be due to a problem on the specific path between the prober and the target,
    or a slow prober. Asking k other members to probe gives independent paths, which greatly reduces
    false positives without all-to-all heartbeats.

??? question "Four nodes each at 75% utilization; one fails. What happens and what should utilization be?"
    Survivors go to 75% × 4/3 = 100%, at which point latency explodes and further failures are
    likely. To survive one failure with a 70–80% ceiling, run N = 4 nodes at no more than about
    50–60% (u × 4/3 ≤ 0.75–0.8).

??? question "What distinguishes a metastable failure from an ordinary overload?"
    A sustaining feedback loop (retries, cold caches, work on abandoned requests) that keeps the
    system overloaded after the trigger is gone. Ordinary overload resolves when the trigger stops;
    metastable failure needs active intervention such as shedding most load.

??? question "Why is a two-node primary-replica pair with automatic failover dangerous?"
    During a partition, neither node can tell whether the other is dead. If the replica promotes
    itself while the primary is alive, both accept writes (split brain). Without a third voter
    (witness), quorum is impossible, so you need STONITH or fencing to make failover safe.

??? question "Give three examples of correlated failures that defeat replication."
    A shared dependency failing (DNS, auth, config service), a bad configuration or binary pushed to
    all replicas at once, and a common software bug triggered simultaneously by the same input or
    date (such as a leap second). Others: shared power or network failure domains and same-batch
    hardware defects.

## Further reading

- [Gray Failure: The Achilles' Heel of Cloud-Scale Systems (HotOS 2017)](https://dl.acm.org/doi/10.1145/3102980.3103005)
- [Metastable Failures in Distributed Systems (HotOS 2021)](https://sigops.org/s/conferences/hotos/2021/papers/hotos21-s11-bronson.pdf)
- [SWIM: Scalable Weakly-consistent Infection-style Process Group Membership Protocol](https://www.cs.cornell.edu/projects/Quicksilver/public_pdfs/SWIM.pdf)
- [Addressing Cascading Failures (Google SRE book)](https://sre.google/sre-book/addressing-cascading-failures/)
- [Timeouts, retries, and backoff with jitter (Amazon Builders' Library)](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/)
- [The Network is Reliable (Bailis and Kingsbury)](https://queue.acm.org/detail.cfm?id=2655736)
- [Akka failure detector documentation (phi-accrual)](https://doc.akka.io/libraries/akka-core/current/typed/failure-detector.html)
