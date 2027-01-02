# Autoscaling Simulator

!!! abstract "In one minute"
    Autoscaling looks like a thermostat: measure CPU, add instances when it is high, remove them when it
    is low. In practice the loop has delays everywhere. The metric is averaged and arrives late, new
    instances take minutes to boot, and CPU stops at 100% during an overload, so the scaler cannot see how
    far behind it is. This lab runs a full day of traffic, with a morning ramp, an optional spike and
    noise, against a target-tracking autoscaler, and lets you add predictive scaling that pre-warms from
    yesterday's curve. You can see the four classic behaviors: flapping, under-provisioning during a spike,
    the cost of headroom, and why predictive scaling fixes the morning ramp but not a surprise spike.

## The model

Time advances in one-minute steps over 24 hours. **Demand** follows a daily curve: a quiet night at 15%
of peak, a morning ramp centred on 08:00 (the *Morning ramp* slider sets how long it takes to go from 10%
to 90% of the rise), a midday hump, a smaller evening hump, and a decline from about 22:00. Optional
smoothed noise and a 45-minute spike at 15:00 come on top.

Each **instance** serves up to 100 requests/s at 100% CPU. Requests above the serving capacity are
**dropped**. Latency uses a rough single-queue approximation, labelled as such on the chart:

$$
\text{latency} \approx \frac{\text{service time}}{1 - \rho}, \qquad \text{service time} = 10 \text{ ms}
$$

capped at 500 ms when the fleet is overloaded. It is there to show the shape (flat, then a hockey stick),
not to predict real numbers; see the [Queueing & Latency lab](queueing.md) for the real thing.

The **autoscaler** is target tracking on CPU, as in AWS target tracking policies or the Kubernetes
Horizontal Pod Autoscaler. Every minute it:

