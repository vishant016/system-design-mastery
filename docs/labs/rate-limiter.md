# Rate Limiter Algorithms

!!! abstract "In one minute"
    Five classic rate limiting algorithms receive the **same seeded, bursty traffic** and you see, side by
    side, what each one lets through. Fixed windows are cheap but let roughly **twice the limit** through when
    a burst straddles a window boundary. Sliding logs are exact but store one timestamp per request. The sliding
    window counter approximates the log with three numbers. Token buckets deliberately allow bursts up to their
    capacity; leaky buckets smooth output to a constant rate by adding queueing delay. Picking one is a
    choice about burst tolerance, precision, memory per client and latency.

## The five algorithms in brief

Let \( L \) be the allowed requests per window of length \( W \) (the lab uses \( L = \text{limit} \times W \)),
\( C \) the bucket capacity and \( r \) the refill (or leak) rate.

| Algorithm | Decision rule | State per client | Worst case in any span of length \( W \) |
|---|---|---|---|
| Fixed window | count requests in \( [kW, (k+1)W) \); reject when count \( = L \) | window id + counter | \( 2L \) (end of one window + start of the next) |
| Sliding log | keep timestamps of accepted requests in \( (t-W, t] \); reject when there are \( L \) | up to \( L \) timestamps | exactly \( L \) |
| Sliding window counter | estimate = previous count \( \times \) (overlap fraction) + current count | 2 counters + window id | roughly \( L \); can overshoot slightly because it assumes the previous window was uniform |
| Token bucket | tokens refill at \( r \)/s up to \( C \); each request spends one | tokens + last refill time | \( C + rW \) |
| Leaky bucket (queue) | queue of size \( C \) drains at \( r \)/s; reject when full | up to \( C \) queued requests | \( rW + 1 \) reach the backend, at the cost of queueing delay up to \( C / r \) |

The sliding window counter's estimate at time \( t \), a fraction \( f \) of the way through the current window, is:

$$
\hat{n}(t) = n_{\text{prev}} \cdot (1 - f) + n_{\text{cur}}
$$

and a request is admitted when \( \hat{n}(t) + 1 \le L \). The token bucket admits a burst of up to \( C \) and then a
sustained \( r \) per second, so the number of requests admitted in any interval of length \( \Delta \) is bounded by:

$$
A(\Delta) \le C + r \Delta
$$

## The lab

Every limiter sees the identical request stream: a Poisson background at the steady rate plus periodic bursts.
Bars are request counts per 100 ms (accepted below, rejected stacked on top). The shaded region marks the busiest
1-second span of traffic that actually **reached the backend**; for the leaky bucket that is measured at the
moment requests leave the queue, not when they arrive.

<div class="sd-lab" id="lab-rate-limiter"></div>

## Experiments to try

1. **The boundary double-burst.** Click *Preset: boundary attack*. Each burst of 20 is centered on a window
   boundary (offset 0, spread 0.2 s). Look at the fixed window row: around 3 s, 6 s and 9 s it accepts about 10
   requests just before the boundary and 10 just after, so its busiest 1-second span is about **20**, twice the
   limit. The sliding log never exceeds 10. This is the classic weakness of fixed windows.
2. **Move the burst away from the boundary.** Drag *Burst offset* to 0.5 s. The fixed window's peak drops toward
   the limit because the burst now lands inside one window. The bug only shows up when bursts and window edges
   align, which is exactly what a determined client (or a fleet of cron jobs firing at :00) does.
3. **Approximation error.** Compare the sliding window counter with the sliding log in the boundary attack. The
   counter usually lets a few more requests through than the exact log (peak around 12–13 instead of 10) because it
   assumes the previous window's requests were spread evenly. Cloudflare reported that this approximation is
   accurate enough in practice for a tiny fraction of the memory.
4. **Bursts are a feature of token buckets.** Click *Preset: big bucket* (capacity 30, rate 10/s). The token
   bucket accepts whole bursts of 30 and its busiest second reaches about 33, while the sustained rate stays at
   10/s. Now set capacity to 1: the token bucket behaves like a strict pacer and rejects most of each burst.
5. **Smoothing costs latency.** In the same preset, read the leaky bucket's bound column: it accepts almost as
   much as the token bucket, but the backend never sees more than about 10 per second. The price is queueing delay
   of up to \( C / r \) = 3 seconds. That is fine for a background job queue and unacceptable for an interactive API.
6. **Steady overload.** Click *Preset: steady overload* (18 req/s against a 10/s limit). All algorithms converge to
   accepting roughly 10/s (about 50–60%); the differences between them matter at the edges of bursts, not in
   steady state.
7. **Memory per client.** Raise the limit to 30, the window to 4 s and the steady rate to 30 req/s. The sliding log
   now stores up to 120 timestamps per client. The other algorithms keep 2–3 numbers each, apart from the
   requests waiting in the leaky bucket's queue. Multiply by 10 million clients to see why large
   systems rarely use exact logs.
8. **Reseed.** Click *Reseed traffic* a few times. The exact numbers move, but the ranking of peaks (fixed window
   highest under boundary bursts; log and leaky bucket at the limit) is stable. Trust patterns, not single runs.

## What this teaches about real systems

- **Say what you are limiting.** "100 requests per minute" is ambiguous until you specify the algorithm. A fixed
  window allows 200 in a 2-second span across a minute boundary; a token bucket with capacity 100 allows 100 at
  once and then 100/min. Clients and downstream capacity planners need the burst bound, not just the average.
- **Token bucket is the default for APIs** because it separates two knobs you care about: sustained rate and
  tolerated burst. Most API gateways and cloud APIs document their limits in exactly these terms.
- **Leaky bucket (as a queue) is a shaping tool**, not an admission tool: use it where the downstream has a hard
  throughput ceiling and can tolerate delay (outbound email, webhook delivery, calls to a partner API).
- **Memory dominates at scale.** With millions of keys, the difference between 16 bytes and 8 KB per client
  decides whether the limiter fits in one Redis node. The sliding window counter is the usual compromise.
- **Distributed limiting adds its own errors.** This lab runs one limiter. In production, N gateway instances
  either share counters (a Redis round trip per request, plus races unless you use atomic scripts) or each enforce
  \( L/N \) locally (unfair when traffic is uneven across instances). See the case study for the trade-offs.
- **Rejection is only half the design.** Return `429` with `Retry-After`, make clients back off with jitter, and
  decide whether to fail open or closed when the limiter store is down.

## Related pages

- [Rate limiting](../building-blocks/rate-limiting.md): the concept page, including distributed designs.
- [Design a distributed rate limiter](../case-studies/rate-limiter.md): the full case study.
- [Resilience patterns](../patterns/resilience.md): load shedding, backpressure and retries.
- [API gateway, service discovery and mesh](../building-blocks/gateway-discovery.md): where limiters usually live.
- [Queueing and latency lab](queueing.md): why the leaky bucket's queue adds delay.
