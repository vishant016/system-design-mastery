# Deployment & Release Engineering

!!! abstract "In one minute"
    Most outages are caused by change: new code, new configuration, new schema, new flags. Release
    engineering is the discipline of making change small, frequent, observable and reversible. The
    core techniques are a single immutable artifact built once and promoted everywhere, progressive
    exposure (canary, then one zone, then one region, then the world) with automated health
    analysis and bake times, feature flags that separate *deploy* from *release*, and
    backward-compatible data changes (expand/contract) so any version can be rolled back. The
    trade-off is rollout speed versus blast radius: a global push takes minutes and can break
    everything; a staged rollout takes hours or days and limits any single mistake to a slice.

## Why it matters

Ask any team that runs a large service where their incidents come from, and the answer is the
same: changes they made. Google's SRE book estimates that roughly 70% of outages are due to
changes in a live system. That is good news, because change is the one cause you fully control.

The naive response is to change less often: monthly release trains, change advisory boards,
weekend maintenance windows. It backfires. Big releases bundle hundreds of changes, so when
something breaks nobody knows which change did it, rollback discards a month of work, and fear of
deploying makes each deploy bigger and scarier. The research summarized by the DORA program
(see [dora.dev](https://dora.dev/)) consistently finds that high-performing teams deploy *more*
often and have *lower* change failure rates and faster recovery. Speed and stability are not
opposites; small batches give you both. The link is not automatic, though: DORA's 2025 report found
that AI adoption went with higher throughput *and*
[higher instability](https://dora.dev/insights/balancing-ai-tensions/). Generating code faster raises the
load on tests, review and rollback, so strengthen those first.

## Core ideas

### The CI/CD pipeline

```mermaid
flowchart LR
    A["Commit to trunk<br/>code review"] --> B["Build once<br/>immutable artifact"]
    B --> C["Unit and<br/>integration tests"]
    C --> D["Security scans<br/>SBOM, signing"]
    D --> E["Artifact registry<br/>digest-pinned"]
    E --> F["Staging<br/>end-to-end tests"]
    F --> G["Canary<br/>1% or 1 host"]
    G --> H["Zone 1<br/>bake"]
    H --> I["Region 1<br/>bake"]
    I --> J["Remaining regions<br/>in waves"]
    G -.->|"unhealthy"| R["Automatic rollback"]
    H -.->|"unhealthy"| R
    I -.->|"unhealthy"| R
```

**Continuous integration** means every change merges to the main line at least daily and is
verified by an automated build and test run. **Continuous delivery** means every green build is
deployable to production with a push of a button. **Continuous deployment** goes one step
further: every green build *is* deployed, automatically, through the progressive stages above.

Pipeline stages and what each must catch:

| Stage | Catches | Typical duration |
|---|---|---|
| Pre-merge checks | Compile errors, unit test failures, lint, obvious security issues | Minutes |
| Build and package | Reproducibility; produces the one artifact (container image, binary) | Minutes |
| Integration tests | Contract breaks with real dependencies or fakes | 10–30 min |
| Staging / pre-prod | End-to-end flows, migrations against prod-like data shapes | 30 min–hours |
| Canary | Problems that only appear with real traffic, real data, real scale | 30–60 min |
| Zone / region waves | Problems that depend on location, data partition, or time of day | Hours to days |

### Trunk-based development

In **trunk-based development**, everyone commits small changes to a single main branch (directly
or via short-lived branches that live a day or two). Incomplete features are hidden behind feature
flags rather than living on long branches. The benefits are mechanical: merge conflicts stay
small, integration problems appear the day they are introduced, and the trunk is always releasable.

The cost is discipline. Trunk must stay green, so you need fast, reliable tests and a culture of
reverting a breaking commit immediately rather than fixing forward on a broken trunk. Long-lived
feature branches feel safer but defer integration risk to merge day, which is exactly the
big-batch problem again. See [trunkbaseddevelopment.com](https://trunkbaseddevelopment.com/) for
the practice in detail.

### Build once, deploy many

Build the artifact **once**, identify it by an immutable content digest (for example a container
image `sha256:...`, not a mutable tag like `latest`), and promote **the same bytes** from staging
to canary to every region. Environment differences come only from configuration injected at
deploy time.

Why it matters: if you rebuild per environment, the thing you tested is not the thing you run.
A dependency version can float, a compiler flag can differ, a base image can be patched between
builds. Digest pinning also makes rollback precise: "go back to `sha256:9f2c...`" is unambiguous.
It is also the foundation of supply-chain security, since you can sign the digest and verify the
signature at deploy time (see [Security Architecture](security.md#supply-chain-security)).

### Deployment strategies

| Strategy | How it works | Risk to users | Extra infra cost | Rollback speed | Good for |
|---|---|---|---|---|---|
| Recreate | Stop all old instances, start new ones | High: downtime, all users hit at once | None | Slow (redeploy) | Dev environments, batch jobs, singletons that cannot run two versions |
| Rolling | Replace instances in batches (for example 10% at a time) | Medium: mixed versions, every batch exposes more users | Little (surge capacity) | Medium: roll forward the old version in batches | Default for stateless services |
| Blue/green | Stand up a full new fleet (green), switch traffic from blue at the load balancer | Medium: everyone switches at once, but instantly reversible | High: 2× capacity during the switch | Fast: flip traffic back | Releases needing a clean cutover, fast rollback |
| Canary | Send a small slice (1–5%) of traffic to the new version, compare, then expand | Low: only the slice sees a bad version | Low | Fast: drain the canary | Most production services |
| Shadow / dark launch | Duplicate real traffic to the new version, discard its responses | Near zero for reads; dangerous for writes | Medium to high (double the work) | N/A: users never see it | Rewrites, new storage engines, performance validation |

Notes that separate experienced answers from textbook ones:

- **Rolling deploys mix versions.** During the rollout, version N and N+1 serve simultaneously and
  may read each other's data and messages. That is why backward compatibility (below) is not
  optional.
- **Blue/green is binary.** It limits *duration* of exposure (fast flip-back) but not *breadth*:
  100% of users hit green at once. Combine it with a canary step for real safety.
- **Shadow traffic must not have side effects.** A shadowed write path that sends emails or
  charges cards twice is an incident. Shadow reads, or shadow writes into an isolated store, and
  stub external side effects.
- **Canary size is a statistics problem.** A 1% canary on a service doing 100 RPS gets 1 RPS; you
  cannot detect a 0.5% error-rate increase in 30 minutes from 1,800 requests. Either canary longer,
  use a larger slice, or canary in a high-traffic location.

### Automated canary analysis

Humans watching graphs is not canary analysis. **Automated canary analysis** compares the canary
against a **baseline** (a fresh deployment of the *current* version, created at the same time and
receiving the same share of traffic) rather than against the whole production fleet. The
dedicated baseline removes confounders: production instances have warmed caches, longer uptimes,
and maybe different hardware, so comparing a new canary to them is unfair in both directions.

The analysis, as implemented by tools such as Netflix and Google's open-source
[Kayenta](https://cloud.google.com/blog/products/gcp/introducing-kayenta-an-open-automated-canary-analysis-tool-from-google-and-netflix)
(used through [Spinnaker](https://spinnaker.io/docs/guides/user/canary/)) and Google's internal
[Canary Analysis Service](https://research.google/pubs/canary-analysis-service/), works roughly
like this:

1. Choose metrics: error rate, latency percentiles, CPU, memory, and key business metrics
   (successful checkouts, stream starts).
2. Collect time series for canary and baseline over the analysis window.
3. Run a statistical test per metric (Kayenta uses a nonparametric Mann-Whitney U test) to decide
   whether the canary is significantly worse, with a tolerance for each metric.
4. Weight the per-metric verdicts into a score (for example 0–100), with some metrics marked
   critical so a single failure fails the whole canary.
5. Pass above a threshold, fail below a lower threshold, and escalate to a human in between.

```mermaid
flowchart LR
    LB["Load balancer"] -->|"98%"| P["Production fleet<br/>version N"]
    LB -->|"1%"| B["Baseline<br/>version N, fresh"]
    LB -->|"1%"| C["Canary<br/>version N+1"]
    B --> M["Metrics store"]
    C --> M
    M --> J["Canary judge<br/>per-metric statistical test"]
    J -->|"score above pass"| PR["Promote to next stage"]
    J -->|"score below fail"| RB["Roll back"]
```

### Feature flags

A **feature flag** is a runtime switch that changes behavior without a deploy. Flags separate
**deployment** (the code is on the servers) from **release** (users see the behavior), which turns
risky launches into gradual, reversible ones.

| Flag type | Purpose | Expected lifetime | Example |
|---|---|---|---|
| Release toggle | Hide unfinished or unlaunched features; gradual rollout | Days to weeks | `new_checkout_flow` at 5% of users |
| Experiment toggle | A/B tests; per-user cohort assignment | Weeks | `ranking_model_v7` for 50% of a cohort |
| Ops toggle / kill switch | Disable an expensive or risky feature under load or during an incident | Long-lived, by design | `disable_recommendations` |
| Permission toggle | Enable features for specific tenants, plans, or internal users | Long-lived | `beta_customers_only` |

The taxonomy follows Martin Fowler's article on [feature toggles](https://martinfowler.com/articles/feature-toggles.html).

**Kill switches** deserve special attention. For every non-essential feature on a critical path
(recommendations on a checkout page, an optional enrichment call), add a switch that disables it
and returns a degraded but working response. During an overload or a dependency outage, flipping
a kill switch is the fastest mitigation available. Test them regularly; a kill switch that has
never been flipped may not work.

**Flag lifecycle and flag debt.** Every release toggle should have an owner and an expiry date at
creation. Old flags are dangerous: they multiply code paths (10 independent flags is 1,024
combinations nobody tests), and dead flags get repurposed. Remove the flag and the losing code path
within a few weeks of full rollout, and have tooling that lists stale flags.

**Flag changes are production changes.** Flipping a flag to 100% globally is a global deployment
without any of the deployment safety. Roll flags out progressively too, with the same health
checks.

### Progressive delivery: zone, region, global

Large providers roll out every change in **waves** of increasing blast radius, with **bake time**
between waves so problems that take time to show (memory leaks, daily batch interactions,
traffic peaks) can surface. Amazon describes this approach in its Builders' Library article
[Automating safe, hands-off deployments](https://aws.amazon.com/builders-library/automating-safe-hands-off-deployments/).

A representative schedule for a service in 10 regions with 3 zones each:

| Wave | Scope | Share of global capacity | Bake time | Why |
|---|---|---|---|---|
| 0 | Pre-production with synthetic traffic | 0% | 1 h | Catch obvious breakage |
| 1 | One box (canary) in one zone of a low-traffic region | ~0.1% | 1 h | Real traffic, tiny blast radius |
| 2 | Rest of that zone | ~1% | 1–2 h | Zone-level problems |
| 3 | Rest of that region | ~3% | 2–4 h | Region-level interactions |
| 4 | One large region | ~10–15% | Several hours | Scale and traffic diversity |
| 5 | Remaining regions in 2–3 waves, never two regions in the same geography at once | Rest | Hours each | Keep a healthy region near every user |

End to end, this takes several days, and that is deliberate. With automated health checks and
automatic rollback at each wave, nobody needs to watch it. A few principles make it work:

- **One fault domain at a time.** Never deploy to two zones of the same region simultaneously;
  the whole point of zones is that they do not fail together, and a simultaneous deploy makes them
  fail together.
- **Time of day matters.** Avoid starting waves just before a regional traffic peak or at night
  when nobody is around for edge cases; many teams block deploys outside business hours for the
  affected region.
- **Bake times scale with blast radius.** Early waves can be short because few users are exposed;
  later waves bake longer because a mistake there is expensive.
- **Cells are a deployment unit.** If your architecture is cell-based (see [Multi-Region &
  Cell-Based Architecture](../patterns/multi-region-cells.md)), deploy cell by cell; the cell
  boundary is the blast-radius boundary.

### Database schema changes with expand/contract

Code rolls back in minutes. Data does not. A schema change that the old code cannot handle makes
rollback impossible, which is why schema changes cause some of the worst deployment incidents.
The fix is **expand/contract** (also called parallel change): split one breaking change into a
sequence of individually backward-compatible steps.

Example: rename `users.fullname` to `users.display_name`.

1. **Expand the schema.** Add the nullable column `display_name`. Old code ignores it. Safe to
   roll back by doing nothing.
2. **Dual write.** Deploy code that writes both `fullname` and `display_name` but still reads
   `fullname`. Rollback is safe because the old code still reads the column that is kept current.
3. **Backfill.** Copy `fullname` into `display_name` for existing rows, in small batches with rate
   limiting so you do not saturate the primary or the replication stream.
4. **Switch reads.** Deploy code that reads `display_name` (falling back to `fullname` if null), and
   still writes both. Verify with a consistency check that the columns match.
5. **Stop using the old column.** Deploy code that reads and writes only `display_name` (the fallback to
   `fullname` must go too, or the drop in step 6 breaks it). From here,
   rolling back to step 2's code would read a stale `fullname`, so only proceed after the new
   version has baked.
6. **Contract the schema.** Drop `fullname` after a waiting period (and a backup). This is the
   only irreversible step, and it happens when nothing depends on it.

Each step is its own deployment, and each can be rolled back on its own. Six deploys for a rename
sounds slow; it is how you rename a column on a table with a billion rows and no downtime. For
the mechanics of large online migrations, see Stripe's write-up of [online migrations at
scale](https://stripe.com/blog/online-migrations) and Martin Fowler's
[ParallelChange](https://martinfowler.com/bliki/ParallelChange.html). Large-table DDL itself often
needs online schema change tools (for MySQL, for example, GitHub's
[gh-ost](https://github.com/github/gh-ost)) because a naive `ALTER TABLE` can lock or rewrite the
table.

### Backward-compatible deploys: the N/N-1 rule

During any rollout, versions N and N-1 run simultaneously, and after a rollback, data written by N
is read by N-1. So every change must satisfy:

- **N can read anything N-1 writes** (backward compatibility).
- **N-1 can read anything N writes** (forward compatibility, so rollback is safe). Concretely: add fields, never remove or
  repurpose them in the same release; unknown fields are ignored, not rejected. Protobuf and Avro
  make this natural if you follow their evolution rules.
- **APIs**: add optional fields and new endpoints; never change the meaning of an existing field.
  Removals go through a deprecation period (see [API Design](../foundations/api-design.md)).
- **Messages and events**: consumers may see both versions for as long as the retention of the
  queue or log. Version your event schemas.
- **Caches**: a new version writing a new serialized format into a shared cache can crash old
  readers. Version cache keys or formats.

Amazon's Builders' Library covers a useful technique here, the **two-phase deployment**: first
ship a version that can *read* the new format but still writes the old one, then ship the version
that writes the new format. Rolling back the second deploy lands on a version that understands
everything already written. See [Ensuring rollback safety during
deployments](https://aws.amazon.com/builders-library/ensuring-rollback-safety-during-deployments/).

### Configuration changes are deployments

Configuration (limits, routing rules, feature flags, firewall rules, quota policies) is code that
skips the compiler. A remarkable share of large public outages were configuration or data pushes
that propagated globally in seconds, bypassing the staged rollout that the binary would have
received:

- Cloudflare's July 2019 global outage came from a new WAF rule with a regular expression that
  caused catastrophic backtracking and exhausted CPU on edge servers worldwide
  ([Cloudflare post-mortem](https://blog.cloudflare.com/details-of-the-cloudflare-outage-on-july-2-2019/)).
- Meta's October 2021 outage began with a command issued during routine backbone maintenance that
  unintentionally disconnected its data centers, after which DNS servers withdrew their BGP routes
  ([Meta engineering post](https://engineering.fb.com/2021/10/05/networking-traffic/outage-details/)).
- Google Cloud's June 2025 incident was triggered by a policy data change replicated globally
  within seconds, which hit a new code path that was not protected by a feature flag
  ([Google Cloud incident report](https://status.cloud.google.com/incidents/ow5i3PPK96RduMcb1SsW)).
- Cloudflare was hit twice more in late 2025. On 18 November a database permissions change doubled the
  size of a generated bot-management file, which was pushed to every machine and exceeded a hard limit in
  the proxy ([post-mortem](https://blog.cloudflare.com/18-november-2025-outage/)). On 5 December a change
  sent through a global configuration system with no gradual rollout affected about 28% of its HTTP
  traffic for 25 minutes ([post-mortem](https://blog.cloudflare.com/5-december-2025-outage/)).
  Generated data files need size checks and staged rollout as much as hand-written config.

Treat config like code:

| Practice | Why |
|---|---|
| Config in version control with review | History, blame-free audit trail, easy revert |
| Schema validation and semantic checks before push | Catch typos and nonsensical values (a 0 rate limit, an empty allowlist) |
| Staged rollout by zone and region, with bake time | Same blast-radius logic as binaries |
| Canary analysis on config changes | A config can break a service as surely as code |
| Fail static on invalid config | Keep running on the last known good config instead of crashing |
| Global data replication paths audited | "Replicated everywhere in seconds" is a global deployment with no safety |

Facebook described its approach, including canary testing of config changes and treating config
as code, in the paper [Holistic Configuration Management at
Facebook](https://research.facebook.com/publications/holistic-configuration-management-at-facebook/).

### Rollback versus roll-forward

| | Rollback | Roll-forward (fix forward) |
|---|---|---|
| What | Redeploy the previous known-good artifact | Ship a new change that fixes the problem |
| Speed | Minutes if automated | Code + review + build + test + rollout: rarely under 30–60 min safely |
| Risk | Low if N/N-1 compatibility holds | New untested change under pressure |
| When it fails | Irreversible data or schema change, external side effects (emails sent, data migrated) | When rollback is impossible or would lose critical data |

**Default to rollback.** Roll forward only when rollback is impossible or more dangerous, and when
you do, use the same progressive pipeline (possibly with shortened bake times approved by the
incident commander). A team that can't roll back reliably can't deploy safely. Practice rollbacks:
if you haven't rolled back in months, assume the procedure is broken.

### Immutable infrastructure and GitOps

**Immutable infrastructure** means you never patch servers in place. To change anything (code,
OS, config baked into the image), you build a new image and replace instances. This eliminates
configuration drift ("it works on host 17 but not host 18"), makes every instance reproducible,
and makes rollback a matter of pointing at the old image. Containers and managed instance groups
made it the default.

**GitOps** applies the same idea to the desired state of a whole environment: a Git repository
declares what should run (image digests, replicas, config), and an agent in the cluster (such as
Argo CD or Flux) continuously **reconciles** actual state toward declared state. The principles
are documented at [OpenGitOps](https://opengitops.dev/): declarative, versioned and immutable,
pulled automatically, continuously reconciled.

Benefits: every change is a reviewed commit, `git revert` is a rollback, drift is corrected
automatically, and cluster credentials need not be handed to CI systems because the agent pulls.
Costs: Git becomes a critical-path system, secrets need separate handling (sealed or external
secrets), and emergency changes during an incident must still go through Git or be reconciled
away. Progressive delivery controllers (for example [Argo Rollouts](https://argoproj.github.io/argo-rollouts/))
add canary steps and analysis on top.

## How it works under the hood

### Traffic shifting mechanics

Canary and blue/green need fine-grained traffic control. The options, from coarse to fine:

- **Instance count:** 1 canary pod among 99 gets roughly 1% of traffic under round-robin load
  balancing. Simple but imprecise, and the percentage changes as the fleet autoscales.
- **Weighted routing at the load balancer or service mesh:** route 1% of requests by weight,
  independent of instance counts (see [Load Balancing](../building-blocks/load-balancing.md) and
  [API Gateway, Service Discovery & Mesh](../building-blocks/gateway-discovery.md)). On Kubernetes, use
  [Gateway API route weights](https://gateway-api.sigs.k8s.io/guides/traffic-splitting/); the widely used
  Ingress NGINX controller was [retired in March 2026](https://kubernetes.io/blog/2026/01/29/ingress-nginx-statement/).
- **Sticky cohorts:** hash user ID so the same 1% of users consistently see the new version.
  Necessary when the change is user-visible (UI) or stateful, so a user does not flip between
  versions on every request.
- **DNS weighting:** for cross-region shifts; slow and imprecise because of resolver caching.

### Rollback automation

Automatic rollback needs three things: a health signal evaluated per wave (canary score, SLO burn
for the affected cells, crash loops), a pipeline that can redeploy the previous digest without a
human, and an alarm that blocks further waves. Amazon's article describes rolling back
automatically on alarms and blocking deploys when the alarm system itself is unhealthy, so that
the pipeline never proceeds blind.

## Trade-offs

| Decision | Faster | Safer | Guidance |
|---|---|---|---|
| Rollout duration | Minutes, global | Days, in waves | Days for core infrastructure; hours for most services; minutes only for emergencies |
| Canary size | 10% | 1% or one host | Big enough for statistical power within the window; small enough to limit harm |
| Flags vs branches | Long-lived branches | Flags on trunk | Flags, with expiry dates and cleanup |
| Rollback vs fix-forward | Fix forward | Rollback | Rollback by default |
| Config push | Instant global | Staged like code | Staged, with validation and fail-static |
| Schema change | One-step migration | Expand/contract | Expand/contract for anything with live traffic |
| Deploy approval | Fully automated | Human gate per wave | Automate with good health checks; human gates add delay without adding much signal |

## Numbers to remember

- Roughly 70% of outages stem from changes to a live system (Google SRE book estimate).
- Canary: 1–5% of traffic for 30–60 minutes is common; check statistical power for low-traffic
  services.
- Bake times: about 1 hour for early waves, several hours for large waves; global rollout of core
  services over days.
- Blue/green costs about 2× capacity during the cutover.
- 10 independent flags produce 2¹⁰ = 1,024 combinations.
- Rollback target: minutes, fully automated.

## Failure modes and gotchas

- **Rollback that doesn't roll back.** The binary reverted but the schema, cache format, or queued
  messages written by the new version break the old one. Enforce N/N-1 compatibility.
- **Canary blind spots.** The canary's slice doesn't exercise the broken path (a feature only used
  by large enterprise tenants, a monthly batch job). Include business metrics and long-enough bake
  times; cohort canaries by tenant type.
- **Global config and data pushes** bypassing staged rollout. Audit every path that changes
  production behavior, including flags, quotas and replicated metadata.
- **Partial deploys.** One host didn't get the new version (disk full, agent crashed) and runs old
  code with new config. Knight Capital lost about $460 million in 45 minutes in 2012 after new
  trading code was deployed to seven of eight servers and a repurposed flag activated old,
  dormant logic on the eighth ([SEC announcement](https://www.sec.gov/news/press-release/2013-222)).
  Verify deployed versions fleet-wide and never repurpose flags.
- **Deploying into an incident.** Pipelines that keep rolling out unrelated changes during an
  incident confuse diagnosis. Freeze automatically when SLO burn alerts fire.
- **Stale flags.** Code paths for flags at 100% for a year still exist and may be flipped back by
  accident. Clean up.
- **Pipeline as single point of failure.** If your deploy system is down, you can't roll back.
  Keep a documented, tested break-glass path.

## In the real world

- **Amazon** deploys in waves of increasing scope with automated rollback and bake times:
  [Automating safe, hands-off deployments](https://aws.amazon.com/builders-library/automating-safe-hands-off-deployments/)
  and [Going faster with continuous delivery](https://aws.amazon.com/builders-library/going-faster-with-continuous-delivery/).
- **Google** runs a shared canary analysis service evaluating a very large number of production
  changes: [Canary Analysis Service](https://research.google/pubs/canary-analysis-service/), and
  describes canarying practice in the [SRE workbook](https://sre.google/workbook/canarying-releases/).
- **Netflix and Google** open-sourced Kayenta for automated canary analysis:
  [announcement](https://cloud.google.com/blog/products/gcp/introducing-kayenta-an-open-automated-canary-analysis-tool-from-google-and-netflix).
- **Stripe** documents a four-phase dual-write migration pattern for moving live data:
  [Online migrations at scale](https://stripe.com/blog/online-migrations).
- **Facebook** treats configuration as code with canaries:
  [Holistic Configuration Management at Facebook](https://research.facebook.com/publications/holistic-configuration-management-at-facebook/).

!!! tip "Principal's lens"
    Mid-level engineers ask "how do we deploy this?" Principal engineers ask "what is the largest
    blast radius any single change can have, and how long until it's reversed?" They inventory
    *every* path that changes production behavior (binaries, config, flags, schema, replicated
    metadata, infrastructure-as-code, DNS) and make sure each goes through progressive rollout,
    because the outage will come through the path that didn't. They push safety into the platform
    so individual teams don't have to be heroic: default canary analysis, enforced bake times,
    deploy freezes tied to SLO burn, compatibility checks on schemas. And they measure the system
    with the five [DORA metrics](https://dora.dev/guides/dora-metrics/): change lead time, deployment
    frequency, failed deployment recovery time, change fail rate and deployment rework rate. If deploys are getting rarer and larger, the organization is getting less safe,
    not more.

## Interview angle

In design interviews, deployment comes up as "how would you roll out this change?" or as part of a
migration question ("move from database A to database B with zero downtime"). Strong answers:

- Propose a progressive rollout with automated health checks and name the metrics.
- Explain expand/contract for any schema or data model change, and dual writes plus backfill plus
  verification for migrations.
- Separate deploy from release with flags, and mention kill switches for risky dependencies.
- Treat config changes like code changes.

Sample questions:

1. You need to change the sharding key of a 50 TB table serving live traffic. Walk through the
   migration.
2. How would you design the deployment pipeline for a service running in 20 regions?
3. A canary passed but the full rollout caused an outage two days later. What could explain it,
   and how would you change the process?
4. How do you safely roll out a change to a global rate-limit configuration?
5. Blue/green or canary for a payment service, and why?

## Check yourself

??? question "Why is a blue/green switch alone not enough protection for a high-risk change?"
    Blue/green limits how long users are exposed (you can flip back fast) but not how many: the
    switch sends 100% of traffic to the new fleet at once. A bad release hurts everyone until
    detection and flip-back. Put a canary stage in front (send a small slice to green first) to
    limit breadth as well as duration.

??? question "Your service gets 50 RPS. A 1% canary runs for 30 minutes. Can it detect an error rate increase from 0.1% to 0.3%?"
    The canary sees 0.5 RPS × 1,800 s = 900 requests. At 0.1% you expect about 0.9 errors and at
    0.3% about 2.7. Those counts are far too small to distinguish reliably. Use a larger canary
    share (10–20%), run longer, or canary where traffic is highest, and rely on synthetic
    probes for low-traffic paths.

??? question "Order these steps for removing a column safely: drop column, stop reading column, stop writing column, deploy code that tolerates the column's absence."
    First deploy code that stops reading the column (and tolerates its absence), then code that
    stops writing it, let both bake so rollback targets are also safe, and only then drop the
    column. Dropping first breaks the running version; dropping before the rollback target stops
    reading it breaks rollback.

??? question "Why should configuration changes go through progressive rollout, and what does 'fail static' mean?"
    Config changes alter production behavior as much as code and often propagate globally in
    seconds, so a bad value has global blast radius. Progressive rollout with validation and
    canary analysis limits that. Fail static means that if a new config is invalid or cannot be
    loaded, the service keeps running on its last known good config rather than crashing or
    reverting to dangerous defaults.

??? question "When would you roll forward instead of rolling back?"
    When rollback is impossible or more harmful: the release ran an irreversible data migration,
    the old version has a known security vulnerability that was just disclosed, or the problem
    is in data that the old version would also choke on. Even then, push the fix through the
    progressive pipeline, possibly with shortened bake times approved by the incident commander.

??? question "What makes trunk-based development safe, given that unfinished code lands on main?"
    Unfinished features are hidden behind release flags that default off, changes are small and
    reviewed, tests run on every commit, and broken commits are reverted immediately. The code is
    deployed but not released, so users see nothing until the flag is turned on progressively.

## Further reading

- [AWS Builders' Library: Automating safe, hands-off deployments](https://aws.amazon.com/builders-library/automating-safe-hands-off-deployments/)
- [AWS Builders' Library: Ensuring rollback safety during deployments](https://aws.amazon.com/builders-library/ensuring-rollback-safety-during-deployments/)
- [Google SRE workbook: Canarying releases](https://sre.google/workbook/canarying-releases/)
- [Martin Fowler: Feature Toggles](https://martinfowler.com/articles/feature-toggles.html)
- [Stripe: Online migrations at scale](https://stripe.com/blog/online-migrations)
- [OpenGitOps principles](https://opengitops.dev/)
- [DORA research program](https://dora.dev/)
