# Lab: Availability Calculator

!!! abstract "In one minute"
    A request succeeds only if every component on its path works, so availabilities in **series
    multiply** and the composite is always worse than the weakest link. Redundancy works the other way:
    replicas in **parallel multiply their unavailabilities**, so two 99% replicas give 99.99%, if their
    failures are independent. This lab lets you build a dependency chain with series stages and
    replicated stages (including "k of n must be up" quorums), see the nines and downtime, and then
    turn an SLO into an error budget and a burn rate you can alert on.

## The math

For a component with availability \( A \), unavailability is \( U = 1 - A \). Annual downtime is
\( U \times 365 \times 24 \) hours: 99.9% allows about 8.8 hours a year or 43 minutes per 30 days;
99.99% allows about 53 minutes a year. "Nines" is \( -\log_{10} U \).

**Series** (all required):

$$
A_{\text{series}} = \prod_{i=1}^{k} A_i \qquad\Rightarrow\qquad U_{\text{series}} \approx \sum_i U_i \text{ when all } U_i \text{ are small}
$$

Ten dependencies at 99.9% each give \( 0.999^{10} \approx 99.0\% \): ten times the downtime of any
single one.

**Parallel** (any one of \( n \) suffices):

$$
U_{\text{parallel}} = \prod_{i=1}^{n} U_i \qquad\text{e.g. } (0.01)^2 = 10^{-4}
$$

**k of n** (a stage that needs at least \( m \) of \( n \) identical replicas up, such as a quorum or a
fleet sized N+1):

$$
A_{m\text{-of-}n} = \sum_{i=m}^{n} \binom{n}{i} A^{i} (1-A)^{n-i}
$$

**Error budgets.** An SLO of \( S \) over a window leaves an error budget of \( 1 - S \) of requests
(or of time). The **burn rate** is how fast you spend it:

$$
\text{burn rate} = \frac{\text{observed error rate}}{1 - S}
$$

Burn rate 1 spends exactly the whole budget over the window. Burn rate 10 spends a 30-day budget in
3 days.

## The lab

<div class="sd-lab" id="lab-availability"></div>

Each row is a stage in series. "Replicas" is how many identical copies the stage has and "Need up" is
how many must be healthy for the stage to work: 1 means plain redundancy, 2 of 3 means a quorum or an
N+1 fleet. All math assumes **independent** failures; see experiment 6 for why that assumption is the
most dangerous number on the page.

## Experiments to try

1. **Find the weakest link.** Load *3-tier web app*. The composite is about 99.82%, below every
   single component. The weakest stage is the single cache marked as a hard dependency (99.9%).
   Change its replicas to 2: the composite rises from about 99.82% to about 99.92%, roughly
   cutting annual downtime from about 15.5 hours to under 7. Then ask the real question: can
   the app serve (slower) from the database when the cache is down? If so, delete the cache row: a
   soft dependency does not belong in the availability chain.
2. **Redundancy beats better hardware.** Take the app servers row (99.5%, 2 of 3). Raise the
   per-server availability to 99.9%, note the result, then instead go back to 99.5% and raise replicas
   to 4 (need 2). Adding cheap capacity headroom usually beats buying more reliable boxes.
3. **Quorums cost availability.** Load *Multi-AZ database*. The DB stage needs 2 of 3 replicas.
   Change "Need up" to 1 (any replica, like an asynchronous read replica) and to 3 (synchronous
   replication to all). Majority quorums sit in between: they tolerate one failure while keeping
   strong consistency. That is the availability side of the trade-off you will see in
   [Quorum Explorer](quorum.md).
4. **Active-active multi-region.** Load *Multi-region active-active*. Two 99.9% regions in parallel
   give 99.9999% for the region stage, so the composite is now limited by global DNS and the global
   config store. The lesson: once you replicate regions, the **global** components (DNS, control
   plane, deploy system, identity) become your availability ceiling.
5. **Microservice fan-out.** In part 2, set N to 30 dependencies at 99.9%. A request that calls 30
   services synchronously is up only about 97% of the time. Now try 99.99% each. This is why
   high-fan-out architectures need timeouts, fallbacks and caching of dependency results.
6. **Correlated failure.** Set two parallel replicas at 99% each: the lab shows 99.99%. In reality
   both replicas may share a power feed, a bad config push or a kernel bug; then they fail together and
   the true number is close to 99%. Real availability is bounded by the most likely **common-mode**
   failure, which is why deployments are staged per zone and per region.
7. **Error budget.** In part 3, keep SLO 99.9% over 30 days. The budget is 43.2 minutes of full
   downtime. Enter an error rate of 0.5%: burn rate 5× exhausts the budget in 6 days. Enter 1.44%:
   burn rate 14.4×, the classic fast-burn paging threshold. Then change the SLO to 99.99% and notice
   that the same incident is now a page-worthy emergency.

## What this teaches about real systems

- **Your availability is at most that of your critical-path dependencies multiplied together.** Map
  the synchronous call graph before promising an SLA. A 99.99% promise on top of three 99.95%
  dependencies is arithmetic you cannot win.
- **Turn hard dependencies into soft ones.** Caches, recommendation services, personalization and
  analytics should degrade gracefully instead of failing the request. Removing a stage from the chain is
  worth more than adding a nine to it.
- **Redundancy only helps for independent failures.** Spread replicas across failure domains (hosts,
  racks, zones, regions), and roll out changes one domain at a time so a bad deploy cannot take out
  every replica at once.
- **SLOs are a budget, not a target to exceed.** A team that is far under budget is moving too
  slowly; one that burns it early should freeze risky launches. Burn-rate alerts page on how fast the
  budget is disappearing rather than on raw error spikes, which cuts noise.

## Related reading on this site

- [Availability, SLIs, SLOs & SLAs](../foundations/availability-slos.md) and
  [SRE Practices](../operations/sre.md).
- [Resilience Patterns](../patterns/resilience.md) (timeouts, fallbacks, bulkheads) and
  [Multi-Region & Cell-Based Architecture](../patterns/multi-region-cells.md).
- [Replication](../building-blocks/replication.md) and [Failure Modes & Detection](../distributed/failure-modes.md).
- Case studies: [Payment System](../case-studies/payment-system.md),
  [Notification System](../case-studies/notification-system.md).

## Further reading

- Google SRE book, *Embracing Risk*: <https://sre.google/sre-book/embracing-risk/>
- Google SRE workbook, *Alerting on SLOs* (burn-rate alerting): <https://sre.google/workbook/alerting-on-slos/>
