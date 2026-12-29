# Design a Feature Flag & Dynamic Configuration Service

!!! abstract "The problem in one minute"
    Feature flags let you change what running software does without deploying it: turn a feature on for 1% of
    users, enable it for one customer, kill a misbehaving code path in seconds, or tune a timeout across a fleet.
    The service looks trivial — a key-value store of booleans — and is actually one of the most dangerous systems a
    company runs, because **every service reads it on every request, and a bad change propagates to everything in
    seconds**. The design turns on three ideas. **Evaluate locally**: SDKs hold the rules in memory and evaluate in
    microseconds, so the flag service is never on the request path. **Stream changes**: a push channel (SSE) delivers
    rule updates within seconds, with polling as a fallback and a last-known-good cache when everything is down.
    **Treat config changes like deployments**: validation, staged rollout, automatic rollback and an audit trail,
    because more outages start with a config change than most teams admit.

## 1. Clarify the problem

| Question | Why it matters | Assumed answer |
|---|---|---|
| Internal platform or SaaS? | Multi-tenancy, isolation | Internal platform for one large company; design so it could be multi-tenant |
| What kinds of values? | Data model | Booleans, strings, numbers, JSON (dynamic config) |
| Who evaluates? | Architecture | Backend services (~2,000 services, ~200K processes) and client apps (web and mobile, ~50M concurrently connected at peak) |
| Targeting? | Rule engine | User/org attributes, segments, percentage rollouts, environments |
| Propagation speed? | Streaming design | p99 < 5 s to connected server SDKs; kill switches as fast as possible |
| Experiments? | Bucketing, telemetry | Yes: A/B assignment uses the same bucketing; analysis is a separate system |
| Compliance? | Audit | Every change attributable, reviewable and reversible |
| Dynamic config too (timeouts, limits, routing tables)? | Payload size, safety | Yes, values up to ~1 MB with schemas |

## 2. Requirements

**Functional**

- Create flags with variations, targeting rules, segments and percentage rollouts per environment.
- Evaluate a flag for a context (user, org, device, request attributes) deterministically and consistently across
  languages.
- Propagate changes to all SDKs quickly; SDKs keep working without the service.
- Safety: schema validation, approvals for sensitive flags, staged rollout of changes, kill switches, automatic
  rollback on metric regression, full audit log with diff and one-click revert.
- Lifecycle: owners, expiry dates, stale-flag detection, code references, archival.
- Usage telemetry: which flags are evaluated, by whom, with which results.

**Non-functional**

- **Zero request-path dependency**: a flag service outage must not fail or slow a single user request.
- **Evaluation latency**: < 1 µs to a few µs in-process for server SDKs.
- **Propagation**: p50 ~1 s, p99 < 5 s to connected server SDKs; bounded staleness (≤ 60 s) via polling fallback.
- **Correctness**: per-flag monotonic versions; an SDK never applies an older version over a newer one.
- **Availability**: control plane (edits) 99.9% is acceptable; data plane (delivery) 99.99%; evaluation continues
  at 100% from cache.
- **Security**: client-side SDKs must not receive targeting rules that reveal other users' data or unreleased
  feature names.

**Out of scope**: the experimentation statistics engine (we feed it), the UI design, billing.

## 3. Back-of-the-envelope estimates

**Writes are tiny.**

- ~30K active flags and configs across 3 environments; ~5,000 changes/day including automated rollout steps →
  \( 5{,}000 / 10^{5} = 0.05 \) changes/s on average, bursts of ~10/s when automation advances many rollouts.
- Audit log: 5,000 × ~10 KB (before/after diff, actor, reason) = 50 MB/day ≈ 18 GB/year. Keep forever.

**Evaluations are enormous — which is why they must be local.**

- Assume ~5M requests/s across all internal services, each checking ~20 flags: 10^8 evaluations/s.
- Local evaluation at ~1 µs → 10^8 × 1 µs = **100 CPU cores** spread across the entire fleet. Negligible.
- Remote evaluation at a 0.5 ms same-datacenter round trip would add latency to every request and require a
  service handling **10^8 RPS** — larger than most of the company's products combined. Not an option.

**Server SDK payloads.**

- A service's SDK downloads the rules for its project and environment: ~5,000 flags × ~1.5 KB of JSON ≈ 7.5 MB,
  ~1 MB gzipped.
- Fleet-wide restart (a bad day, or a big deploy): 200K processes × 1 MB = 200 GB within ~15 minutes →
  200 GB / 900 s ≈ 220 MB/s ≈ **1.8 Gbps**. Serve it from a CDN or relay tier, not the flag database.
