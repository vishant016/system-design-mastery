# Availability, SLIs, SLOs & SLAs

!!! abstract "In one minute"
    Availability is the fraction of time (or of requests) a service does what users need. You
    measure it with **SLIs** (indicators such as "fraction of requests served successfully in under
    300 ms"), set internal targets with **SLOs** (99.9% over 28 days), and make external promises with
    **SLAs** (contracts with penalties, set looser than the SLO). The gap between 100% and the SLO is
    the **error budget**, which you spend on releases and risk. The math is simple but unforgiving:
    dependencies in series multiply their unavailability, each extra nine costs roughly 10x more
    effort, and the fastest way to raise availability is usually to cut time-to-recover, not to
    prevent every failure.

## Why it matters

"Highly available" means nothing until it is a number, and the number drives the architecture:

- **99.9%** allows ~43 minutes of downtime a month. A single region with a manual failover runbook
  can meet it.
- **99.99%** allows ~4.3 minutes a month. No human can be paged, log in, diagnose and fix within
  that; you need automated failover, multi-zone redundancy and careful deploys.
- **99.999%** allows ~26 seconds a month. You need multi-region active-active, cell isolation, and
  a culture where every change is staged. Very few services truly need it.

Choosing the target is a product and business decision with a cost curve, not an engineering vanity
metric. Setting it explicitly also gives teams permission to move fast: if you are within budget,
ship.

## Core ideas

### The nines table

| Availability | Downtime per year | Per 30-day month | Per day |
|---|---|---|---|
| 99% ("two nines") | 3.65 days (87.6 h) | 7.2 h | 14.4 min |
| 99.5% | 1.83 days (43.8 h) | 3.6 h | 7.2 min |
| 99.9% ("three nines") | 8.76 h | 43.2 min | 1.44 min |
| 99.95% | 4.38 h | 21.6 min | 43.2 s |
| 99.99% ("four nines") | 52.6 min | 4.32 min | 8.64 s |
| 99.999% ("five nines") | 5.26 min | 25.9 s | 0.86 s |
| 99.9999% ("six nines") | 31.5 s | 2.6 s | 86 ms |

How to compute any row: downtime = (1 − A) × period. For 99.95% per month:
\( 0.0005 \times 30 \times 24 \times 60 = 21.6 \) minutes.

A shortcut: **each nine divides allowed downtime by 10**, and in practice multiplies the cost of
achieving it by something like 10x as well — redundancy, automation, testing and on-call rigor.

### Time-based vs request-based availability

$$
A_{\text{time}} = \frac{\text{uptime}}{\text{uptime} + \text{downtime}}
\qquad
A_{\text{request}} = \frac{\text{good requests}}{\text{valid requests}}
$$

Time-based availability is intuitive but crude: is a service that fails 5% of requests for an hour
"down"? Request-based availability (the approach recommended in the
[Google SRE book](https://sre.google/sre-book/embracing-risk/)) counts what users experience and
handles partial outages naturally. Its weakness: a quiet hour at 3 a.m. and a peak hour weigh very
differently, and low-traffic services have noisy ratios.

### Serial dependencies multiply

If a request needs components A, B and C to all work, and their failures are independent:

$$
A_{\text{serial}} = A_1 \times A_2 \times \cdots \times A_n
$$

Example: a load balancer at 99.99%, an app tier at 99.95%, and a database at 99.95%:
\( 0.9999 \times 0.9995 \times 0.9995 \approx 0.9989 \) — **99.89%**, worse than any single part.

**The ten-dependency problem.** A service with 10 critical dependencies, each at 99.9%:

$$
0.999^{10} \approx 0.990 \quad\Rightarrow\quad 99.0\%
$$

Ten "three nines" dependencies give you **two nines** — ~7.2 hours of downtime a month instead of 43
minutes. For small unavailabilities, a handy approximation is to **add the unavailabilities**:
\( 10 \times 0.1\% = 1\% \).

This is the core of the "rule of the extra 9" from
[The Calculus of Service Availability](https://queue.acm.org/detail.cfm?id=3096459) (Treynor, Dahlin,
Rau, Beyer, 2017): each critical dependency should be roughly an order of magnitude more available
than the service that depends on it, or the service must engineer around the dependency (caching,
fallbacks, making it non-critical).

### Parallel redundancy adds nines (if failures are independent)

If any one of n redundant replicas suffices:

$$
A_{\text{parallel}} = 1 - \prod_{i=1}^{n} (1 - A_i)
$$

Two replicas at 99% each: \( 1 - 0.01^2 = 0.9999 \) — **99.99%**. Three: \( 1 - 0.01^3 \) = 99.9999%.

```mermaid
flowchart LR
    U["Users"] --> LB["Load balancer<br/>99.99%"]
    LB --> A1["App 1<br/>99.5%"]
    LB --> A2["App 2<br/>99.5%"]
    LB --> A3["App 3<br/>99.5%"]
    A1 --> DB["DB primary + auto failover<br/>99.95%"]
    A2 --> DB
    A3 --> DB
```

Worked combination:

- App tier (3 in parallel at 99.5%): \( 1 - 0.005^3 = 1 - 1.25 \times 10^{-7} \approx 99.99999\% \).
- Whole path (serial): \( 0.9999 \times 0.9999999 \times 0.9995 \approx 0.9994 \) → **99.94%**.

The lesson: once the stateless tier is redundant, it vanishes from the availability budget; the
**non-redundant or slowest-to-fail-over component dominates** — usually the stateful one.

!!! warning "Independence is the assumption that breaks"
    The parallel formula assumes replicas fail independently. They often do not: a bad deploy pushed
    to all three, a shared config service, a certificate that expires everywhere at once, a zone power
    event, or a query of death that crashes every replica it is retried on. Correlated failures are
    why three replicas in one rack are not 99.9999% available. Redundancy must be paired with
    **isolation**: separate zones, staggered deploys, separate failure domains.

### MTBF and MTTR

$$
A = \frac{\text{MTBF}}{\text{MTBF} + \text{MTTR}}
$$

MTBF is mean time between failures; MTTR is mean time to recovery (detect + diagnose + mitigate).
Two ways to improve availability:

| Lever | Example | Result |
|---|---|---|
| Baseline: one failure per month, 60 min to recover | \( 720 / (720 + 1) \) | 99.86% |
| Halve failure rate (MTBF 1,440 h) | \( 1440 / 1441 \) | 99.93% |
| Cut MTTR to 5 min (automated rollback) | \( 720 / 720.083 \) | **99.988%** |

Cutting MTTR from an hour to five minutes gains more than halving the failure rate, and it is usually
cheaper: better alerting, one-click rollback, automated failover, feature flags. Preventing failures
has diminishing returns; recovering quickly compounds. Break MTTR into **time to detect**, **time to
mitigate** (roll back, fail over, shed load) and **time to repair** (root-cause fix, which can happen
after users are fine).

### SLI, SLO, SLA

| Term | What it is | Who owns it | Example |
|---|---|---|---|
| **SLI** — service level indicator | A measured ratio of good events to valid events | Engineering | Fraction of `GET /checkout` requests returning non-5xx within 400 ms, measured at the load balancer |
| **SLO** — service level objective | A target for an SLI over a window | Engineering + product | 99.9% of checkout requests good over a rolling 28 days |
| **SLA** — service level agreement | A contract with consequences, usually service credits | Business + legal | 99.5% monthly uptime or 10% credit |

The SLA should be **looser** than the SLO so that you breach your internal objective (and react)
long before you owe customers money. Many internal services have SLOs and no SLA at all.

**Read your provider's SLA the same way.** Published commitments as of January 2027:

| Service | Monthly uptime commitment | Condition that decides which row you get |
|---|---|---|
| [Amazon EC2](https://aws.amazon.com/compute/sla/) | 99.99% region-level; 99.5% per instance | Instances in two or more zones |
| [Amazon RDS](https://aws.amazon.com/rds/sla/) | 99.95% Multi-AZ; 99.5% single instance | Multi-AZ deployment |
| [Amazon S3 Standard](https://aws.amazon.com/s3/sla/) | 99.9% | The *design target* is 99.99%; the contract is looser |
| [Amazon DynamoDB](https://aws.amazon.com/dynamodb/sla/) | 99.99%; 99.999% for global tables | Replicas in more than one region |
| [Google Cloud Spanner](https://cloud.google.com/spanner/sla) | 99.99% regional; 99.999% dual- or multi-region | Instance configuration |

Two consequences. The remedy is a credit on that service's bill, usually 10% for a near miss, which
never covers your lost revenue. And an SLA is a price the provider agreed to pay, not a forecast:
design for the failures you can survive, and use the SLA only as an input to the dependency math above.

### Good SLIs

The SRE workbook's [Implementing SLOs](https://sre.google/workbook/implementing-slos/) recommends
expressing every SLI as **good events / valid events × 100%**, so 0% is all bad and 100% all good.

| Service type | SLI | Good event definition |
|---|---|---|
| Request/response API | Availability | Response is not a 5xx (and not a timeout) |
| Request/response API | Latency | Response served in < 300 ms (often two SLOs: p90 < 100 ms, p99 < 500 ms) |
| Data pipeline | Freshness | Data processed within 10 minutes of arrival |
| Data pipeline | Correctness | Output records that pass validation |
| Storage | Durability | Objects readable when requested (measured by sampling reads) |
| Batch job | Completion | Jobs completing before their deadline |
| Streaming / media | Quality | Playback sessions without a rebuffer > 2 s |

Guidelines:

- **Measure as close to the user as practical.** Load balancer logs beat server metrics (they include
  requests the server never saw); client-side telemetry beats both but is noisier.
- **Few SLIs per user journey.** Two or three that cover "it works" and "it is fast." Twenty SLOs
  means no one looks at any of them.
- **Exclude what users did wrong** (4xx from bad input) from the denominator, but be careful: a bug
  that returns 400 to valid requests must still count.
- **Latency SLIs use thresholds, not averages.** "Fraction of requests under 300 ms" is an SLI;
  "average latency" is not, because averages hide the tail.

## How it works under the hood

### Error budgets

$$
\text{error budget} = (1 - \text{SLO}) \times \text{valid events in the window}
$$

With a 99.9% SLO over 28 days and 1 billion requests, the budget is **1M failed requests**, or in time
terms \( 0.001 \times 28 \times 24 \times 60 \approx 40 \) minutes of full outage.

The budget converts a values argument ("ship faster" vs "be careful") into an engineering one:

- **Budget remaining:** release normally, run experiments, do risky migrations.
- **Budget exhausted:** the [error budget policy](https://sre.google/workbook/error-budget-policy/)
  kicks in — typically a freeze on feature launches (security and reliability fixes excepted) until the
  service is back within SLO, plus prioritized postmortem action items.

A good policy is **agreed in advance** by product and engineering leadership, written down, and
applied without negotiation mid-incident. It should also cover the opposite case: a service that
never spends its budget is probably over-invested in reliability or under-shipping, and its SLO may be
too loose to be meaningful — or too strict for no user benefit.

```mermaid
stateDiagram-v2
    [*] --> Healthy
    Healthy --> Burning: burn rate above 1
    Burning --> Healthy: burn rate back below 1
    Burning --> Exhausted: budget spent
    Exhausted --> Frozen: policy applies
    Frozen --> Healthy: back within SLO and fixes landed
```

### Burn rate

**Burn rate** is how fast you are consuming budget relative to the rate that would exactly exhaust it
at the end of the window:

$$
\text{burn rate} = \frac{\text{observed error ratio}}{1 - \text{SLO}}
$$

With a 99.9% SLO, an error ratio of 0.1% is burn rate 1 (budget lasts exactly 30 days); 1.44% is burn
rate 14.4 (budget gone in \( 30 \text{ days} / 14.4 \approx 50 \) hours); a total outage (100% errors)
is burn rate 1,000 (budget gone in ~43 minutes).

### Multi-window, multi-burn-rate alerting

Naive alerting ("page if error rate > 0.1% for 5 minutes") pages on every blip and misses slow leaks.
The SRE workbook chapter [Alerting on SLOs](https://sre.google/workbook/alerting-on-slos/) walks
through progressively better schemes and recommends **multiple burn-rate thresholds, each checked over
a long and a short window**.

The idea: page when a meaningful fraction of the monthly budget is being consumed fast; open a ticket
when it is being consumed slowly. For a 30-day window (720 hours), consuming fraction \( f \) of the
budget in time \( t \) means:

$$
\text{burn rate} = \frac{f \times 720 \text{ h}}{t}
$$

| Severity | Budget consumed | Long window | Burn rate | Short window | Alert if error ratio exceeds (99.9% SLO) |
|---|---|---|---|---|---|
| Page | 2% | 1 h | \( 0.02 \times 720 / 1 = 14.4 \) | 5 min | 1.44% |
| Page | 5% | 6 h | \( 0.05 \times 720 / 6 = 6 \) | 30 min | 0.6% |
| Ticket | 10% | 3 days | \( 0.10 \times 720 / 72 = 1 \) | 6 h | 0.1% |

The alert fires only when **both** the long and short windows exceed the threshold:

```text
page if   error_ratio[1h]  > 14.4 * 0.001  and  error_ratio[5m]  > 14.4 * 0.001
page if   error_ratio[6h]  >  6   * 0.001  and  error_ratio[30m] >  6   * 0.001
ticket if error_ratio[3d]  >  1   * 0.001  and  error_ratio[6h]  >  1   * 0.001
```

Why two windows:

- The **long window** gives precision: a 30-second spike cannot move a 1-hour ratio past 1.44%, so it
  does not page anyone at 3 a.m.
- The **short window** (one-twelfth of the long one, the workbook's suggestion) gives fast **reset**:
  once the problem is fixed, the 5-minute ratio drops quickly and the alert clears, instead of firing for
  an hour after recovery.

Detection time follows from the math. If the error ratio jumps from 0 to \( e \), the 1-hour window
crosses threshold \( T \) after \( (T/e) \times 60 \) minutes:

- Total outage (\( e = 100\% \)): \( 0.0144 \times 60 \approx 0.9 \) min — paged in under a minute.
- Partial outage, \( e = 5\% \): \( (1.44/5) \times 60 \approx 17 \) min, having burned ~2% of budget.
- Slow leak, \( e = 0.2\% \) (burn rate 2): no page; the ticket alert catches it within days, long
  before the budget is gone.

**Low-traffic caveat:** at 10 requests per minute, one failure is a 10% error ratio over 1 minute. Use
synthetic traffic, longer windows, or aggregate several small services into one SLO.

### Durability vs availability

| | Availability | Durability |
|---|---|---|
| Question | Can I access my data **now**? | Will my data **still exist** later? |
| Failure | Temporary: retry later and succeed | Permanent: data is gone |
| Typical target | 99.9–99.99% | 99.999999999% ("eleven nines") |
| Mechanism | Redundant serving paths, failover | Replicas or erasure coding across failure domains, checksums, repair, backups |

Amazon S3 states it is designed for
[99.999999999% durability](https://aws.amazon.com/s3/storage-classes/) while most storage classes
offer 99.9–99.99% availability. Eleven nines means an expected annual loss of
\( 10^{-11} \) per object: store 10 million objects and you would expect to lose one roughly every
\( 1 / (10^7 \times 10^{-11}) = 10{,}000 \) years.

Why durability can be so much higher: losing data requires **all** copies to fail **before repair
completes**. Rough math with 3 replicas, a ~2% annual drive failure rate and a 24-hour repair window:

- Chance a given drive fails in a 24-hour window: \( 0.02 \times 24 / 8{,}760 \approx 5.5 \times 10^{-5} \).
- For one triple: first failure (~0.06/year across 3 drives) × second fails during repair
  (\( 2 \times 5.5 \times 10^{-5} \)) × third fails during repair (\( 5.5 \times 10^{-5} \)) ≈
  \( 4 \times 10^{-10} \) per year.

Faster repair (more parallel re-replication across many disks) shrinks the window and improves
durability quadratically. But the real threats are **correlated**: a software bug that deletes or
corrupts all replicas, an operator mistake, a region-wide event. Replication faithfully copies a
`DELETE`. That is why durability also needs **backups or versioning that a single bad command cannot
reach**, plus regular restore tests.

## Designing for availability

1. **Redundancy at every layer.** N+1 or N+2 instances per tier, spread across zones. Size so that
   losing a zone leaves enough capacity (with 3 zones, each zone must be able to carry 50% of peak
   load, so in normal operation it runs at no more than ~67% of its own capacity).
2. **Isolation and blast-radius reduction.** Failure domains (zones, cells, shards) so a failure hits a
   fraction of users. See [multi-region and cell-based architecture](../patterns/multi-region-cells.md).
3. **Fast, automated recovery.** Health checks, automatic failover, one-click rollback, feature flags
   to disable a feature without a deploy. MTTR beats MTBF.
4. **Graceful degradation.** Serve stale cache when the database is slow, hide recommendations when the
   recommender is down, accept writes into a queue when the processor is overloaded. Decide in advance
   which features are critical and which can disappear.
5. **Reduce critical dependencies.** Every synchronous dependency multiplies in. Make dependencies
   asynchronous, cache their answers, or make them optional. Prefer **static stability**: keep working
   with the last known good state when a control plane is down, as described in Amazon's
   [static stability using Availability Zones](https://aws.amazon.com/builders-library/static-stability-using-availability-zones/).
6. **Protect against overload.** Load shedding, rate limiting, timeouts, retries with backoff and jitter,
   circuit breakers (see [resilience patterns](../patterns/resilience.md)). Most large outages involve a
   retry storm or a cascade, not a single crash.
7. **Safe change.** Most incidents follow a change. Canary, staged rollout by zone/cell, automatic
   rollback on SLO burn (see [deployment](../operations/deployment.md)).

## Trade-offs

| Target | Typical architecture | What it costs | Who needs it |
|---|---|---|---|
| 99% | Single instance, backups, manual recovery | Cheap; downtime tolerated | Internal tools, batch analytics |
| 99.9% | Redundant stateless tier in one region, DB with replica and (semi-)automated failover | Modest; on-call needed | Most SaaS features |
| 99.95–99.99% | Multi-zone everything, automated failover, staged deploys, strong observability | 2–5x infra and significant engineering | Core user-facing paths, payments, auth |
| 99.999% | Multi-region active-active, cells, independent control planes, chaos testing | Very high; constrains every design decision | Telecom, core cloud infrastructure, global identity |

A key subtlety: **your users cannot perceive more availability than their own path gives them.** If a
user's ISP and phone are together ~99.5% available, a 99.999% backend is indistinguishable from
99.99% to that user. Spend the money where users notice.

## Numbers to remember

- 99.9% ≈ 43 min/month; 99.99% ≈ 4.3 min/month; 99.999% ≈ 26 s/month.
- 10 serial dependencies at 99.9% → ~99.0%. Unavailabilities add (approximately).
- Two independent 99% replicas → 99.99%; three → 99.9999% (independence rarely holds fully).
- \( A = \text{MTBF} / (\text{MTBF} + \text{MTTR}) \); cutting MTTR is usually the cheapest lever.
- Burn rates 14.4 (1 h / 5 min), 6 (6 h / 30 min), 1 (3 d / 6 h) for page/page/ticket on a 30-day SLO.
- Eleven nines of durability ≈ one lost object per 10¹¹ object-years.

## Failure modes and gotchas

- **SLO on the wrong thing.** Measuring server CPU or pod liveness instead of user-visible success.
  Everything is green while users see errors.
- **Averaging away the tail.** A 99.9% availability SLO that ignores latency: a service that returns
  every request successfully after 30 seconds is "up" and useless. Pair availability with latency SLIs.
- **Hidden serial dependencies.** DNS, auth, config service, secrets manager, feature flag service,
  certificate renewal. List them all; each multiplies in. Public certificates now live at most 200
  days, falling to 100 in March 2027 and 47 in March 2029, so a manual renewal step fails more often
  every year (see [networking](networking.md#tls-13)).
- **Failover that was never tested.** An untested failover path has unknown availability. Exercise it
  regularly (game days, chaos tests).
- **Retry amplification.** Five layers each making up to 3 attempts turn one failure into \( 3^5 = 243 \)
  backend calls, converting a blip into an outage. Retry at one layer, with budgets.
- **Error budget as a target.** Teams "spending" budget deliberately or gaming SLIs. The budget is a
  ceiling for risk, not a quota to consume.
- **SLA tighter than SLO.** You will owe credits before your own alerts fire.
- **Ignoring correlated durability risk.** Replicas protect against hardware, not against bugs and
  humans. Keep immutable or delayed backups and test restores.

## In the real world

- Google's SRE book, [Service Level Objectives](https://sre.google/sre-book/service-level-objectives/)
  and [Embracing Risk](https://sre.google/sre-book/embracing-risk/), introduced SLOs and error budgets
  to most of the industry.
- The SRE workbook's [Alerting on SLOs](https://sre.google/workbook/alerting-on-slos/) is the source of
  multi-window, multi-burn-rate alerting; [Error Budget Policy](https://sre.google/workbook/error-budget-policy/)
  shows a real example policy.
- [The Calculus of Service Availability](https://queue.acm.org/detail.cfm?id=3096459) (ACM Queue, 2017)
  formalizes dependency math and the rule of the extra nine.
- Amazon's Builders' Library article on
  [static stability](https://aws.amazon.com/builders-library/static-stability-using-availability-zones/)
  explains designing so that zone failures need no control-plane action to recover.
- [Amazon S3 storage classes](https://aws.amazon.com/s3/storage-classes/) publish separate durability
  and availability design targets — a clear example of the two being different numbers.

!!! tip "Principal's lens"
    The availability target is a **negotiation between product, engineering and finance**, and the
    principal's job is to make that trade explicit: "four nines for checkout costs roughly a second
    region and a dedicated on-call; three nines for recommendations is fine because the page degrades
    without them." Watch the second-order effects: SLOs shape org behavior (teams optimize what is
    measured), error budget policies need executive backing to survive the first launch they delay,
    and every critical dependency you add is a permanent tax on everyone downstream. The most
    leveraged reliability work is usually unglamorous — shrinking blast radius with cells, making
    rollbacks one click, removing a synchronous dependency, and deleting the config path that every
    service shares. Finally, define SLOs for **dependencies you provide** as well as consume; internal
    platforms without SLOs force every consumer to over-engineer defensively.

## Interview angle

Availability shows up in almost every design interview as a non-functional requirement. Strong answers:

- Convert the target into downtime ("99.99% means ~4 minutes a month, so failover must be automated").
- Identify single points of failure and the critical serial path, and do the multiplication.
- Distinguish availability from durability, and say how each is achieved.
- Propose SLIs measured at the edge, an SLO, and burn-rate alerting — not "we'll monitor CPU."
- Mention graceful degradation: what the system does when each dependency is down.

Sample questions:

1. Your service depends on 6 internal services at 99.95% each. What is your best-case availability?
   What would you change?
2. Design SLIs and SLOs for a payment API and for a nightly billing pipeline.
3. Why does adding a second region not automatically double your nines?
4. How would you alert so that a total outage pages within a minute but a brief spike does not?
5. S3 offers eleven nines of durability. Why do you still need backups?

## Check yourself

??? question "How much downtime per 30-day month does 99.95% allow?"
    \( 0.0005 \times 30 \times 24 \times 60 = 21.6 \) minutes.

??? question "A request path has a 99.99% load balancer, a 99.9% service and a 99.9% database. Availability?"
    \( 0.9999 \times 0.999 \times 0.999 \approx 0.9979 \) → 99.79%. Approximately: add the
    unavailabilities, 0.01% + 0.1% + 0.1% = 0.21%.

??? question "You fail twice a month with a 30-minute MTTR. What is availability, and what if MTTR drops to 3 minutes?"
    Downtime 60 min/month out of 43,200 → 99.86%. With 3-minute MTTR: 6 min/month → 99.986%. A 10x
    MTTR reduction added nearly a full nine.

??? question "With a 99.9% SLO, what error ratio corresponds to burn rate 14.4, and how much budget does one hour at that rate consume?"
    \( 14.4 \times 0.1\% = 1.44\% \) errors. One hour at 14.4x consumes \( 14.4 / 720 = 2\% \) of a 30-day
    budget.

??? question "Why use both a long and a short window in burn-rate alerts?"
    The long window prevents paging on brief spikes (precision). The short window makes the alert clear
    soon after recovery and confirms the problem is still happening now (fast reset).

??? question "Why is durability usually several nines higher than availability for the same storage system?"
    Availability fails when any serving path is temporarily broken; durability fails only when all copies
    are lost before repair. Independent copies across failure domains plus fast repair make permanent loss
    extremely unlikely — barring correlated causes like bugs and operator error, which backups address.

## Further reading

- [Availability calculator lab](../labs/availability.md) — combine serial and parallel components interactively.
- [SRE practices](../operations/sre.md) — on-call, incident management, postmortems on this site.
- [Google SRE book: Service Level Objectives](https://sre.google/sre-book/service-level-objectives/)
- [Google SRE workbook: Implementing SLOs](https://sre.google/workbook/implementing-slos/)
- [Google SRE workbook: Alerting on SLOs](https://sre.google/workbook/alerting-on-slos/)
- [The Calculus of Service Availability](https://queue.acm.org/detail.cfm?id=3096459) — ACM Queue, 2017.
- [Static stability using Availability Zones](https://aws.amazon.com/builders-library/static-stability-using-availability-zones/) — Amazon Builders' Library.
