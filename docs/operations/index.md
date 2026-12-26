# Operations

!!! abstract "In one minute"
    A design is not finished when the boxes and arrows look right. It is finished when a tired
    on-call engineer can tell at 3 a.m. that it is broken, why it is broken, and how to make it stop
    hurting users, without waking the person who designed it. This section covers the five
    disciplines that decide whether a system survives contact with production: observability, SRE
    practice, deployment, capacity and cost, and security. Treat each as a design property you choose
    up front, not a ticket you file after launch.

## You build it, you run it

In 2006 Amazon's CTO Werner Vogels summed up the company's service model as "you build it, you run
it": the team that writes a service also carries its pager. The phrase stuck because it changes the
incentives. When the people who choose the retry policy also get woken up by the retry storm, retry
policies get better. When the person who adds a 40-label metric also pays the observability bill,
cardinality gets cheaper.

Whether your company uses pure DevOps ownership, a dedicated SRE team in the Google style, or a
platform team plus product on-call, the lesson for a system designer is the same: **operability is
a property of the architecture, and you either design it in or you bolt it on at three times the
cost later.** Concretely, operability-by-design means:

- **You can see it.** Every user-facing path emits the signals needed to compute an SLI, and every
  request can be followed across services. ([Observability](observability.md))
- **You know what "good" means.** There is a written SLO, an error budget, and a policy for what
  happens when the budget runs out. ([SRE Practices](sre.md), and the definitions in
  [Availability, SLIs, SLOs & SLAs](../foundations/availability-slos.md))
- **You can change it safely.** A bad change reaches a small fraction of users, is detected
  automatically, and is reverted in minutes. ([Deployment & Release Engineering](deployment.md))
- **You know how much it can take and what it costs.** Per-instance capacity is measured, not
  guessed, and the cost per unit of business value is known. ([Capacity, Performance &
  Cost](capacity-cost.md))
- **You know who can do what.** Identity, authorization, encryption, and the blast radius of a
  stolen credential are explicit design decisions. ([Security Architecture](security.md))

## Why interviewers care

At senior levels, a system design interview is partly a test of whether you have actually been
on call. Mid-level candidates stop at "the service writes to the database." Staff candidates add
"and we roll it out zone by zone with a 1-hour bake, alert on the 30-day error budget burn rate,
and the schema change goes through expand/contract so the old binary still works during rollback."
Those sentences take ten seconds to say and signal years of production scar tissue. See
[Signals by Level](../interview/level-signals.md) for how this maps to leveling decisions.

## Suggested reading order

1. **[Observability](observability.md)** first, because every other page assumes you can measure
   things: SLOs need SLIs, canaries need metrics, capacity planning needs utilization data.
2. **[SRE Practices](sre.md)** next: SLOs, error budgets, on-call, incidents and postmortems are
   the operating system of a reliable organization.
3. **[Deployment & Release Engineering](deployment.md)**: most outages are caused by change, so
   this is where most reliability is won.
4. **[Capacity, Performance & Cost](capacity-cost.md)**: how much hardware, how to prove it, and
   what it costs per user.
5. **[Security Architecture](security.md)**: identity, authorization, encryption, and supply chain
   as first-class design constraints.

<div class="grid cards" markdown>

-   :material-chart-timeline-variant:{ .lg .middle } **Observability**

    ---

    Metrics, logs, traces and profiles; golden signals, RED and USE; cardinality and cost;
    OpenTelemetry; SLO burn-rate alerts; debugging a latency regression end to end.

    [:octicons-arrow-right-24: Read](observability.md)

-   :material-lifebuoy:{ .lg .middle } **SRE Practices**

    ---

    Error budget policies, toil, on-call design, incident command, blameless postmortems,
    production readiness reviews and chaos engineering.

    [:octicons-arrow-right-24: Read](sre.md)

-   :material-rocket-launch-outline:{ .lg .middle } **Deployment & Release Engineering**

    ---

    CI/CD, trunk-based development, canary and blue/green, automated canary analysis, feature
    flags, zone-by-zone rollouts, expand/contract schema changes, GitOps.

    [:octicons-arrow-right-24: Read](deployment.md)

-   :material-speedometer:{ .lg .middle } **Capacity, Performance & Cost**

    ---

    Demand forecasting, load testing without lying to yourself, N+2 headroom math, autoscaling
    limits, unit economics, egress, and a fully costed worked example.

    [:octicons-arrow-right-24: Read](capacity-cost.md)

