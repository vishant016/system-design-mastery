# Capacity, Performance & Cost

!!! abstract "In one minute"
    Capacity planning answers "how much infrastructure do we need, where, and when?" The reliable
    method is boring: forecast peak demand, **measure** how much one instance can serve while still
    meeting the latency SLO, add headroom for spikes and for losing a whole zone, and check quotas
    and lead times. Autoscaling handles the daily curve but not sudden spikes, cold starts, or
    downstream limits. Cost is the same problem expressed in dollars: model compute, storage and
    **egress** separately, express the total per unit of business value (per 1K requests, per
    active user), and buy capacity with the right mix of commitments, on-demand and spot. The usual
    surprise is that the bill is dominated by something other than the servers you spent the
    design review arguing about.

## Why it matters

Under-provision and you get the worst kind of outage: one that happens at your busiest, most
valuable moment (launch day, Black Friday, the final match), and one that retries and failovers can
make worse. Over-provision and you burn money every hour of every day. Most organizations do both
at once: some services run at 8% CPU, while the one that matters falls over at peak.

Cost is now an architectural constraint at the same level as latency and availability. Two designs
with the same functionality can differ in cost by 10×, usually because of data movement, storage
class, or replication factor, not CPU. A principal engineer is expected to know the cost per
request of their system to within a factor of two, the same way they know its p99 latency.

## Core ideas

### Capacity planning process

```mermaid
flowchart LR
    A["Demand forecast<br/>organic, launches, seasonality"] --> B["Peak RPS per region"]
    C["Load test<br/>per-instance capacity at SLO"] --> D["Instances per region"]
    B --> D
    D --> E["Add headroom<br/>target utilization"]
    E --> F["Add redundancy<br/>N+1 or N+2 by zone and region"]
    F --> G["Check quotas, lead time,<br/>downstream limits"]
    G --> H["Provision and<br/>verify with a test"]
    H -->|"weekly or monthly"| A
```

**1. Forecast demand.** Separate three components, because they behave differently:

- **Organic growth**: fit a trend to the last 6–12 months of peak traffic (not average; peaks grow
  faster in some businesses). Use the weekly peak, since the daily curve repeats.
- **Inorganic events**: launches, marketing campaigns, new large customers, a new region. These come
  from product and sales, not from the trend line, so capacity planning must be a conversation
  with them.
- **Seasonality**: holidays, sporting events, tax deadlines, the start of the school year. Look at
  the same period last year and the growth since.

Forecast the **peak** for the planning horizon (often a quarter, plus the next big event) with a
margin for forecast error, commonly 10–25%.

**2. Measure per-instance capacity.** Run a load test against a single instance (or a small
production-like cell) with realistic traffic and increase the arrival rate until the latency SLO
breaks. Per-instance capacity is **the highest throughput at which p99 latency still meets the
SLO**, not the maximum throughput before errors. Latency climbs sharply near saturation (see
[Concurrency & Queueing Theory](../foundations/concurrency-queueing.md) and the
[Queueing & Latency lab](../labs/queueing.md)), so the knee of the curve is usually at 60–80% of the
raw maximum.

**3. Add headroom.** Plan to run at a **target utilization** below the measured capacity, typically
60–75%. Headroom absorbs minute-level spikes that autoscaling is too slow for, uneven load balancing
(some instances always run hotter), and forecast error.

**4. Add redundancy for failures.** This is where the zone math comes in.

#### N+1 and N+2 by zone

If peak demand needs capacity \( C \) and you spread it across \( Z \) zones, then to survive the
loss of \( k \) zones, the surviving zones must carry everything:

$$
\text{per-zone capacity} = \frac{C}{Z - k}, \qquad \text{total} = C \cdot \frac{Z}{Z - k}
$$

| Zones \( Z \) | Survive loss of | Over-provisioning factor | Notes |
|---|---|---|---|
| 2 | 1 zone | 2.0× | Expensive; any zone event runs you at 100% of plan |
| 3 | 1 zone | 1.5× | The common default |
| 4 | 1 zone | 1.33× | Cheaper per unit of resilience if the region has 4+ zones |
| 3 | 2 zones | 3.0× | Rarely worth it; use another region instead |
| 3 regions | 1 region | 1.5× | Same math one level up; see [Multi-Region](../patterns/multi-region-cells.md) |

