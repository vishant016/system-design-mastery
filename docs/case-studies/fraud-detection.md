# Design a Real-Time Fraud Detection System

!!! abstract "The problem in one minute"
    Score every card payment for fraud **inside the authorization request**, within roughly 100 ms, and
    decide: allow, block, step up to 3-D Secure, or send to manual review. This is what Stripe Radar
    does for its merchants. The model is the easy part to describe and the hard part to keep honest. The
    system around it is harder still: a **feature store** that serves streaming features (this card's
    payments in the last hour) and batch features (this device's 90-day history) with identical meaning
    in training and serving; **velocity counters** updated at thousands of writes per second; a **rules
    engine** for fast, explainable, merchant-specific policy; **decision thresholds** set from a cost
    model, not a gut feeling; and a feedback loop where **labels arrive weeks or months late** and
    blocked payments never get labels at all. The central trade-off is fraud loss against false
    declines, and at a fraud base rate near 0.1%, even an excellent model blocks many good customers if
    the threshold is wrong.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
| --- | --- | --- |
| Who are we? | A payment platform scoring card-not-present payments for many merchants (Radar-like) | Network-wide data across merchants is the main advantage; multi-tenant rules |
| Where does scoring sit? | Synchronously in the authorization path, before the request goes to the card network | Hard latency budget; a scoring outage is a checkout outage |
| Actions? | Allow, block, request 3-D Secure, review (hold for a human); merchants add their own rules | Decision policy, not just a score |
| Volume? | ~200M payments/day, 10x spikes on peak shopping days | Feature-store and counter throughput |
| Labels? | Disputes (chargebacks) coded as fraud, early fraud warnings, manual review outcomes, merchant reports | Label delay, noise, and selection bias |
| Explainability? | Merchants see why a payment was blocked; full audit trail for every decision | Reason codes, immutable decision log |
| Other fraud types? | Account takeover, promo abuse and merchant fraud are separate systems that share the platform | Keep scope to payment fraud; reuse the feature and graph infrastructure |

## 2. Requirements

**Functional**

- `score(payment)` returns a risk score, a decision, reason codes and a decision ID, synchronously.
- Features from the request, from real-time aggregates (velocity counters per card, device, IP, email,
  customer, merchant), from batch history, and from the entity graph.
- A rules engine with platform rules and per-merchant rules, supporting shadow mode and backtesting.
- An ML model (plus challengers in shadow) whose scores map to actions through per-segment thresholds.
- Label ingestion from disputes, early fraud warnings, refunds and review outcomes; training datasets
  that are point-in-time correct.
- A review queue for humans, whose outcomes become labels.
- Explanations for merchants and an immutable audit log for every decision.

**Non-functional**

- **Latency:** p99 ≤ 100 ms for the whole risk decision, p50 ~30–50 ms. Stripe states that Radar makes
  its decision "in less than 100 milliseconds" while looking at "more than 1,000 characteristics" of a
  transaction ([How we built it: Stripe Radar](https://stripe.dev/blog/how-we-built-it-stripe-radar)).
- **Availability:** 99.99%, with a defined degraded mode. The payment path must never hang on the scorer.
- **Freshness:** velocity features reflect payments from the last second, or a card-testing burst
  escapes before the counters move.
- **Consistency of features:** the same feature has the same definition in training and serving.
- **Auditability:** every decision is reproducible from the logged inputs, model version and rule version.
- **Privacy and security:** card numbers never enter the risk system in the clear; use fingerprints and
  tokens. PCI scope stays minimal.

**Out of scope:** card issuing-side fraud, anti-money-laundering transaction monitoring, and the payment
flow itself (see the [payment system](payment-system.md) case study, whose fraud hooks this page fills in).

## 3. Back-of-the-envelope estimates

All volumes are illustrative assumptions.

**Throughput.**

$$
\frac{2 \times 10^8 \text{ payments/day}}{10^5 \text{ s/day}} = 2{,}000 \text{ TPS average}, \quad 6{,}000 \text{ at 3x peak}, \quad 20{,}000 \text{ on a 10x spike day}
$$

**Fraud volume.** Stripe describes fraud as "on the order of 1 out of every 1,000 payments". That is
~200,000 fraudulent attempts a day hidden among 200M, roughly two per second. The model is searching
for needles at a 0.1% base rate, and that fact drives everything in section 7.4.

**Velocity counters.** Each payment touches ~8 entities (card fingerprint, device, IP, email, customer,
shipping address, BIN, merchant). That means 8 reads and 8 increments per payment:

$$
6{,}000 \times 8 = 48{,}000 \text{ reads/s} + 48{,}000 \text{ increments/s at peak}, \quad \sim 160{,}000 \text{ each on a spike day}
$$

An in-memory KV store shard handles ~10⁵ simple operations/s. A windowed read-and-increment is a
small script rather than one operation, so budget a few operations each: a dozen or so shards (plus
replicas) cover the spike day, about what the memory below needs anyway. Throughput is not the problem;
**hot keys** are (one merchant's counter receiving every one of its 1,000 TPS).

**Counter memory.** Say ~10⁹ tracked entities. Dense bucketed windows (an hour in 12 five-minute
buckets, a day in 24 hourly buckets, a week in 168 hourly buckets) for 4 counters per entity is
\( 204 \times 4 \times 4 \text{ B} \approx 3.3 \) KB per entity, or 3.3 TB. Most entities are cold
(a card is used a few times a month), so store **sparse** buckets, only the non-zero ones, at an average
of ~100–200 bytes per entity: **100–200 GB**, sharded across memory with replicas. Expire entities with
no activity in the longest window.

**Served-feature logging.** ~1,000 features × ~4 bytes ≈ 4 KB per decision:

$$
2 \times 10^8 \times 4 \text{ KB} = 800 \text{ GB/day raw}, \quad \sim 160 \text{ GB/day compressed columnar}
$$

Labels take up to ~120 days to mature, and models train on several months of history, so keep at
least a year online in the lake: ~60 TB compressed. That is cheap relative to what it buys (zero
training/serving skew, section 7.2).

**Inference.** Assume ~2 ms of CPU per payment for the production model at batch size 1, and 2
challengers in shadow: \( 6{,}000 \times 3 \times 2 \text{ ms} = 36 \) cores at peak. Inference is
cheap; **fetching features** within the budget is the expensive part.

**Latency budget (p99 targets):**

| Step | Typical | p99 budget |
| --- | --- | --- |
| Network in and out, request parsing | 3 ms | 10 ms |
| Entity resolution (card fingerprint, device ID, IP enrichment) | 3 ms | 8 ms |
| Allow and block lists, hard limits (in-process) | 1 ms | 3 ms |
| Parallel feature fetch: online store, graph, and the synchronous read-and-increment of critical velocity counters (section 7.1) | 10 ms | 30 ms (hard timeout) |
| Model inference (champion only on the critical path) | 5 ms | 15 ms |
| Decision policy and rules | 1 ms | 4 ms |
| Decision log, stream-maintained counters, challenger scoring | async | 0 ms on the critical path |
| **Total** | **~25 ms** | **~70 ms, leaving 30 ms of margin under 100 ms** |

Adding per-step p99s overstates the end-to-end p99 a little, since all steps are rarely slow at once,
so treat the 30 ms margin as a floor.

## 4. API design

```http
POST /internal/risk/v1/score
Idempotency-Key: pa_01J8...
{
  "payment_attempt_id": "pa_01J8...",
  "merchant_id": "m_4411",
  "amount": 12900, "currency": "EUR",
  "card": {"fingerprint": "fp_7Hk...", "bin": "424242", "country": "DE", "funding": "credit"},
  "device": {"id": "dv_93a...", "ip": "203.0.113.7", "user_agent_hash": "ua_1f..."},
  "customer": {"id": "cus_88", "email_hash": "em_c2...", "account_age_days": 3},
  "shipping": {"address_hash": "ad_51...", "country": "NL"},
  "channel": "web", "is_recurring": false
}

200 OK
{
  "decision_id": "dec_01J8...",
  "score": 81,                      // calibrated, 0-99 scale
  "action": "request_3ds",          // allow | block | request_3ds | review
  "reasons": ["card_seen_on_many_devices_24h", "ip_country_mismatch", "new_account"],
  "rules_fired": ["platform:high_velocity_new_card"],
  "model_version": "radarlike-2026-12-02", "rules_version": "m_4411@v57",
  "degraded": false                 // true when features or the model timed out
}
```

Other endpoints:

| Endpoint | Purpose |
| --- | --- |
| `POST /internal/risk/v1/outcome` | The payment service reports what actually happened (authorized, declined by issuer, 3DS passed or failed). Updates counters for outcomes. |
| `POST /internal/risk/v1/labels` | Disputes, early fraud warnings, refunds marked as fraud, review results: `{payment_attempt_id, label, source, observed_at}` |
| `POST /v1/radar/rules` | Merchant rules in a small DSL, with `allocation` (0% = shadow) and a backtest report before activation |
| `GET /v1/decisions/{id}` | Explanation for the dashboard: top contributing features, rules fired, related payments |
| `POST /v1/reviews/{id}/resolve` | A human approves or refunds a held payment; the result becomes a label |

Design notes: the score call is **idempotent per payment attempt**, so a retried authorization does not
double-increment velocity counters. Returning a cached decision is not enough, because the first call
may have incremented the counters and then timed out. So the increment itself is idempotent: the
velocity service's atomic script records the `payment_attempt_id` (with a TTL) and increments only if
it was not already there. Raw card numbers never appear; the payment service sends a
fingerprint. Every response carries the versions needed to reproduce the decision.

## 5. Data model

```mermaid
erDiagram
    DECISION ||--|| FEATURE_SNAPSHOT : "logged with"
    DECISION ||--o{ LABEL : "later receives"
    DECISION }o--|| MODEL_VERSION : "scored by"
    DECISION }o--|| RULESET_VERSION : "evaluated with"
    ENTITY ||--o{ VELOCITY_BUCKET : "aggregates"
    ENTITY ||--o{ EDGE : "connects"
    DECISION {
        string decision_id PK
        string payment_attempt_id
        string merchant_id
        int score
        string action
        string reasons
        boolean degraded
        timestamp decided_at
    }
    FEATURE_SNAPSHOT {
        string decision_id PK
        string feature_vector
        string feature_set_version
    }
    LABEL {
        string decision_id PK
        string source PK
        string label
        timestamp event_at
        timestamp observed_at
    }
    ENTITY {
        string entity_type PK
        string entity_id PK
        timestamp first_seen
        string static_features
    }
    VELOCITY_BUCKET {
        string entity_key PK
        string counter PK
        bigint bucket_start PK
        bigint value
    }
    EDGE {
        string src_entity PK
        string dst_entity PK
        timestamp first_seen
        timestamp last_seen
        int count
    }
```

| Data | Access pattern | Store | Why |
| --- | --- | --- | --- |
| Velocity buckets | Read 8 entities and increment them, per payment, in milliseconds | Sharded in-memory KV with replication (Redis-like) and a durable changelog | Sub-millisecond, atomic increments; rebuildable from the event log |
| Online batch features | Point lookups by entity, refreshed hourly or daily | Low-latency KV ([NoSQL](../building-blocks/databases-nosql.md)) | Bulk-loaded from the lake, read-heavy |
| Entity graph | 1–2 hop neighborhood counts per payment; incremental edge updates | Adjacency lists in KV for online use; graph engine offline | Online needs bounded, precomputed lookups, not arbitrary traversals |
| Decisions and feature snapshots | Append-only, joined with labels later | Event log, then columnar lake | Training data, audit, explanations |
| Labels | Append-only, many sources per payment, arriving over months | Lake plus a small OLTP table for review queues | Label maturity tracking |
| Rules and model registry | Versioned, low write rate, cached in every scorer | Relational DB + object storage for model artifacts | Auditability, rollback |

**Labels are events with two timestamps.** `event_at` is when the fraud happened (the payment time);
`observed_at` is when you learned it (the dispute date). Training joins must use `observed_at` to know
which labels were *available* at a given training cutoff. Mixing these up is label leakage.

## 6. High-level design

```mermaid
flowchart LR
    PAY["Payment service<br/>authorization path"] -->|"score, 100 ms budget"| GW["Risk gateway<br/>timeouts, fallback"]
    GW --> ER["Entity resolution"]
    GW --> VEL["Velocity service<br/>in-memory counters"]
    GW --> OFS["Online feature store"]
    GW --> GR["Graph features"]
    GW --> RU["Rules engine<br/>platform and merchant"]
    GW --> MS["Model server<br/>champion + shadow"]
    GW --> DP["Decision policy<br/>thresholds per segment"]
    GW -->|"async"| LOG["Decision log<br/>with feature snapshot"]
    LOG --> SP["Stream processor"]
    SP --> VEL
    SP --> GR
    LOG --> LAKE[("Lake<br/>decisions, features, labels")]
    LBL["Labels: disputes,<br/>early warnings, reviews"] --> LAKE
    LAKE --> TR["Training and backtests"]
    TR --> REG["Model registry"]
    REG --> MS
    LAKE -->|"batch features"| OFS
    DP -->|"review action"| RQ["Manual review queue"]
    RQ --> LBL
```

**Scoring path.**

```mermaid
sequenceDiagram
    autonumber
    participant P as Payment service
    participant G as Risk gateway
    participant V as Velocity service
    participant F as Feature store
    participant R as Graph service
    participant M as Model server
    participant L as Decision log
    P->>G: score(payment attempt)
    G->>G: resolve entities, check allow and block lists
    par fetch features with a 30 ms deadline
        G->>V: read-and-increment counters for 8 entities
        V-->>G: post-increment counts
    and
        G->>F: batch features for card, device, customer
        F-->>G: features
    and
        G->>R: neighborhood counts for device and card
        R-->>G: counts, or timeout
    end
    G->>M: score(feature vector, missing-feature flags)
    M-->>G: calibrated score
    G->>G: decision policy - thresholds, merchant rules
    G-->>P: action, score, reasons, decision_id
    G-)L: decision, features, versions (async)
```

Walkthrough:

1. The **risk gateway** owns the deadline. It fans out in parallel with per-call timeouts and builds
   the feature vector from whatever arrived, marking missing features explicitly. The slowest of the
   parallel calls sets the latency, which the [tail latency lab](../labs/tail-latency.md) makes concrete.
2. **Pre-model rules** run first: hard allow lists (a merchant's own test cards), hard block lists
   (known stolen fingerprints), regulatory constraints. They are cheap and decisive.
3. The **model** produces a calibrated probability, mapped to a 0–99 score.
4. The **decision policy** turns score + amount + merchant settings + rules into an action. A score is
   not a decision; section 7.4 explains the split.
5. The decision and the **exact feature vector used** go to the log asynchronously. The stream
   processor updates slower aggregates and graph edges; the lake joins decisions with labels weeks later.

## 7. Deep dives

### 7.1 Velocity counters: sliding windows per card, device and IP

Velocity features are the workhorse of payment fraud: "5 declined attempts on this card in 10 minutes",
"12 distinct cards from this device today", "€3,000 on this email this week". Card testing, where
fraudsters script many stolen cards through small payments to find the live ones, shows up as bursts of
attempts and declines per IP, device and merchant long before any chargeback. Stripe notes that a single
heuristic such as IP address is usually not enough on its own, which is why the counters span several
entities ([Stripe on card testing](https://docs.stripe.com/risk/fraud/card-testing)).

Card networks police this too, which gives the model a hard ceiling to stay under. Visa's
[VAMP](https://corporate.visa.com/content/dam/VCOM/corporate/visa-perspectives/security-and-trust/documents/visa-acquirer-monitoring-program-fact-sheet-2025.pdf)
counts fraud reports plus disputes over settled card-not-present transactions. Since April 2026 a merchant in
the US, Canada, EU or Asia-Pacific is "excessive" at 1.5% (2.2% before) with at least 1,500 such cases a month.
It also tracks enumeration (card testing): 20% of authorizations with at least 300,000 attempts. Declined
attempts count there, so blocking before authorization is what helps.

**Window representations:**

| Option | Memory per counter | Accuracy | Cost |
| --- | --- | --- | --- |
| Exact event list (sorted set of timestamps) | O(events in window) | Exact | Unbounded under attack: one IP with 100K attempts holds 100K entries |
| **Bucketed sliding window** | O(number of buckets) | Window edge off by up to one bucket | Fixed memory; increments touch one bucket |
| Exponentially decayed counter | O(1) | Approximate, no hard window edge | Hard to explain ("12.4 recent payments"), but tiny |
| Distinct count sketch per bucket (HyperLogLog) | ~1 KB per sketch | ~3% standard error at 1 KB (1.04/√m for m registers; Redis spends 12 KB for 0.81%) | Needed for "distinct cards per device", mergeable across buckets |

**Decision: bucketed windows**, which is also what Stripe documents for Radar's velocity attributes:
"`hourly` is up to 3900 seconds (5 minute buckets)", `daily` uses 1-hour buckets, and so on
([Radar rules reference](https://docs.stripe.com/radar/rules/reference)). The window is therefore
approximate at its edge. That is fine for fraud and must be written into the feature definition so that
training data is computed the same way. Distinct counts use HyperLogLog sketches per bucket
([probabilistic data structures](../building-blocks/probabilistic.md)). The mechanics are the same as
the sliding-window [rate limiter](rate-limiter.md); try the [rate limiter lab](../labs/rate-limiter.md).

**Synchronous or asynchronous increments?**

- **Async (stream processor):** simple and decoupled, but counters lag by the stream's latency. A card-testing
  bot that fires 50 attempts in 2 seconds sees counters that still say 0 for most of them.
- **Sync read-and-increment in the request path:** counters are exact up to this request, but the
  velocity service is now on the critical path and needs the availability posture of the payment system.

**Decision: both, by feature.** A small set of critical counters (attempts and declines per card, IP,
device and merchant over short windows) use an **atomic read-and-increment** in the scoring call. The
returned post-increment value means two concurrent attempts on the same card see 1 and 2, not 0 and 0.
Everything else (long windows, amounts, distinct counts over weeks) is maintained by the stream processor
with event-time windows and idempotent updates (see [data pipelines](../patterns/data-pipelines.md) and
[ad click aggregation](ad-click-aggregation.md) for the windowing details).

Details that bite:

- **Define "includes the current payment" once.** Stripe's attributes exclude the current payment. If
  serving counts it and training does not, every velocity feature is off by one in production.
- **Count outcomes separately.** Attempts are counted at scoring time; issuer declines and 3DS failures
  arrive later through the outcome API and increment different counters. "Declines in the last hour" is
  one of the strongest card-testing signals.
- **Hot keys.** A large merchant's or a carrier NAT IP's counters take thousands of increments per
  second. Split such keys into N sub-counters by hash and sum them on read, or keep a local
  pre-aggregation in each gateway and flush every 100 ms (see [partitioning](../building-blocks/partitioning.md)
and the [sharding and hot keys lab](../labs/sharding.md)).
- **Durability.** Counters are a cache of the event log. On a shard loss, rebuild from the log (replay
  the last week, the longest window) and run degraded on the missing counters meanwhile.

### 7.2 Feature store: real-time vs batch, and training/serving skew

| Feature family | Example | Computed by | Freshness | Served from |
| --- | --- | --- | --- | --- |
| Request | Amount, currency, BIN country vs IP country | The gateway, from the request | Instant | Request |
| Real-time aggregate | Attempts per card in the last 10 minutes | Velocity service (sync) or stream processor | Milliseconds to seconds | In-memory KV |
| Batch aggregate | Card's 180-day dispute rate across the network; merchant's historical fraud rate | Daily or hourly batch jobs | Hours | Online KV, bulk-loaded |
| Graph | Distinct cards seen on this device; distance to a known fraud ring | Stream (1-hop counts) and batch (communities, embeddings) | Seconds (counts), daily (embeddings) | KV |
| Network history | Has this card been seen before on the network? | Batch + stream | Seconds to hours | KV |

The network-history row is the structural advantage of a payment platform over a single merchant. Stripe
reports that "Ninety percent of the cards used on the Stripe network have been seen more than once"
([primer on ML for fraud](https://stripe.com/guides/primer-on-machine-learning-for-fraud-protection)).

**Training/serving skew** is the main way fraud models silently underperform. Google's Rules of ML
defines it as "a difference between performance during training and performance during serving"
([Rules of ML](https://developers.google.com/machine-learning/guides/rules-of-ml)). The causes and the
general fixes (one feature definition compiled to batch and streaming, point-in-time joins, logging
served features) are covered on the [recommendation system](recommendation-system.md) page. What is
specific to fraud:

1. **Point-in-time correctness is non-negotiable.** A feature like "card's dispute count" computed
   *today* for a payment made three months ago includes the dispute caused by that very payment. That is
   perfect leakage, and the offline model will look superb. Feature values must be as of the payment
   timestamp, and label-derived features must be as of `observed_at`. Feature stores implement this as
   point-in-time joins that "scan backward in time from the entity dataframe timestamp"
   ([Feast](https://docs.feast.dev/getting-started/concepts/point-in-time-joins)). Split training and
   test data by time, too: a random split puts a fraud ring's later payments in training and its
   earlier ones in test, and the model looks prescient.
2. **Real-time features cannot be perfectly backfilled.** A bucketed counter as it stood at 14:03:27,
   including concurrent attempts and race outcomes, is hard to reconstruct from batch logs. So **log the
   served feature vector**, as Rule #29 recommends: "save the set of features used at serving time, and
   then pipe those features to a log to use them at training time." Train on logged values; use
   backfills only to evaluate brand-new features before enough logs exist.
3. **Degraded-mode features must appear in training.** If the graph service times out in 0.5% of
   requests at serving time, the model must have seen "graph features missing" during training. Train
   with the same missing-value encoding and with random **feature dropout**, or a timeout silently
   changes the score distribution.

### 7.3 Rules engine and ML: who decides what

| | Rules | ML model |
| --- | --- | --- |
| Speed to deploy | Minutes | Days to weeks (train, validate, shadow) |
| Explainability | Trivial: the rule is the reason | Needs attribution methods |
| Adapts to new attacks | Only when a human writes the rule | When retrained on new labels |
| Handles 1,000 weak signals | No | Yes |
| Merchant-specific policy | Natural ("block prepaid cards on my store") | Awkward |
| Failure mode | Rule sprawl; stale rules block good customers for years | Silent drift; skew; feedback loops |

**Decision: an ensemble in layers.** Rules handle hard constraints, merchant policy and fast response to
a new attack. The model handles ranking risk. The decision policy combines them. Stripe's Radar shows the
layering clearly. Rule actions are evaluated in a fixed order (Request 3DS first, then Allow, Block and
Review), and "When a payment matches a rule, Radar takes the specified action and stops evaluating
subsequent rules", except that a 3DS rule does not stop evaluation. Rules can reference the model's
output (`:risk_level:`) and velocity attributes such as `total_charges_per_email_daily`
([Radar rules reference](https://docs.stripe.com/radar/rules/reference)). An account can have at most
200 transaction rules ([Radar rules](https://docs.stripe.com/radar/rules)).

A sketch of our rule DSL:

```text
rule "card-testing-burst" action=block allocation=100%
  when declines(card_fingerprint, window=1h) >= 5
   and amount_usd < 5

rule "new-account-high-value" action=request_3ds allocation=100%
  when customer.account_age_days < 2
   and amount_usd > 500
   and score >= 50

rule "candidate-prepaid-gift-cards" action=block allocation=0%   # shadow: log matches only
  when card.funding == "prepaid" and merchant.category == "gift_cards"
```

Rules compile to a decision table evaluated in-process in the gateway (no network hop), and versions are
immutable so every decision records exactly which rule set it used. Two governance controls keep rules
from rotting: every rule has an owner and an expiry review, and every rule's hit rate and its hits'
eventual fraud rate are reported, so "this rule blocks 2,000 payments a day of which 3% turn out to be
fraud" is visible.

**Model architecture.** Stripe's write-up describes moving in mid-2022 from an ensemble of XGBoost and a
deep network to a deep-network-only architecture, which cut training time by over 85% and let them run
experiments several times a day ([Stripe Radar](https://stripe.dev/blog/how-we-built-it-stripe-radar)).
The general lesson: in fraud, **iteration speed beats architecture**, because attackers adapt weekly.

### 7.4 Thresholds: precision, recall and the cost of being wrong

**The base-rate trap.** Fraud is ~0.1% of payments. Suppose the model catches 80% of fraud (recall 0.8)
at a false positive rate of 0.1%, which is the share of legitimate payments Stripe says Radar
incorrectly blocks. Per million payments:

| | Fraud (1,000) | Legitimate (999,000) |
| --- | --- | --- |
| Blocked | 800 (caught) | 999 (false declines) |
| Allowed | 200 (missed) | 998,001 |

Precision is \( 800 / (800 + 999) \approx 44\% \): more than half of the blocked payments are good
customers, even with a 0.1% false positive rate. Every point of false positive rate is ten times the
total fraud volume. That is why the threshold, not just the model, deserves principal-level attention.
(The recall figure here is illustrative.)

**Set thresholds from expected cost.** For a payment with fraud probability \( p \), amount \( A \) and
merchant margin \( m \):

- Approving costs, in expectation, \( p \times ((1 - m)A + F) \). The chargeback reverses the payment,
  so the merchant is left out of pocket for the goods it shipped, \( (1 - m)A \), plus \( F \), the
  dispute fee and handling cost.
- Declining costs, in expectation, \( (1 - p) \times (mA + C) \): the lost profit \( mA \) and \( C \),
  the long-term cost of insulting a good customer.

Block when the first exceeds the second:

$$
p > p^* = \frac{mA + C}{mA + C + (1 - m)A + F} = \frac{mA + C}{A + C + F}
$$

Two illustrative cases, with \( F = 15 \) and \( C = 10 \):

- A $100 order at 30% margin: \( p^* = 40 / 125 = 0.32 \).
- A $1,000 laptop at 10% margin: \( p^* = 110 / 1{,}025 \approx 0.11 \).

The same score should therefore lead to different actions at different amounts and margins. A flat "block
above 75" is only a default for merchants who have not told you their economics. That is why Radar
exposes thresholds: by default a score of 65 or above is "elevated" and 75 or above is "high risk", and
"Payments of this risk level are blocked by default", while elevated-risk payments are allowed by default
([Radar transaction risk](https://docs.stripe.com/radar/transaction-risk-prevention)). Merchants can
move those lines with rules.

**Use the middle band.** Between "clearly fine" and "clearly fraud", 3-D Secure adds friction (some good
customers abandon) but in exchange "the liability typically shifts from you to the card issuer" for
fraud disputes. Typically, not always: "Successful 3DS authentication doesn't guarantee liability shift"
([3DS authentication flow](https://docs.stripe.com/payments/3d-secure/authentication-flow)). In Europe,
low-risk payments can claim an SCA exemption based on the provider's fraud rate (transaction risk
analysis), but "liability shift for fraudulent transactions doesn't apply" when an exemption is granted
([SCA exemptions](https://docs.stripe.com/payments/3d-secure/strong-customer-authentication-exemptions)).
So the risk score also decides *when to request an exemption*, which turns fraud-rate performance
directly into conversion. Keep the exemption rules configurable: the EU's PSD2 replacement, adopted by
Parliament in December 2026, applies most provisions
[21 months after entry into force](https://finreg.aoshearman.com/european-parliament-adopts-payment-services-package).

**Manual review is a capacity-constrained action.** If analysts can review 5,000 payments a day,
the review band is "the top 5,000 by expected loss that are not blocked", not a fixed score range. The
threshold must adapt to queue capacity, or the queue grows until reviews arrive after the goods have shipped.

**Calibrate.** Thresholds and cost formulas assume the score is a probability. Calibrate on recent
matured data (isotonic or Platt scaling), and re-check calibration whenever the model or the fraud mix
changes. A model that is better at ranking but miscalibrated can increase losses at a fixed threshold.

### 7.5 Labels, delay, feedback loops and selection bias

**Label delay.** A cardholder usually has about 120 days to dispute a payment, and network rules can
allow more ([how disputes work](https://docs.stripe.com/disputes/how-disputes-work)). So the label for a
payment made today is not final for roughly four months. Faster but noisier signals exist: early fraud
warnings from the networks (Visa TC40, Mastercard SAFE), which Stripe notes often turn into fraud
disputes if the payment is not refunded, plus refunds flagged as fraud and manual review outcomes.

| Labeling strategy | How | Pros | Cons |
| --- | --- | --- | --- |
| Wait for maturity | Train only on payments older than ~120 days | Clean labels | Model learns a four-month-old fraud pattern |
| Train on recent data as-is | Unlabeled = legitimate | Fresh | Recent fraud is labeled "good": systematic bias against new attacks |
| **Maturity-weighted** | Use historical dispute-arrival curves to weight or correct immature negatives; use early warnings as provisional positives | Fresh and roughly unbiased | Curves must be maintained per segment; complexity |

**Decision: maturity-weighted training with early signals**, plus periodic retraining on fully matured
windows as a sanity check. Evaluate on matured data only, or offline metrics will look rosier than reality.

**Selection bias from your own decisions.** Blocked payments never reach the issuer, so they never get a
dispute label. Next month's training data contains only payments the current model allowed. The new
model never learns whether the old model's blocks were right, and a feature that the old model leaned on
heavily looks useless in the new data, because every high-risk value was blocked. Sculley et al. call
this a **direct feedback loop**: "A model may directly influence the selection of its own future training
data", and suggest mitigation "by using some amount of randomization"
([Hidden Technical Debt in ML Systems](https://proceedings.neurips.cc/paper/2015/file/86df7dcfd896fcaf2674f757a2463eba-Paper.pdf)).

**Counterfactual evaluation by exploration.** Let a small, random fraction of would-be-blocked payments
through, record the probability with which each was allowed (its **propensity**), and weight those
examples by the inverse propensity in training and evaluation. That gives unbiased estimates of recall
and false positive rate for the whole score range, at a known, budgeted cost in fraud. Stripe documents
doing something in this spirit: "For a small subset of payments, Stripe modifies the reported risk score
so we can measure the performance of our models and obtain data for subsequent model development"
([Radar transaction risk](https://docs.stripe.com/radar/transaction-risk-prevention)). Make the
exploration budget explicit: cap it by amount (never explore on a $5,000 payment), exclude high-risk
categories, and report its cost as a line item. It is the price of knowing whether your model works.

**Hidden feedback loops.** Fraudsters adapt to whatever you block (an arms race), and merchants change
their own rules in response to your scores. Both shift the data. Monitor the score distribution, the
block rate per segment and the feature distributions daily, and alert on sudden shifts. A drop in
fraud after a new rule may mean fraudsters moved to a merchant segment with weaker rules.

### 7.6 Graph features: rings of shared cards and devices

Organized fraud reuses infrastructure: one device cycles through dozens of stolen cards, one card
appears on many "new" accounts, many accounts share a shipping address or payout bank account.
Per-entity features miss this; the **graph** of entities linked by co-occurrence in payments catches it.

```mermaid
flowchart LR
    D1["Device dv_93a"] --- C1["Card fp_7Hk"]
    D1 --- C2["Card fp_2Qx"]
    D1 --- C3["Card fp_9Lm"]
    C2 --- A1["Account cus_88"]
    C3 --- A2["Account cus_91"]
    A1 --- S1["Ship-to ad_51"]
    A2 --- S1
    C1 --- F1["Known disputed card"]
```

**Online features (cheap, bounded):** degree counts over windows (distinct cards per device in 24 h,
distinct accounts per card in 7 days), first-seen ages of edges, and "is a known-bad entity within one
hop". These are maintained incrementally by the stream processor as adjacency sets with HyperLogLog
counts. Merchants see the same idea in Stripe's risk insights, which list related payments "using the
same customer ID, IP address, or card number" ([risk insights](https://docs.stripe.com/radar/reviews/risk-insights)).

**Offline features (rich, slower):** connected components or community detection over the last 90
days, ring-level dispute rates, and learned node embeddings, computed in batch and loaded into the
online store as batch features. Uber published an experiment using a relational graph convolutional
network to score users for collusion; adding the two graph scores to a 200-feature model gave "15% better
precision with minimal increase in false positives". Uber notes that this model was not used in its
production platform ([Uber Engineering](https://www.uber.com/blog/fraud-detection/)). Treat it as
evidence of the signal's value, not as a reference architecture.

**Supernodes** are the main engineering hazard. A carrier-grade NAT IP, a corporate proxy, a popular
emulator's default device ID or a shipping forwarder's address connects millions of unrelated payments.
Unbounded traversal through them is slow and makes everyone look like a fraud ring. Cap degree (stop
expanding nodes above a threshold), down-weight edges by node popularity (like inverse document
frequency), and maintain a list of known shared infrastructure.

### 7.7 Shadow mode and safe model rollout

A new model or rule can block thousands of good customers per minute. Roll it out like a risky
deployment ([deployment](../operations/deployment.md)):

```mermaid
stateDiagram-v2
    [*] --> Offline: trained
    Offline --> Shadow: backtest beats champion at equal block rate
    Offline --> Rejected: worse or miscalibrated
    Shadow --> Canary: score distribution, latency and calibration healthy for 1 week
    Shadow --> Rejected: drift or latency regression
    Canary --> Champion: canary segment loss and decline metrics within guardrails
    Canary --> Rejected: guardrail breach, automatic rollback
    Champion --> Retired: replaced by a newer champion
    Rejected --> [*]
    Retired --> [*]
```

1. **Backtest at an equal block rate.** Compare the challenger to the champion on matured, exploration-weighted
   data at the *same* block rate (or the same false positive rate). Comparing at the same score threshold
   is meaningless, because the two score scales differ.
2. **Shadow scoring.** The challenger scores live traffic in parallel and its outputs are logged but
   never acted on. This catches skew, missing features, latency regressions and distribution surprises
   before any customer is affected. Run it off the critical path, so its timeouts cannot slow decisions.
3. **Score-scale continuity.** Merchant rules reference scores (`score >= 50`). Map the new model's
   output onto the old scale (quantile mapping or recalibration), so that a model swap does not silently
   change thousands of merchant rules.
4. **Canary.** Route a small, randomized share of traffic (or a set of opted-in merchants) to the new
   champion, with guardrails on block rate, 3DS rate, issuer decline rate and early fraud warnings, and
   automatic rollback.
5. **Rules get the same treatment.** Radar lets you set a rule's allocation to 0% to run it in shadow
   mode, and tests rules against "the last 6 months of charges" before activation
   ([Radar rules](https://docs.stripe.com/radar/rules)).

### 7.8 When the scorer is down: fail open or fail closed?

The scorer is on the payment path, so its failure policy is a business decision, made in advance and
written down per risk tier:

| Situation | Low-risk tier (small amounts, returning customers, low-risk merchants) | High-risk tier (large amounts, new accounts, gift cards, electronics, crypto) |
| --- | --- | --- |
| Graph or batch features time out | Score with missing-feature flags (trained for it) | Same, and lean on rules |
| Model server down or slow | Rules-only mode, fail open | Rules-only mode plus **3DS step-up** |
| Velocity service down | Fail open, with a local per-gateway rate limit as a backstop | Step-up or fail closed |
| Whole risk system unreachable | **Fail open** with a per-merchant spend cap | **Fail closed** (decline or hold) |

The last row needs the tier to be computable *without* the risk system, so the payment service holds a
tiny copy of the tiering rules (amount, merchant category, returning customer) and applies them itself.

Reasoning: a false decline on a $20 subscription renewal costs a customer; a fail-open window on
high-value electronics is exactly when organized fraud strikes, because attackers watch for weakness.
Payouts and other irreversible money movement always fail closed. Implementation rules:

- The gateway enforces a **hard deadline** and always returns a decision, with `degraded: true` so the
  decision log shows how many payments were decided without the full system.
- A **local fallback** lives inside the gateway process: compiled rules, hot block lists and a small
  fallback model (logistic regression on request features) that needs no network.
- **Circuit breakers** around each dependency stop a slow component from consuming the whole budget
  ([resilience patterns](../patterns/resilience.md)); the [retry storm lab](../labs/retry-storm.md)
  shows why the gateway must not retry inside a 100 ms budget.
- Alert on the degraded-decision rate as an SLI in its own right.

### 7.9 Explainability and audit

Every decision must answer three audiences: the merchant ("why did you block my customer?"), the
internal analyst ("why did the model miss this ring?"), and the auditor or partner bank ("show me how
this decision was made").

- **Reason codes.** Compute per-decision feature attributions (for example SHAP values, which assign
  "each feature an importance value for a particular prediction";
  [Lundberg and Lee](https://arxiv.org/abs/1705.07874)) and map the top features to human-readable
  reasons ("card used on 9 devices in 24 hours"). Compute them asynchronously for blocked and reviewed
  payments, not on the critical path. Stripe has offered such risk insights since 2020.
- **Reproducibility.** The decision log holds the feature vector, the model version, the rule set version,
  the thresholds and the degraded flags. Re-running the archived model on the logged features must give
  the same score. That is the audit trail, and the debugging tool when a merchant disputes a decision.
- **Immutability and retention.** Decisions are append-only, retained per regulatory and contractual
  requirements, with access logged (see [security](../operations/security.md)).
- **Fairness review.** Fraud models use proxies (geography, device type, email domain) that can correlate
  with protected attributes. Review false-decline rates across segments as a standing metric, not a
  one-off audit.

## 8. Scaling and evolution

| Stage | Volume | Design | What breaks first |
| --- | --- | --- | --- |
| v1 | ~10 TPS, one merchant | Rules in the payment service; velocity in the main database; manual review of anything odd | Rules sprawl; velocity queries slow down checkout; no labels pipeline |
| v2 | ~100–1,000 TPS | Separate risk service; in-memory velocity counters; a gradient-boosted model trained weekly on matured labels; decision log | Training/serving skew; label delay makes the model stale; selection bias is invisible |
| v3 | ~1,000–10,000 TPS, many merchants | Feature store with logged served features, streaming aggregates, graph features, merchant rules with shadow mode, exploration and counterfactual evaluation, shadow and canary rollout, per-tier fallbacks | Hot keys on big merchants; feature latency tail; iteration speed of the model team |
| v4 | Network-scale, multi-region | Regional scorers with replicated counters and features (data residency permitting), deep models retrained frequently, graph embeddings, automated threshold tuning per merchant | Cross-region counter consistency (a bot spreading attempts across regions); governance of thousands of merchant rules |

Cross-region counters are the interesting v4 problem. Exact global counts would need synchronous
cross-region writes on the payment path. Instead, count locally and replicate asynchronously
(conflict-free counters merge naturally; see [CRDTs](../distributed/crdts.md)), and accept that a
distributed attack gets a few seconds of head start per region. Short-window card-testing defenses rely
on the local count, which sees most of a single bot's traffic because routing is sticky.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
| --- | --- | --- | --- |
| Scorer latency spike | Checkout slows or times out | Gateway p99, degraded-decision rate | Hard deadlines, partial features, local fallback model, circuit breakers |
| Velocity service shard lost | Missing counters for some entities | Error rate, degraded flags | Replicas; rebuild from the event log; per-tier fallback |
| Training/serving skew | Silent loss of recall or a precision collapse | Compare online and offline feature distributions on sampled decisions | Logged served features; one feature definition; skew monitors |
| Label leakage in training | Offline metrics look great; production is worse | Big offline-online gap | Point-in-time joins; `observed_at` for labels; time-based train/test splits; leakage review for new features |
| Model drift or new attack | Fraud rises in a segment | Early fraud warnings, dispute rate by segment and cohort | Fast rules for response; frequent retraining; exploration data |
| Bad model or rule deploy | Mass false declines | Block-rate and 3DS-rate guardrails per segment | Shadow, canary, automatic rollback, score-scale continuity |
| Card-testing attack | Issuer declines spike; network penalties; downstream fraud | Declines per IP, device or merchant; small-amount attempt rate | Sync velocity counters, CAPTCHA, rate limits, merchant-level blocks |
| Supernode in the graph | Mass false positives or slow lookups | Degree distribution, graph latency | Degree caps, popularity down-weighting, shared-infrastructure lists |
| Feedback loop starves labels | Model cannot learn where it blocks | Shrinking label coverage at high scores | Budgeted exploration with propensities |
| Review queue overflow | Held payments ship late or are auto-released | Queue age | Capacity-aware review band; auto-decide low-value holds |
| Decision log pipeline down | No training data, no audit | Log lag | Durable local buffering; replay; treat as a high-severity incident |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | When to switch |
| --- | --- | --- | --- |
| Placement | Synchronous pre-authorization scoring | Asynchronous post-authorization review only | Low-value digital goods with instant refunds, where speed matters more than fraud loss |
| Decision logic | Rules + calibrated model + cost-based policy | Model score with one global threshold | Never at scale; acceptable for a single merchant at v1 |
| Velocity | Sync atomic increments for short windows, streaming for the rest | All streaming | When the sub-second card-testing window does not matter (for example, no instant digital delivery) |
| Training data | Logged served features | Backfilled features from batch | Only to evaluate new features before logs accumulate |
| Labels | Maturity-weighted, with early warnings | Wait for full maturity | Small teams that can tolerate a stale model |
| Counterfactuals | Budgeted random exploration | No exploration | Never for long: without it, you cannot measure your own blocks |
| Graph | Bounded online counts + offline embeddings | Real-time multi-hop traversal on the request path | Only with strict degree caps and a dedicated low-latency graph store |
| Failure policy | Per-tier fail-open or fail-closed | One global policy | Never; one policy is wrong for half of the traffic |
| Build vs buy | Build when you are the network (PSP scale) | Buy (processor-provided risk tools or fraud vendors) | Most merchants: the network data a PSP has outweighs anything one merchant can build |

!!! tip "Principal's lens"
    - **Optimize the decision, not the model.** Business impact comes from thresholds, step-up policy,
      exemptions and review capacity applied to a calibrated score. A 1% AUC gain matters less than a
      cost-based threshold per segment.
    - **You cannot measure what you block.** Without budgeted exploration and propensity logging, every
      model looks good on the data it shaped. Defend the exploration budget in planning; it is the cost of
      knowing.
    - **Speed of response is a product feature.** Attacks change weekly. A rules layer with shadow mode
      deploys in minutes; a model pipeline that retrains in hours instead of days changes what the team
      can attempt. Stripe's account of cutting training time is really a story about iteration speed.
    - **Decide failure policy before the incident.** Fail-open and fail-closed are business decisions
      with dollar values attached. Get finance, risk and product to sign a per-tier table, and test the
      degraded modes in game days.
    - **False declines are invisible losses.** Fraud losses arrive as chargebacks with a dollar figure;
      false declines show up as customers who quietly never come back. Put both on the same dashboard,
      or the organization will over-block.

## 11. Interview follow-ups

??? question "A fraudster runs 200 small payments with different stolen cards from one device in 30 seconds. How does your system catch it?"
    Short-window velocity counters on the device, IP and merchant are read-and-incremented atomically in
    the scoring call, so the 6th attempt already sees 5 earlier attempts, and an issuer-decline counter
    climbs as the outcomes come back. A card-testing rule blocks or challenges after a threshold, and a
    CAPTCHA or rate limit at the merchant API slows the bot. Async-only counters would have let most of
    the 200 through before updating.

??? question "Why not just block everything with a score above 90?"
    Because the right threshold depends on the cost of each error, and that varies with amount, margin
    and step-up options. At a 0.1% fraud base rate, a threshold change moves far more good customers than
    fraudsters. Compute the break-even probability from expected costs, use 3DS for the middle band, and
    tune per merchant segment. A single number is a default, not a policy.

??? question "Chargebacks arrive months later. How do you train a model on fresh data?"
    Track label maturity: use historical dispute-arrival curves to correct or weight recent negatives, and
    use early fraud warnings and review outcomes as provisional positives. Evaluate only on matured data.
    Periodically train on fully matured windows to check that the corrected model is not drifting from the
    truth. Waiting four months for every label gives a model tuned to last season's attacks.

??? question "Your new model looks 20% better offline but worse in production. What do you check?"
    Leakage first (features computed after the payment, labels joined by event time instead of
    observed time, or a random rather than time-based train/test split), then training/serving skew (backfilled features differ from what serving computes,
    missing features at serving time), then selection bias (the offline set excludes payments the old
    model blocked), and finally the comparison itself (models compared at the same threshold instead of
    the same block rate).

??? question "The model server is down during Black Friday. What happens to payments?"
    The gateway's deadline fires and it switches to its local fallback: compiled rules, block lists and
    a small in-process model. Low-risk payments proceed (fail open, with per-merchant caps); high-risk
    tiers get 3DS step-up or are declined. Every decision is marked degraded, the degraded rate pages
    on-call, and after recovery you review degraded decisions for missed fraud.

??? question "How do you know how much good business your blocks are costing?"
    Through exploration: a small, budgeted, random fraction of would-be-blocked payments is allowed, with
    the allow probability logged. Their outcomes, weighted by inverse propensity, estimate the false
    positive rate across the score range. Without that, blocked payments have no labels and the cost of
    false declines is unknowable.

??? question "How do you use the device-card graph without blowing the latency budget?"
    Precompute. The stream processor maintains bounded adjacency counts (distinct cards per device,
    accounts per card, within windows), and batch jobs compute ring-level features and embeddings that are
    loaded into the online store. The request does point lookups only, with a timeout. Supernodes (shared
    IPs, default device IDs) are degree-capped and down-weighted so they neither slow lookups nor taint
    unrelated users.

??? question "A merchant says you blocked their best customer. How do you answer?"
    Pull the decision by ID: score, model and rule versions, the rules that fired, the logged features
    and the top attributions mapped to reason codes ("card used on 9 devices in 24 hours"). Replay the
    archived model on the logged features to confirm the score. If the block was a false positive, add
    an allow rule or list entry, label the payment, and check whether the same pattern affects other
    good customers in that segment.

## References

- Stripe Engineering, [How we built it: Stripe Radar](https://stripe.dev/blog/how-we-built-it-stripe-radar), 2023: latency, feature count, false positive rate, and the move from an XGBoost and DNN ensemble to a DNN.
- Stripe, [A primer on machine learning for fraud detection](https://stripe.com/guides/primer-on-machine-learning-for-fraud-protection): precision, recall, counterfactual evaluation, network data.
- Stripe docs: [Transaction risk prevention (risk scores and levels)](https://docs.stripe.com/radar/transaction-risk-prevention), [Radar rules](https://docs.stripe.com/radar/rules), [Rules reference and velocity attributes](https://docs.stripe.com/radar/rules/reference), [Risk insights](https://docs.stripe.com/radar/reviews/risk-insights).
- Stripe docs: [How disputes work](https://docs.stripe.com/disputes/how-disputes-work), [Card testing](https://docs.stripe.com/risk/fraud/card-testing), [3DS authentication flow and liability shift](https://docs.stripe.com/payments/3d-secure/authentication-flow), [SCA exemptions](https://docs.stripe.com/payments/3d-secure/strong-customer-authentication-exemptions).
- Google, [Rules of Machine Learning](https://developers.google.com/machine-learning/guides/rules-of-ml): training/serving skew and logging served features.
- D. Sculley et al., [Hidden Technical Debt in Machine Learning Systems](https://proceedings.neurips.cc/paper/2015/file/86df7dcfd896fcaf2674f757a2463eba-Paper.pdf), NIPS 2015: direct and hidden feedback loops.
- Feast docs, [Point-in-time joins](https://docs.feast.dev/getting-started/concepts/point-in-time-joins).
- Apache Flink docs, [Windows (sliding windows)](https://nightlies.apache.org/flink/flink-docs-stable/docs/dev/datastream/operators/windows/).
- Uber Engineering, [Fraud Detection: Using Relational Graph Learning to Detect Collusion](https://www.uber.com/blog/fraud-detection/), 2021, and [Project RADAR: Intelligent Early Fraud Detection](https://www.uber.com/blog/project-radar-intelligent-early-fraud-detection/), 2022.
- S. Lundberg and S.-I. Lee, [A Unified Approach to Interpreting Model Predictions](https://arxiv.org/abs/1705.07874), NIPS 2017 (SHAP).
- Related on this site: [Payment system](payment-system.md), [Digital wallet](digital-wallet.md), [Recommendation system](recommendation-system.md), [Rate limiter](rate-limiter.md), [Ad click aggregation](ad-click-aggregation.md), [Data pipelines](../patterns/data-pipelines.md), [Probabilistic data structures](../building-blocks/probabilistic.md), [Partitioning](../building-blocks/partitioning.md), [Resilience patterns](../patterns/resilience.md), [Stripe architecture](../real-world/stripe.md).