- Each change streams as a small patch (~2 KB) to every subscribed process. Worst case all 200K subscribe:
  200K × 2 KB = 400 MB of fan-out per change; 5,000 changes/day × 400 MB = 2 TB/day ≈ **20 MB/s** average. Fine,
  but it is the reason the fan-out tier is separate and regional.

**Client SDK connections.**

- 50M concurrent client connections at peak (web tabs, foregrounded mobile apps).
- A mostly idle SSE connection costs memory for TLS and buffers: assume ~40 KB → 100K connections per server ≈
  4 GB of RAM. 50M / 100K = **500 streaming servers** (plus headroom across regions and zones).
- Heartbeats every 30 s to keep NATs and proxies from dropping idle connections: 50M / 30 ≈ **1.7M tiny writes/s**
  fleet-wide ≈ 3.3K/s per server.
- Mobile apps in the background are not connected: on foreground they fetch evaluated flags. 300M daily users ×
  10 foregrounds/day = 3 × 10^9 requests/day → 30K RPS average, ~90K RPS peak, mostly `304 Not Modified` via ETags.

**Telemetry.**

- SDKs aggregate counts per (flag, variation) per minute instead of emitting per-evaluation events:
  200K processes / 60 s ≈ 3.3K summaries/s × ~10 KB ≈ **33 MB/s**. Experiments also log exposure events, sampled
  or deduplicated per user per flag per day.

!!! info "The defining asymmetry"
    Writes: ~0.05/s. Evaluations: ~10^8/s. Connected readers: ~50M. Everything follows from that: evaluate where
    the reader is, push small deltas, and make the write path slow, careful and audited.

## 4. API design

**Management API (control plane).**

```http
POST /v1/projects/checkout/flags
{ "key": "new-pricing-page", "kind": "boolean", "owner": "team-pricing",
  "type": "release", "expires_on": "2027-03-31", "variations": [false, true] }

PATCH /v1/projects/checkout/flags/new-pricing-page/envs/production
If-Match: "v41"
{ "comment": "ramp to 10%", "change_request": "CR-912",
  "instructions": [ { "op": "updateRollout", "rule": "fallthrough", "weights": {"true": 10000, "false": 90000} } ] }
-> 200 { "version": 42, "rollout": { "stage": "canary", "eta_full": "..." } }  | 409 version conflict | 422 validation

POST /v1/projects/checkout/flags/new-pricing-page/envs/production/kill        (kill switch, fast path)
POST /v1/projects/checkout/flags/new-pricing-page/envs/production/revert   { "to_version": 40 }
GET  /v1/audit?flag=new-pricing-page
```

**Delivery API (data plane).**

```http
GET /sdk/v1/rules?env=production&project=checkout          (server SDK bootstrap)
-> 200 ETag: "env-v9131"  { "env_version": 9131, "flags": { ... }, "segments": { ... } }

GET /sdk/v1/stream?env=production&project=checkout          (server SDK, text/event-stream)
event: patch
id: 9132
data: {"kind":"flag","key":"new-pricing-page","version":42,"value":{...}}

GET /client/v1/stream    Authorization: <client key>;  body/context: { "user": "u_19", "country": "IN", ... }
event: put     data: {"new-pricing-page": {"value": true, "version": 42}, ...}   (evaluated values only)
event: patch   data: {"new-pricing-page": {"value": false, "version": 43}}
```

**SDK interface (in-process).**

```python
flags = FlagClient(sdk_key, defaults_file="flag-defaults.json")
show_new = flags.bool("new-pricing-page", context={"key": user.id, "org": user.org, "country": user.country},
                      default=False)   # never throws, never blocks on the network
```

