# Tail Latency, Fan-out & Hedged Requests

!!! abstract "In one minute"
    A search, feed or analytics query often fans out to hundreds of leaf servers and can answer only
    when the slowest of them replies. Each leaf might be fast 99% of the time, but the request is the
    **maximum** of N leaf latencies, so rare leaf hiccups become the common case for the user: with a
    1-in-100 slow leaf and a fan-out of 100, about 63% of requests wait for at least one slow leaf. This
    lab simulates that effect and the three mitigations from Dean and Barroso's
    [The Tail at Scale](https://research.google/pubs/the-tail-at-scale/) (CACM 2013): hedged requests,
    tied requests and partial ("good enough") results. You can see how much tail each one removes and
    what it costs in extra load or lost completeness.

## The model

Every leaf call has a **body** latency drawn from a lognormal distribution (default median 10 ms,
\( \sigma = 0.3 \), so the body p99 is about 20 ms). With probability \( p \) the call also hits a
**slow outlier** of about one second: a garbage-collection pause, a compaction, or a long queue
behind a large request. The *Outliers that strike while queued* slider decides where outliers happen:
before the request starts executing (queueing) or in the middle of execution (a GC pause).

A request sends one call to each of N leaves and completes when the last one replies:

$$
L_{\text{request}} = \max(L_1, L_2, \dots, L_N)
\qquad
P(\text{at least one slow leaf}) = 1 - (1 - p)^N
$$

With \( p = 1\% \) and \( N = 100 \), that is \( 1 - 0.99^{100} \approx 63.4\% \), the figure from
the paper. Another way to say it: the request's median is the leaf's
\( 0.5^{1/N} \) quantile, which for N = 100 is the leaf p99.3.

The lab compares four ways of running the same request, on the same random draws:

| Strategy | What the client does | What it costs |
|---|---|---|
| Wait for all N | one call per leaf, wait for the slowest | nothing extra; the tail is the max of N |
| Hedged requests | if a leaf has not answered after its p95 latency (configurable), send a backup to another replica; take whichever answers first | extra requests equal to the share of calls slower than the trigger: about 5% at p95 |
| Tied requests | send to two replicas at once (the second copy 1 ms later); whichever **starts** first tells the other to drop its copy | a second message per leaf, but almost no duplicate execution; only helps outliers that happen *before* execution |
| Partial results | return as soon as k of the N leaves have answered | no extra load; the answer is missing \( (N-k)/N \) of its inputs |

A hedged leaf stays slow only if its backup is slow too, so the per-leaf outlier probability drops
from \( p \) to roughly \( p^2 \) as long as the hedge fires well before the outlier would have finished.
The table shows that model next to the simulated share, and the dashed curve on the right-hand chart
plots it.

## The lab

The left chart is a percentile plot: the y axis counts "nines" (p90, p99, p99.9), so the tail gets as
much room as the median. The table lists each strategy's percentiles, the share of requests held up by
at least one outlier, and the load cost. All strategies replay the same seeded leaf draws, so
differences come from the strategy, not from luck.

<div class="sd-lab" id="lab-tail-latency"></div>

## How to use

- **Fan-out N** is the number of leaves per request. **Slow outlier probability p** and **Outlier delay**
  shape the leaf's tail; **Leaf median** and **Body spread** shape its normal behavior.
- **Hedge after leaf pXX** sets the hedge delay to that percentile of the single-leaf distribution (the
  stat card shows it in milliseconds). **Partial: return after** sets k as a percentage of N.
- Tick the legend boxes to hide strategies. *Reseed* draws a new random sample; the numbers below are for
  the default seed (7).
- The page simulates up to 8,000 requests per setting (fewer at very large fan-out), so p99.9 rests on
  only a handful of requests. Treat the third significant digit as noise.

## Experiments

1. **Reproduce the paper's 63%.** Press *Preset: Tail at Scale* (p = 1%, N = 100). The stat cards show
   63.4% from the formula and about 63% in the simulation. The single leaf has a median of 10 ms, but the
   whole request has a median of about 885 ms and a p99 of about 1.8 s. The request median sits at the
   leaf's p99.3: a percentile that a leaf-level dashboard would call "the tail" is what half of your users
   experience.
2. **Fan-out is the multiplier.** Move *Fan-out N*. At N = 1 the request is just a leaf. At N = 10 about
   9.6% of requests hit an outlier: the median is 16 ms but the p99 is about 1.4 s. At N = 1,000 virtually
   every request is slow (median about 1.45 s). Now set p to 0.1% (1 in 1,000): N = 100 gives 9.5% and
   N = 1,000 gives 63% again. Making outliers ten times rarer only moves the cliff ten times further out,
   which is why large fan-out systems care about each leaf's p99.9 and p99.99.
3. **Hedge at p95: a big win for about 5% more requests.** Back at the preset, read the *Hedged requests*
   row. The hedge fires after 17 ms (the leaf p95) for about 4.9% of calls. The request median falls from
   about 885 ms to 26 ms and the p90 from about 1.4 s to 32 ms. About 1.3% of requests are still held up,
   close to \( 1 - (1 - p^2)^N \approx 1\% \), so at N = 100 the hedged p99 sits right on the edge between
   tens of milliseconds and about a second (press *Reseed* to watch it flip) and the p99.9 stays above a
   second. Set N = 10: the hedged p99 is about 32 ms against 1.4 s without hedging.
4. **Hedge timing is the whole trick.** Set *Hedge after leaf* to p50: extra requests jump to about 50%,
   and the median improves only from 26 ms to 21 ms. Now set it to p99.9: the trigger is about 1.4 s,
   later than most outliers take to finish, so the backup almost never wins. Extra load is under 0.1%, and
   about 60% of requests are still held up. The hedge must fire after the normal body is done (so it
   rarely fires) and well before the outliers end (so it can still win). With exactly 1% outliers the
   leaf p99 itself lands on the boundary, which is why p99 is a fragile trigger here and p95 is the
   paper's suggestion.
5. **Tied requests only beat queueing.** Press *Preset: queueing outliers* (every outlier happens before
   execution). Tied requests now match hedging on outliers (about 1.3% of requests held up) with a lower
   median (21 ms against 26 ms, because the second copy goes out after 1 ms rather than after 17 ms) and
   essentially zero duplicate work: the copy that starts first cancels the other. Then press
   *Preset: GC pauses mid-request*: tied requests are now exactly as slow as the baseline (63% held up),
   because the copy that started has already cancelled its twin before the pause hits. Hedging still works,
   because its backup is a fresh request.
6. **Good enough answers.** At the preset, the partial-results row returns after 99 of 100 leaves. That
   tolerates one slow leaf, but 26% of requests have two or more, so the p90 is still about 1 s. At 98%
   the share drops to about 9%, and at 95% the p99.9 falls to about 24 ms while each answer misses 5% of
   its leaves. That is a product decision, not a technical one: a search page can drop 5% of index shards
   for one query, while a bank balance cannot drop 5% of its ledger.

## What this teaches

- **Fan-out turns rare into normal.** At scale the user-visible latency is set by the leaf's far tail.
  Size latency budgets on leaf p99.9 or p99.99, not on averages; see
  [Concurrency & Queueing Theory](../foundations/concurrency-queueing.md) and the
  [Queueing & Latency lab](queueing.md) for why queues create those tails in the first place.
- **Hedging is cheap only when it is late enough.** A p95 trigger costs about 5% extra load and removes
  almost every outlier from the median and p90. An early trigger multiplies load for little gain, and in a
  real fleet that extra load raises queueing for everyone. The model here assumes extra load does not slow
  leaves down, which holds only while it is small. Hedge only idempotent reads, and budget hedges like
  retries ([Resilience Patterns](../patterns/resilience.md), [Retry Storms lab](retry-storm.md)).
- **Know where your outliers come from.** Tied requests and cancellation remove queueing delay at
  almost no cost but do nothing for pauses during execution. Hedging covers both. Cutting the outliers at
  the source (smaller GC heaps, background work throttling, request size limits) helps every strategy.
- **Partial results trade completeness for latency.** They are standard in search
  ([Search Engine case study](../case-studies/search-engine.md)) and recommendation fan-outs, and they
  must be explicit in the API so callers know an answer is degraded.
- **Measure the right percentile at the right layer.** Leaf dashboards look healthy while users suffer.
  Track latency at the aggregator and per fan-out size ([Observability](../operations/observability.md)).
- **Independence is an assumption.** All of this assumes outliers on different replicas are independent.
  A shared cause (a hot key, a noisy neighbor on the same host, a fleet-wide GC setting) makes the backup
  slow too, and hedging stops helping. Spread replicas across failure and load domains
  ([Load Balancer lab](load-balancer.md)).

## Check yourself

??? question "Each leaf is slow 0.1% of the time. What fan-out makes about 63% of requests slow, and why that number?"
    About N = 1,000. \( 1 - (1 - 1/n)^n \to 1 - 1/e \approx 63\% \) whenever N is about 1/p, so the
    "63% problem" appears whenever the fan-out reaches the reciprocal of the outlier probability.

??? question "Why does hedging at the p95 cost about 5% extra requests, regardless of fan-out?"
    A backup is sent exactly when a call is still outstanding after the leaf's p95 latency, which by
    definition happens for 5% of calls. Fan-out changes how many calls there are, not the fraction that
    gets hedged.

??? question "Why does hedging stop helping when the trigger is later than the outliers?"
    The backup starts at the trigger time and needs at least a normal body latency on top. If the outlier
    finishes before trigger + body, the original reply still arrives first, so the backup only adds load.
    The trigger has to fall between the end of the normal body and the end of a typical outlier.

??? question "Your slow leaves are caused by JVM garbage-collection pauses during request processing. Would tied requests help? What would?"
    No. A tied request cancels its twin as soon as one copy starts executing, so a pause during execution
    is not rescued. Hedged requests help (the backup goes to a replica that is not paused), and so does
    fixing the cause: smaller heaps, a low-pause collector, or taking a server out of rotation before a
    planned collection.

??? question "Why can hedging make things worse during an overload?"
    In overload every leaf is slow, so a large share of calls cross the hedge trigger and the extra
    requests add load to an already saturated fleet, the same feedback loop as a retry storm. Production
    hedging uses a budget (for example at most a few percent of requests) and disables itself when the
    hedge rate climbs.

??? question "A request needs answers from 50 of 50 shards. What design options trade correctness for latency, and which would you choose for a search page versus a checkout?"
    Return after k of N, or after a deadline with whatever has arrived, and mark the response as partial.
    A search results page can tolerate a missing shard for one query; a checkout total or a balance cannot,
    so there you would rather hedge, reduce fan-out (co-locate the data the request needs), or fail fast and
    retry.