"N+2" is often stated at the instance or zone level as "survive one planned outage (deployment,
maintenance) **and** one unplanned failure at the same time." With rolling deploys taking 10–20% of
a zone's instances out of service, a zone loss during a deploy is not exotic; plan for it on
critical tiers.

**Worked example.** Forecast peak: 60,000 RPS in a region. Load test: one instance meets the p99
SLO up to 800 RPS. Target utilization 70%, so plan at 560 RPS per instance.

- Base need: 60,000 / 560 ≈ 108 instances.
- Survive one of three zones: 108 × 1.5 = 162 instances, 54 per zone.
- Add 10% for in-flight deploys (N+2 thinking): about 178 instances.

The redundancy and headroom together mean the fleet runs at roughly 60,000 / (178 × 800) ≈ 42% of
measured capacity at peak. That looks wasteful on a utilization dashboard; it is the price of
surviving a zone loss at peak without an outage.

**5. Check the things that aren't instances.** Cloud quotas per region, IP address space, load
balancer limits, database connection limits (100 new instances × a pool of 20 connections = 2,000
connections to a primary configured for 1,000), license limits, and lead time for hardware in your
own data centers (often months). Capacity plans fail at these more often than at CPU.

### Load testing

| Type | Shape | Question it answers | Duration |
|---|---|---|---|
| Load test | Ramp to expected peak and hold | Do we meet the SLO at forecast peak? | 30–60 min |
| Stress test | Keep increasing past peak until it breaks | Where is the breaking point, and how does it fail? | Until failure |
| Soak (endurance) test | Normal-to-high load held for a long time | Leaks, GC degradation, log/disk growth, connection exhaustion | 8–72 h |
| Spike test | Jump from low to very high load in seconds | Can autoscaling, caches and pools absorb a sudden surge? | Minutes |
| Breakpoint / capacity test | Step arrival rate up in increments on one instance | Per-instance capacity at SLO | 30–60 min |

The goal of a stress test is not only the breaking point but **the failure shape**: does the system
degrade gracefully (shed load, return 429s, keep serving the admitted requests fast) or collapse
(latency explodes for everyone, timeouts trigger retries, throughput drops to near zero)? Graceful
degradation is a design property; see [Resilience Patterns](../patterns/resilience.md) and
[Rate Limiting](../building-blocks/rate-limiting.md).

**Pitfalls that make load tests lie:**

