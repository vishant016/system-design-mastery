# Resilience Patterns

!!! abstract "In one minute"
    In a distributed system, dependencies will be slow, down or overloaded, and the default behavior
    of naive code (wait forever, retry immediately, accept every request) turns a small failure into a
    cascading outage. Resilience patterns bound the damage: **timeouts** cap how long you wait,
    **retries with jittered backoff and budgets** recover from transient faults without amplifying
    load, **circuit breakers** stop calling what is broken, **bulkheads** keep one dependency from
    exhausting shared resources, and **load shedding, backpressure and adaptive concurrency limits**
    keep a service doing useful work when demand exceeds capacity. Each pattern has a cost and a
    tuning knob; misconfigured, several of them make outages worse.

## Why it matters

Most large outages are not caused by a component failing; they are caused by how the rest of the
system *reacts* to it. A database slows from 5 ms to 500 ms; every caller's threads block; callers'
callers time out and retry; load triples on the already-slow database; health checks fail; load
balancers pull healthy hosts; and the system cannot recover even after the original problem is fixed.
Google's SRE book calls this a cascading failure and spends a whole chapter on it
([Addressing Cascading Failures](https://sre.google/sre-book/addressing-cascading-failures/)).

These patterns are also the most frequent follow-up in system design interviews: "what happens when
service X is slow?" Your answer reveals immediately whether you have operated production systems.

## Core ideas

The patterns stack into layers. A request entering a service passes through admission control, then
is isolated by a bulkhead, then calls dependencies with a deadline, a retry policy and a circuit
breaker, and falls back to degraded behavior if all else fails.

```mermaid
flowchart LR
    REQ["Incoming request<br/>(with deadline)"] --> ADM["Admission control<br/>shed / prioritize"]
    ADM --> BH["Bulkhead<br/>per-dependency pool"]
    BH --> TO["Timeout =<br/>min(remaining deadline, cap)"]
    TO --> RT["Retry policy<br/>backoff + jitter + budget"]
    RT --> CB["Circuit breaker"]
    CB --> DEP["Dependency"]
    CB -.->|"open or exhausted"| FB["Fallback<br/>stale cache / default / error"]
```

### Timeouts

Every remote call needs a timeout, including calls to "reliable" things like DNS, the metrics agent
and the local sidecar. Without one, a hung dependency holds your thread, connection and memory
forever.

**Set timeouts from latency percentiles, not round numbers.** Decide what fraction of *healthy*
requests you are willing to time out falsely, then read that percentile from the dependency's latency
distribution. Amazon's approach, described in
[Timeouts, retries, and backoff with jitter](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/),
uses a false-timeout rate such as 0.1%, which means setting the timeout near the dependency's p99.9,
then adding padding when the distribution is tight or the network is variable.

Example: a dependency has p50 = 8 ms, p99 = 40 ms, p99.9 = 120 ms. A 1-second timeout (a common
default) means a request can wait 125 times longer than p50 (25 times p99) before you give up; under
a slowdown, every one of your threads sits there for a full second. A 150 ms timeout bounds the damage
and still falsely times out fewer than 0.1% of healthy calls (it sits above p99.9).

Use **separate connect and request timeouts**. Connection establishment in the same datacenter takes
about a millisecond; a connect timeout of 100–250 ms catches dead hosts quickly, while the request
timeout covers server processing.

**Deadline propagation.** Timeouts per hop are not enough. If the user-facing budget is 1 second and
service A calls B, which calls C, each with its own independent 1-second timeout, C may still be
working on a request whose user gave up long ago. Propagate an absolute deadline (or remaining
budget) with the request, as [gRPC deadlines](https://grpc.io/docs/guides/deadlines/) do:

```text
edge receives request:          deadline = now + 1000 ms
A does 120 ms of work, calls B: timeout = deadline - now - margin  (~860 ms)
B does 300 ms, calls C:         timeout = ~540 ms
C checks remaining budget:      if remaining < expected_cost: fail fast, do not start work
```

Two rules make deadlines effective: servers **drop requests whose deadline has already passed**
(including ones that waited in a queue), and nobody **extends** a deadline downstream.

### Retries with exponential backoff and jitter

Retries recover from transient failures: a dropped packet, a host restarting, a leader election.
They are also the single most common cause of overload amplification. Rules:

1. **Retry only retryable errors**: timeouts, connection resets, 503, 429 (honoring `Retry-After`),
   and only for idempotent operations (or ones made idempotent with a key; see below). Never retry a
   400 or a validation error.
2. **Back off exponentially** so retries spread out as the failure persists.
3. **Add jitter** so that clients that failed at the same moment do not retry at the same moment.
4. **Cap attempts and cap total time** (the deadline).
5. **Retry at one layer** of the stack, not every layer.

The standard formula is **full jitter**, analyzed in the AWS Architecture Blog post
[Exponential Backoff And Jitter](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/):

$$
\text{sleep} = \text{random}\left(0,\ \min(\text{cap},\ \text{base} \times 2^{\text{attempt}})\right)
$$

With base = 100 ms and cap = 10 s, attempt 1 sleeps uniformly in [0, 200 ms], attempt 2 in
[0, 400 ms], attempt 3 in [0, 800 ms], and so on.

Why jitter matters: suppose 10,000 clients lose their connection at the same instant. With pure
exponential backoff, all 10,000 retry at exactly t + 200 ms, then t + 600 ms, and so on: the server
sees synchronized spikes of 10,000 requests separated by silence, and each spike fails again. With
full jitter, the same retries are spread uniformly over each window, so the server sees a smooth
rate it can actually serve. The AWS analysis found full jitter completes the same work with far fewer
total calls than no jitter, and with less total time than "equal jitter" (half fixed, half random).
A variant, **decorrelated jitter**, computes `sleep = min(cap, random(base, previous_sleep * 3))`.

```python
import random, time

def call_with_retries(op, max_attempts=3, base=0.1, cap=5.0, deadline=None):
    for attempt in range(max_attempts):
        try:
            return op()
        except RetryableError:
            if attempt == max_attempts - 1:
                raise
            if not retry_budget.try_acquire():      # see retry budgets below
                raise
            sleep = random.uniform(0, min(cap, base * 2 ** (attempt + 1)))
            if deadline and time.monotonic() + sleep >= deadline:
                raise
            time.sleep(sleep)
```

### Retry amplification and retry budgets

Retries multiply across layers. Suppose a request passes through 5 layers (edge, API, service,
data-access service, database), each making up to 3 attempts on failure. If the database is failing,
the number of calls it receives per user request is:

$$
3^5 = 243
$$

If each layer is configured with "3 *retries*" (4 attempts), it is \( 4^5 = 1024 \). The database
was failing because it was overloaded, and you just multiplied its load by two or three orders of
magnitude. This exact example (5 layers, 243x) appears in the Amazon article above, which recommends
retrying at a single point in the stack.

Fixes, best used together:

- **Retry at one layer.** Usually the layer closest to the failing dependency (it has the best
  information), or the outermost client. Inner layers fail fast and return an error that says
  "overloaded, do not retry".
- **Retry budgets.** Cap retries as a fraction of normal traffic, per client. Google's SRE book
  ([Handling Overload](https://sre.google/sre-book/handling-overload/)) describes a per-request cap
  of three attempts plus a per-client rule that retries stay below about 10% of requests. With a 10%
  budget at each of 5 layers, the worst-case amplification is \( 1.1^5 \approx 1.6\times \) instead
  of 243x. Envoy and Finagle offer budgets as configuration; a token bucket that earns 0.1 tokens
  per successful request and spends 1 per retry implements one in a few lines.
- **Client-side adaptive throttling.** The same SRE chapter describes clients tracking `requests` and
  `accepts` over a window and rejecting locally with probability
  \( \max\left(0, \frac{\text{requests} - K \cdot \text{accepts}}{\text{requests} + 1}\right) \), with
  K around 2. When the backend rejects most traffic, clients stop sending most of it, so rejection
  costs the backend nothing.

### Circuit breakers

A circuit breaker wraps calls to a dependency and stops calling it when it is clearly failing, so you
fail fast (microseconds) instead of slowly (a full timeout), give the dependency room to recover, and
free your own threads. Fowler's [CircuitBreaker](https://martinfowler.com/bliki/CircuitBreaker.html)
is the classic description.

```mermaid
stateDiagram-v2
    [*] --> Closed
    Closed --> Open: failure rate over threshold (with minimum volume)
    Open --> HalfOpen: wait duration elapsed
    HalfOpen --> Closed: trial calls mostly succeed
    HalfOpen --> Open: trial failure rate over threshold
```

- **Closed**: calls pass through; outcomes are recorded in a sliding window (count- or time-based).
- **Open**: calls fail immediately (or go to a fallback) without touching the dependency.
- **Half-open**: a limited number of trial calls are allowed; their results decide the next state.
  Simple breakers (Fowler's description) reopen on a single failed trial; Resilience4j instead
  evaluates the failure rate over the permitted trial calls against the same threshold.

Tuning knobs (names follow [Resilience4j](https://resilience4j.readme.io/docs/circuitbreaker)):

| Knob | Typical starting value | Too low | Too high |
|---|---|---|---|
| Failure-rate threshold | 50% | Trips on normal noise | Never trips; you eat timeouts |
| Slow-call threshold | Calls slower than ~p99.9 count as failures | Normal tail trips it | Slow dependency never detected |
| Minimum calls before evaluating | 20–100 | Trips on 2 failures at low traffic | Slow to react at low traffic |
| Window | 10–60 s or last 100 calls | Flaps | Reacts minutes late |
| Open duration | 5–60 s, ideally with jitter | Hammers a recovering dependency | Prolongs a brief outage |
| Half-open trial calls | 5–20 | Decides on too little data | Floods the dependency |

**Scope the breaker correctly.** One breaker for "the user service" trips for everyone when one of its
20 hosts is bad. Per-host breakers (or load-balancer outlier ejection, as in
[Envoy](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/outlier)) remove the
bad host instead. Likewise for sharded backends: if only shard 7 is down, a shared breaker would
also block requests to the 15 healthy shards. Key breakers by the failure domain.

### Bulkheads

Named after ship compartments: a breach floods one compartment, not the hull. In software, a bulkhead
gives each dependency (or each class of work) its own bounded pool of threads, connections or
concurrency permits, so one slow dependency cannot consume all shared capacity.

Size pools with Little's Law (see [concurrency and queueing](../foundations/concurrency-queueing.md)):
in-flight requests \( L = \lambda W \). If you call the recommendations service at 200 RPS with
50 ms latency, you need \( 200 \times 0.05 = 10 \) concurrent calls on average; give the bulkhead
about 20. If recommendations slows to 2 seconds, an unbounded pool would grow to
\( 200 \times 2 = 400 \) threads and starve checkout; the bulkhead caps it at 20, so recommendations
calls fail fast and everything else keeps working.

Bulkheads exist at every scale: per-dependency thread pools inside a process, separate worker pools
per tenant tier, separate clusters for internal and external traffic, and
[cells](multi-region-cells.md) for whole slices of the fleet.

### Backpressure

Backpressure is a consumer telling a producer to slow down, rather than buffering without bound.
Mechanisms:

- **Bounded queues** everywhere. An unbounded queue is not a buffer; it is a delayed outage plus an
  out-of-memory crash. When the queue is full, reject.
- **Pull-based consumption**: Kafka consumers, reactive streams and gRPC flow control let the consumer
  ask for work at its own pace.
- **Explicit signals**: HTTP 429 or 503 with `Retry-After`, gRPC `RESOURCE_EXHAUSTED`.
- **TCP flow control** does this at the transport layer, which is why a slow reader can stall a
  writer.

Queues hide overload until they do not. Amazon's
[Avoiding insurmountable queue backlogs](https://aws.amazon.com/builders-library/avoiding-insurmountable-queue-backlogs/)
covers why a backlog built up during an outage can take longer to drain than the outage lasted, and
techniques such as processing newest-first and dropping messages older than their usefulness.

### Load shedding and admission control

When offered load exceeds capacity, you have two choices: serve everyone slowly (and eventually time
out everyone, so goodput drops to zero) or **reject some requests quickly** so that the rest succeed.
Load shedding is the second choice, made deliberately. See Amazon's
[Using load shedding to avoid overload](https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/).

The queueing math explains the urgency. With utilization \( \rho \), mean time in an M/M/1 queue is
\( \frac{S}{1-\rho} \) for service time \( S \): at 50% utilization a request takes 2S, at 90% it
takes 10S, at 95% it takes 20S, and past 100% the queue grows without bound. A 10 ms service at 95%
utilization averages 200 ms; with a 150 ms client timeout, most work is wasted. Try it in the
[queueing lab](../labs/queueing.md).

Techniques:

- **Shed early and cheaply.** Reject at the edge or before parsing the body; rejecting must cost far
  less than serving, or shedding itself overloads you.
- **Prioritize.** Tag requests with criticality (Google's SRE book describes levels from
  CRITICAL_PLUS down to SHEDDABLE). Under pressure, drop prefetches, batch jobs and analytics before
  checkout and login.
- **Shed by concurrency or queue time, not CPU.** In-flight request count and time spent queued are
  direct, fast signals; CPU lags and misses lock or I/O contention.
- **Drop expired work.** If a request has waited in the queue past its deadline, the client is gone;
  serving it wastes capacity.
- **LIFO under overload.** FIFO queues under sustained overload serve the oldest requests, the ones
  most likely to have timed out already, so *every* request is late. Switching to LIFO when the queue
  is backed up serves fresh requests that can still succeed. Facebook described "adaptive LIFO" plus a
  CoDel-inspired queue timeout in [Fail at Scale](https://queue.acm.org/detail.cfm?id=2839461).
- **CoDel-style queue management.** Controlled Delay (from
  [Controlling Queue Delay](https://queue.acm.org/detail.cfm?id=2209336), originally for network
  routers) watches the *minimum* queueing delay over an interval: if even the best-case request waited
  too long, the queue is a standing queue, not a burst, so start dropping. Applied to RPC servers:
  allow normal queue timeouts when the queue drains regularly, and use a very short queue timeout once
  the queue has been non-empty for a sustained interval.

### Adaptive concurrency limits

Static limits ("max 200 in flight") are wrong the day after you set them: the right limit depends on
the hardware, the dependency's latency and the request mix. Adaptive limits borrow from TCP
congestion control: probe upward while latency is stable, back off when latency rises or errors
appear.

- **AIMD** (additive increase, multiplicative decrease): limit += 1 per successful window; limit ×=
  0.9 on a drop or timeout.
- **Gradient / Vegas-style**: compare the current RTT with the best observed (no-queue) RTT; if
  `rtt_now` is much greater than `rtt_min`, a queue is forming, so shrink the limit:
  `new_limit = limit * (rtt_min / rtt_now) + headroom`.

Netflix's open-source [concurrency-limits](https://github.com/Netflix/concurrency-limits) library
implements these for servers and clients. Requests beyond the limit are rejected immediately (or
prioritized), which turns an overload into a small, fast error rate instead of a latency collapse.

### Graceful degradation and fallbacks

Decide in advance what the product does without each dependency:

| Dependency down | Degraded behavior |
|---|---|
| Recommendations | Show bestsellers (precomputed, cached) |
| Personalization | Serve the generic page |
| Reviews | Hide the reviews widget |
| Inventory count | Show "In stock" from a cached value; re-check at checkout |
| Fraud scoring | Allow low-value orders, queue high-value ones for review |
| Search ranking model | Fall back to a simpler lexical ranking |

Serving **stale data** (stale-while-revalidate, stale-if-error) is the most broadly useful fallback.
**Brownouts** (feature flags that turn off expensive features under load) shed load without
rejecting requests.

Be careful with fallbacks that switch to a *different* code path. Amazon's
[Avoiding fallback in distributed systems](https://aws.amazon.com/builders-library/avoiding-fallback-in-distributed-systems/)
argues that fallback paths are rarely exercised, so they are often broken when needed, and that a
fallback that shifts load (for example, from a cache to the database) can trigger a second failure.
Prefer making the primary path more reliable, exercising fallbacks continuously, or "constant work"
designs that do the same amount of work regardless of conditions.

### Idempotency

Retries are only safe if repeating a request has the same effect as doing it once. Reads and `PUT`
replacements are naturally idempotent; "charge $10" and "append message" are not. Make them
idempotent with a client-generated **idempotency key**: the server stores `key -> result` and returns
the stored result on replay. Store the key in the same transaction as the effect, keep keys for at
least the maximum retry horizon (24 hours is common), and reject a reused key with a different payload.
See Amazon's [Making retries safe with idempotent APIs](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/),
[API design](../foundations/api-design.md) and the [payment system](../case-studies/payment-system.md).

### Hedged requests

Hedging attacks tail latency rather than failures. Send the request to one replica; if it has not
answered by roughly the p95 latency, send a second copy to another replica and use whichever answers
first, cancelling the other. Because only about 5% of requests trigger a hedge, the extra load is
around 5%, while the tail shrinks dramatically. *The Tail at Scale*
([Dean and Barroso, 2013](https://research.google/pubs/the-tail-at-scale/)) reports a Bigtable
benchmark in which hedging after a 10 ms delay cut the p99.9 latency for retrieving 1,000 keys from
1,800 ms to 74 ms while sending just 2% more requests.

Caveats: only hedge idempotent reads; make sure the backend supports cancellation; and **disable
hedging under overload**, because it adds load exactly when the system can least afford it. Hedging
counts against the retry budget.

### Static stability

A statically stable system keeps working during a failure **without needing to change anything**:
no new instances launched, no config pushed, no control-plane calls. Amazon's
[Static stability using Availability Zones](https://aws.amazon.com/builders-library/static-stability-using-availability-zones/)
is the reference.

The canonical application is capacity. To survive losing one of N availability zones without scaling
up during the event, each zone must already be able to carry \( \frac{1}{N-1} \) of peak load, so
total provisioned capacity is

$$
\frac{N}{N-1} \times \text{peak}
$$

With 3 zones that is 1.5x peak (each zone at most ~67% utilized at peak); with 4 zones, 1.33x. The
alternative, relying on autoscaling after the failure, depends on the control plane (which may be
impaired by the same event) and on capacity being available while everyone else in the zone is also
scaling up. Similarly, data planes should keep serving from the last known configuration if the
control plane is unavailable. More in [multi-region and cells](multi-region-cells.md).

### Health checks that do not cause cascades

Health checks decide which hosts receive traffic, so a bad check can do more damage than a bad host.

- **Liveness** ("is the process alive and not deadlocked?") must not check dependencies. If liveness
  fails because the database is slow, the orchestrator restarts every pod, and the restarts (cold
  caches, connection storms) make it worse.
- **Readiness** ("should I receive traffic?") may check local readiness (warmed up, config loaded)
  but should be cautious about shared dependencies: if every host checks the same database and it
  blips, every host goes unready at once and the load balancer has nothing to route to.
- **Fail open.** When all (or most) hosts look unhealthy, the problem is probably the check, not the
  hosts. Envoy's panic threshold and several AWS load balancers route to all hosts in that case.
- **Limit how many hosts a check can remove** at once, and alert when that limit is hit.

Amazon's [Implementing health checks](https://aws.amazon.com/builders-library/implementing-health-checks/)
covers the shallow-versus-deep trade-off in depth.

## How it works under the hood

Where do these patterns physically live?

- **In-process libraries**: Resilience4j (Java; version 2 needs Java 17 or later) and Polly (.NET).
  Netflix [Hystrix](https://github.com/Netflix/Hystrix) has been in maintenance mode since 2018; migrate
  away from it. Fine-grained and
  application-aware (they know which calls are idempotent and what the fallback is).
- **Service mesh proxy**: Envoy-based meshes and Linkerd provide timeouts, retries, outlier ejection and
  connection or request limits as configuration, uniformly across languages
  ([Envoy circuit breaking](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/circuit_breaking),
  [Linkerd retries](https://linkerd.io/docs/reference/retries/)). Check what bounds the retries:
  Linkerd's route annotations cap attempts per request, which is not a retry budget. In Istio's sidecarless
  [ambient mode](https://istio.io/latest/docs/ambient/overview/), HTTP retries and timeouts need a
  waypoint proxy; the per-node proxy handles only L4. The risk: a
  mesh retry *plus* an application retry is two layers of retries; pick one.
- **Load balancers and gateways**: admission control, rate limiting
  ([rate limiting](../building-blocks/rate-limiting.md)), priority shedding at the edge.
- **Clients and SDKs**: backoff, jitter, retry budgets and idempotency keys belong in the shared
  client library so every caller gets them for free.

## Trade-offs

### Failure to pattern map

| Failure | Primary pattern | Supporting patterns | Watch out for |
|---|---|---|---|
| Transient network blip, host restart | Retry with jittered backoff | Idempotency keys | Retrying non-idempotent writes |
| Dependency hard down | Circuit breaker | Fallback, cached data | Breaker scoped too broadly |
| Dependency slow (latency spike) | Timeout + bulkhead | Circuit breaker on slow calls, deadline propagation | Timeouts longer than caller's deadline |
| One bad host among many | Outlier ejection / per-host breaker | Health checks | Ejecting too many hosts at once |
| Traffic spike beyond capacity | Load shedding, admission control | Autoscaling, backpressure, prioritization | Shedding that costs as much as serving |
| Retry storm after an outage | Retry budget, client throttling | Jitter, circuit breaker | Retries at every layer |
| Long tail latency | Hedged requests | Tied requests, replica selection | Hedging during overload |
| Zone or control-plane failure | Static stability | Pre-provisioned capacity, cells | Relying on autoscaling during the event |
| Noisy neighbor tenant | Bulkhead per tenant tier, quotas | [Shuffle sharding](multi-region-cells.md) | Shared pools across tiers |
| Backlog after recovery | LIFO / drop expired work | Queue TTLs, backpressure | Draining stale work first |

### Pattern costs

| Pattern | Cost | When it hurts |
|---|---|---|
| Aggressive timeouts | False timeouts on healthy-but-slow calls | Bimodal latency (cache miss path) |
| Retries | Extra load, longer worst-case latency | Overload; non-idempotent operations |
| Circuit breaker | Rejects some requests that would have succeeded | Low traffic (noisy statistics); broad scope |
| Bulkheads | Idle reserved capacity, more tuning | Many dependencies with tiny pools |
| Load shedding | Visible errors to some users | Priority misclassification |
| Hedging | ~2–5% extra load, cancellation complexity | Overloaded backends, non-idempotent calls |
| Static stability | 33–50% extra capacity cost | Always; it is an insurance premium |
| Fallbacks | Rarely-tested code paths | When the fallback shifts load elsewhere |

## Numbers to remember

- Timeout from the dependency's **p99.9** plus padding (for a 0.1% false-timeout rate).
- Retry amplification: attempts per layer raised to the number of layers: **3⁵ = 243**,
  **4⁵ = 1024**. With a 10% retry budget: **1.1⁵ ≈ 1.6**.
- Full jitter: `sleep = random(0, min(cap, base * 2^attempt))`.
- Queueing: latency multiplier \( 1/(1-\rho) \): **2x at 50%, 10x at 90%, 20x at 95%** utilization.
- Bulkhead size ≈ 2 × RPS × normal mean latency (Little's Law with headroom).
- Hedge at ~**p95**: ~5% extra requests for a large tail improvement.
- Static stability with N zones: provision **N/(N−1)** × peak: 1.5x for 3 zones.

## Failure modes and gotchas: the anti-patterns

- **No timeout or the library default.** Many HTTP clients default to infinite or 60+ second
  timeouts. Audit every client.
- **Timeouts that increase downstream.** The caller times out at 1 s while the callee waits 5 s on its
  dependency: the callee keeps working for a caller that left. Downstream timeouts must be shorter.
- **Retries at every layer.** The 243x problem. Also, a retry inside a loop over 1,000 items is
  1,000 retry sequences.
- **Retrying on overload errors.** A 503 or 429 that means "I am overloaded" should reduce your rate,
  not trigger an immediate retry.
- **Synchronized clients.** Fixed backoff, cron jobs at `:00`, caches that all expire at the same
  TTL. Add jitter everywhere time is involved.
- **Unbounded queues and pools.** They convert overload into memory exhaustion and latency collapse.
- **Deep health checks on shared dependencies.** One database blip removes the entire fleet.
- **Circuit breaker with no fallback plan.** Opening the breaker just changes the error message.
  Decide what the user sees.
- **Untested fallbacks.** The cache-miss path to the database has never handled 100% of traffic. Test
  it with load or do not rely on it.
- **Cold-start thundering herd.** After an outage, every client reconnects and every cache is empty.
  Ramp traffic back (slow start in the load balancer), and warm caches before admitting full load.

## In the real world

- **Amazon** documents most of these patterns in the [Builders' Library](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/):
  timeouts and jitter, load shedding, health checks, static stability, avoiding fallback. See
  [Amazon Builders' Library](../real-world/amazon.md).
- **Google** describes request criticality, client-side throttling and retry budgets in the SRE book's
  [Handling Overload](https://sre.google/sre-book/handling-overload/) chapter.
- **Netflix** popularized in-process circuit breakers and bulkheads with Hystrix and later moved to
  adaptive concurrency limits ([concurrency-limits](https://github.com/Netflix/concurrency-limits)).
  See [Netflix](../real-world/netflix.md).
- **Facebook** described adaptive LIFO, controlled-delay queueing and concurrency control in
  [Fail at Scale](https://queue.acm.org/detail.cfm?id=2839461).

!!! tip "Principal's lens"
    Resilience is a system property, not a library you add. A principal engineer audits the *whole
    request path*: which layer owns retries, whether timeouts shrink as you go deeper, whether
    deadlines propagate, and what the product does when each dependency is gone. They insist that
    overload behavior is tested (load tests past saturation, not just to target), because systems that
    have never been driven into overload almost always collapse rather than degrade. They also price
    resilience: static stability means provisioning 50% above peak in a 3-zone design (a third of the
    fleet idle at peak); hedging costs a few percent of fleet; each fallback is code that must be exercised. And they watch for
    *metastable failures*: states where the system stays broken after the trigger is gone because
    retries, cold caches or backlogs keep it overloaded; the cure is designing for the recovery path,
    not just the failure.

## Interview angle

Every case study ends up here: "the payment provider is slow, what happens?", "how do you protect
the database during a traffic spike?", "the cache cluster just restarted".

Strong answers:

- Put numbers on timeouts and explain where they come from.
- Say where retries live and how they are bounded (budget, jitter, idempotency).
- Distinguish failure (breaker, fallback) from slowness (timeout, bulkhead) from overload (shedding,
  backpressure, adaptive limits).
- Describe the degraded user experience for each dependency.
- Mention recovery: thundering herd, cache warming, slow start.

Sample questions:

1. Your service calls 4 dependencies to render a page with a 300 ms SLO. Set the timeouts.
2. After a 5-minute database outage, the database stays overloaded for an hour. Why, and how do you
   fix it?
3. Design the retry policy for a mobile app with 50 million clients talking to your API.
4. How would you protect a shared service from one tenant who sends 10x normal traffic?
5. What is the difference between a circuit breaker and load shedding? When do you need both?

## Check yourself

??? question "Why is jitter necessary in exponential backoff?"
    Because clients that fail together (same outage, same instant) would otherwise retry together,
    producing synchronized waves that overload the recovering service again. Randomizing the sleep
    (full jitter: uniform between 0 and the exponential cap) spreads retries evenly across the window,
    so the server sees a smooth, serviceable rate.

??? question "A request passes through 4 layers, each retrying up to 2 times (3 attempts). How many calls can the bottom layer receive per user request? How would you reduce it?"
    \( 3^4 = 81 \). Reduce it by retrying at only one layer (others fail fast with a do-not-retry
    signal), applying retry budgets (for example, retries capped at 10% of requests, giving at most
    about \( 1.1^4 \approx 1.46\times \)), and using jitter plus circuit breakers so retries stop
    entirely while the dependency is failing.

??? question "Why can FIFO queuing make an overloaded server's goodput drop to zero, and what helps?"
    Under sustained overload, FIFO serves the oldest requests first. By the time they are served,
    their clients have timed out, so the work is wasted while fresh requests wait and also time out.
    Dropping requests past their deadline, bounding queue time (CoDel-style), switching to LIFO under
    overload, and shedding excess load early all restore useful throughput.

??? question "Why should liveness probes not check the database?"
    A database slowdown would fail liveness on every instance at once, causing the orchestrator to
    restart the whole fleet. Restarts do not fix the database, and they add cold caches and connection
    storms. Liveness should check only the process itself; dependency problems belong to readiness
    (with caution), circuit breakers and degradation logic.

??? question "You run in 3 availability zones and want to survive the loss of one without autoscaling. How much capacity do you need, and why not just autoscale?"
    Each zone must handle half of peak, so total capacity is 1.5x peak (\( N/(N-1) \) with N = 3).
    Autoscaling during a zone failure depends on a control plane that may be impaired by the same
    event and on capacity being available while every other tenant is also scaling, so it is not
    statically stable.

??? question "When should you not hedge requests?"
    For non-idempotent operations; when the backend cannot cancel work; and when the backend is
    overloaded, since hedging adds load at the worst moment. Tie hedging to the retry budget and
    disable it automatically when error rates or latency indicate overload.

## Further reading

- Amazon Builders' Library: [Timeouts, retries, and backoff with jitter](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/),
  [Using load shedding to avoid overload](https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/),
  [Static stability using Availability Zones](https://aws.amazon.com/builders-library/static-stability-using-availability-zones/).
- AWS Architecture Blog, [Exponential Backoff And Jitter](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/).
- Google SRE book: [Handling Overload](https://sre.google/sre-book/handling-overload/) and
  [Addressing Cascading Failures](https://sre.google/sre-book/addressing-cascading-failures/).
- Jeffrey Dean and Luiz André Barroso, [The Tail at Scale](https://research.google/pubs/the-tail-at-scale/).
- Ben Maurer, [Fail at Scale](https://queue.acm.org/detail.cfm?id=2839461) (ACM Queue).
- Marc Brooker, [Fixing retries with token buckets and circuit breakers](https://brooker.co.za/blog/2022/02/28/retries.html).
- Netflix, [concurrency-limits](https://github.com/Netflix/concurrency-limits).