1. reads the average CPU of the last *Metric window* minutes, one minute late;
2. computes the fleet size that would bring CPU back to the target (formula below), and does nothing if
   observed CPU is within ±10% (relative) of the target, like the HPA's default tolerance
   ([configurable per HPA](https://kubernetes.io/docs/tasks/run-application/horizontal-pod-autoscale/#tolerance),
   stable since Kubernetes 1.37);
3. clamps to the min and max instance counts and to the *Max step per action*;
4. **scales out** by launching instances that serve only after the *warm-up* (and are billed while they
   boot), or **scales in** by removing instances at once, but only if nothing is launching and the
   *Scale-in cooldown* has passed since the last action.

$$
\text{desired} = \left\lceil \text{instances} \times \frac{\text{observed CPU}}{\text{target CPU}} \right\rceil
$$

**Predictive scaling** keeps at least enough instances for the highest demand that yesterday's curve shows
over the next warm-up + 10 minutes. In this lab yesterday's curve is today's curve without noise or spike,
which makes the forecast perfect for the daily pattern and blind to the spike. Real forecasts are less
accurate.

## The lab

<div class="sd-lab" id="lab-autoscaling"></div>

## How to use

- The four charts share a 24-hour axis. The top chart shows demand (red) against serving capacity (blue);
  the light band above capacity is capacity still warming up. The second compares actual CPU with what the
  autoscaler sees. The bottom chart shows instance counts and dropped requests.
- Each run simulates **both** policies on the same traffic. The table compares them and the checkbox
  chooses which one is charted and summarized in the cards.
- *Replay the day* animates the timeline. *Reseed noise* draws a different noise pattern; the numbers below
  are for the default seed (7).
- Cost is in **instance-hours**, counting booting instances. Two references help you judge it: a fixed
  fleet sized for the day's peak at the target, and a perfect-foresight fleet with no warm-up.

## Experiments

1. **A calm day.** With the defaults (60% target, 5-minute window, warm-up and cooldown, ±3% noise) the
   reactive scaler makes about 33 scale-outs and 17 scale-ins, never drops a request, and averages 59%
   CPU. It uses about 1,420 instance-hours: close to the perfect-foresight 1,407 and 44% less than the
   2,544 of a fixed fleet sized for the peak. That gap is the whole business case for autoscaling.
2. **Flapping.** Press *Preset: flapping* (±10% noise, a 1-minute window, no cooldown). The scaler now
   reacts to every noise blip: about 346 scale-outs, 248 scale-ins and 199 direction reversals in a day.
   Worse, it drops 0.9% of requests across 110 minutes: it removes instances the moment CPU dips, the next
   blip pushes CPU up, and the replacements need 5 minutes to boot. Set the cooldown back to 5 minutes:
   drops disappear and reversals fall to about 156. Set the window back to 5 minutes as well: about 66
   reversals, and cost falls from about 1,572 to 1,448 instance-hours. Scale in slowly; scale out fast.
3. **A spike with slow boots.** Press *Preset: spike, slow boot* (+100% for 45 minutes at 15:00, 15-minute
   warm-up). Demand doubles within two minutes, but new capacity arrives 15 minutes after the scaler
   reacts: the reactive scaler drops requests for 16 minutes, 0.5% of the whole day's traffic. Predictive
   scaling does not help (it did not see the spike yesterday). Set the warm-up to 2 minutes: drops last only
   3 minutes (0.06%), but the fleet now overshoots to the 300-instance maximum, because CPU is pinned at
   100% and the averaged, delayed metric keeps asking for more after enough capacity is already on its way.
   Back at 15 minutes, set the target to 40%: no drops at all, for about 49% more instance-hours (2,243
   against 1,507). Headroom is the only defence against a spike faster than your boot time.
4. **The target-utilization trade-off.** Back at the defaults, move *Target CPU*. At 40% the day costs
   about 2,137 instance-hours with an approximate p99 of 19 ms. At 60% it is 1,420 and 36 ms. At 80% it is
   1,074 instance-hours, but the p99 rises to about 175 ms and a few requests are dropped on the morning
   ramp. At 90% it is 946 instance-hours, 0.3% of requests are dropped (2.3% between 06:00 and 10:00) and
   the p99 is in overload. Each step up in target buys less money and costs more latency, which is the
   queueing hockey stick showing through.
5. **Predictive scaling fixes the morning ramp.** Press *Preset: steep morning ramp* (a 20-minute ramp,
   10-minute warm-up, 70% target). The reactive scaler is always one warm-up behind the ramp: it drops 6.5%
   of the requests between 06:00 and 10:00 and spends 36 minutes dropping. Tick the predictive checkbox:
   capacity rises ahead of the ramp, nothing is dropped, and the day costs about 1,257 instance-hours instead
   of 1,215 (about 3.5% more), the price of booting instances before they are needed. Set the warm-up to 2
   minutes with predictive off: the reactive scaler alone now drops only 0.04% in that window. Predictive
   scaling and fast boots solve the same problem.
6. **Find your own failure.** Try a 15-minute window with a 30-minute warm-up, or a *Max step* of 10%
   during the spike, and explain what you see using the four delays: metric window, metric delay, warm-up
   and cooldown.

## What this teaches

- **Autoscaling is a control loop with lag.** Total reaction time is roughly metric delay + half the window
  + evaluation interval + warm-up. Demand that changes faster than that must be covered by headroom, by a
  forecast, or by load shedding ([Capacity, Performance & Cost](../operations/capacity-cost.md)).
- **Scale out fast, scale in slowly.** Cooldowns, longer scale-in windows and tolerance bands prevent
  flapping. Flapping is not just untidy: removed capacity takes a full warm-up to come back.
- **CPU saturates, demand does not.** During an overload CPU reads 100% however far behind you are, so a
  target tracker can only multiply the fleet by 100/target per step and then overshoots once the delayed
  metric catches up. Scaling on request rate or queue depth avoids that blind spot
  ([Observability](../operations/observability.md)).
- **The target is a business decision.** A lower target pays for latency headroom and spike absorption; a
  higher one saves money until the queueing curve turns up ([Queueing & Latency lab](queueing.md),
  [Concurrency & Queueing Theory](../foundations/concurrency-queueing.md)).
- **Predictable load should be scheduled, not chased.** Daily ramps, batch jobs and known events (a launch,
  a sale) are better served by scheduled or predictive scaling than by reaction; see
  [Ticket Booking](../case-studies/ticket-booking.md) for planned peaks.
- **Autoscaling does not replace overload protection.** When capacity is behind, something must decide
  which requests to drop. Pair autoscaling with load shedding and retry budgets
  ([Resilience Patterns](../patterns/resilience.md), [Retry Storms lab](retry-storm.md)) and with static
  stability for dependency failures.

## Check yourself

??? question "Instances take 8 minutes to boot and demand can grow 20% in 5 minutes. What target utilization keeps you safe with a purely reactive scaler?"
    You must survive roughly a reaction time of metric delay + window + boot, say 10–15 minutes, on the
    capacity you already have. Demand can grow about 40–60% in that time, so CPU must stay below roughly
    100% / 1.5, about 65%, before counting any latency SLO; for a latency SLO you would go lower, or add
    predictive or scheduled scaling for the predictable part.

??? question "Why does a short scale-in cooldown cause dropped requests, not just extra scaling actions?"
    Removing instances is instant but adding them back takes a full warm-up. If noise makes CPU dip, the
    scaler removes capacity; when CPU rises again the new instances are still booting, so the remaining
    fleet is overloaded for that warm-up period.

??? question "During an overload, CPU reads 100% whether demand is 1.1x or 3x capacity. What does that do to a target-tracking autoscaler?"
    It underestimates the needed fleet: with a 60% target it can grow the fleet by at most 100/60 ≈ 1.67x per
    evaluation. Several rounds are needed for a big spike, each delayed by the metric window, and once
    capacity arrives the stale metric can overshoot. Request rate per instance or queue depth are better
    scaling signals for spiky load.

??? question "Predictive scaling removed every drop on the morning ramp but cost about 3.5% more. Where does that cost come from, and when is it not worth it?"
    It boots instances before they are needed (forecast look-ahead plus warm-up), and those instances are
    billed while idle or underused. It is not worth it when load has no repeatable pattern, when boots are
    fast enough for reactive scaling to keep up, or when forecast errors are large enough to over-provision
    regularly.

??? question "Why compare against a fixed fleet sized for the peak?"
    It is what you pay without autoscaling, so it bounds the savings. It also has no warm-up risk: if your
    daily peak-to-trough ratio is small, or a burst is faster than any boot time, a fixed fleet (or a high
    minimum) can be the right answer.
