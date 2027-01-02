# Retry Storms & Circuit Breakers

!!! abstract "In one minute"
    A service runs comfortably at 80% of capacity. A dependency slows down for four seconds, a queue builds,
    some requests time out, and clients retry them. The trigger ends, yet the service **never comes back**:
    the retries alone now exceed capacity, so the queue stays full, every response arrives after its client
    gave up, and goodput sits near zero. That is a **metastable failure**: the system has a healthy stable
    state and a broken stable state, and a transient push moves it from one to the other. This lab replays
    the same seeded workload against five client policies (no retries, immediate retries, exponential backoff
    with full jitter, a retry budget and a circuit breaker) so you can see which ones recover and why.

## The model

Fresh requests arrive as a Poisson process at rate \( \lambda \) (the *base load*, a percentage of the
capacity \( C = 100 \) requests/s). One server works through a FIFO queue at \( C \) requests/s and holds
at most \( Q \) waiting requests; a request that finds the queue full is rejected immediately. Every attempt
carries a client timeout \( T \). The server does **not** know when a client has given up, so it keeps
working on requests nobody is waiting for any more. That wasted work is the engine of the storm.

At \( t = 10 \) s a **trigger** hits for a few seconds: either the capacity drops (a slow dependency, a GC
pause, a noisy neighbor) or extra traffic arrives (a spike). Then everything returns to normal, and the
question is whether the system does too.

### Retry amplification

If every attempt fails and each request may be retried \( k \) times, the load the server is offered is

$$
\lambda_{\text{offered}} = \lambda \,(1 + k)
$$

With \( \lambda = 80 \) and \( k = 3 \) that is 320 requests/s against a capacity of 100. A retry budget that
allows retries up to a fraction \( b \) of fresh traffic caps the same quantity at

$$
\lambda_{\text{offered}} \le \lambda \,(1 + b)
$$

which is 88 requests/s for \( b = 10\% \): still below capacity, so the backlog drains.

### When does the broken state sustain itself?

The bad state is self-sustaining when two conditions hold at once:

$$
\lambda\,(1 + k) > C \qquad \text{and} \qquad \frac{Q}{C} > T
$$

The first says that retries alone can keep the server saturated. The second says the queue can hold more
than one timeout's worth of work, so a full queue means every response comes back after its client has
already left. Break either condition and the storm cannot persist: cap amplification (budgets, breakers),
or make sure stale work is not done (bounded queues shorter than the timeout, deadline propagation).

### The five policies

| Policy | On a failed attempt | What limits the damage |
|---|---|---|
| No retries | give up | nothing to amplify; users see the failures |
| Immediate retries | retry on the next tick, up to \( k \) times | nothing: worst case \( (1+k)\times \) load |
| Backoff + full jitter | wait \( U\!\left(0, \min(\text{cap}, \text{base} \cdot 2^n)\right) \) before retry \( n \) | spreads retries in time; does **not** reduce how many are sent |
| Retry budget | retry only if a token is available; each fresh request adds \( b \) tokens | at most \( b \) extra load, whatever happens |
| Circuit breaker | immediate retries while closed; opens when the failure rate in a 2 s window crosses the threshold | while open, calls fail locally and the server drains; half-open sends a few probes |

The circuit breaker opens for 3 s once at least 20 calls in the last 2 s were seen and the failure share
reaches the threshold. After 3 s it lets 5 probes through: if all succeed it closes, and if any fails it
opens again.

## The lab

The four charts share a time axis; the shaded band is the trigger. **Offered load** counts every attempt,
including retries. **Goodput** counts requests answered before their timeout. **Response time** is the p95
of the server's actual response times, so you can see it cross the client timeout. The strip at the bottom
shows the circuit breaker's state. Press *Replay timeline* to watch it unfold.

<div class="sd-lab" id="lab-retry-storm"></div>

## Experiments to try

1. **The storm.** Start with the default settings (80% base load, capacity drops by half for 4 s, 1 s timeout,
   3 retries). Immediate retries and backoff both end up *stuck*: offered load sits near 320 requests/s, the
   queue is pinned at its limit, response time is about 10 s against a 1 s timeout, and goodput is close to
   zero for the remaining 45 s. The no-retry client, the retry budget and the circuit breaker all recover.
   The trigger is identical; only the client policy differs. Note that the budget recovers more slowly than
   no retries at all: it still adds up to 10% load while the backlog drains.
