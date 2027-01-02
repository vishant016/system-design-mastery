# Design an Experimentation (A/B Testing) Platform

!!! abstract "The problem in one minute"
    An experimentation platform lets hundreds of teams ask "did this change cause users to behave
    differently?" and get an answer they can trust, many times a week, without a statistician in the loop.
    Microsoft's ExP, Google's overlapping experiment infrastructure, Netflix's platform, Booking.com and
    LinkedIn all converged on the same shape. **Assign** units (users, devices, organizations) to variants
    with a deterministic hash so assignment is local, sticky and free. **Log exposures** at the moment the
    experience diverges. **Compute metrics** by joining exposures to events in a batch pipeline, with a
    near-real-time path for guardrails. **Analyze** with statistics that survive real-world abuse:
    variance reduction (CUPED), sequential tests that tolerate peeking, and automatic checks such as
    sample ratio mismatch. The hard parts are not throughput. They are **trustworthiness** (a pipeline bug
    looks exactly like a product win), **interference** between units in marketplaces and social graphs,
    and an organization that wants answers faster than statistics allows.

## 1. Clarify the problem

| Question | Why it matters | Assumed answer |
|---|---|---|
| What product and scale? | Sample sizes, data volume | Consumer app, web and mobile plus backend services; 100M daily active users |
| How many concurrent experiments? | Assignment design, analysis compute | ~1,000 running at once, ~10,000 per year |
| Randomization units? | Hashing key, analysis | Users (signed in), devices (logged out), sessions, organizations (B2B features), time-region cells (marketplace) |
| Who runs experiments? | Self-service, guardrails | Product teams without statisticians; a central team owns the platform and metric definitions |
| How quickly must harm be detected? | Near-real-time path | Severe regressions (crashes, errors, revenue) within an hour; normal decisions after 1–2 weeks |
| Statistical approach? | Engine design | Frequentist, with sequential testing for monitoring and variance reduction by default |
| Relationship to feature flags? | Delivery path | Experiments are flags with variants, exposure logging and analysis; same SDKs ([feature flags](feature-flags.md)) |
| Marketplace or network effects? | Randomization design | Yes: a delivery marketplace and a social feed |

## 2. Requirements

**Functional**

- Define experiments: hypothesis, unit, eligibility (targeting), variants and weights, layer, primary
  metric, guardrails, minimum detectable effect, planned duration and stopping rule.
- Deterministic, sticky assignment in every SDK (server, web, iOS, Android), consistent across languages.
- Overlapping experiments with optional mutual exclusion (layers) and long-term holdouts.
- Exposure logging, deduplicated, at the point of divergence.
- A metric catalog: definitions as code, owners, versioning, reuse across experiments.
- Scorecards: effect, confidence interval and p-value for every metric, segment slicing, time series of
  the effect.
- Automatic trust checks: sample ratio mismatch, A/A validation, pre-period bias, data freshness.
- Guardrail monitoring with alerts and automatic stopping.
- Designs for interference: cluster randomization and switchback experiments.

**Non-functional**

- **Assignment:** microseconds, no network call on the request path, no dependency on the platform
  being up.
- **Correctness:** false positive rate at the nominal level (5%) even when people look at results
  daily; every number traceable to its query and data version.
- **Freshness:** guardrails within ~15–60 minutes; full scorecards daily.
- **Scale:** ~10¹⁰ events/day, ~2 × 10⁹ exposures/day, ~1,000 scorecards recomputed daily with
  hundreds of metrics each.
- **Cost:** analysis compute must grow with the number of experiments times metrics, not with the number
  of events per experiment.

**Out of scope:** the flag delivery system itself (reused), the product analytics UI, ML model training
pipelines (they are users of the platform).

## 3. Back-of-the-envelope estimates

**Events.** 100M DAU × ~100 logged events per user per day:

$$
\frac{10^8 \times 100}{10^5 \text{ s}} = 10^5 \text{ events/s average},\quad \approx 3 \times 10^5 \text{ at peak}
$$

At ~500 B per event that is 5 TB/day raw, roughly 0.5–1 TB/day as compressed columnar files.

