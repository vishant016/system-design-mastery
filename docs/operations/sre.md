# SRE Practices

!!! abstract "In one minute"
    Site Reliability Engineering treats operations as a software problem with an explicit,
    negotiated reliability target. The SLO defines "reliable enough"; the gap between the SLO and
    100% is an **error budget** that product teams can spend on velocity, and a written **error
    budget policy** says what happens when it runs out. Around that core sit the human systems that
    keep a service healthy: capped toil, humane on-call, structured incident command, blameless
    postmortems, production readiness reviews, and deliberate failure testing. The main trade-off
    is reliability versus speed of change, and SRE's contribution is turning that argument into a
    number both sides agreed to in advance.

## Why it matters

Without an agreed target, reliability arguments are political. The product team wants to ship; the
operations team wants stability; whoever shouts loudest after the last outage wins. Both sides are
partly right, and neither has a way to decide.

SRE resolves this with three moves:

1. **100% is the wrong target.** Users cannot tell 99.999% from 100% when their own Wi-Fi and
   phone are 99% reliable, and every extra nine costs roughly an order of magnitude more effort.
   Pick the target users actually need.
2. **The remainder is a budget, not a failure.** A 99.9% SLO means you are *allowed* 0.1% of bad
   requests. Spend it on launches, experiments and migrations.
3. **Policy is agreed before the crisis.** When the budget is gone, the policy (signed by product
   and engineering leadership) decides what happens, so nobody re-litigates it during an outage.

The definitions of SLI, SLO and SLA and how to choose them are covered in [Availability, SLIs, SLOs
& SLAs](../foundations/availability-slos.md). This page is about running an organization around
them. Google's freely available SRE books are the canonical source: [sre.google/books](https://sre.google/books/).

## Core ideas

### SRE principles in brief

| Principle | What it means in practice |
|---|---|
| Embrace risk | Choose an SLO per user journey; do not over-invest beyond it |
| SLOs drive decisions | Release velocity, on-call load and project priorities all reference the SLO |
| Eliminate toil | Cap manual operational work; automate the rest |
| Monitor symptoms | Page on user-visible SLO burn, not on causes (see [Observability](observability.md)) |
| Automate | Prefer systems that fix themselves over runbooks that humans follow |
| Release engineering | Safe, progressive, reversible change (see [Deployment](deployment.md)) |
| Simplicity | Every feature and dependency is a liability; remove what you can |

SRE is often described, following Google's Ben Treynor Sloss, as what you get when you ask
software engineers to design an operations function. The defining choice is that SREs spend a
large share of their time on engineering, not on tickets, and that the organization holds that
line deliberately.

### SLOs and the error budget policy

**Error budget math.** For a request-based SLO, the budget is \( (1 - \text{SLO}) \times
\text{requests in the window} \). A service that serves 1M requests/day with a 99.9% SLO over 30
days handles 30M requests per window and may fail 30,000 of them. For a time-based SLO, 99.9% over
30 days is 0.001 × 30 × 24 × 60 ≈ **43 minutes** of full outage.

| SLO | Bad requests allowed per 30M | Full-outage minutes per 30 days | Realistic incidents per month |
|---|---|---|---|
| 99% | 300,000 | 432 (7.2 h) | Several medium incidents |
| 99.9% | 30,000 | 43 | One medium incident, or several small ones |
| 99.95% | 15,000 | 22 | One short incident |
| 99.99% | 3,000 | 4.3 | Effectively one fast automated rollback |

The last row is the important one. At 99.99%, a human cannot be paged, open a laptop, and roll back
within budget. You need automated detection and rollback, which changes the architecture. That is
why an SLO is a design input, not a dashboard decoration.