-   :material-shield-lock-outline:{ .lg .middle } **Security Architecture**

    ---

    STRIDE threat modeling, OAuth 2.0/OIDC with PKCE, JWT pitfalls, mTLS and SPIFFE, Zanzibar-style
    authorization, envelope encryption, tenant isolation, supply-chain security.

    [:octicons-arrow-right-24: Read](security.md)

</div>

## Production-readiness checklist

Use this before any launch, in a design review, or as the last five minutes of an interview answer.
Every unchecked box is a risk you are choosing to accept; write down who accepted it.

**Observability**

- [ ] Each user-facing endpoint emits request count, error count and a latency histogram
  ([RED metrics](observability.md#golden-signals-red-and-use)).
- [ ] Logs are structured JSON with a trace ID on every line; no secrets or raw PII in logs.
- [ ] Traces propagate W3C `traceparent` across every hop, including async queues
  ([tracing](observability.md#distributed-tracing)).
- [ ] Metric label cardinality is bounded and budgeted (no user IDs or raw URLs as labels).
- [ ] A service dashboard answers "is it broken, where, since when" in under a minute.

**Reliability and on-call**

- [ ] SLIs and SLOs are written down and agreed with the product owner
  ([SRE](sre.md#slos-and-the-error-budget-policy)).
- [ ] Paging alerts are SLO burn-rate alerts; cause-based alerts open tickets, not pages.
- [ ] Every page links to a runbook with mitigation steps first, diagnosis second.
- [ ] An on-call rotation of at least 6–8 people exists, with an escalation path
  ([on-call design](sre.md#on-call-design)).
- [ ] Dependencies are listed with their SLOs; your SLO is not tighter than what they allow.
- [ ] Timeouts, retries with backoff and jitter, and load shedding are configured
  ([resilience patterns](../patterns/resilience.md)).
- [ ] A game day has exercised at least one zone loss and one dependency failure
  ([chaos engineering](sre.md#chaos-engineering-and-game-days)).

**Change management**

- [ ] One artifact is built once and promoted through environments
  ([build once, deploy many](deployment.md#build-once-deploy-many)).
- [ ] Rollout is progressive (canary, then zone, then region) with automated health checks and
  automatic rollback ([progressive delivery](deployment.md#progressive-delivery-zone-region-global)).
- [ ] Schema changes follow expand/contract; release N and N-1 can run side by side.
- [ ] Config and feature-flag changes go through the same staged rollout as code.
- [ ] Rollback has been tested in the last month, and takes minutes, not hours.

**Capacity and cost**

- [ ] Per-instance capacity was measured by load test at the target latency SLO
  ([capacity planning](capacity-cost.md#capacity-planning-process)).
- [ ] The fleet survives the loss of one zone at forecast peak (N+1 at zone level, N+2 for
  critical tiers).
- [ ] Autoscaling has minimums, maximums and scale-in protection; the limits of autoscaling are
  understood (cold start, quota, downstream capacity).
- [ ] Cost per 1K requests or per active user is known, and a budget alert exists
  ([unit economics](capacity-cost.md#unit-economics)).

**Security**

- [ ] A STRIDE threat model exists for every trust boundary ([threat
  modeling](security.md#threat-modeling-with-stride)).
- [ ] All service-to-service calls are authenticated (mTLS or signed tokens) and authorized.
- [ ] Data is encrypted in transit and at rest; keys live in a KMS with rotation
  ([encryption](security.md#encryption-in-transit-and-at-rest)).
- [ ] No secrets in code, images or environment files checked into source control.
- [ ] Artifacts are signed and an SBOM is generated at build time
  ([supply chain](security.md#supply-chain-security)).
- [ ] Privileged and data-access actions are written to an append-only audit log.
- [ ] Data retention and deletion paths exist for personal data.

!!! tip "Principal's lens"
    The checklist itself is not the point; the conversation it forces is. A principal engineer uses
    a readiness review to surface *accepted risk* explicitly ("we launch without a second region;
    RTO for a regional outage is 4 hours; the VP agreed") rather than discovering it during the
    incident. Also notice which items cost almost nothing on day one (trace IDs in logs, bounded
    label sets, expand/contract discipline) but are brutally expensive to retrofit across 200
    services. Push those into the platform defaults so every new service gets them for free.

## Where this shows up elsewhere

- The [Metrics & Monitoring case study](../case-studies/metrics-monitoring.md) designs the
  observability backend itself.
- [Multi-Region & Cell-Based Architecture](../patterns/multi-region-cells.md) is the structural
  answer to blast radius; deployment and SRE practice are the procedural answer.
- The [Amazon Builders' Library](../real-world/amazon.md) and [Netflix](../real-world/netflix.md)
  pages show these practices at the companies that popularized them.