The SDK call takes a **code-level default** that is returned when the flag is unknown, the rules are invalid or the
SDK has never initialized. Choosing that default well is a safety decision (section 7.4). The vendor-neutral
[OpenFeature](https://openfeature.dev/specification/) specification standardizes this evaluation API so the provider
behind it can change.

## 5. Data model

```json
{
  "key": "new-pricing-page",
  "version": 42,
  "on": true,
  "variations": [false, true],
  "off_variation": 0,
  "salt": "a91f3c",
  "prerequisites": [ { "key": "pricing-service-v2", "variation": 1 } ],
  "targets": [ { "variation": 1, "values": ["u_admin_1", "u_qa_7"] } ],
  "rules": [
    { "id": "r1", "clauses": [ { "attr": "segment", "op": "in", "values": ["beta-testers"] } ], "variation": 1 },
    { "id": "r2", "clauses": [ { "attr": "country", "op": "in", "values": ["NZ"] } ],
      "rollout": { "bucket_by": "key", "weights": [ 50000, 50000 ] } }
  ],
  "fallthrough": { "rollout": { "bucket_by": "key", "weights": [ 90000, 10000 ] } },
  "meta": { "owner": "team-pricing", "type": "release", "expires_on": "2027-03-31", "kill_switch": false }
}
```

Evaluation order: if the flag is off → `off_variation`; if a prerequisite fails → off variation; then individual
targets; then rules top to bottom (first match wins); then the fallthrough. Weights are in thousandths of a percent
(100,000 = 100%) so rollouts can move in 0.001% steps.

| Data | Key | Store | Notes |
|---|---|---|---|
| Flag definitions | (project, env, flag_key) → JSON + version | Strongly consistent relational store (or a consensus-backed KV) | Small: ~30K × 3 envs × ~2 KB ≈ 180 MB |
| Segments | (project, env, segment_key) | Same store; very large segments in a separate set store | Lists of keys or rule-based |
| Environment version | (project, env) → monotonically increasing counter | Same transaction as the flag write | Total order of changes per environment |
| Change log | (project, env, env_version) → patch | Append-only log (outbox → partitioned log) | Feeds the fan-out tier; replayable |
| Snapshots | (project, env, env_version) | Object storage + CDN | Bootstrap for SDKs and relays |
| Audit log | (time, flag, actor) | Append-only, immutable storage | Diff, reason, change request, approvals |
| Telemetry | (flag, variation, sdk, minute) → count | Time-series / OLAP store | Stale-flag detection, experiments |
| Code references | (flag_key, repo, path, line) | Search index from repo scanning | Flag debt tooling |

The write store is deliberately boring: a relational database with optimistic concurrency (`If-Match` on the flag
version) and a per-environment counter incremented in the same transaction. That counter gives every change a
**total order within an environment**, which the fan-out tier and SDKs rely on.

## 6. High-level design

```mermaid
flowchart LR
    UI["Admin UI / CLI / API"]
    CP["Control plane<br/>validation, approvals, audit"]
    DB[("Flag store<br/>+ outbox")]
    LOG["Change log<br/>partitioned by environment"]
    SNAP["Snapshot builder"]
    CDN["CDN / object storage<br/>rule snapshots"]
    FAN["Regional fan-out tier<br/>SSE servers"]
    EVAL["Client edge evaluators<br/>hold user context"]
    RELAY["Relay proxy<br/>per cluster, optional"]
    SVC["Service with server SDK<br/>in-memory rules"]
    APPS["Web and mobile clients"]
    TEL["Telemetry + guardrail monitor"]

    UI --> CP
    CP --> DB
    DB -->|"outbox relay"| LOG
    LOG --> SNAP
    SNAP --> CDN
    LOG --> FAN
    LOG --> EVAL
    FAN --> RELAY
    RELAY --> SVC
    CDN -->|"bootstrap, poll fallback"| SVC
    EVAL --> APPS
    SVC --> TEL
    APPS --> TEL
    TEL -->|"auto rollback"| CP
```

**Write path.** An edit goes through the control plane: authentication and authorization (who may change
production flags in this project), schema and semantic validation, approval if the flag is marked sensitive, then a
single transaction that writes the new flag version, bumps the environment version, appends the audit record and
writes an outbox row. An outbox relay publishes the patch to the change log, partitioned by environment so patches
stay ordered ([queues, pub/sub & logs](../building-blocks/messaging.md)).

**Server-side read path.** On startup a server SDK fetches the latest snapshot (from the CDN, a relay, or a local
persistent cache), then opens a streaming connection and applies patches in order. Every evaluation is a pure
in-memory function of (rules, context). Relays in each cluster hold one upstream connection per environment and
fan out to thousands of local SDKs, which cuts cross-region connections and gives a local bootstrap source.
LaunchDarkly documents the same shape for its [Relay Proxy](https://launchdarkly.com/docs/sdk/relay-proxy) and
notes that SDKs keep serving their in-memory values if the connection drops, and fall back to code defaults if they
cannot initialize ([architecture overview](https://launchdarkly.com/docs/home/getting-started/architecture)).

**Client-side read path.** Browsers and mobile apps must not receive the rules (they contain user lists, segment
definitions and the names of unreleased features). They connect to **edge evaluators** that hold the client's
context, evaluate all client-visible flags server-side, and stream only the resulting values. When a rule changes,
the evaluator re-evaluates for each connected context and pushes only values that actually changed.

```mermaid
sequenceDiagram
    participant U as Engineer
    participant C as Control plane
    participant S as Flag store
    participant L as Change log
    participant F as Fan-out tier
    participant K as Server SDK
    participant E as Edge evaluator
    participant A as Mobile app
    U->>C: PATCH flag, If-Match v41
    C->>C: validate schema, rules, permissions
    C->>S: txn write flag v42, env version 9132, audit, outbox
    S-->>C: committed
    C-->>U: 200 version 42
    S->>L: outbox relay publishes patch 9132
    par server SDKs
        L->>F: patch 9132
        F->>K: SSE event id 9132
        K->>K: version 42 newer than 41, swap rules atomically
    and client apps
        L->>E: patch 9132
        E->>E: re-evaluate for each connected context
        E->>A: SSE patch only if this user's value changed
    end
```

## 7. Deep dives

### 7.1 Where to evaluate: local SDK vs remote service vs edge

| Option | How | Latency | Availability coupling | Data exposure | Fit |
|---|---|---|---|---|---|
| Local evaluation in server SDK | SDK holds all rules for its environment; evaluates in-process | ~1 µs | None on the request path; stale at worst | Rules live inside your own services | All backend services |
| Remote evaluation service | Each check is an RPC | ~0.5–2 ms plus tail | Every request depends on the flag service | Minimal | Only for languages without an SDK, or low-rate admin tools |
| Server SDK with sidecar/daemon | Rules in a local agent; SDK calls localhost | ~50–100 µs | Agent failure per host | Rules on host | Polyglot fleets with thin SDKs |
| Edge evaluation for clients | Edge holds context and rules, streams values | Network for initial load; then local cache on device | Edge outage → device uses cached values | Only values reach the device | Web and mobile |
| Ship rules to clients | Client evaluates | Local | None | Leaks targeting rules and feature names | Almost never; only for non-sensitive public flags |

**Decision: local evaluation for every server, edge evaluation for every client.** The 10^8 evaluations/s estimate
makes remote evaluation impossible for servers; the data-exposure column makes local evaluation unacceptable for
clients. The cost of local evaluation is **consistency across languages**: the same flag must produce the same
variation for the same context in the Go, Java, Python and JavaScript SDKs. That requires a precise written
evaluation spec (operator semantics, string normalization, semantic-version comparison, hashing) and a shared
conformance test suite that every SDK runs in CI.

**Client cost math.** On a rule change, the edge re-evaluates one flag for each connected context:
50M contexts × ~5 µs = 250 CPU-seconds, spread over 500 servers = 0.5 s of one core each. Cheap, and it avoids the
alternative — telling 50M clients "something changed, refetch" — which would be a 50M-request thundering herd
(≈ 830K RPS even if spread over 60 s with jitter).

### 7.2 Propagation: streaming, polling and the delay budget

| Mechanism | How | Propagation delay | Cost | Failure behavior |
|---|---|---|---|---|
| Polling | SDK GETs the snapshot every N seconds with ETag | ≤ N s (+ jitter) | N × fleet requests, mostly 304 | Robust; stale by design |
| Long polling | Request held open until a change or timeout | ~RTT | One parked request per SDK | Works through most proxies |
| Server-Sent Events | One HTTP response streaming `event:` frames | ~RTT after commit | One idle connection per SDK; heartbeats | Auto-reconnect with `Last-Event-ID` |
| WebSockets | Bidirectional frames | ~RTT | Similar to SSE; more complex | Bidirectionality unneeded here |
| Distribution tree (P2P/proxies) | Changes flow through a tree of proxies to hosts | Seconds | Scales to millions of hosts | Tree repair on failures |

**Decision: SSE streaming with polling fallback.** [Server-Sent
Events](https://html.spec.whatwg.org/multipage/server-sent-events.html) suit a one-way stream of small patches: plain
HTTP (works through proxies and load balancers), built-in reconnection, and the `Last-Event-ID` header lets a
reconnecting SDK resume from the environment version it last applied — the fan-out tier replays from the change log
or sends a fresh snapshot if the gap is too large. If streaming is blocked or failing, the SDK polls the CDN snapshot
every 30–60 s. Meta's configuration stack took the distribution-tree route at much larger host counts: its
[Location-Aware Distribution](https://engineering.fb.com/2018/07/19/data-infrastructure/location-aware-distribution-configuring-servers-at-scale/)
system was built to move configuration delivery off ZooKeeper onto a tree of proxies, with a design requirement of
under 5 seconds of distribution latency.

**Ordering and idempotency.** Every patch carries the flag version and the environment version. The SDK applies a
patch only if the flag version is newer than what it holds, so a patch that arrives twice (stream replay plus poll),
or out of order (poll snapshot newer than a delayed stream event), cannot move a flag backwards. Applying a patch is
a copy-on-write swap of an immutable rules map, so evaluations in flight see either the old or the new rules, never a
half-applied mix.

**Propagation-delay budget (server SDK, p99 target 5 s):**

| Step | Typical | Budget |
|---|---|---|
| Validate + commit transaction | 50 ms | 300 ms |
| Outbox relay → change log | 100 ms | 500 ms |
| Change log → regional fan-out servers | 200 ms | 1 s |
| Fan-out → relay → SDK (incl. cross-region) | 200 ms | 1.5 s |
| SDK parse + atomic swap | < 10 ms | 50 ms |
| **Total** | **~0.6 s** | **~3.4 s, leaving margin under 5 s** |

Disconnected SDKs are bounded by the polling interval (≤ 60 s) once they notice the stream is down, and by reconnect
backoff after an outage. **Monitor propagation, don't assume it**: every SDK reports the environment version it has
applied in its telemetry, and the control plane shows "97% of SDKs have version 9132" after each change. That
dashboard is what tells an on-call engineer whether the kill switch has actually landed.

**What consistency do you get?** Per-flag monotonic, eventually consistent across the fleet, with a mixed-state
window of about a second during which some processes see the new value and some the old one. Two consequences:

1. Changes must be safe under mixed state. If a flag switches a write format, readers must understand both formats
   before the flag flips — the expand/contract pattern from [deployment](../operations/deployment.md).
2. Related flags that must change together are committed as one **change set** (one environment version), and the
   SDK applies the whole set atomically. Prerequisites encode "B only if A".

### 7.3 Targeting and percentage rollouts

**Deterministic bucketing.** A percentage rollout must give the same answer for the same user on every server, every
time, without storing per-user assignments:

```python
def bucket(flag_key: str, salt: str, context_key: str) -> int:
    h = sha256(f"{flag_key}.{salt}.{context_key}".encode()).digest()
    return int.from_bytes(h[:8], "big") % 100_000          # 0 .. 99,999

def variation_for(rollout, flag, ctx) -> int:
    b = bucket(flag.key, flag.salt, ctx[rollout.bucket_by])
    cumulative = 0
    for idx, weight in enumerate(rollout.weights):           # weights sum to 100,000
        cumulative += weight
        if b < cumulative:
            return idx
```

Properties that matter:

- **Sticky ramps.** With weights `[90000, 10000]`, buckets 90,000–99,999 get `true`. Ramping to `[80000, 20000]`
  extends the range to 80,000–99,999: everyone already in stays in, and nobody flips back and forth. Ramping down
  shrinks the same range from its lower edge. (With three or more variations, a weight change shifts the boundaries
  between them, so re-weighting a running multi-arm experiment reassigns users.) Unleash describes the
  same idea for its gradual rollout ([stickiness](https://docs.getunleash.io/concepts/stickiness)): hash a context
  field with a group id (MurmurHash in its case) into a normalized number.
- **Per-flag salt.** Without the flag key and salt in the hash, the same 1% of users would be first into *every*
  rollout and would absorb every bug, and experiments would be correlated. Changing the salt deliberately reshuffles
  assignment (useful when restarting an experiment).
- **Bucket by the right key.** Users for consumer features, `org_id` for B2B features (everyone in a company sees
  the same UI), `device_id` for logged-out traffic, `request_id` only for stateless load experiments. Changing the
  bucketing attribute changes who is in the rollout.
- **Cross-language identical.** The hash function, the input string format and the modulo are part of the spec and
  covered by conformance tests; a Java SDK and a JavaScript SDK must agree on user `u_19`.

**Segments** are reusable sets ("beta testers", "EU customers", "internal employees"). Small segments embed as key
lists in the rules payload; very large ones (millions of keys) cannot ship to every SDK, so either evaluate them via
a big-segment store that the SDK queries and caches (a rare, explicit request-path dependency with a timeout and a
default) or convert them into attribute rules.

**Contexts, not just users.** Real targeting mixes user, organization, device and request attributes ("enable for
org Acme on iOS ≥ 17.2 in region eu-west"). Model the context as a typed multi-kind object so rules can target any
kind and bucket by any kind.

### 7.4 Safety: validation, staged rollout, kill switches, auto-rollback, audit

A flag change is a production deployment that skips the deployment pipeline — unless you build the pipeline into the
flag service. The [SRE book's release engineering chapter](https://sre.google/sre-book/release-engineering/)
and the [canarying releases](https://sre.google/workbook/canarying-releases/) chapter of the SRE workbook treat
configuration changes with the same rigor as binaries; so should you.

**1. Validation before commit.**

- Schema validation for dynamic config (types, ranges: a timeout of `0` or `3000000` ms is rejected).
- Semantic checks: rules referencing missing segments, unreachable rules shadowed by an earlier rule, rollout weights
  that do not sum to 100%, prerequisites forming a cycle.
- Custom validators owned by the consuming team (code that runs in CI and in the control plane) — Meta's
  [configuration management paper](https://doi.org/10.1145/2815400.2815401)
  describes treating config as code with compilers, validators, code review and automated canary testing before
  distribution.

**2. Staged rollout of the change itself.** For dynamic config and risky flags, a change does not go everywhere at
once: canary hosts in one zone → 1% of the fleet → one region → global, with health checks at each stage. The SDK
knows its host's stage label, and the change carries a stage gate. This deliberately slows propagation from seconds
to tens of minutes, which is the right trade for risky changes.

**3. Kill switches are the exception.** A kill switch is a pre-declared flag whose only fast action is to turn a
feature *off* — the safe direction. It skips staging and approvals, propagates at full speed, is permission-limited to
on-call roles, and is exercised regularly so nobody discovers during an incident that the "off" path is broken.

**4. Automatic rollback on metric regression.** Percentage rollouts create a natural control group. The guardrail
monitor compares error rate, latency and key business metrics for the treatment cohort against control, per flag,
using sequential tests that tolerate continuous peeking. If a guardrail is breached with confidence, it sets the
rollout back to 0% through the same control-plane API (so it is audited) and pages the owner. Detect quickly on
high-traffic metrics; do not auto-rollback on noisy low-volume metrics without enough samples.

```mermaid
stateDiagram-v2
    [*] --> Draft
    Draft --> Canary: change approved
    Canary --> Ramping: guardrails healthy for 10 min
    Canary --> RolledBack: guardrail breach
    Ramping --> Ramping: next step 1 to 5 to 25 to 50 percent
    Ramping --> RolledBack: guardrail breach
    Ramping --> FullyOn: 100 percent and healthy
    RolledBack --> Draft: fix and retry
    FullyOn --> [*]
```

**5. Audit and revert.** Every change records who, what (full before/after diff), why (comment, linked ticket),
approvals and the propagation outcome. Revert is "apply version N's content as a new version", never a history
rewrite. During an incident, the first question is "what changed?" — the audit log should be queryable alongside
deploys on the same timeline ([observability](../operations/observability.md)).

**Why this matters.** The SEC's [order against Knight Capital](https://www.sec.gov/litigation/admin/2013/34-70694.pdf)
(2013) describes how new code repurposed a flag that formerly activated a long-unused function; the new code was not
copied to one of eight servers, so on that server the flag triggered the old code, and the firm lost more than
$460 million in about 45 minutes. Flag reuse, incomplete rollouts and dead code behind flags are not theoretical
risks.

### 7.5 Failure behavior and flag debt

**When the flag service is down.** Design every layer so evaluation keeps going:

| Situation | SDK behavior |
|---|---|
| Stream drops | Keep in-memory rules (last known good); reconnect with jittered exponential backoff; poll CDN snapshot meanwhile |
| Control plane down | No one can change flags; evaluation unaffected. Kill switches need a break-glass path (a second control plane instance in another region writing to the replicated store) |
| Cold start, service unreachable | Load from a local persistent cache (file or relay) written on the last successful sync; if absent, use code defaults and mark the SDK "not initialized" in health checks |
| Payload fails validation in the SDK | Reject the update, keep last known good, report an error metric |
| Flag missing from rules | Return the code default and log "unknown flag" once per key |

**Defaults are a design decision.** The code default is what runs when everything else fails, possibly fleet-wide
during an outage. For a release flag the safe default is usually "off" (old behavior). For a flag that has been at 100%
for months, "off" means *reverting to code nobody has run in months* — which is why fully launched flags must be
removed, not left in place. For an ops flag ("shed recommendations under load"), the safe default may be "on".

**Thundering herd after an outage.** When the fan-out tier recovers, 200K server SDKs and millions of clients
reconnect at once. Jittered backoff on the SDK, connection admission control on the servers, and serving bootstrap
snapshots from the CDN rather than the origin keep recovery from becoming a second outage.

**Flag debt.** Flags are cheap to add and expensive to keep: each one doubles the code paths a test suite should
cover. Pete Hodgson's [Feature Toggles](https://martinfowler.com/articles/feature-toggles.html) classifies flags by
lifetime — release toggles (days to weeks), experiment toggles (weeks), ops toggles (long-lived), permission toggles
(long-lived) — and the lifecycle should follow the type.

```mermaid
stateDiagram-v2
    [*] --> Active: created with owner, type, expiry
    Active --> Launched: 100 percent for one variation
    Active --> Abandoned: rolled back permanently
    Launched --> Stale: unchanged for 30 days or past expiry
    Abandoned --> Stale: unchanged for 30 days
    Stale --> CodeRemoved: cleanup PR merged
    CodeRemoved --> Archived: no evaluations seen for 7 days
    Archived --> [*]
```

Tooling that makes the lifecycle real:

- **Required metadata** at creation: owner team, type, expiry date for release and experiment flags.
- **Code references**: a CI job scans repositories for flag keys and records where each flag is used; the UI shows
  "referenced in 3 files in 2 repos".
- **Staleness signals** from telemetry: a flag evaluated millions of times a day that always returns the same
  variation is dead logic.
- **Automated cleanup PRs**: Uber's [Piranha](https://github.com/uber/piranha) refactors code to remove stale flags
  automatically; even a simple bot that opens PRs and nags owners helps.
- **Never reuse a key.** Archived keys stay reserved so an old binary that still checks the key cannot be switched by a
  new, unrelated flag — the Knight Capital failure mode.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks first |
|---|---|---|---|
| v1 | One app, 50 flags | Flags in a database table; services read with a 30 s in-process cache; admin page | Each process polls the DB; changes take 30+ s; no audit or targeting |
| v2 | 100 services, 5K flags | Flag service with rules engine, server SDKs with local evaluation, polling snapshots from a CDN, audit log, percentage rollouts | Polling delay too long for kill switches; client apps need a different model; flag debt accumulates |
| v3 | 2,000 services, 200K processes, 50M clients | SSE fan-out tier + relays, edge evaluators for clients, change sets, staged config rollout, guardrail auto-rollback, lifecycle tooling, multi-region control plane | Fan-out connection counts, cross-language SDK drift, organizational discipline around flag cleanup |

The first thing that breaks at v1 is almost never throughput — it is **safety**. Teams adopt flags quickly, and the
first incident caused by a fat-fingered config value is what justifies validation, staging and audit.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Bad flag or config value pushed | Fleet-wide outage within seconds | Guardrail metrics, error spikes correlated with change events | Validation, staged rollout for risky changes, auto-rollback, one-click revert |
| Flag service (control plane) down | No changes possible | Health checks | Evaluation unaffected; break-glass kill-switch path in another region |
| Fan-out tier down | Changes do not propagate | Propagation dashboard (applied env version per SDK) | SDKs fall back to polling CDN snapshots; LKG keeps serving |
| CDN snapshot stale or missing | Cold starts get old rules | Snapshot age | Relays and local persistent cache; snapshot builder alerts on lag |
| SDK bug evaluates differently in one language | Inconsistent user experience, broken experiments | Cross-SDK conformance tests; telemetry comparing variation splits per SDK | Shared spec and test suite; pin SDK versions; fix forward |
| Reconnect storm after outage | Overloads fan-out and origin | Connection rate | Jittered backoff, admission control, CDN bootstrap |
| Large segment store unavailable | Segment rules cannot evaluate | Error metric | Timeout + cache + default; prefer attribute rules |
| Flag repurposed or key reused | Old code paths activated | Code references show old usages | Reserve archived keys forever; forbid reuse in the control plane |
| Stale flag at 100% removed by accident in UI | Default "off" path suddenly runs old code | Audit + guardrails | Require code removal before archiving; launched flags become read-only in UI |
| Client edge evaluator leaks rules | Exposes user lists or unreleased features | Security review, payload inspection | Clients only ever receive evaluated values; client-visible flags opted in explicitly |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why / when to switch |
|---|---|---|---|
| Server evaluation | Local in SDK | Remote evaluation RPC | Remote adds latency and an availability dependency to every request; use only where no SDK exists |
| Client evaluation | Edge evaluates, streams values | Ship rules to clients | Rules leak data and roadmap; ship rules only for public, non-sensitive flags |
| Propagation | SSE + polling fallback | Polling only | Polling is simpler and more robust; switch to it if a sub-minute kill switch is not required |
| Consistency | Per-flag monotonic, eventual across fleet | Fleet-wide atomic switch | Atomic switch needs coordination with every process; design changes to tolerate mixed state instead |
| Change rollout | Staged for risky config, instant for kill switches | Everything instant | Instant everywhere maximizes blast radius of mistakes |
| Store | Relational + outbox + log | Consensus KV (etcd/ZooKeeper) as both store and distribution | ZooKeeper-style watches struggle at very large watcher counts; separate storage from distribution |
| Build vs buy | Build at this scale, OpenFeature API | Vendor (LaunchDarkly, Unleash, etc.) | Vendors win until scale, data-residency or deep integration needs dominate; OpenFeature keeps the choice reversible |

!!! tip "Principal's lens"
    - **The flag service is a control plane for your whole company.** It deserves the change discipline of a
      deployment system and the availability posture of DNS: off the request path, cached everywhere, and safe to
      lose for an hour.
    - **Fast and safe pull in opposite directions; separate the paths.** Make "turn it off" instant and unrestricted for
      on-call, and make everything else validated, staged and watched. One speed for every change is wrong for most of
      them.
    - **Defaults are the real production config during outages.** Review them like code; a flag at 100% for months with
      an "off" default is a latent incident.
    - **Flag debt is an organizational problem with a technical assist.** Expiry dates, owners, staleness signals and
      automated cleanup only work if a team is accountable; put flag counts per team next to other health metrics.
    - **Experiments ride on the same bucketing.** Get hashing, salts and exposure logging right once, and both rollouts
      and A/B tests become trustworthy; get them wrong and every experiment result is suspect.

## 11. Interview follow-ups

??? question "Why not just store flags in Redis and read them on each request?"
    At ~20 checks per request and millions of requests per second you would send ~10^8 reads/s to Redis, add network
    latency to every check, and make every service fail when Redis does. Local evaluation from an in-memory copy costs
    a microsecond and survives a total outage of the flag service.

??? question "How do you guarantee a user stays in the same rollout bucket as you ramp from 10% to 50%?"
    Bucket deterministically: hash (flag key, salt, user key) into 0–99,999 and compare against cumulative weights.
    Ramping only extends the range, so users already in it stay in. No per-user state is stored, and every SDK in every
    language computes the same bucket.

??? question "A kill switch was flipped but errors continue. How do you debug?"
    Check the propagation dashboard: which SDKs have applied the environment version containing the change? If some
    have not, look at their stream connection state and last poll time. If all have, the switch may not guard the
    failing code path, or a code default overrides it; this is why kill switches are tested regularly.

??? question "How do you roll out a risky change to a dynamic config value (say, a connection pool size)?"
    Validate it against the schema and custom checks, then stage it: canary hosts, 1% of hosts, one region, global,
    with health checks at each stage and automatic revert on regression. The value carries a stage gate that the SDK
    compares to its host's stage label. Same discipline as a binary rollout.

??? question "How do client apps get flags without exposing targeting rules?"
    They connect to an edge evaluator that holds their context and evaluates server-side, receiving only values. On a
    rule change, the edge re-evaluates for connected contexts and pushes changes. Backgrounded mobile apps fetch
    evaluated values on foreground with an ETag; the device caches the last values for offline use.

??? question "How many streaming servers do you need for 50M client connections, and what is the hard part?"
    At ~100K idle connections per server, about 500 plus headroom. The hard part is not steady state but reconnect
    storms after an outage or deploy: you need jittered backoff in clients, connection draining during deploys and
    admission control, otherwise recovery overloads the tier again.

??? question "How do you prevent flag debt?"
    Require an owner, type and expiry at creation; track code references and evaluation telemetry; flag anything at
    one variation for 30 days as stale; open automated cleanup PRs; block archiving until code references are gone;
    never reuse keys; and report stale flag counts per team.

??? question "What consistency does a flag change have across the fleet?"
    Per-flag monotonic and eventually consistent: each process applies versions in order but at slightly different
    times, so for about a second some processes see the old value. Changes must tolerate that mixed state; things that
    must change together go in one atomic change set.

## References

- Pete Hodgson, [Feature Toggles (aka Feature Flags)](https://martinfowler.com/articles/feature-toggles.html), martinfowler.com.
- C. Tang et al., [Holistic Configuration Management at Facebook](https://doi.org/10.1145/2815400.2815401), SOSP 2015 (Configerator, Gatekeeper).
- Meta Engineering, [Location-Aware Distribution: Configuring servers at scale](https://engineering.fb.com/2018/07/19/data-infrastructure/location-aware-distribution-configuring-servers-at-scale/).
- LaunchDarkly docs, [Architecture](https://launchdarkly.com/docs/home/getting-started/architecture) and [Relay Proxy](https://launchdarkly.com/docs/sdk/relay-proxy).
- Unleash docs, [Stickiness](https://docs.getunleash.io/concepts/stickiness) and [Activation strategies](https://docs.getunleash.io/concepts/activation-strategies).
- [OpenFeature specification](https://openfeature.dev/specification/) — vendor-neutral flag evaluation API.
- WHATWG HTML Standard, [Server-sent events](https://html.spec.whatwg.org/multipage/server-sent-events.html).
- Google SRE, [Release Engineering](https://sre.google/sre-book/release-engineering/) and [Canarying Releases](https://sre.google/workbook/canarying-releases/).
- U.S. SEC, [Order in the matter of Knight Capital Americas LLC](https://www.sec.gov/litigation/admin/2013/34-70694.pdf), 2013.
- Uber, [Piranha](https://github.com/uber/piranha) — automated stale feature flag cleanup.
- Related on this site: [Deployment & release engineering](../operations/deployment.md), [Observability](../operations/observability.md), [Queues, pub/sub & logs](../building-blocks/messaging.md), [CDN & edge](../building-blocks/cdn.md), [Resilience patterns](../patterns/resilience.md), [Chubby & ZooKeeper](../papers/chubby-zookeeper.md), [Notification system](notification-system.md).