**Assignments.** ~500 flag or experiment evaluations per user per day is 5 × 10¹⁰/day ≈ 5 × 10⁵/s. At
~1 µs each that is half a CPU core across the whole fleet. As a remote call it would be a 500K RPS
service on the critical path of every product. LinkedIn reported in 2020 that with hash-based assignment about
99.98% of evaluations happened inside application instances, at a scale of "up to 35 trillion evaluations
and 41,000 A/B tests"
([LinkedIn Engineering](https://www.linkedin.com/blog/engineering/ab-testing-experimentation/a-b-testing-variant-assignment)).

**Exposures.** Each user is exposed to ~20 experiments per day; deduplicated per (user, experiment, day)
that is 2 × 10⁹ rows/day, ~200 GB raw.

**Sample size.** For a two-sided test at \( \alpha = 0.05 \) with 80% power, the per-variant sample size
is approximately

$$
n \approx \frac{2\,(z_{0.975} + z_{0.8})^2\,\sigma^2}{\delta^2} = \frac{2\,(1.96 + 0.84)^2\,\sigma^2}{\delta^2} \approx \frac{16\,\sigma^2}{\delta^2}
$$

the rule of thumb Google's overlapping-experiments paper attributes to Kohavi. For a conversion rate of
5% (\( \sigma^2 = p(1-p) = 0.0475 \)) and a 2% relative lift (\( \delta = 0.001 \)):

$$
n \approx \frac{16 \times 0.0475}{0.001^2} = 760{,}000 \text{ users per variant}
$$

If 30M distinct users trigger the feature per week and the experiment gets 10% of traffic (5% per arm),
each arm collects 1.5M users per week, so one week suffices. Detecting a 0.5% lift instead needs 16x the
users, because sample size scales with \( 1/\delta^2 \); that is why large companies push variance
reduction so hard.

**Analysis compute.** The unit of analysis is the user, so the pipeline first aggregates events into a
user-day metrics table: 10⁸ users × ~300 metrics stored as compressed columns ≈ tens of GB per day. The
daily job joins it with active assignments (~20 per user, so ~2 × 10⁹ joined rows), updates per-(user,
experiment) cumulative values, and reduces them to **sufficient statistics** per (experiment, variant,
metric): counts, sums, sums of squares and cross-products. 1,000 experiments × 3 variants × 300 metrics ×
6 numbers is ~5 million numbers: the statistics engine never touches raw events.

!!! info "The defining asymmetry"
    Assignment is a pure function you can run anywhere in a microsecond. Measurement is a large
    distributed join that must be exactly right. Put the cleverness in the pipeline and the statistics,
    and keep assignment boringly deterministic.

## 4. API design

**Experiment definition (control plane).**

```json
{
  "key": "checkout-one-page",
  "owner": "team-checkout",
  "hypothesis": "A one-page checkout raises order conversion",
  "unit": "user_id",
  "layer": "checkout-flow",
  "eligibility": { "platform": ["web", "ios"], "country_not_in": ["KR"] },
  "allocation_pct": 10.0,
  "variants": [ { "key": "control", "weight": 50 }, { "key": "one_page", "weight": 50 } ],
  "salt": "checkout-one-page-r1",
  "metrics": {
    "primary": "order_conversion",
    "guardrails": ["crash_rate", "p95_page_load_ms", "revenue_per_user", "support_contacts"],
    "secondary": ["checkout_time_s", "payment_errors"]
  },
  "design": { "mde_relative": 0.02, "alpha": 0.05, "power": 0.8,
              "sequential": "group_sequential_obf", "max_duration_days": 14 }
}
```

**SDK (data plane), shared with feature flags.**

```python
variant = exp.get_variant("checkout-one-page", context={"user_id": u.id, "platform": "web"})
# Pure local computation; logs an exposure event (deduplicated) when called.
if variant == "one_page":
    render_one_page_checkout()
else:
    render_classic_checkout()

exp.track("order_completed", context={"user_id": u.id}, value=order.total_minor)
```

**Results and operations.**

```http
GET  /v1/experiments/checkout-one-page/scorecard?as_of=2026-12-29&segment=platform
-> { "srm": {"p_value": 0.41, "ok": true},
     "metrics": [ { "key": "order_conversion", "control": 0.0512, "treatment": 0.0524,
                    "rel_lift": 0.0234, "ci95": [0.0071, 0.0397], "p_value": 0.005,
                    "cuped": true, "sequential_boundary_crossed": true } ] }

POST /v1/experiments/checkout-one-page/stop      { "reason": "guardrail crash_rate" }
POST /v1/experiments/checkout-one-page/ship      { "variant": "one_page" }    -> converts to a flag at 100%
```

## 5. Data model

```mermaid
erDiagram
    LAYER ||--o{ EXPERIMENT : "contains"
    EXPERIMENT ||--|{ VARIANT : "has"
    EXPERIMENT ||--o{ EXPOSURE : "records"
    EXPERIMENT }o--o{ METRIC_DEF : "measures"
    EXPERIMENT ||--o{ SCORECARD_STAT : "summarized by"
    LAYER {
        string layer_id
        int bucket_count
        string salt
    }
    EXPERIMENT {
        string key
        string layer_id
        string unit_type
        string salt
        int range_start
        int range_end
        string status
        timestamp started_at
    }
    VARIANT {
        string experiment_key
        string variant_key
        int weight
    }
    EXPOSURE {
        string unit_id
        string experiment_key
        string variant_key
        timestamp first_exposed_at
        string platform
    }
    METRIC_DEF {
        string key
        string numerator_sql
        string denominator_sql
        string unit_type
        int version
        string owner
    }
    SCORECARD_STAT {
        string experiment_key
        string variant_key
        string metric_key
        date as_of
        bigint n
        double sum_y
        double sum_y2
        double sum_x
        double sum_x2
        double sum_xy
    }
```

| Data | Access pattern | Store | Why |
|---|---|---|---|
| Experiment and layer config | Small, read by every SDK | Relational + distributed as flag rules (snapshot + stream) | Same delivery path as flags: local evaluation, propagation in seconds |
| Raw events | Append, scan by date | Kafka, then partitioned columnar tables in the [lakehouse](data-lakehouse.md) | Cheap storage, replayable, many engines |
| Exposures | Append; join by (unit, experiment) | Same, partitioned by date and experiment | Join key for every metric |
| User-day metrics | Write once per day; scan by date | Columnar table, one column per metric | Unit-level aggregates are the input to all statistics |
| Per-(user, experiment) cumulative values | Incremental update daily | Columnar table partitioned by experiment | Needed because variance of cumulative per-user values cannot be rebuilt from daily sums |
| Sufficient statistics and scorecards | Point reads by experiment | Relational or key-value | Tiny; serves the UI |
| NRT guardrail counters | Per-minute increments | Stream processor state + OLAP store | Minutes of freshness for harm detection |
| Metric definitions | Versioned, reviewed | Git repository compiled into the catalog | Definitions are code; changes are reviewed and versioned |

## 6. High-level design

```mermaid
flowchart LR
    UI["Experiment UI and API"]
    CFG["Config service<br/>validation, layers, review"]
    FLAG["Flag delivery<br/>snapshots and streams"]
    SDK["SDKs in services and apps<br/>hash assignment, exposure log"]
    COL["Event collectors"]
    LOG["Event log<br/>Kafka"]
    NRT["Stream jobs<br/>guardrails, SRM"]
    LAKE[("Lakehouse tables<br/>events, exposures")]
    BATCH["Batch metric jobs<br/>user-day, cumulative"]
    STATS["Statistics engine<br/>CUPED, sequential tests"]
    SC["Scorecards and alerts"]

    UI --> CFG
    CFG --> FLAG
    FLAG --> SDK
    SDK --> COL
    COL --> LOG
    LOG --> NRT
    LOG --> LAKE
    LAKE --> BATCH
    BATCH --> STATS
    NRT --> STATS
    STATS --> SC
    SC -->|"auto-stop"| CFG
```

**Write path (configuration).** An experimenter defines an experiment; the config service validates it
(the layer has free traffic, control and treatment share eligibility rules, metrics exist, the sample
size is achievable within the maximum duration) and publishes it as flag rules. Google's paper describes
the same automated checks on experiment configuration files: syntax, conflicts, traffic availability,
"does the experiment have a control"
([Tang et al., KDD 2010](https://research.google/pubs/overlapping-experiment-infrastructure-more-better-faster-experimentation/)).

**Request path.** The SDK evaluates assignment locally from the cached rules, returns a variant, and
emits an exposure event once per (unit, experiment, day). Product code branches on the variant and
logs business events as it always does.

**Measurement path.** Events and exposures flow through Kafka. A streaming job maintains per-minute
guardrail counters per (experiment, variant) and checks sample ratios continuously. A daily batch job
builds user-day metrics, joins them with exposures (counting only events after each user's first
exposure), updates cumulative per-user values, and writes sufficient statistics. The statistics engine
produces scorecards and fires alerts; a guardrail breach can stop the experiment through the same
control plane that flags use for automatic rollback.

```mermaid
sequenceDiagram
    participant U as User app
    participant S as Checkout service
    participant K as SDK in process
    participant L as Event log
    participant B as Batch metrics
    participant E as Stats engine
    U->>S: GET /checkout
    S->>K: get_variant checkout-one-page, user u_19
    K->>K: layer bucket, then variant hash with experiment salt
    K->>L: exposure u_19, one_page, first time today
    K-->>S: one_page
    S-->>U: one-page checkout
    U->>S: POST /orders
    S->>L: event order_completed u_19
    Note over B: nightly, after the day is complete
    B->>L: read exposures and events for day D
    B->>B: user-day metrics, keep events after first exposure
    B->>E: sufficient statistics per variant and metric
    E->>E: CUPED, sequential boundary, SRM check
```

## 7. Deep dives

### 7.1 Assignment: hashing, layers and units

**Deterministic hashing.** Assign with two hashes. The first, salted by the **layer**, places the unit
in one of 10,000 buckets; each experiment in the layer owns a disjoint bucket range, which is what makes
experiments in one layer mutually exclusive. The second, salted by the **experiment**, picks the
variant among units in that range:

```python
def bucket(salt: str, unit_id: str, buckets: int) -> int:
    digest = md5(f"{salt}:{unit_id}".encode()).digest()
    return int.from_bytes(digest[:8], "big") % buckets

def assign(layer, exp, unit_id):
    b = bucket(layer.salt, unit_id, 10_000)
    if not (exp.range_start <= b < exp.range_end):   # 10% allocation = a 1,000-bucket range
        return None                                  # in another experiment of this layer, or none
    v = bucket(exp.salt, unit_id, 100)               # independent hash picks the variant
    cut = 0
    for var in exp.variants:                         # weights sum to 100
        cut += var.weight
        if v < cut:
            return var.key
```

Properties: no storage, no network, identical in every language (the hash, the input encoding and the
modulo are part of the SDK conformance suite), and sticky as long as the salts and ranges do not
change. An experiment outside any layer is simply a layer of one. The second hash is what makes
**re-randomization** cheap: a new experiment salt reshuffles users between variants without moving any
other experiment's range. Kohavi and colleagues describe the same two-level scheme, with a different
hash seed per experiment at the second level ([KDD 2012](https://exp-platform.com/Documents/puzzlingOutcomesInControlledExperiments.pdf)).
If the variant were chosen from the same layer bucket instead, re-salting one experiment would mean
re-salting the whole layer. LinkedIn applies MD5 to the combination of member ID and experiment identifier and maps the
digest to [0, 1). Its argument against storing random assignments is that the assignment store would
become a critical dependency and a bottleneck for the whole platform
([LinkedIn Engineering](https://www.linkedin.com/blog/engineering/ab-testing-experimentation/a-b-testing-variant-assignment)).
Bing's front ends likewise assign every request to flights with a pseudo-random hash of an anonymous user
ID, adding less than a millisecond
([Kohavi et al., KDD 2013](https://exp-platform.com/Documents/2013%20controlledExperimentsAtScale.pdf)).

**When to store assignments instead.** Netflix described two allocation styles in 2016: **batch** allocation
populates a test from a custom query that resolves to a fixed set of members, and **real-time**
allocation evaluates rules as the member uses the product and records the allocation
([Netflix TechBlog](https://netflixtechblog.com/its-all-a-bout-testing-the-netflix-experimentation-platform-4e1ca458c15)).
Store assignments when membership depends on something a hash cannot see: a cohort chosen by a query, a
"first come first served" cap, or eligibility that must not change once assigned. Even then, materialize
the stored set into the rules snapshot (as a segment) so evaluation stays local.

**Overlapping experiments and layers.** With 1,000 concurrent experiments, each user must be in many at
once. Two schools:

| Approach | How | Pros | Cons |
|---|---|---|---|
| Fully overlapping, independent salts | Each experiment hashes with its own salt; a user is in any experiment whose range they fall into | Maximum traffic for everyone; simplest | Two experiments that change the same thing can collide or produce invalid combinations |
| Layers (Google) / number lines (Bing) | Parameters are partitioned into layers; within a layer, experiments get disjoint bucket ranges, so a user is in at most one experiment per layer | Guarantees no conflicting combinations on the same surface | Traffic in a busy layer is scarce; configuration discipline needed |

Google's design nests **domains** (segmentations of traffic) and **layers** (subsets of system
parameters); each request is in at most one experiment per layer, and the hash includes the layer
(`mod = f(cookie, layer) % 1000`) so assignments in different layers are independent. That is the
first hash in the code above. **Launch layers**
run over all traffic and are used to roll out launched features gradually without disturbing running
experiments. Google also orders diversion types (user ID, then cookie, then cookie-day, then random
traffic) and shows that the unit changes the required experiment size
([Tang et al., KDD 2010](https://research.google/pubs/overlapping-experiment-infrastructure-more-better-faster-experimentation/)).
Bing calls the same idea **number lines**: a user is in one flight per number line and in many flights
overall ([Kohavi et al., KDD 2013](https://exp-platform.com/Documents/2013%20controlledExperimentsAtScale.pdf)).

**Decision:** overlap by default with independent salts, layers for surfaces where conflicts are
plausible (checkout flow, ranking), and automated interaction detection. Bing's experience is that
statistical interactions between concurrent experiments are relatively rare and more often indicate bugs
than true interactions, so alert on them rather than forbidding overlap.

```mermaid
flowchart TB
    T["All traffic, hashed per user"] --> HO["Global holdout 2 percent<br/>no experiments"]
    T --> MAIN["Experiment traffic 98 percent"]
    MAIN --> L1["Layer: checkout flow<br/>one experiment per user"]
    MAIN --> L2["Layer: ranking<br/>one experiment per user"]
    MAIN --> OV["Overlapping experiments<br/>independent salts"]
    L1 --> E1["Exp A 10 percent"]
    L1 --> E2["Exp B 20 percent"]
    L2 --> E3["Exp C 50 percent"]
```

**Holdouts.** A small slice of users in no experiments measures the cumulative effect of everything
shipped, and the cost of experimentation itself. Bing held out 10% of users from all experimentation and
found the experimental population consistently slower by 25–30 ms of page-load time, about 20 ms of it
from cache fragmentation, because treatments that return different results cannot share cache entries
(four ranker layers with four variants each fragment the cache by \( 4^4 = 256 \))
([Kohavi et al., KDD 2013](https://exp-platform.com/Documents/2013%20controlledExperimentsAtScale.pdf)).

**Choosing the unit.**

| Unit | Use when | Watch out for |
|---|---|---|
| User ID | Signed-in experiences, retention metrics | Logged-out traffic is excluded |
| Device or cookie ID | Logged-out web and app traffic | Same person on two devices sees two variants; cookie churn inflates user counts |
| Session or request | Stateless backend changes (latency, ranking) with no learning effects | Users see inconsistent experiences; per-user metrics are no longer independent |
| Organization | B2B features (everyone in a company sees the same UI) | Few units, high variance: needs many orgs or long tests |
| Cluster of users | Social features with spillover | Fewer units, lower power (section 7.5) |
| Time-region window | Marketplaces with shared supply | Carryover between windows, low power (section 7.5) |

When the analysis unit differs from the randomization unit (page-level click-through rate in a
user-randomized test), observations are correlated. Use the **delta method** for ratio metrics instead
of treating page views as independent, or variance is underestimated and false positives multiply.

**Re-randomization.** A long-lived bucket system reuses the same users experiment after experiment, so
one experiment's effect can carry into the next. Kohavi and colleagues observed carryover effects lasting
weeks and, in one case, about three months. Their fix: change the hashing salt for each experiment, and
before starting, compare would-be treatment and control users over a pre-period; if this retrospective
A/A shows a difference on key metrics with p < 0.2, change the salt and retry
([Kohavi et al., KDD 2012](https://exp-platform.com/Documents/puzzlingOutcomesInControlledExperiments.pdf)).

### 7.2 Exposure logging and triggering

Assignment says which variant a user *would* see; **exposure** says they reached the point where the
variants differ. Analyze only exposed (triggered) users. A checkout experiment assigned to 10M users but
reached by 1M of them dilutes any effect tenfold if you analyze all 10M, and because the required sample
grows with \( 1/\delta^2 \), dilution is very expensive.

Rules that keep triggered analysis valid:

- **Log the counterfactual in control.** Control users must log an exposure at the same point where
  treatment users would have seen the change, even though control renders nothing new. Google's paper
  stresses logging both the factual (treatment triggered) and counterfactual (control would have
  triggered).
- **Log at the divergence point, not at assignment.** If the SDK logs on `get_variant` but the code calls
  it only in the treatment branch, control has no exposures, and the analysis is broken.
- **The trigger condition must not depend on the treatment.** If treatment makes a page load faster and
  more users reach the trigger point, the exposed populations differ for reasons other than chance.
  This is a common cause of sample ratio mismatch (section 7.4).
- **Deduplicate** on (unit, experiment, day) in the SDK and again in the pipeline, keeping the first
  exposure timestamp, which bounds which events count.

### 7.3 Metrics pipeline

**Metric definitions are code.** Each metric has a key, owner, unit, numerator and denominator
definitions over event tables, aggregation (sum, count, distinct, ratio, percentile), filters, and a
version. Changing a definition creates a new version; scorecards record which version they used. A
semantic layer compiles definitions into SQL so 300 metrics come from one scan, not 300.

**Batch pipeline (authoritative, daily).**

1. **Clean**: drop bot traffic and internal users, deduplicate events by event ID, fix clocks on mobile
   events using server receive time bounds.
2. **User-day aggregation**: one row per (unit, day) with one column per metric component, written as an
   idempotent partition overwrite ([data pipelines](../patterns/data-pipelines.md)).
3. **Exposure join**: for each active experiment, join exposures with user-day rows on unit, counting
   only days on or after first exposure (and events after the exposure timestamp on the first day).
4. **Cumulative per-user values**: update each (experiment, unit) row with the day's values.
5. **Sufficient statistics**: reduce to n, \( \sum y \), \( \sum y^2 \), plus pre-period covariates
   \( \sum x \), \( \sum x^2 \), \( \sum xy \) per (experiment, variant, metric), and per segment.
6. **Validate** before publishing: row counts, freshness, SRM, A/A experiments that must show no effect.

Late data (mobile events uploaded hours later) is handled by recomputing the last two or three days on each
run, which is cheap because the user-day table is partitioned by date.

**Near-real-time pipeline (guardrails, minutes).** A stream processor keyed by unit keeps per-minute
counters of guardrail metrics (crashes, errors, latency histograms, revenue) per (experiment, variant).
Because assignment is a deterministic function, the stream job can compute a user's variant directly from
the config snapshot instead of joining with the exposure stream, provided the eligibility rules can be
evaluated from the event's own attributes; for triggered experiments it joins against exposures held
in keyed state. Its answers are approximate and fast; the batch result is the one
that decides launches. The event-time, watermark and exactly-once concerns are the same as in
[ad click aggregation](ad-click-aggregation.md).

### 7.4 Statistics: tests, power, peeking and variance reduction

**The basic test.** For a metric with per-unit values, compare means with Welch's t-test:

$$
\hat\Delta = \bar{y}_T - \bar{y}_C,\qquad
\mathrm{SE}(\hat\Delta) = \sqrt{\frac{s_T^2}{n_T} + \frac{s_C^2}{n_C}},\qquad
t = \frac{\hat\Delta}{\mathrm{SE}(\hat\Delta)}
$$

With millions of units the t-distribution is effectively normal. Report the **relative** lift
\( \hat\Delta / \bar{y}_C \) with a confidence interval from the delta method, because "conversion rose
from 5.12% to 5.24%" is easier to act on than an absolute difference. Cap or winsorize heavy-tailed
metrics such as revenue per user, or a handful of large purchases dominates the variance.

**Peeking.** Experimenters look at results every day and stop when the p-value dips under 0.05. That
breaks the test's assumption of a fixed sample size. Evan Miller's simulation of an A/A test checked after
every observation found a 26.1% false positive rate instead of 5%
([How Not To Run an A/B Test](https://www.evanmiller.org/how-not-to-run-an-ab-test.html)). Two families
of fixes:

| Method | Idea | Pros | Cons |
|---|---|---|---|
| Group sequential test (GST) | Plan a maximum sample and a few looks; spend alpha with strict early boundaries (O'Brien-Fleming) | Highest power when the maximum sample can be estimated; Spotify's platform uses it | Needs a planned maximum and analysis schedule |
| Always-valid inference (mSPRT and relatives) | p-values and intervals valid at any stopping time | Look as often as you like, including on streaming data | Less power than GST for a well-planned test; tuning parameter |
| Fixed horizon, no peeking | Decide at the planned end only | Simplest | People peek anyway |

Bing's alerting used O'Brien-Fleming boundaries: in a 7-day experiment with daily checks the first day's
p-value cutoff was \( 5 \times 10^{-8} \) and the last was 0.040, and the decision scorecard ran for a
multiple of whole weeks, usually two
([Kohavi et al., KDD 2013](https://exp-platform.com/Documents/2013%20controlledExperimentsAtScale.pdf)).
Spotify's comparison concludes that GST has the highest power when the maximum sample size can be
estimated, and recommends always-valid inference when it cannot or when data streams in
([Spotify Engineering](https://engineering.atspotify.com/2023/3/choosing-sequential-testing-framework-comparisons-and-discussions)).
Johari, Pekelis and Walsh developed always-valid p-values for A/B testing and deployed them in a large
commercial platform ([arXiv](https://arxiv.org/abs/1512.04922)).

**Decision:** GST with O'Brien-Fleming-style boundaries for decision metrics (planned duration in whole
weeks), always-valid tests for guardrails that are monitored continuously. Freeze the primary metric and
stopping rule when the experiment starts, and show the scorecard with "not yet decidable" rather than raw
p-values before the first planned look.

**CUPED: variance reduction with pre-experiment data.** Much of the variance in a user's metric is
explained by who the user is. Use each user's pre-period value \( X \) of the same metric as a control
variate:

$$
Y_{\mathrm{cv}} = Y - \theta\,(X - \bar{X}),\qquad \theta = \frac{\mathrm{Cov}(X, Y)}{\mathrm{Var}(X)},\qquad
\mathrm{Var}(\bar{Y}_{\mathrm{cv}}) = \mathrm{Var}(\bar{Y})\,(1 - \rho^2)
$$

where \( \rho \) is the correlation between pre- and in-experiment values. Because assignment is random,
\( X \) is balanced across arms and the adjusted difference is still unbiased. With \( \rho = 0.7 \)
variance falls by 49%, so the same power needs about half the users or half the duration. Deng, Xu,
Kohavi and Walker reported about 50% variance reduction on Bing
([WSDM 2013](https://exp-platform.com/Documents/2013-02-CUPED-ImprovingSensitivityOfControlledExperiments.pdf)).
The pipeline only needs \( \sum x \), \( \sum x^2 \) and \( \sum xy \) per variant, which is why the
sufficient statistics include them. New users have no pre-period; use zero plus an indicator, or other
pre-assignment covariates.

**Many metrics, many slices.** A scorecard with 300 metrics will show ~15 "significant" ones at
\( \alpha = 0.05 \) by chance. Declare one primary metric (or a small overall evaluation criterion) and a
fixed guardrail set before starting; treat everything else as exploratory. Bing standardized success
criteria on a small set of metrics and encouraged experimenters slicing by segment to use much smaller
p-value thresholds (for example \( 10^{-4} \)).

### 7.5 Trust: SRM, guardrails, novelty and interference

**Sample ratio mismatch.** If the design says 50/50 and you observe 50.2/49.8 on 1.6M users, something
is wrong. Fabijan et al. use the example of 821,588 versus 815,482 users, which has less than a 1 in
500,000 chance of arising from a fair split, and estimate that about 6% of experiments at Microsoft
exhibit an SRM; they cite LinkedIn finding SRMs in about 10% of triggered analyses
([KDD 2019](https://exp-platform.com/Documents/2019_KDDFabijanGupchupFuptaOmhoverVermeerDmitriev.pdf)).
Check with a chi-square goodness-of-fit test on unit counts per variant:

$$
\chi^2 = \sum_{v} \frac{(O_v - E_v)^2}{E_v}
$$

For the example, \( E = 818{,}535 \) per arm, so \( \chi^2 = 2 \times 3{,}053^2 / 818{,}535 \approx 22.8 \)
with one degree of freedom, p ≈ \( 2 \times 10^{-6} \) (z ≈ 4.8). Because the platform runs this test on
every experiment every day, alert at a strict threshold such as p < 0.001, or the alerts themselves
become noise. An SRM usually **invalidates** the results; the platform should block the scorecard (not
just warn) until someone explains it. Common causes: the
treatment crashes or redirects before logging, bot filtering removes more of one arm, the trigger
condition depends on the treatment, a mid-experiment change of weights, telemetry that one arm loses more
often (a faster or crashing variant may exit before its logs are sent), or logging bugs. The KDD 2019 paper
describes a Skype audio experiment, randomized by call, in which the analysis collected 30% fewer
treatment sessions than control. The cause: a configuration refresh in the middle of a call was
correctly not applied, but a bug updated the in-memory variant ID, so those calls were logged under the
wrong variant.

**A/A tests.** Run continuous A/A experiments through the full pipeline. About 5% should be significant
at \( \alpha = 0.05 \), and p-values should be uniform. Google's paper uses uniformity trials to estimate
metric variance for its sizing tool.

**Guardrails and automatic stopping.** Every experiment carries platform-wide guardrails (crash rate,
error rate, latency, revenue, unsubscribes) monitored by the near-real-time path with always-valid tests.
Alert only when a change is both statistically significant and large enough to matter; Bing does not
alert on a 2 ms page-load regression even at \( p < 10^{-10} \). A severe breach stops the experiment by
setting allocation to zero through the flag control plane, which is audited like any other change and
pages the owner (the auto-rollback in [feature flags](feature-flags.md)).

**Novelty and primacy.** Users click a new thing because it is new (novelty) or struggle with a changed
navigation at first (primacy). Plot the effect by day and by days-since-first-exposure; a decaying effect
is novelty. Kohavi et al. warn that early days are very noisy: in their model of an experiment with no
true effect, the first day's estimate had a 67% chance of falling outside the final 95% confidence bound,
so an early "trend" is often just the confidence interval narrowing. They also could not find an experiment
whose statistically significant result flipped sign because of these effects
([KDD 2012](https://exp-platform.com/Documents/puzzlingOutcomesInControlledExperiments.pdf)). For
long-term effects, keep a small long-term holdout after launch, or compare pre- and post-periods as
Google's paper describes.

**Interference (network effects).** Standard analysis assumes one unit's outcome does not depend on
another's assignment. Marketplaces and social products break that assumption:

- **Marketplaces.** A pricing change in treatment shifts demand, which changes courier availability for
  control users in the same city. DoorDash uses **switchback** tests: randomize region and time window
  (typically 30-minute windows over geographic divisions roughly at city level, sized with long A/A
  tests that trade bias against margin of error), switching back and forth between treatment and
  control, and analyze at the same region-window unit
  ([DoorDash Engineering](https://careersatdoordash.com/blog/switchback-tests-and-randomized-experimentation-under-network-effects-at-doordash/)).
  The costs: few units and therefore low power, carryover at window boundaries, and no view of slow
  effects such as courier retention.
- **Social graphs.** A messaging feature in treatment changes what control friends receive. **Cluster
  randomization** assigns whole graph clusters. LinkedIn detects interference by running individual
  randomization in half of 10,000 graph clusters and cluster randomization in the other half, then
  testing whether the two estimates differ; in one experiment they were 0.81 versus 0.24, evidence of
  network effects ([LinkedIn Engineering](https://www.linkedin.com/blog/engineering/ab-testing-experimentation/detecting-interference-an-a-b-test-of-a-b-tests)).
- **Shared infrastructure.** Caches, ML models retrained on data from both arms, and shared budgets
  (ads) leak effects between arms. Split budgets or models per arm when the effect matters.

| Design | Unit | Bias from interference | Power | Use for |
|---|---|---|---|---|
| User randomization | User | High when spillover exists | High | Most UI and ranking changes |
| Cluster randomization | Graph cluster | Lower (spillover at cluster edges) | Lower: fewer, larger units | Social and communication features |
| Switchback | Region × time window | Lower (carryover at window edges) | Low: few units, correlated | Pricing, dispatch, supply-side algorithms |
| Geo experiments | Market | Low | Very low | Marketing, city-level launches |

### 7.6 Feature flags and the experiment lifecycle

An experiment is a feature flag with three additions: variants tied to an analysis plan, exposure
logging, and a decision. Reusing the flag system ([feature flags](feature-flags.md)) gives local
evaluation, streaming updates, audit and kill switches for free, and means shipping a winner is just
"set the flag to 100% for the winning variant". The rules differ in two places:

- **Ramps change the population.** If treatment ramps from 1% to 50% while control stays fixed, the
  treatment-to-control ratio differs by day, and pooling days whose baselines differ can produce
  Simpson's paradox: treatment can lose on the pooled data while winning on each day. Ramp during a
  short canary phase, then hold weights constant for the analysis window, or analyze only the stable
  period.
- **Weights must not move users between arms.** With sticky bucketing, widening an experiment's bucket
  range only adds new users; re-weighting variants within a running multi-arm experiment reassigns
  users and is forbidden by the config validator.

```mermaid
stateDiagram-v2
    [*] --> Draft
    Draft --> Review: design and power check pass
    Review --> Canary: approved
    Canary --> Running: guardrails healthy, weights frozen
    Canary --> Stopped: guardrail breach
    Running --> Stopped: guardrail breach or SRM
    Running --> Decided: boundary crossed or max duration
    Decided --> Shipped: winner set to 100 percent flag
    Decided --> Abandoned: no win, flag removed
    Stopped --> Draft: fix and re-salt
    Shipped --> [*]
    Abandoned --> [*]
```

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks first |
|---|---|---|---|
| v1 | A few experiments per quarter | Flag with a percentage rollout; analyst writes SQL per experiment | Inconsistent metric definitions; peeking; no SRM checks; results argued about in meetings |
| v2 | Tens running, one product | Platform SDK with hashing and exposure logs, metric catalog, daily batch scorecards, SRM and A/A checks | Batch job runtime grows with experiments × metrics; conflicts between experiments on one surface |
| v3 | ~1,000 concurrent, many products | Layers and holdouts, incremental cumulative tables, sufficient statistics, CUPED and sequential tests by default, NRT guardrails with auto-stop | Interference in marketplace and social features; trust in self-serve results |
| v4 | Company-wide culture | Switchback and cluster designs, long-term holdouts, metric quality reviews, meta-analysis across experiments | Organizational: metric ownership, decision governance, avoiding metric gaming |

Booking.com credits its ability to let anyone run experiments to a central repository of successes and
failures, a generic code library that decouples experimentation from business logic, close monitoring of
data pipeline quality, and safeguards that let people own their experiments end to end
([Kaufman, Pitchforth and Vermeer, 2017](https://arxiv.org/abs/1710.08217)). None of those is a
statistics feature; all of them are platform features.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| SDKs in two languages hash differently | Users switch variants across platforms; diluted or biased effects | Cross-SDK conformance tests; per-platform SRM | Shared spec and test vectors for hashing and bucketing |
| Exposure logged only in treatment branch | Control has no exposures; analysis meaningless | SRM on triggered analysis | Log at divergence point in both arms; SDK lint rules |
| Telemetry loss differs by arm | Biased metrics | SRM, event-per-user ratios by arm | Block scorecard on SRM; investigate before any decision |
| Peeking and stopping early | False positives shipped | Ratio of "wins" that fail replication | Sequential boundaries; scorecard hides raw p-values before planned looks |
| Metric definition changed mid-experiment | Before/after mismatch | Metric version on scorecard | Versioned definitions; recompute the whole window on change |
| Carryover from a previous experiment | Pre-existing difference between arms | Retrospective A/A on pre-period | New salt per experiment; re-salt when the pre-period A/A fails |
| Batch pipeline late or partial | Stale or wrong scorecards | Freshness and row-count checks | Fail closed: do not publish partial days |
| Interference in marketplace | Biased estimate, wrong launch | Compare to switchback or cluster designs | Choose the unit by design review for marketplace changes |
| Bad treatment harms users | Revenue loss, crashes | NRT guardrails | Auto-stop via flag control plane; small canary phase first |
| Heavy-tailed metric | One whale decides the result | Influence diagnostics | Winsorize or cap, report trimmed means alongside |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why / when to switch |
|---|---|---|---|
| Assignment | Deterministic hashing, local | Stored random assignment service | Storage only for query-defined cohorts or capped enrollment; materialize into rules |
| Concurrency | Overlap by default, layers where needed | Strict mutual exclusion everywhere | Exclusion wastes traffic; interactions are rare and detectable |
| Statistics | Frequentist with GST and CUPED | Bayesian posteriors | Bayesian reporting is friendlier but priors and stopping rules still need governance; pick one and educate |
| Peeking control | GST for decisions, always-valid for guardrails | Fixed horizon only | Fixed horizon is fine if the platform enforces no early decisions |
| Analysis population | Triggered users with counterfactual logging | All assigned users | All-assigned is simpler and robust but diluted; use it as a check |
| Freshness | Daily authoritative + NRT guardrails | Fully streaming scorecards | Streaming everything costs more and invites peeking; minutes matter only for harm |
| Build vs buy | Build at this scale | Vendors (Optimizely, LaunchDarkly, Eppo by Datadog, Statsig) | Vendors win until data volume or custom designs dominate; warehouse-native vendors that compute on your own tables narrow that gap. Ownership changes fast: Datadog bought Eppo in 2025, and Statsig went to OpenAI in 2025 and then [to Amplitude in May 2026](https://www.amplitude.com/blog/amplitude-and-statsig-partnership). Keep assignment logs and metric definitions in your own warehouse so you can switch |

!!! tip "Principal's lens"
    - **The platform's product is trust, not p-values.** One shipped false positive that later reverses
      costs more credibility than a hundred slow experiments. Block scorecards on SRM and freshness
      failures instead of decorating them with warnings.
    - **Speed comes from sensitivity, not from peeking.** CUPED, triggering and good metric design can
      halve experiment duration; early stopping without sequential methods only manufactures wins.
    - **Metric definitions are the real asset.** Treat them like an API: owners, versions, reviews and
      deprecation. Arguments about results are usually arguments about definitions.
    - **Know when A/B testing is the wrong tool.** Marketplaces, social graphs and shared budgets need
      different randomization units, and some decisions (pricing strategy, brand) need longer-horizon
      methods. The platform should make the unit a design decision, not a default.
    - **Experimentation is an organizational system.** Booking and Microsoft both stress culture,
      repositories of past results and education alongside infrastructure. Fund them as part of the
      platform.

## 11. Interview follow-ups

??? question "Why hash for assignment instead of storing each user's variant?"
    Hashing is a pure function: microseconds, no storage, no network, identical on every server and
    device, and it keeps working when the platform is down. A stored assignment needs a lookup on
    every evaluation, which LinkedIn describes as a potential critical dependency and bottleneck.
    Store assignments only when enrollment depends on a query or a cap, and ship them as segments.

??? question "Your 50/50 experiment has 50.3% of users in treatment. What do you do?"
    Run a chi-square test; with millions of users that imbalance is almost certainly not chance. Treat
    the experiment as invalid until explained. Check for treatment crashes or redirects before
    logging, bot filtering by arm, triggers that depend on the treatment, weight changes mid-test, and
    telemetry differences. Fix and restart with a new salt.

??? question "How do you let product managers check results daily without inflating false positives?"
    Use a sequential design: group sequential tests with O'Brien-Fleming boundaries for decision
    metrics, or always-valid p-values for continuously monitored metrics. The scorecard shows whether
    a boundary has been crossed, not a naive p-value, and the stopping rule is fixed at launch.

??? question "What is CUPED and when does it help?"
    It subtracts the part of each user's metric predicted by their pre-experiment value of the same
    metric, scaled by theta = Cov(X, Y) / Var(X). Variance shrinks by a factor of (1 − ρ²) while the
    estimate stays unbiased because assignment is random. It helps most for metrics stable per user
    (sessions, spend) and not at all for brand-new users without history.

??? question "How would you test a new dispatch algorithm for a food delivery marketplace?"
    User-level randomization is biased because treatment and control share couriers. Use a
    switchback: randomize region-by-time windows (for example 30 minutes, city level), alternate
    treatment and control, and analyze at the window level with cluster-robust errors. Accept lower
    power and add washout periods at window boundaries. See [food delivery](food-delivery.md).

??? question "Two teams want to experiment on the checkout page at the same time. How?"
    Put both in a checkout layer so each user sees at most one of them, splitting the layer's traffic,
    or let them overlap with independent salts and monitor for interaction effects. Use the layer if
    the combinations could be broken or confusing; overlap if the changes are independent.

??? question "How do you size the batch pipeline for 1,000 experiments and 300 metrics?"
    Aggregate events into a user-day table once per day (one scan for all metrics), join it with
    active assignments (about 2 billion rows a day here), update cumulative per-user values per
    experiment, and reduce to sufficient statistics. Cost grows with users × active experiments, not
    with events per experiment, and the statistics engine only reads a few million numbers.

??? question "An experiment shows +3% engagement in week one and +0.5% in week three. Which do you believe?"
    Neither number alone. A decaying effect suggests novelty. Plot the effect by days since first
    exposure, and check whether new cohorts show the same early spike. Decide on the stabilized
    effect, and keep a long-term holdout if the decision is large.

## References

- D. Tang, A. Agarwal, D. O'Brien, M. Meyer, [Overlapping Experiment Infrastructure: More, Better, Faster Experimentation](https://research.google/pubs/overlapping-experiment-infrastructure-more-better-faster-experimentation/), KDD 2010.
- R. Kohavi, D. Tang, Y. Xu, [Trustworthy Online Controlled Experiments: A Practical Guide to A/B Testing](https://experimentguide.com/), Cambridge University Press, 2020.
- R. Kohavi, R. Longbotham, D. Sommerfield, R. Henne, [Controlled experiments on the web: survey and practical guide](https://link.springer.com/article/10.1007/s10618-008-0114-1), Data Mining and Knowledge Discovery, 2009.
- R. Kohavi et al., [Online Controlled Experiments at Large Scale](https://exp-platform.com/Documents/2013%20controlledExperimentsAtScale.pdf), KDD 2013.
- R. Kohavi et al., [Trustworthy Online Controlled Experiments: Five Puzzling Outcomes Explained](https://exp-platform.com/Documents/puzzlingOutcomesInControlledExperiments.pdf), KDD 2012.
- A. Deng, Y. Xu, R. Kohavi, T. Walker, [Improving the Sensitivity of Online Controlled Experiments by Utilizing Pre-Experiment Data (CUPED)](https://exp-platform.com/Documents/2013-02-CUPED-ImprovingSensitivityOfControlledExperiments.pdf), WSDM 2013.
- A. Fabijan et al., [Diagnosing Sample Ratio Mismatch in Online Controlled Experiments](https://exp-platform.com/Documents/2019_KDDFabijanGupchupFuptaOmhoverVermeerDmitriev.pdf), KDD 2019.
- R. Johari, L. Pekelis, D. Walsh, [Always Valid Inference: Bringing Sequential Analysis to A/B Testing](https://arxiv.org/abs/1512.04922), arXiv 2015.
- M. Schultzberg, S. Ankargren, [Choosing a Sequential Testing Framework: Comparisons and Discussions](https://engineering.atspotify.com/2023/3/choosing-sequential-testing-framework-comparisons-and-discussions), Spotify Engineering, 2023.
- E. Miller, [How Not To Run an A/B Test](https://www.evanmiller.org/how-not-to-run-an-ab-test.html).
- Netflix Technology Blog, [It's All A/Bout Testing: The Netflix Experimentation Platform](https://netflixtechblog.com/its-all-a-bout-testing-the-netflix-experimentation-platform-4e1ca458c15), 2016.
- LinkedIn Engineering, [A/B testing at LinkedIn: Assigning variants at scale](https://www.linkedin.com/blog/engineering/ab-testing-experimentation/a-b-testing-variant-assignment) and [Detecting interference: an A/B test of A/B tests](https://www.linkedin.com/blog/engineering/ab-testing-experimentation/detecting-interference-an-a-b-test-of-a-b-tests).
- R. Lopez Kaufman, J. Pitchforth, L. Vermeer, [Democratizing online controlled experiments at Booking.com](https://arxiv.org/abs/1710.08217), CODE@MIT 2017.
- D. Kastelman, R. Ramesh, [Switchback Tests and Randomized Experimentation Under Network Effects at DoorDash](https://careersatdoordash.com/blog/switchback-tests-and-randomized-experimentation-under-network-effects-at-doordash/), 2018.
- Related on this site: [Feature flags & dynamic config](feature-flags.md), [Data lakehouse](data-lakehouse.md), [Data pipelines](../patterns/data-pipelines.md), [Ad click aggregation](ad-click-aggregation.md), [Queues, pub/sub & logs](../building-blocks/messaging.md), [Probabilistic data structures](../building-blocks/probabilistic.md), [Deployment & release engineering](../operations/deployment.md), [Observability](../operations/observability.md), [Recommendation system](recommendation-system.md), [Estimation calculator lab](../labs/estimation-calculator.md).
