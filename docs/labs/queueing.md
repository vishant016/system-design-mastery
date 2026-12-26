# Lab: Queueing & Latency

!!! abstract "In one minute"
    Whenever requests arrive randomly and servers take variable time, requests queue, and the queue
    grows non-linearly as utilization approaches 100%. For the simplest model (M/M/1), mean response time
    is the service time divided by \( 1 - \rho \): at 50% busy it is 2× the service time, at 90% it is
    10×, at 99% it is 100×. That "hockey stick" is why production fleets run at 40–70% utilization, why
    tail latency explodes before CPU looks saturated, and why a shared queue in front of many servers
    beats separate queues. This lab computes the analytic M/M/c answers and checks them with a seeded
    simulation.

## The model

M/M/c means: Poisson arrivals at rate \( \lambda \) (exponential gaps), exponential service times
with mean \( 1/\mu \), and \( c \) identical servers pulling from one shared FIFO queue. Utilization is

$$
\rho = \frac{\lambda}{c\,\mu}, \qquad \text{stable only if } \rho < 1
$$

**M/M/1** (\( c = 1 \)) has closed forms worth memorizing:

$$
W = \frac{1}{\mu - \lambda} = \frac{1/\mu}{1-\rho}, \qquad
L = \frac{\rho}{1-\rho}, \qquad
P(\text{response} > t) = e^{-(\mu-\lambda)t}
$$

so the p99 response time is \( \ln(100) \approx 4.6 \) times the mean.

**M/M/c** uses the Erlang C formula, the probability an arriving request has to wait. With offered
load \( a = \lambda/\mu \):

$$
C(c, a) = \frac{\dfrac{a^c}{c!}\,\dfrac{1}{1-\rho}}{\displaystyle\sum_{k=0}^{c-1} \frac{a^k}{k!} + \frac{a^c}{c!}\,\frac{1}{1-\rho}},
\qquad
W_q = \frac{C(c,a)}{c\mu - \lambda}, \qquad
W = W_q + \frac{1}{\mu}
$$

The lab computes \( C \) with the numerically stable Erlang B recursion rather than factorials.

**Little's law** ties it together for any stable system, whatever the distributions:

$$
L = \lambda W
$$

The average number of requests in the system equals arrival rate times average time in the system.
If a service handles 2,000 RPS at 50 ms average latency, it has about 100 requests in flight, which
is the number of threads, connections or coroutines it needs.

## The lab

<div class="sd-lab" id="lab-queueing"></div>

The simulation draws exponential inter-arrival and service times from a seeded PRNG, assigns each
request in arrival order to the first server that becomes free (exactly FIFO M/M/c), discards the
first 10% as warm-up, and reports the empirical distribution. The analytic percentiles come from the
exact M/M/c response-time distribution (waiting time plus service time), solved numerically.

## Experiments to try

1. **Draw the hockey stick yourself.** Set \( c = 1 \), \( \mu = 100 \) (10 ms service). Move
   \( \lambda \) through 50, 80, 90, 95, 99. Mean response goes 20, 50, 100, 200, 1,000 ms. The last
   10% of utilization costs more latency than the first 90%.
2. **Tails are worse than means.** At \( \lambda = 80 \) the mean is 50 ms but p99 is about 230 ms,
   4.6× the mean. If your SLO is on p99, the safe utilization is much lower than the mean suggests.
3. **Check Little's law.** At \( \lambda = 90, \mu = 100 \): \( W = 100 \) ms and
   \( L = 90 \times 0.1 = 9 \) requests in the system. Now picture a thread pool of 8: it would
   already be saturated, and you would see rejections or extra queueing that the model does not show.
4. **Pooling beats partitioning.** Set \( c = 4, \mu = 100, \lambda = 320 \) (80% busy). The shared
   queue gives about 17.5 ms mean; the dotted curve (4 separate queues, each getting 80 RPS) gives
   50 ms, the M/M/1 answer. Same servers, same load, about 3× better mean latency, just by letting any
   idle server take the next request. This is why least-connections and power-of-two-choices load
   balancing work (see the [Load Balancer lab](load-balancer.md)).
5. **Big servers vs many servers.** Compare \( c = 1, \mu = 400 \) with \( c = 4, \mu = 100 \), both
   at \( \lambda = 320 \). One fast server: 12.5 ms mean. Four slow ones: about 17.5 ms, because a
   lone request still takes the full 10 ms on a slow server. But the four-server pool keeps working when
   one server dies; the single fast box does not.
6. **Economies of scale.** Set \( c = 32, \mu = 100 \) and \( \lambda = 2{,}900 \) (about 91% busy).
   Mean response is only about 11.6 ms, close to the bare 10 ms service time. Large pools can run hot
   safely; small pools cannot. This is the statistical-multiplexing argument for shared fleets and
   bigger cells.
7. **Overload is not "a bit slower".** Set \( \lambda \) above \( c\mu \), for example 110 with
   \( c = 1, \mu = 100 \). The analytic model says infinity. In the simulation, increase simulated
   requests from 20K to 100K: the mean keeps growing (roughly 9 s to 49 s) because the queue never
   drains. Real systems need admission control, load shedding or backpressure here; see
   [Resilience Patterns](../patterns/resilience.md).
8. **How much data does a p99 need?** At \( \lambda = 80 \), set 1,000 simulated requests and press
   *Reseed* a few times: p99 swings between roughly 100 and 270 ms. At 100K requests it settles near
   230 ms. Queue latencies are strongly correlated (one burst delays many requests), so tail estimates
   from short load tests or small dashboard windows are noisy.

## What this teaches about real systems

- **Do not plan for 100% utilization.** Capacity estimates (see the
  [Estimation Calculator](estimation-calculator.md)) tell you the load; queueing tells you how much
  headroom you need to meet a latency SLO. For small pools that is often 50–70% target utilization.
- **Latency is a function of load, not a constant.** A dependency that is "10 ms" at noon can be
  100 ms at the evening peak with no code change. Load tests must measure latency at the utilization
  you will actually run.
- **Reduce variance as well as mean.** Real service times are often more variable than exponential
  (garbage-collection pauses, cache misses, large requests). The Pollaczek–Khinchine formula for
  M/G/1 says waiting time scales with \( (1 + C_s^2)/2 \), where \( C_s \) is the coefficient of
  variation of service time. Splitting large requests or separating slow traffic into its own pool
  helps more than raw speed.
- **Bound your queues.** An unbounded queue converts overload into unbounded latency and memory.
  Set queue limits, deadlines and timeouts so excess work is rejected quickly instead of served late.

## Related reading on this site

- [Concurrency & Queueing Theory](../foundations/concurrency-queueing.md) for the full concept page.
- [Capacity, Performance & Cost](../operations/capacity-cost.md) and [Observability](../operations/observability.md).
- [Load Balancing](../building-blocks/load-balancing.md) and [Queues, Pub/Sub & Logs](../building-blocks/messaging.md).
- Case studies: [LLM Inference Platform](../case-studies/llm-serving.md) (batching and GPU queueing),
  [Ticket Booking](../case-studies/ticket-booking.md) (virtual waiting rooms).