**The error budget policy** is a short document agreed by the service owner, the product owner and
an executive sponsor. It answers "what changes when the budget is spent?" A representative policy,
following the example in the [Google SRE workbook](https://sre.google/workbook/error-budget-policy/):

| Budget state (rolling 4 weeks) | Consequence |
|---|---|
| More than 50% remaining | Normal operation. Ship freely, run experiments, do risky migrations. |
| 0–50% remaining | Extra caution: smaller rollouts, longer bake times, review risky changes. |
| Exhausted | **Feature freeze**: only P0 bug fixes and security fixes ship until the service is back within SLO. Engineering time shifts to reliability work from postmortems. |
| A single incident burned more than 20% | Mandatory postmortem with at least one high-priority action item on the root cause. |
| Exhausted repeatedly in a quarter | Escalate to leadership: revisit architecture, staffing, or the SLO itself. |
| Budget exhausted by a dependency or a shared outage | Policy may grant an exemption; document it, don't silently ignore it. |

Two subtleties separate mature policies from naive ones:

- **The policy also binds the reliability side.** If the service consistently finishes the window
  with 90% of its budget unused, it is over-invested in reliability or the SLO is too loose to be
  useful. Ship faster, or tighten the SLO if users need it.
- **A freeze needs an exit criterion.** "Until the rolling window is back within SLO" can take up
  to four weeks. Many teams add "or until the top postmortem actions are complete," which ties the
  freeze to fixing causes rather than waiting out the calendar.

### Toil and its 50% cap

Google's SRE book defines **toil** as operational work that is manual, repetitive, automatable,
tactical (interrupt-driven), lacks enduring value, and scales linearly with service growth.
Restarting a stuck job every week is toil. Writing the design doc for the fix is not. On-call
response is partly toil; postmortem follow-up engineering is not.

The book sets a cap: **SREs should spend at most 50% of their time on toil** (including on-call
and tickets), and the rest on engineering that reduces future toil or improves the service. When a
team exceeds the cap, the response is structural: hand work back to the developer team, reduce
ticket sources, or invest in automation, rather than hiring more people to do more toil.

Why it is a design concern: toil scales with your system. Suppose provisioning a new tenant takes
30 minutes of manual steps. At 20 tenants a month that is 10 hours of toil, which is fine. At 400
tenants a month it is 200 hours, more than one full-time engineer, and it grows with revenue. If
the tenant onboarding API had been designed self-service from the start, the cost would be zero
at any scale. **Ask in every design review: which operational tasks grow linearly with users,
tenants, regions or services?** Those are the toil generators.

| Toil source | Engineering fix |
|---|---|
| Manual capacity adds | Autoscaling with tested limits ([Capacity](capacity-cost.md)) |
| Manual certificate renewal | Automated issuance and rotation (ACME, service mesh); urgent now that [maximum lifetimes are shrinking](security.md#encryption-in-transit-and-at-rest) |
| Hand-run data fixes after bugs | Idempotent repair jobs, invariant checkers |
| Restarting stuck processes | Health checks plus automatic restart, then fix the leak |
| Per-tenant or per-region setup | Declarative configuration and self-service APIs |
| Noisy, non-actionable alerts | Delete or convert to tickets; alert on SLO burn |

### On-call design

On-call is where reliability meets human limits. A sustainable rotation has four properties:
enough people, a bounded page rate, clear escalation, and time to fix causes.

**Rotation size.** The Google SRE book recommends at least **eight engineers** for a single-site
rotation and **six per site** for a two-site, follow-the-sun rotation, and caps the share of an
SRE's time spent on call at 25%. The math with eight people, one-week shifts, and a primary plus
a secondary: each person is primary one week in eight (12.5%) and secondary one week in eight
(12.5%), so 25% total. Fewer than eight and either the cap breaks or vacations become impossible.
Follow-the-sun across two sites (for example, 12-hour shifts split between Europe and US time
zones) removes most night pages, which is the single biggest improvement to on-call quality.

**Page rate.** The same chapter suggests at most about **two incidents per 12-hour shift**, because
a real incident, including mitigation, root-cause follow-up and writing the postmortem, takes hours
of focused work. Track pages per shift as a team metric. If the median shift has more than two
pages, the alerting or the system needs engineering work, not a tougher on-call engineer.

**Escalation.** Every page has an acknowledgement timeout (commonly 5–15 minutes) after which it
escalates to the secondary, then to the team lead or a manager. Severity determines who else joins
(incident commander, communications lead, other teams). Runbooks are linked from the alert itself
and start with **mitigation steps** (drain the zone, roll back, fail over, shed load), followed by
diagnosis.

**Handoffs and follow-up.** A short written handoff at each shift change covers open incidents,
ongoing risks, and noisy alerts. Time to fix the causes of pages is scheduled, not squeezed in.
Many organizations compensate on-call time, either with pay or time off, which is both fair and
a signal of how seriously the organization takes it.

```mermaid
flowchart LR
    A["Alert fires<br/>SLO burn rate"] --> B["Primary on-call<br/>ack within 5 min"]
    B -->|"no ack"| C["Secondary on-call"]
    C -->|"no ack"| D["Team lead or manager"]
    B --> E{"Severity?"}
    E -->|"SEV1 or SEV2"| F["Declare incident<br/>page incident commander"]
    E -->|"SEV3"| G["Handle in hours<br/>ticket and follow-up"]
    F --> H["Comms lead<br/>status page and stakeholders"]
    F --> I["Dependency team<br/>on-call if needed"]
```

### Incident management

Incidents fail for organizational reasons more often than technical ones: everyone debugging,
nobody coordinating; three people making conflicting changes; executives asking for updates in the
war-room channel; nobody telling customers. Incident command, adapted from emergency services'
Incident Command System, fixes this by separating roles.

| Role | Responsibility | Does not |
|---|---|---|
| Incident commander (IC) | Owns the incident: sets priorities, assigns roles, decides, declares severity changes and resolution | Debug hands-on (in larger incidents) |
| Operations lead | Directs the people changing production; the only group touching prod for this incident | Talk to stakeholders |
| Communications lead | Regular internal and external updates (status page, support, execs) on a fixed cadence | Make technical decisions |
| Planning / scribe | Maintains the timeline, tracks hypotheses and actions, files follow-ups, handles handoffs | Change production |
| Subject-matter experts | Join on request to work a specific thread | Freelance changes |

In a small incident one person holds several roles. The point is that the roles exist and are
**explicitly handed over** ("I am now IC" is said out loud and written in the channel).

**Severity levels** should be defined by user impact, not by how scared the team feels:

| Severity | Definition (example) | Response |
|---|---|---|
| SEV1 | Critical user journey down or data loss/corruption for many users; security breach | Page IC and comms immediately; exec notification; public status update within ~30 min |
| SEV2 | Significant degradation (SLO burning fast) or a full outage of a non-critical feature | Page on-call and IC; internal updates every 30–60 min |
| SEV3 | Minor or contained degradation; workaround exists | Handle during business hours; ticket |
| SEV4 | No user impact yet; a latent risk discovered | Ticket, prioritize normally |

Declare early and downgrade freely. An incident declared and closed in 10 minutes costs little; an
undeclared SEV1 that festers for an hour costs a lot.

**Lifecycle.**

```mermaid
stateDiagram-v2
    [*] --> Detected: alert or user report
    Detected --> Triaged: on-call acknowledges
    Triaged --> Declared: impact meets severity bar
    Triaged --> Closed: false alarm
    Declared --> Mitigating: IC assigns roles
    Mitigating --> Mitigating: try rollback, drain, failover
    Mitigating --> Monitoring: user impact stopped
    Monitoring --> Mitigating: impact returns
    Monitoring --> Resolved: stable for agreed period
    Resolved --> Postmortem: within 5 business days
    Postmortem --> Closed: action items tracked
    Closed --> [*]
```

The critical distinction is **mitigated versus fixed**. Mitigation stops user impact (roll back,
fail over, shed load, disable the feature flag). Fixing the root cause happens later, calmly, with
a code review. The most common incident anti-pattern is debugging the root cause while users are
still failing, when a rollback was available in minute five.

**A sample timeline** (all times UTC) shows the metrics you will later compute:

| Time | Event | Metric |
|---|---|---|
| 14:02 | Release reaches 25% of fleet | Impact starts |
| 14:09 | Fast-burn SLO page fires | Time to detect: 7 min |
| 14:12 | On-call acknowledges | Time to acknowledge: 3 min |
| 14:15 | SEV2 declared; IC and comms assigned | |
| 14:18 | Rollout halted, rollback started | |
| 14:26 | Error rate back to baseline | Time to mitigate: 24 min from start |
| 15:30 | Monitoring complete, incident resolved | |
| +3 days | Postmortem reviewed; 4 action items filed | |

### Blameless postmortems

A postmortem is a written record of an incident: impact, timeline, contributing factors, and
actions to prevent recurrence. **Blameless** means you assume everyone acted reasonably given what
they knew at the time, and you look for the system conditions that made the error possible and
likely. "Engineer ran the wrong command" is never a root cause; "the tool accepted a command that
removed far more capacity than intended, with no confirmation or rate limit" is.

The reason is not kindness alone. If people are punished for honest mistakes, they stop reporting
them, and the organization loses the information it needs to improve.

**When to write one.** Agree on triggers in advance. Typical triggers (similar to those in the
SRE book's postmortem chapter): user-visible impact above a threshold, any data loss, an on-call
engineer had to intervene manually (rollback, traffic shift), resolution time above a threshold,
or a monitoring failure (a human, not an alert, discovered the problem).

**Template.**

```text
Title, incident ID, severity, date, authors, status (draft / reviewed / final)

1. Summary            Two or three sentences a VP can read: what broke, for whom, how long.
2. Impact             Users and requests affected, error budget consumed, revenue or SLA
                      impact, data loss (yes/no and scope).
3. Detection          How it was detected (alert, customer, employee); time to detect.
4. Timeline           Timestamped facts from first trigger to resolution, including decisions
                      and who made them. Facts only, no judgement.
5. Contributing factors
                      Technical and organizational conditions, not people. Use "why" chains
                      but expect several causes, not one root.
6. Mitigation and recovery
                      What stopped the impact, and how long each step took.
7. What went well     Practices worth keeping (fast rollback, good runbook).
8. What went poorly   Where process, tooling or design slowed us down.
9. Where we got lucky Near misses: what would have made this much worse.
10. Action items      Each with an owner, priority, ticket, and due date.
                      Prefer: prevent > detect faster > mitigate faster > document.
11. Supporting data   Graphs, logs, links to chat transcript.
```

**Action items are the product.** A postmortem without completed actions is just a story. Track
completion rate (for example, 90% of P0/P1 actions closed within 30 days) as a team metric.
Prefer actions that remove a class of failure ("config pushes are now staged by zone with automated
rollback") over actions that ask people to be more careful ("remind engineers to double-check").

**Share them widely.** Many organizations hold a weekly postmortem review and circulate the best
ones as reading; incidents in one team often reveal latent risks in others.

### Production readiness reviews and launch checklists

A **production readiness review (PRR)** is a structured review before a service goes live or before
an SRE team accepts operational responsibility for it. Google describes PRRs as the gate for SRE
engagement in its [SRE book](https://sre.google/sre-book/evolving-sre-engagement-model/). It is
not a bureaucratic sign-off; it is a check that the service can be operated by someone other than
its authors.

A PRR typically covers:

- **Architecture and dependencies:** a diagram, every dependency with its SLO, and what happens
  when each one fails or is slow. Are timeouts and retries bounded?
- **SLOs and monitoring:** SLIs defined, burn-rate alerts in place, dashboards standardized.
- **Capacity:** load test results, headroom for zone loss, scaling limits, quotas
  ([Capacity, Performance & Cost](capacity-cost.md)).
- **Change management:** progressive rollout, automated rollback, schema change process
  ([Deployment](deployment.md)).
- **Failure handling:** runbooks, a tested failover, backups with a tested restore and known RPO/RTO.
- **Security and data:** threat model, authn/authz, data classification, retention
  ([Security](security.md)).
- **Operational load:** expected pages per week, toil sources, on-call rotation staffed.

A **launch checklist** is the lighter, per-launch version: for a new feature or a big traffic
event, confirm capacity, feature flags and kill switches, a rollback plan, a communication plan,
and who is on call during the launch window. Google's SRE book includes a [sample launch
checklist](https://sre.google/sre-book/launch-checklist/). The section index page has a
[production-readiness checklist](index.md#production-readiness-checklist) you can reuse.

### Chaos engineering and game days

**Chaos engineering** is running controlled experiments that inject failure into a system to build
confidence that it tolerates that failure. The [Principles of Chaos
Engineering](https://principlesofchaos.org/) frame it as an experiment:

1. Define **steady state** with a business-level metric (for example, successful stream starts per
   second), not CPU.
2. Hypothesize that steady state continues when you inject a fault (kill an instance, add 200 ms of
   latency to a dependency, drop a zone).
3. Inject the fault, ideally in production, with a **minimized blast radius** (one host, 1% of
   traffic, one cell) and an **automatic abort** if steady state degrades.
4. Look for a difference between control and experiment groups. A difference is a finding; fix it.

Netflix popularized the practice with [Chaos Monkey](https://netflix.github.io/chaosmonkey/), which
randomly terminates production instances during business hours so that engineers build services
that tolerate instance loss as a matter of course.

**Game days** are scheduled, team-wide exercises: simulate a region failover, a database primary
loss, or a dependency outage, with the on-call team responding as if it were real. They test
people and process as much as software: are the runbooks right, do the dashboards show the failure,
do people know who the IC is, does the failover actually meet the RTO? Google's annual DiRT
(Disaster Recovery Testing) exercises apply the same idea across the whole company.

A maturity path that works:

| Stage | What you do | Prerequisite |
|---|---|---|
| 1. Tabletop | Walk through a scenario on paper | None |
| 2. Staging fault injection | Kill instances, inject latency in pre-prod | Basic observability |
| 3. Production, tiny blast radius | One instance or 1% of traffic, business hours, abort switch | SLO dashboards, automatic abort |
| 4. Production game days | Zone drain, dependency blackhole, failover drills | Tested runbooks, IC process |
| 5. Continuous | Automated experiments in CI/CD and on a schedule | High confidence, cell architecture |

Never start at stage 4. And never run chaos experiments on a system you already know is fragile:
fix the known weaknesses first, then use experiments to find the unknown ones.

### Reliability metrics: MTTD, MTTR and their limits

| Metric | Measures | Useful for |
|---|---|---|
| MTTD (mean time to detect) | Impact start to detection | Alert quality |
| MTTA (mean time to acknowledge) | Alert to human response | On-call health |
| MTTM / MTTR (time to mitigate / restore) | Impact start to user impact stopped | Rollback and failover capability |
| MTBF (mean time between failures) | Interval between incidents | Hardware and component reliability |
| Error budget consumed | User-weighted badness over the window | The actual objective |

These metrics are popular because they are easy to compute, but they mislead when used as targets:

- **Incident durations are heavily skewed.** Most incidents are short and a few are very long, so
  the mean is dominated by outliers and swings wildly between quarters. DORA dropped MTTR for the
  narrower [failed deployment recovery time](https://dora.dev/guides/dora-metrics/). Work published by Google
  SRE on [incident metrics](https://sre.google/resources/practices-and-processes/incident-metrics-in-sre/)
  and by the [VOID](https://www.thevoid.community/) incident database argues that MTTR is not a
  reliable signal of whether your reliability is improving. Prefer medians and percentiles, and
  look at distributions.
- **They ignore impact.** A 3-hour outage affecting 0.1% of users and a 10-minute outage affecting
  everyone count very differently against users, but MTTR treats them as one data point each.
  Error budget consumption weights by impact.
- **They can be gamed.** Declaring incidents later, closing them sooner, or splitting one incident
  into three all improve the numbers without improving anything.
- **Incident count is not reliability.** Better detection increases the number of incidents you
  record. That is progress.

Use MTTD and time-to-mitigate per incident to drive specific improvements ("detection took 40
minutes because the alert threshold was static; switch to burn rate"), and use error budget
consumption as the headline metric.

## How it works under the hood

### Computing the error budget

A practical SLO pipeline has four parts:

1. **SLI measurement** at the point closest to the user you can afford: load balancer logs, edge
   metrics, or client telemetry. Server-side metrics miss requests that never arrived.
2. **Good/total counters** per SLI, for example requests with status < 500 and latency < 300 ms over
   all valid requests, exported as two counters so ratios aggregate correctly.
3. **Rolling window evaluation**, typically 28 or 30 days, recomputed every minute or so, plus the
   burn-rate alert windows described in [Observability](observability.md#slo-based-alerting-versus-cause-based-alerting).
4. **Reporting**: a budget dashboard per service and a weekly report to the owning team and product
   manager, which is what makes the error budget policy enforceable.

### Dependency math

Your SLO cannot be better than your critical dependencies allow. If a request synchronously needs
three services each at 99.95%, the best you can promise without redundancy is about
0.9995³ ≈ 99.85%. To offer 99.9% you need to remove a dependency from the critical path (cache,
fallback, asynchronous processing) or get stronger SLOs from the dependencies. You can experiment
with these numbers in the [Availability Calculator lab](../labs/availability.md), and the patterns
for breaking hard dependencies are in [Resilience Patterns](../patterns/resilience.md).

## Trade-offs

| Decision | Option A | Option B | Guidance |
|---|---|---|---|
| Ownership model | Developers run their own services | Dedicated SRE team for critical services | Default to A; add B for the most critical, complex services, with the right to hand back pagers if quality drops |
| SLO tightness | Tight (99.99%) | Loose (99.5%) | Match user need; each nine costs roughly 10× in engineering and infrastructure |
| Freeze on budget exhaustion | Hard freeze | Soft (more review, slower rollouts) | Hard freeze for mature services with real SLOs; soft while SLOs are still being calibrated |
| Chaos in production | Yes, small blast radius | Staging only | Production finds real issues; start in staging until abort switches and SLO dashboards exist |
| Postmortem threshold | Every incident | Only SEV1–2 | Lightweight write-ups for all; full review for SEV1–2 and near misses with high potential |
| On-call coverage | Follow-the-sun | Single site with nights | Follow-the-sun when the team spans time zones; otherwise compensate and cap night pages |

## Numbers to remember

- 99.9% over 30 days ≈ 43 minutes; 99.99% ≈ 4.3 minutes; 99% ≈ 7.2 hours.
- Toil cap: 50% of an SRE's time. On-call cap: 25%.
- Rotation size: at least 8 people single-site, 6 per site for two sites.
- Page budget: about 2 incidents per 12-hour shift at most.
- Error budget policy example: one incident burning more than 20% of the 4-week budget requires a
  postmortem with a high-priority action.
- Postmortem draft typically within 2–5 business days of resolution.
- Escalation timeout: commonly 5–15 minutes.

## Failure modes and gotchas

- **SLO theater.** SLOs are defined but nothing changes when they are breached. If the error budget
  policy has never caused a freeze or a reprioritization, it is decoration.
- **SLOs measured in the wrong place.** Server-side success rates look great while a CDN or DNS
  failure means no requests arrive at all. Measure at the edge or client as well.
- **Hero culture.** One person fixes every incident and is the only one who understands the system.
  It feels efficient until they are on vacation. Rotate ICs and pair on incidents.
- **Blame in disguise.** "Human error" in the contributing factors, or action items like "be more
  careful," signal a blameful culture even if nobody uses that word.
- **Action item rot.** Postmortem actions sit in the backlog behind features. Track completion and
  report it to leadership alongside the error budget.
- **Runbooks nobody tested.** A failover runbook that has not run in six months probably does not
  work. Game days exist to keep runbooks honest.
- **Over-paging.** Teams that page on every cause produce exhausted engineers who miss the real
  incident. Count pages per shift and treat a rising count as a bug.

## In the real world

- **Google** codified SRE in two free books: [Site Reliability Engineering and The Site Reliability
  Workbook](https://sre.google/books/), including chapters on [eliminating
  toil](https://sre.google/sre-book/eliminating-toil/), [being
  on-call](https://sre.google/sre-book/being-on-call/), [managing
  incidents](https://sre.google/sre-book/managing-incidents/) and [postmortem
  culture](https://sre.google/sre-book/postmortem-culture/).
- **Amazon S3, February 2017:** a command intended to remove a small number of servers removed a
  much larger set, taking down S3 in us-east-1. The public summary describes changing the tool to
  remove capacity more slowly and to block removals below a safe minimum, a textbook systemic fix
  rather than a blame-the-operator outcome:
  [AWS summary](https://aws.amazon.com/message/41926/).
- **Netflix** built chaos engineering into its culture with [Chaos
  Monkey](https://netflix.github.io/chaosmonkey/) and helped write the [Principles of Chaos
  Engineering](https://principlesofchaos.org/).
- **PagerDuty** publishes its internal incident response process, including IC and scribe roles,
  as an open guide: [PagerDuty Incident Response](https://docs.pagerduty.com/ops-guides/incident-response-guide).
- See also the [Amazon Builders' Library](../real-world/amazon.md) and [Netflix](../real-world/netflix.md)
  pages in this site.

!!! tip "Principal's lens"
    The hard part of SRE is not the math; it is the **organizational contract**. A principal
    engineer makes sure the error budget policy is signed by someone with authority over the
    roadmap, otherwise the first freeze gets overruled and the SLO stops meaning anything. They
    watch the second-order signals: pages per shift, action-item completion, toil percentage,
    and who gets paged for which service, because these predict burnout and attrition long before
    they show up in availability numbers. They design out toil at architecture time (self-service,
    declarative config, automatic remediation), and they treat every recurring incident category
    as a design flaw to remove rather than a runbook to perfect. And they keep SLOs honest by
    revisiting them as the product changes: an SLO nobody would notice violating is too loose, and
    one that freezes the team every month without user complaints is too tight.

## Interview angle

SRE topics appear as follow-ups ("how do you operate this?"), in behavioral rounds ("tell me about
an incident you led"), and in staff-level design discussions about reliability targets. Strong
answers:

- Turn an availability target into a budget in minutes and explain what it implies (for example,
  that 99.99% requires automated rollback).
- Describe on-call and incident roles concretely, including mitigation before root cause.
- Describe a blameless postmortem with systemic action items, not "we told people to be careful."
- Know the limits of MTTR and prefer error budgets.

Sample questions:

1. Your service has a 99.95% SLO and burned its whole monthly budget in one incident on day 3. What
   happens next?
2. How would you design the on-call rotation for a team of five supporting a global service?
3. Walk me through how you would run a SEV1 incident.
4. How would you introduce chaos engineering into an organization that has never done it?
5. Leadership wants to reduce MTTR by 50% this year. How do you respond?

## Check yourself

??? question "A service has 2M requests/day and a 99.95% SLO over 28 days. How many failed requests can it afford, and what does burning 20% of that in one incident look like?"
    Requests per window: 2M × 28 = 56M. Budget: 0.0005 × 56M = 28,000 failed requests. Twenty
    percent is 5,600 failed requests. At 2M/day ≈ 23 RPS average, a total outage of
    5,600 / 23 ≈ 240 s, about 4 minutes, consumes it; a 10% partial error rate would take about
    40 minutes. Either would trigger a mandatory postmortem under the example policy.

??? question "Why does Google suggest at least eight people in a single-site rotation?"
    With one-week shifts and a primary plus secondary, each person spends one week in eight as
    primary and one in eight as secondary: 25% of their time on call, which is the cap. Fewer
    people means more on-call time per person, less time for engineering to remove the causes of
    pages, no slack for vacations, and burnout.

??? question "What is the difference between mitigating and resolving an incident, and why does it matter?"
    Mitigation stops user impact (roll back, fail over, disable the flag, shed load) without
    necessarily understanding the cause. Resolution and root-cause fixes come later. Prioritizing
    mitigation minimizes error-budget burn and user harm; debugging root cause while users suffer,
    when a rollback is available, is the most common incident-handling mistake.

??? question "Give two reasons MTTR can get worse while reliability actually improves."
    Better detection surfaces small incidents that were previously ignored, changing the mix of
    incidents. And automation that eliminates the short, easy incidents leaves only the long, hard
    ones in the data, raising the mean. Skewed distributions and small sample sizes also make the
    mean noisy quarter to quarter.

??? question "Which of these is toil: on-call response, writing a postmortem, manually resizing a cluster every Monday, building an autoscaler?"
    Manually resizing a cluster every Monday is classic toil (manual, repetitive, automatable, no
    lasting value). Interrupt-driven on-call response is generally counted as toil. Writing a
    postmortem and building an autoscaler are engineering work with enduring value.

??? question "Your team's error budget is never below 90% remaining. Is that good?"
    Probably not. Either the SLO is looser than users need (so it is not protecting them) or the
    team is over-investing in reliability and could ship faster, take more risk in rollouts, or
    reduce cost (for example, less redundancy). Revisit the SLO with the product owner, and if it
    is right, spend the budget on velocity.

## Further reading

- [Google SRE books (free online)](https://sre.google/books/)
- [SRE workbook: Example error budget policy](https://sre.google/workbook/error-budget-policy/)
- [SRE workbook: Incident response](https://sre.google/workbook/incident-response/) and
  [Postmortem culture](https://sre.google/workbook/postmortem-culture/)
- [SRE book: Example postmortem](https://sre.google/sre-book/example-postmortem/)
- [Principles of Chaos Engineering](https://principlesofchaos.org/)
- [Google SRE: Incident metrics in SRE](https://sre.google/resources/practices-and-processes/incident-metrics-in-sre/)
- [PagerDuty Incident Response guide](https://docs.pagerduty.com/ops-guides/incident-response-guide)