2. **It depends on the load you were at.** Lower *Base load* to 50% with the same trigger. Every policy
   recovers, because the queue never grows past one timeout's worth of work. Metastable failures hide in
   systems that look fine; the vulnerability is the combination of high utilization and a retry policy,
   which no dashboard shows until the trigger arrives.
3. **Find the tipping point.** Back at 80%, set *Trigger duration* to 2 s: everything recovers. At 3 s you
   are on the edge: press *Reseed* a few times and most seeds tip immediate retries into the stuck state,
   while some recover. At 4 s almost every seed tips over. A one-second difference in a transient decides between a
   blip and an outage that lasts until someone intervenes (shedding load, restarting, or blocking clients).
4. **Backoff moves the tipping point, but does not remove it.** Click *Preset: tipping point* (40% load, a
   3 s, 80% capacity drop). At the default seed immediate retries collapse while backoff with jitter recovers, because
   its retries arrive spread out after the queue has started draining. Reseed a few times. Now return to the
   storm preset: backoff is stuck just like immediate retries, because once every attempt fails, each request
   still sends \( k + 1 \) attempts. Backoff controls *when* retries arrive, not *how many*.
5. **Fewer retries are not enough.** In the storm preset set *Max retries* to 1. Amplification halves to
   2x, but 2 × 80 = 160 still exceeds 100, so the system stays stuck. Now set *Retry budget* to 50%:
   the budget policy becomes stuck too, because 1.5 × 80 = 120 > 100. A budget protects you only while
   \( \lambda (1 + b) < C \); 10% is a common default for a reason.
6. **Bounded queues are a resilience feature.** Click *Preset: bounded queue* (limit 50 = 0.5 s of work,
   shorter than the 1 s timeout). Every policy recovers. Requests that would have waited too long are
   rejected immediately, and the ones that are admitted are answered in time, so no work is wasted. Long
   queues in front of a server with a short client timeout are a classic setup for metastability.
7. **Deadline propagation.** Click *Preset: deadline propagation*: the server now skips requests whose
   deadline has already passed. Even immediate retries recover, because the server spends its capacity only on
   requests someone is still waiting for. This is why gRPC propagates deadlines and why servers should check
   them before starting expensive work.
8. **What the breaker costs.** In the storm preset, read the breaker row: it recovers within a few seconds
   but fails a few hundred requests fast while it is open, so its user success rate (about 92%) is slightly
   below the no-retry client's. Raise *Breaker opens at* to 90%: it trips later and takes a little longer
   to recover. A breaker trades a short burst of fast failures for not feeding the fire.

## What this teaches about real systems

- **Retries are load.** Every retry policy is a load multiplier on the dependency you are calling, applied
  exactly when that dependency is least able to absorb it. Budget retries per client (a token bucket that
  allows retries up to about 10% of requests) and retry at one layer of the stack only; retries at three
  layers multiply to \( (1+k)^3 \).
- **Backoff and jitter solve a different problem.** They spread retries out, which prevents synchronized
  waves and helps short contention, but in a sustained overload they still deliver every retry eventually.
  Pair them with a budget or a breaker.
- **The trigger is not the cause.** Postmortems of metastable outages usually find an unremarkable trigger
  (a deploy, a brief network blip, a cache flush) and a sustaining effect (retries, cache misses, work on
  requests that already timed out). Fix the sustaining effect; you will never remove every trigger.
- **Do not do work nobody is waiting for.** Bounded queues, LIFO or deadline-aware queueing, deadline
  propagation and cancellation all make the server spend capacity only on live requests. In this model,
  any one of them removes the broken stable state.
- **Recovery often needs a load drop.** Once stuck, the system recovers only if offered load falls below
  capacity long enough to drain the backlog. In real incidents that means shedding load, blocking a client,
  or scaling far beyond normal capacity, which is why operators need those levers before the incident.
- **Headroom is a resilience budget.** The same trigger is harmless at 50% utilization and fatal at 80%.
  Capacity planning that targets high utilization should be paired with explicit overload protection.

## Related pages

- [Resilience patterns](../patterns/resilience.md): timeouts, backoff with jitter, retry budgets, circuit breakers, load shedding.
- [Failure modes and detection](../distributed/failure-modes.md): metastable failures, retry storms and cascading failures.
- [Queueing and latency lab](queueing.md): why queues explode near saturation.
- [Rate limiter lab](rate-limiter.md): admission control on the server side.
- [Availability calculator](availability.md): why dependencies multiply risk.