- **Coordinated omission.** Many load generators are *closed-loop*: each virtual user sends a
  request, waits for the response, then sends the next. If the server stalls for one second, the
  generator simply stops sending, so only a handful of requests record the stall. Real users
  arrive independently and keep arriving: at an intended 1,000 RPS, a 1-second stall affects
  about 1,000 requests, with waits of up to a second. The closed-loop tool reports a healthy p99
  while real users see a terrible one. Fix it with an **open-model, constant-arrival-rate**
  generator that measures latency from the *intended* send time (Gil Tene's
  [wrk2](https://github.com/giltene/wrk2) was built for this; k6 offers a
  [constant-arrival-rate executor](https://grafana.com/docs/k6/latest/using-k6/scenarios/executors/constant-arrival-rate/)).
- **Unrealistic data.** Hitting the same 100 user IDs produces a 100% cache hit rate and a
  wildly optimistic result. Replay sampled production traffic or generate keys from the real
  distribution (including the hot keys and the long tail). Use production-sized datasets; a
  database with 1 GB of data behaves nothing like one with 1 TB.
- **Unrealistic mix.** 100% reads when production is 85/15 read/write; no expensive search queries;
  no large payloads.
- **The load generator is the bottleneck.** If the client machines hit 100% CPU or run out of
  ephemeral ports, you are measuring them. Monitor the generators too.
- **Missing warm-up.** JIT compilation, connection pools and caches need minutes to reach steady
  state. Discard the warm-up period, but also test cold starts separately.
- **Dependencies differ.** Testing against mocked dependencies hides the real bottleneck, which is
  often a shared database or a third-party rate limit. Test the whole path at least once before big
  events, in production if you can do it safely (off-peak, with synthetic tenants).

### Autoscaling

Autoscaling adjusts capacity to the daily and weekly curve so you don't pay for peak 24 hours a
day. There are three modes, which work best together:

| Mode | How | Good at | Bad at |
|---|---|---|---|
| Reactive (target tracking) | Keep a metric near a target (for example CPU at 60%) | Organic, gradual changes | Sudden spikes: it reacts after the fact, then waits for boot |
| Predictive | Forecast from historical daily/weekly patterns and scale ahead | Regular cycles (morning ramp) | Novel events not in the history |
| Scheduled | Set capacity by calendar | Known events (launch at 09:00, sale at midnight) | Anything unplanned |

**What to scale on.**

- **CPU utilization**: fine for CPU-bound stateless services; misleading for I/O-bound ones.
- **Requests or concurrency per instance**: often the best signal for web services, because it
  tracks load directly. Calibrate the target from the load test (for example 560 RPS per instance).
- **Queue depth or consumer lag**: the right signal for workers. Scale on "messages per worker" or
  "estimated time to drain," not CPU.
- **Not latency.** Latency rises for many reasons that more instances won't fix: a slow database,
  a downstream outage, lock contention. Scaling on latency during a dependency outage adds
  instances that add more load to the struggling dependency.

**Stability controls.** Scale out quickly and scale in slowly. Use a stabilization window for
scale-in (Kubernetes' Horizontal Pod Autoscaler, for instance, uses a default scale-down
stabilization window of five minutes) so a brief dip does not remove capacity you'll need again in a
minute. Protect instances doing long-running work from scale-in (**scale-in protection**), and drain
connections gracefully before termination.

**Cold starts.** A new instance is not useful the moment it is scheduled. Image pull, process
start, JIT warm-up, cache filling and connection pool creation can take from seconds to several
minutes. A JVM service that needs 3 minutes to reach full throughput, behind an autoscaler that
needs 1 minute to notice, can't absorb a spike that peaks in 2 minutes. Mitigations: keep a warm
minimum, pre-warm caches, use smaller and faster-booting images, keep pre-initialized capacity
(for serverless, provisioned concurrency), and scale earlier using predictive or scheduled modes.

**The limits of autoscaling.**

- **Speed**: minutes, versus spikes that arrive in seconds. Headroom absorbs the gap.
- **Quotas and capacity**: the cloud region can run out of an instance type, especially in a
  regional event when everyone scales at once. Reserve capacity for critical tiers.
- **Downstream limits**: scaling the stateless tier 3× triples load on the database, which does not
  autoscale. The bottleneck moves rather than disappears.
- **Stateful tiers**: databases, caches and brokers rebalance data when they scale, which itself
  consumes capacity. Scale them ahead of need, not reactively.
- **Metastable failures**: once retries and timeouts create a self-sustaining overload, adding
  capacity often doesn't recover the system; you need to shed load or break the retry loop (see
  [Metastable Failures in the Wild, OSDI '22](https://www.usenix.org/conference/osdi22/presentation/huang-lexiang)).
- **Cost runaways**: a bug or an attack can scale you to the maximum. Always set a maximum, and
  alert on it.

### The performance engineering loop

```mermaid
flowchart LR
    A["Define the goal<br/>p99 under 200 ms at 5K RPS"] --> B["Measure<br/>load test plus production telemetry"]
    B --> C["Find the bottleneck<br/>USE method, traces"]
    C --> D["Profile it<br/>CPU, allocation, lock, I/O"]
    D --> E["Fix one thing"]
    E --> F["Re-measure<br/>same test, same data"]
    F -->|"goal not met"| C
    F -->|"goal met"| G["Add a regression<br/>test or SLI"]
```

Rules that keep the loop honest:

- **Measure before optimizing.** Intuition about where time goes is wrong most of the time;
  profiles and traces are not.
- **Fix the bottleneck, not the hot spot you happen to understand.** Speeding up a component that
  accounts for 5% of latency can improve the total by at most 5% (Amdahl's law).
- **Change one thing at a time** and re-run the identical test, or you won't know what helped.
- **Look at the tail.** Average latency hides the requests users complain about. In a fan-out
  service that calls 100 backends, even a 1-in-100 slow backend response makes most user
  requests slow; Dean and Barroso's [The Tail at Scale](https://research.google/pubs/the-tail-at-scale/)
  explains why and how hedged requests help.
- **Use Little's law for sizing pools.** In-flight requests = arrival rate × latency. At 9,000 RPS
  and 50 ms average latency, about 450 requests are in flight; if each holds a database connection
  for 10 ms of that, you need about 9,000 × 0.010 = 90 connections busy on average, so a pool of 20
  per instance across 10 instances (200) leaves headroom, while 5 per instance (50) would queue.
- **Common big wins** are rarely micro-optimizations: removing N+1 queries, adding the right index,
  batching, caching computed results, avoiding serialization round trips, reducing payload size,
  and moving work off the request path into asynchronous processing.

### Cost modeling

Break the bill into the components that scale with different drivers:

| Component | Driver | Typical gotcha |
|---|---|---|
| Compute | Peak RPS × CPU per request, plus redundancy | Over-provisioned "just in case" fleets; idle non-production environments |
| Block and database storage | Data size × replication factor × provisioned IOPS | Provisioned IOPS and replicas you no longer need |
| Object storage | Bytes stored × storage class, plus request charges | Data never deleted; millions of small objects paying per-request fees |
| Network egress | Bytes leaving the cloud (to users, other clouds, on-prem) | Often the largest line item for media-heavy products |
| Cross-zone and cross-region transfer | Bytes between zones/regions | Chatty microservices and replication across zones, billed per GB in both directions on some clouds |
| Managed services | Per request, per GB scanned, per message | Analytics queries scanning full tables; per-message fees at high volume |
| Observability | Log GB, metric series, trace spans | Can rival compute (see [Observability](observability.md#cost-control)) |

#### Unit economics

Total cost is not actionable on its own; it rises with success. Normalize it by a unit of value:

- **Cost per 1K requests** (or per 1M) for API services.
- **Cost per monthly or daily active user** for consumer products.
- **Cost per tenant** or per transaction for SaaS and payments; compare it with revenue per tenant
  to see whether growth improves or erodes margin.
- **Cost per GB stored or per hour streamed** for storage and media.

Track the unit cost over time. If it falls as you scale, you have economies of scale. If it rises,
something in the design is superlinear (fan-out growing with the social graph, cross-zone chatter
growing with service count, index size outgrowing memory).

#### Buying capacity: commitments, on-demand and spot

| Purchase model | Discount vs on-demand (typical advertised range) | Commitment | Use for |
|---|---|---|---|
| On-demand | 0% | None | Spiky or unpredictable load above the baseline; short-lived experiments |
| Reserved instances / savings plans / committed-use discounts | Roughly 30–70%, larger for 3-year terms | 1–3 years of spend or capacity | The steady baseline that runs 24/7 |
| Spot / preemptible | Up to roughly 60–90% | None, but can be reclaimed with short notice (about 2 minutes on AWS) | Stateless, interruptible, retryable work: batch, CI, image processing, some stateless serving with diversification |

A common strategy: cover the always-on baseline (the overnight trough, roughly) with commitments,
covering 60–80% of steady usage so you keep flexibility; serve the daily curve with on-demand; run
interruptible batch work on spot across several instance types and zones so a single reclamation
wave doesn't take everything. See AWS's [Savings Plans](https://aws.amazon.com/savingsplans/) and
[Spot](https://aws.amazon.com/ec2/spot/) pages for one provider's current terms.

#### Storage tiering

Object storage prices differ by an order of magnitude or more between classes. Illustrative list prices
for Amazon S3 in US East as of December 2026 (check the provider's
[pricing page](https://aws.amazon.com/s3/pricing/); they change):

| Class | Illustrative price per GB-month | Retrieval | Use for |
|---|---|---|---|
| Standard | ~$0.023 | Free, milliseconds | Hot data, recently uploaded media |
| Infrequent access | ~$0.0125 | Per-GB retrieval fee, minimum storage duration | Older media still occasionally viewed |
| Archive, instant retrieval | ~$0.004 | Higher retrieval fee | Compliance data read a few times a year |
| Deep archive | ~$0.001 | Hours to retrieve | Backups and legal holds |

Lifecycle rules move objects between classes automatically by age. Watch the traps: minimum storage
durations, per-object overhead that makes tiny objects expensive to tier, and retrieval fees that
can exceed the savings if "cold" data turns out to be read often.

#### Egress: the hidden cost

Data leaving a cloud provider to the internet is commonly priced in the range of a few cents to
around $0.09 per GB at list prices, with volume tiers and negotiated CDN contracts lowering it
substantially. Data moving **into** the cloud is usually free. Two consequences:

- **Media-heavy products are egress businesses.** For video, images and downloads, bytes served
  dominate the bill (see the worked example below and the
  [Video Streaming case study](../case-studies/video-streaming.md)). Compression formats, adaptive
  sizes and CDN cache hit ratio are cost levers worth more than any CPU optimization.
- **Architecture creates egress.** Cross-zone replication, cross-region backups, multi-cloud
  designs, analytics that pull data out to another provider, and chatty microservices spread across
  zones all incur transfer charges. Keep traffic zone-local where you can (zone-aware routing), and
  count replication bytes in the cost model.

#### FinOps practices

FinOps is the operating model that makes engineering teams accountable for cloud spend. The
[FinOps Foundation framework](https://www.finops.org/framework/) describes an iterative cycle of
**inform, optimize, operate**. In practice:

- **Allocate every dollar.** Tag or label resources by service, team and environment, and enforce
  tagging in infrastructure-as-code. Unallocated spend is nobody's problem.
- **Showback or chargeback.** Teams see (or pay) for what they use, and unit costs appear on the
  same dashboards as latency.
- **Budgets and anomaly alerts.** A 30% day-over-day jump in a service's spend should page someone
  the next morning, not appear on next month's invoice.
- **Rightsizing and cleanup.** Idle instances, unattached volumes, old snapshots, oversized
  databases, non-production environments running all weekend.
- **Commitment management.** Track coverage and utilization of commitments; unused commitments are
  pure waste.
- **Design reviews include cost.** Every design doc estimates the monthly cost at launch and at
  10× scale.

## How it works under the hood

### Why utilization targets sit at 60–75%

For a simple queue, mean waiting time grows like \( \rho / (1 - \rho) \) as utilization \( \rho \)
approaches 1. Going from 50% to 75% utilization triples the queueing factor (1 → 3); going from
75% to 90% triples it again (3 → 9). Tail latency is worse still. That is why "run hot to save
money" fails for latency-sensitive services, and why batch systems can run at 90%+ while
interactive services target 60–70%. The [Queueing & Latency lab](../labs/queueing.md) lets you see
the curve.

### Bin packing and the cost of fragmentation

Cluster schedulers place containers onto machines by their requested CPU and memory. If services
request far more than they use (a very common pattern, because engineers pad requests to avoid
throttling), the cluster looks full while the hardware is idle. Google's Borg (see the
[Borg paper page](../papers/borg.md)) reclaims the gap between reservation and usage for
lower-priority work. In your own clusters, measure **requested versus used** per service, rightsize
requests from observed percentiles, and run batch work in the slack.

## A worked example: costing a photo-sharing service

The point of this example is the method and the proportions, not the exact prices. All prices are
illustrative round numbers in the range of public US list prices as of December 2026; real
contracts differ.

**Assumptions**

- 10M daily active users (DAU), each making 30 API calls per day.
- Each DAU views 50 images per day at an average of 200 KB (resized, compressed).
- 10% of DAU upload one photo per day: 2 MB original plus 0.5 MB of derived sizes = 2.5 MB stored.
- Images served through a CDN with a 95% cache hit ratio.
- Three zones in one region; must survive the loss of one zone at peak.

**Traffic and data**

- API: 10M × 30 = 300M calls/day ≈ 300M / 10⁵ = **3,000 RPS average**, **9,000 RPS peak** (3×).
- Image bytes served: 10M × 50 × 200 KB = 100 TB/day ≈ **3,000 TB/month**.
- New storage: 1M uploads × 2.5 MB = 2.5 TB/day ≈ **75 TB/month**, accumulating.

**Compute.** Load testing shows one 4-vCPU instance meets the p99 SLO at 500 RPS; plan at 60%, so
300 RPS each. Peak needs 9,000 / 300 = 30 instances; zone redundancy makes it 30 × 1.5 = 45.
Keep a warm floor of 15 instances (the 3,000 RPS daily average needs 10, × 1.5 for zone
redundancy) so the overnight trough never scales below it. Because the autoscaler scales out early
and scales in slowly, assume the fleet averages about 25 instances over the day:
25 × 730 h ≈ 18,250 instance-hours per month.

| Item | Calculation | Monthly cost |
|---|---|---|
| Baseline 15 instances on 1-year commitment at ~$0.13/h | 15 × 730 × $0.13 | ~$1,420 |
| Daily-curve capacity on demand at ~$0.20/h | (18,250 − 10,950) × $0.20 | ~$1,460 |
| Thumbnail workers on spot at ~$0.07/h | ~2,100 instance-hours × $0.07 | ~$150 |
| Database: primary + 2 replicas at ~$1.00/h | 3 × 730 × $1.00 | ~$2,190 |
| Database storage, 1 TB per copy at ~$0.115/GB | 3 × 1,000 × $0.115 | ~$345 |
| Cache: 3 nodes at ~$0.35/h | 3 × 730 × $0.35 | ~$770 |

All on-demand, the API fleet would cost 18,250 × $0.20 ≈ $3,650 instead of ~$2,880, so the
commitment saves about 21% on that line.

**Object storage after 12 months** (900 TB stored):

| Option | Calculation | Monthly cost |
|---|---|---|
| Everything in Standard | 900,000 GB × $0.023 | ~$20,700 |
| Last 30 days Standard, older in infrequent access | 75,000 × $0.023 + 825,000 × $0.0125 | ~$12,040 |
| Request charges (PUTs for 4 objects per upload, CDN-miss GETs) | ~120M PUTs × $0.005/1K + ~750M GETs × $0.0004/1K | ~$900 |

Tiering saves about $8,700/month, and the gap widens every month because storage accumulates. Two
charges reduce it: moving 120M objects a month at about $0.01 per 1,000 costs about $1,200, and reading
from infrequent access costs about $0.01/GB. Storing fewer, larger objects cuts the first one.
Unlike compute, **storage cost compounds**: without a retention policy, next year's bill includes
everything ever uploaded.

**Network.**

| Item | Calculation | Monthly cost |
|---|---|---|
| CDN delivery at list-like ~$0.05/GB | 3,000,000 GB × $0.05 | ~$150,000 |
| CDN delivery at negotiated ~$0.02/GB | 3,000,000 GB × $0.02 | ~$60,000 |
| Cross-zone transfer (replication, calls) ~50 TB at $0.02/GB round trip | 50,000 × $0.02 | ~$1,000 |

**Other.** Observability and tooling: assume ~$3,000.

**Total (month 12, tiered storage, negotiated CDN):**

| Category | Monthly | Share |
|---|---|---|
| CDN egress | ~$60,000 | ~72% |
| Object storage and requests | ~$12,940 | ~16% |
| Compute, database, cache | ~$6,330 | ~8% |
| Observability, cross-zone transfer | ~$4,000 | ~5% |
| **Total** | **~$83,300** | |

**Unit economics.**

- Per 1K API calls: 9B calls/month → $83,300 / 9,000,000 ≈ **$0.009 per 1K calls**.
- Per DAU: $83,300 / 10M ≈ **$0.008 per DAU per month**, about 10 cents per user per year.

**What the model tells you.**

1. **Compute is under 10% of the bill.** Halving CPU per request (a hard, multi-quarter
   optimization) saves about $1,500/month. Serving images in a format about 30% smaller saves about
   $18,000/month. Spend engineering effort accordingly.
2. **The CDN contract is the single biggest lever.** Moving from list-like to negotiated pricing
   changes the bill by about $90,000/month. That is a procurement decision informed by an
   architecture model.
3. **Storage needs a lifecycle policy on day one**, because the cost of not having one grows
   forever.
4. **Redundancy has a visible price**: zone survival adds 50% to compute, which here is only about
   $1,000/month. Cheap insurance. In a compute-heavy service it would be a real trade-off to discuss.

## Trade-offs

| Decision | Option A | Option B | Choose A when | Choose B when |
|---|---|---|---|---|
| Headroom | Generous (run at 40–50%) | Tight (run at 70–80%) | Latency-critical, spiky, slow to scale | Batch, latency-tolerant, fast to scale |
| Scaling mode | Reactive autoscaling | Static provisioning for peak | Smooth daily curves, fast boot | Very spiky traffic, slow boot, stateful tiers |
| Purchase model | Commitments | On-demand/spot | Stable baseline for 1–3 years | Uncertain growth, interruptible work |
| Zone redundancy | 3 zones, N+1 | 2 zones | Production, user-facing | Dev/test, tolerant internal batch |
| Storage class | Standard | Tiered/archive | Frequently read data | Old, rarely read data with predictable access |
| Build vs buy | Own data centers/hardware | Public cloud | Very large, stable, well-understood workloads | Growth uncertainty, need for elasticity and managed services |

## Numbers to remember

- Target utilization for latency-sensitive services: about 60–75% of measured capacity.
- Zone redundancy factor: Z / (Z − 1); 1.5× for three zones.
- Peak ≈ 2–3× average; forecast error margin 10–25%.
- 1M requests/day ≈ 12 RPS average.
- Commitments: roughly 30–70% discount; spot: up to roughly 60–90%, with about 2 minutes' notice on
  AWS.
- Object storage: Standard ~$0.02/GB-month; deep archive ~$0.001/GB-month (illustrative).
- Internet egress: from a few cents up to ~$0.09/GB list, much lower at negotiated volume.
- Queueing factor ρ/(1−ρ): 1 at 50%, 3 at 75%, 9 at 90%.

## Failure modes and gotchas

- **Capacity measured at maximum throughput instead of at SLO.** The fleet "has capacity" while
  p99 latency is already broken.
- **Forgetting the zone-loss case.** The fleet handles peak with all zones healthy and collapses
  when one zone fails at peak, cascading into the survivors.
- **Autoscaling into a downstream wall.** The stateless tier scales out and exhausts database
  connections, turning a slowdown into an outage. Size pools from the database's limit downward.
- **Scaling on the wrong metric**: latency or error rate during a dependency outage, which adds
  load to the thing that is already failing.
- **Retry storms masquerading as demand.** A 3× spike in RPS during an incident is often retries.
  Capacity will not fix it; retry budgets and load shedding will (see
  [Resilience Patterns](../patterns/resilience.md)).
- **Thundering herds** after recovery or cache flush: every client reconnects at once. Use jitter
  and staged admission.
- **Cost blind spots**: cross-zone traffic, NAT gateway processing fees, per-request API charges,
  log ingestion, idle non-production environments, and orphaned resources nobody owns.
- **Removing capacity is also a change.** The 2017 S3 outage began with a capacity-removal command
  that took out more servers than intended ([AWS summary](https://aws.amazon.com/message/41926/)).
  Rate-limit and floor capacity removals.

## In the real world

- **Amazon** documents load shedding as the way to keep goodput at the maximum when demand exceeds
  capacity: [Using load shedding to avoid overload](https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/).
- **Google** describes graceful overload handling, client-side throttling and criticality in the
  SRE book chapter [Handling Overload](https://sre.google/sre-book/handling-overload/), and
  explains tail-latency amplification in [The Tail at Scale](https://research.google/pubs/the-tail-at-scale/).
- **Dropbox** moved most of its storage from a public cloud to its own exabyte-scale system, Magic
  Pocket, in the mid-2010s, a case where owning infrastructure for a very large, stable workload paid off:
  [Scaling to exabytes and beyond](https://dropbox.tech/infrastructure/magic-pocket-infrastructure).
- **AWS predictive scaling** forecasts load from history and scales ahead of the curve:
  [EC2 Auto Scaling predictive scaling](https://docs.aws.amazon.com/autoscaling/ec2/userguide/ec2-auto-scaling-predictive-scaling.html).
- Metastable overload, where a system stays down after the trigger is removed, is analyzed in
  [Metastable Failures in the Wild (OSDI '22)](https://www.usenix.org/conference/osdi22/presentation/huang-lexiang).

!!! tip "Principal's lens"
    A mid-level engineer sizes a fleet. A principal engineer owns the **model**: the spreadsheet
    (or code) that turns a business forecast into instances, dollars and risk, kept current and
    reviewed with finance and product every quarter. They know which resources have long lead
    times (hardware, quotas, contracts) and start those conversations months ahead. They look for
    the cost drivers that scale superlinearly and design those out early, because a 2× cost
    problem at 1M users becomes a company-level problem at 100M. And they make cost visible per
    team and per unit of value, because engineers optimize what they can see. The best cost
    decisions are architectural (data placement, storage class, egress paths, compression), made in
    the design doc, not found by a FinOps team a year later.

## Interview angle

Capacity and cost questions appear as the estimation step of every design interview ("how many
servers?") and as follow-ups ("how much will this cost?", "how do you handle 10× on launch day?").
Strong answers:

- Derive instance counts from a measured per-instance capacity at SLO, then add headroom and zone
  redundancy explicitly, with numbers.
- Distinguish average from peak and organic from event-driven demand.
- Identify the dominant cost (often egress or storage, not compute) and propose levers.
- Explain the limits of autoscaling and what you'd pre-provision.

Use the [Estimation Calculator lab](../labs/estimation-calculator.md) and the
[estimation](../foundations/estimation.md) page to practice the arithmetic.

Sample questions:

1. You're launching in a new region with an expected peak of 20K RPS. How many instances, and why?
2. Traffic triples for a 2-hour live event announced a week in advance. What do you do?
3. Your cloud bill grew 40% while traffic grew 10%. How do you investigate?
4. Why might a load test show p99 of 80 ms when production p99 at the same RPS is 600 ms?
5. Estimate the monthly cost of a video service with 1M daily viewers watching 30 minutes each.

## Check yourself

??? question "Peak is 24K RPS, one instance meets the SLO at 400 RPS, target utilization is 75%, and you run in 4 zones needing to survive one zone loss. How many instances?"
    Plan at 400 × 0.75 = 300 RPS per instance. Base need: 24,000 / 300 = 80. Zone redundancy
    factor for 4 zones losing 1: 4/3, so 80 × 4/3 ≈ 107 instances, about 27 per zone (108 total).

??? question "What is coordinated omission, and how do you avoid it?"
    A closed-loop load generator waits for each response before sending the next request, so when
    the server stalls, it stops sending and records only a few slow requests, hiding the latency
    that independently arriving users would have experienced. Use an open-model,
    constant-arrival-rate generator that measures latency from the intended send time (wrk2,
    k6's constant-arrival-rate executor) and check that the generator itself isn't saturated.

??? question "Why is scaling on latency usually a bad idea?"
    Latency rises for reasons that more instances don't fix, such as a slow database, lock
    contention or a downstream outage. Scaling out in those cases adds load to the struggling
    dependency and can make the incident worse. Scale on load signals (RPS or concurrency per
    instance, CPU for CPU-bound services, queue depth for workers) instead.

??? question "In the worked example, why does compressing images matter more than optimizing the API servers?"
    Egress is about 72% of the bill and compute about 8%. A 30% reduction in image bytes cuts
    about $18,000/month; halving API CPU cuts about $1,500/month. Cost optimization should target
    the dominant line item, which you only know if you model the components separately.

??? question "Which workloads belong on spot capacity, and which don't?"
    Spot suits work that is interruptible, retryable and stateless: batch processing, CI builds,
    media transcoding, some horizontally scaled stateless serving spread across many instance types
    and zones. It does not suit stateful primaries, singleton coordinators, or anything that can't
    tolerate losing instances with about two minutes' notice, unless the design explicitly handles
    that.

??? question "Why is a 30% day-over-day spend increase worth alerting on, even if the budget for the month is fine?"
    Spend anomalies usually indicate a bug (a retry loop, a runaway autoscaler, a log level left at
    DEBUG), a misconfiguration (cross-region traffic, a missing lifecycle rule), or an attack. Caught
    the next day, they cost one day; caught on the monthly invoice, they cost thirty. Cost anomalies
    are an operational signal, not just a finance one.

## Further reading

- [Google SRE book: Handling Overload](https://sre.google/sre-book/handling-overload/)
- [AWS Builders' Library: Using load shedding to avoid overload](https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/)
- [Dean and Barroso: The Tail at Scale](https://research.google/pubs/the-tail-at-scale/)
- [wrk2 and coordinated omission](https://github.com/giltene/wrk2)
- [Grafana k6: Load test types](https://grafana.com/docs/k6/latest/testing-guides/test-types/)
- [FinOps Foundation framework](https://www.finops.org/framework/)
- [AWS Well-Architected: Cost Optimization Pillar](https://docs.aws.amazon.com/wellarchitected/latest/cost-optimization-pillar/welcome.html)
- [Brendan Gregg: Performance Analysis Methodology](https://www.brendangregg.com/methodology.html)
