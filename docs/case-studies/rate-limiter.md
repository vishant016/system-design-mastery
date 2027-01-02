# Design a Distributed Rate Limiter

!!! abstract "The problem in one minute"
    You run a public API platform. Every request passes through a fleet of gateways in several
    regions, and each request must be checked against limits such as "tenant T may make 1,000
    requests per second to `/v1/search`" or "this IP may attempt 5 logins per minute". The rate limiter
    must decide in well under a millisecond, stay accurate across hundreds of gateway nodes, survive
    the failure of its own counter store, and not become the single point of failure for the entire
    platform. The core tension is accuracy versus latency and availability: a perfectly accurate
    global counter needs a network round trip per request, which you cannot afford. The design that
    wins makes most decisions locally and synchronizes globally in the background.

The algorithms themselves (token bucket, sliding window and friends) are covered in depth in
[rate limiting](../building-blocks/rate-limiting.md); play with them in the
[rate limiter lab](../labs/rate-limiter.md). This page is about turning them into a platform service.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
|---|---|---|
| Who calls the limiter? | Our API gateways and some internal services (a library or sidecar, not end users) | We control the client; it can hold state |
| Traffic? | 1M requests/s peak platform-wide across 3 regions, ~400 gateway nodes | Rules out one central counter |
| What do limits key on? | API key / tenant, endpoint, IP, user ID, and combinations | Rules need descriptors, not just one key |
| How precise? | Within ~5% of the configured rate for steady traffic; short bursts may overshoot briefly | Allows approximate, local-first designs |
| Global or per-region limits? | Customers buy a global limit ("1,000 RPS") | Multi-region quota sharing |
| Latency budget? | Under 1 ms p99 added to each request | Forbids a synchronous remote call on most requests |
| What if the limiter's store is down? | Most limits fail open; security limits (login, OTP, password reset) fail closed | Per-rule failure policy |
| How fast must config changes apply? | Within 60 s | Push-based config distribution |
| Do we also need concurrency limits (in-flight requests)? | Yes for a few expensive endpoints | Different counter semantics |

## 2. Requirements

**Functional**

- Evaluate a request against all matching rules; reject with `429 Too Many Requests` (defined in
  [RFC 6585](https://www.rfc-editor.org/rfc/rfc6585)) if any rule is exceeded.
- Rules support: key descriptors (tenant, endpoint, IP, user), limit and unit (per second, minute,
  hour, day), burst size, algorithm, mode (enforce or shadow), and failure policy (open or closed).
- Return standard headers so clients can back off: `Retry-After`, and remaining quota and reset
  time (the IETF [RateLimit header fields draft](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/)
  aims to standardize these but was still an Internet-Draft, version 12, in late 2026; many APIs use
  `X-RateLimit-*` today). The parameter names changed between drafts (older ones used `r` and `t`), so pin the version you implement; the example in section 4 follows draft 12.
- Per-tenant overrides (enterprise contracts) and temporary blocks.
- Shadow mode: evaluate and log a new rule without enforcing it.

**Non-functional**

- Added latency: p99 under 1 ms, p50 under 100 µs.
- Availability: the limiter must never be the reason the API is down. Platform target 99.99%.
- Accuracy: steady-state error within ~5%; bounded overshoot during bursts.
- Scale: 1M decisions/s now, designed for 10M.

**Out of scope**

- Volumetric DDoS protection (handled at the network edge with far cruder, cheaper mechanisms).
- Billing and metering. Metering needs exact, durable counts; rate limiting needs fast, approximate
  ones. Mixing them is a classic mistake.

## 3. Back-of-the-envelope estimates

**Decisions.** 1M requests/s, each matching on average 3 rules (tenant-global, tenant-endpoint, IP):

$$
1 \times 10^6 \times 3 = 3 \times 10^6 \text{ counter checks/s}
$$

**If every check went to Redis.** A single Redis shard handles on the order of 100K simple operations
per second; a Lua script doing a read-modify-write is several times more expensive than a `GET`.
Assume ~50K scripted checks/s per shard at safe utilization:

$$
\frac{3 \times 10^6}{5 \times 10^4} = 60 \text{ primary shards (plus replicas)}
$$

That is feasible but expensive, and every request pays a network hop. Hold this number; the hybrid
design below cuts it by 10–50x.

**Latency.** A same-datacenter round trip is ~0.5 ms; Redis execution adds tens of microseconds;
client-side queuing under load adds more. A synchronous Redis call per request puts p99 at 1–2 ms on
a good day, which **already breaks the 1 ms budget.** This single number drives the whole design.

**Memory.** Suppose 10M API keys, of which 2M are active in any minute, each touching ~5 counters,
plus 10M active IP counters:

$$
(2 \times 10^6 \times 5 + 10^7) \times 100 \text{ B} \approx 2 \text{ GB}
$$

Counter memory is a non-issue. Rules are small too: even 1M per-tenant overrides at 200 B is 200 MB,
which every gateway can hold in memory.

**Network.** 3M checks/s x ~150 B per request/response ≈ 450 MB/s if centralized. With local
decisions and batched sync, this drops to a few tens of MB/s.

## 4. API design

The limiter has three interfaces: the data-plane check, the control-plane rule API, and the HTTP
contract with API consumers.

**Data plane** (in-process library or a sidecar over a Unix socket; modeled on Envoy's
[global rate limit](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/other_features/global_rate_limiting)
descriptor model):

```text
rpc ShouldRateLimit(CheckRequest) returns (CheckResponse)

CheckRequest {
  domain: "public-api"
  descriptors: [
    [ {tenant: "t_8812"} ],
    [ {tenant: "t_8812"}, {endpoint: "POST /v1/search"} ],
    [ {ip: "203.0.113.7"} ]
  ]
  hits: 1                     // cost of this request (expensive calls can cost more)
}
CheckResponse {
  overall: OK | OVER_LIMIT
  statuses: [ {code, limit, remaining, reset_after_ms, rule_id}, ... ]
}
```

**Control plane:**

```http
PUT /v1/rules/public-api/tenant-search-default
{ "match": {"endpoint": "POST /v1/search"}, "key": ["tenant"],
  "limit": 100, "unit": "second", "burst": 200, "algorithm": "token_bucket",
  "mode": "enforce", "on_store_failure": "open" }

PUT /v1/overrides/public-api/t_8812   { "rule": "tenant-search-default", "limit": 2000, "burst": 4000 }
```

**Consumer-facing HTTP contract:**

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 2
RateLimit-Policy: "search";q=100;w=1
RateLimit: "search";a=0;w=2
Content-Type: application/problem+json

{ "type": "https://api.example.com/errors/rate-limited",
  "title": "Rate limit exceeded for POST /v1/search", "retry_after_seconds": 2 }
```

Return the quota headers on successful responses too; well-behaved clients use them to pace
themselves before they ever hit a 429.

## 5. Data model

**Rules** live in a strongly consistent config store (a database with versioned rows, or config in
Git compiled into a snapshot) and are distributed to every gateway as an immutable, versioned
snapshot.

| Field | Example | Notes |
|---|---|---|
| `domain` | `public-api` | Namespace per platform or product |
| `rule_id` | `tenant-search-default` | Stable ID used in metrics and headers |
| `match` | `endpoint = POST /v1/search` | Which requests the rule applies to |
| `key` | `[tenant]` | Descriptor fields that form the counter key |
| `limit`, `unit`, `burst` | `100`, `second`, `200` | Burst = bucket capacity |
| `algorithm` | `token_bucket` or `sliding_window` | Per rule |
| `mode` | `enforce` or `shadow` | Shadow logs would-be rejections |
| `on_store_failure` | `open` or `closed` | Per rule |
| `version` | `4182` | Monotonic snapshot version |

**Counters** live in a Redis Cluster. Keys embed a hash tag so all counters for one tenant land on the
same slot, which keeps multi-key Lua scripts legal in cluster mode
(see the [Redis cluster specification](https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/)):

```text
rl:{t_8812}:tenant-search-default        -> hash {tokens, ts}       (token bucket)
rl:{t_8812}:tenant-daily:20261226        -> int                     (fixed window, TTL 25h)
rl:{ip:203.0.113.7}:login:29183740       -> int                     (sliding window, two buckets)
```

Every key has a TTL slightly longer than its window so idle counters disappear on their own.

**Why Redis** (or Valkey, its open-source fork; everything below works on both unless noted).
In-memory, commands execute one at a time per shard (so a Lua script is atomic without locks),
sub-millisecond operations, TTLs built in, and cluster mode for horizontal scale. Durability is
irrelevant: losing a counter only resets someone's window. Do not put rate-limit counters in a
durable database; you would pay for durability you do not need on the hottest path you have.

## 6. High-level design

```mermaid
flowchart LR
    C["API clients"] --> EDGE["Edge<br/>DDoS and WAF"]
    EDGE --> LB["Regional load balancer"]
    LB --> GW["API gateway node"]
    subgraph GWN["Gateway node"]
        GW --> RL["Rate limit filter<br/>local buckets and rules"]
    end
    RL -->|"allowed"| SVC["Backend services"]
    RL -.->|"async sync, lease refills"| RC[("Redis Cluster<br/>regional counters")]
    CFG["Rules API and store"] --> DIST["Config distributor<br/>versioned snapshots"]
    DIST -.->|"push"| RL
    RC -.->|"cross-region quota exchange"| QB["Quota balancer"]
    RL -->|"decisions, shadow hits"| MET["Metrics and logs"]
```

**Request path.** The gateway extracts descriptors (tenant from the API key, endpoint, client IP),
the filter looks up matching rules in its in-memory snapshot (a hash lookup, microseconds), and checks
each rule against a **local** token bucket. If every bucket has tokens, the request proceeds. No
network call happens on the common path.

**Sync path.** Each local bucket for a globally limited key is backed by a lease of tokens obtained
from Redis. When a local lease drops below a low-water mark, the filter asynchronously asks Redis for
more tokens (an atomic Lua script that debits the global bucket). If the global bucket is empty, the
lease is denied and the local bucket drains to zero; subsequent requests get 429 until refill.

**Config path.** Rule changes are validated, compiled into a snapshot, and pushed to every gateway;
gateways also poll as a fallback. The snapshot version is exported as a metric so you can see
convergence.

## 7. Deep dives

### 7.1 Algorithm choice

| Algorithm | Memory per key | Burst behavior | Accuracy | Atomic ops needed | Use for |
|---|---|---|---|---|---|
| Fixed window counter | 1 integer | Up to 2x the limit at a window boundary | Poor at edges | `INCR` + `EXPIRE` | Daily or monthly quotas |
| Sliding window log | One timestamp per request | Exact | Exact | Sorted set ops | Low-volume, high-value limits (login attempts) |
| Sliding window counter | 2 integers | Smoothed | Approximate, small error | Two `GET`s + `INCR` | Per-minute limits at scale |
| Token bucket | 2 numbers (tokens, last refill) | Allows configured burst, then steady rate | Exact for its model | Read-modify-write (needs Lua) | Per-second API limits with bursts |
| Leaky bucket (queue) | Queue | No bursts; smooths output | Exact | Queue ops | Shaping outbound traffic to a fragile dependency |
| GCRA | 1 timestamp | Equivalent to token bucket | Exact | Read-modify-write | Same as token bucket, one field instead of two |

The sliding window counter estimates the rate as the previous window's count weighted by its
remaining overlap plus the current window's count. Cloudflare
[described](https://blog.cloudflare.com/counting-things-a-lot-of-different-things/) using this
approximation at their edge, and reported that across 400 million requests only 0.003% were
wrongly allowed or limited.

**Decision:** token bucket (implemented as GCRA where the store makes one field convenient) for
per-second limits, because API customers understand "rate plus burst" and it matches how they buy
capacity; sliding window counter for per-minute and per-hour limits; fixed windows only for daily and
monthly quotas where boundary bursts do not matter; sliding log only for tiny-volume security limits.

### 7.2 Atomic counters in Redis with Lua

A token bucket is a read-modify-write: read tokens and timestamp, add refill, subtract cost, write
back. Two gateways doing this concurrently with separate `GET`/`SET` calls will both see the same
tokens and both allow. A Lua script runs atomically on the shard (Redis executes scripts
one at a time; see [scripting with Lua](https://redis.io/docs/latest/develop/programmability/eval-intro/)),
which removes the race without locks:

```lua
-- KEYS[1] = bucket key, ARGV = rate_per_ms, capacity, requested, ttl_ms
local rate, cap, req, ttl = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
local t = redis.call('TIME')                          -- use the server clock, not the caller's
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local b = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(b[1]) or cap
local ts = tonumber(b[2]) or now
tokens = math.min(cap, tokens + math.max(0, now - ts) * rate)
local granted = 0
if tokens >= req then
  tokens = tokens - req
  granted = req
end
redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', KEYS[1], ttl)
return { granted, tostring(tokens) }
```

Details that matter in production:

- **Use the store's clock.** If each gateway passes its own timestamp, clock skew between gateways
  becomes refill error. Calling `TIME` inside the script gives one clock per key.
- **Load scripts once** (`SCRIPT LOAD`, then `EVALSHA`) so you do not ship the script body on every
  call.
- **Window counters may not need Lua.** Redis 8.8 (May 2026) added
  [`INCREX`](https://redis.io/docs/latest/commands/increx/), which increments a counter, enforces an upper
  bound and sets the expiry in one atomic command. It covers fixed-window quotas; token buckets still need
  the script, and older Redis versions and managed services may not have the command.
- **Lease, do not check.** The same script serves lease requests by asking for `req = 50` tokens
  instead of 1. It can grant a partial lease when fewer remain.
- **Replication is asynchronous.** If a primary fails, the promoted replica may be a few
  milliseconds behind, so some recent debits are lost and a few extra requests are allowed. For a rate
  limiter that is acceptable; say so explicitly.
- **Read-from-replica is a trap for checks.** GitHub's write-up on their
  [sharded, replicated Redis rate limiter](https://github.blog/engineering/infrastructure/how-we-scaled-github-api-sharded-replicated-rate-limiter-redis/)
  describes replicas returning keys the primary had already expired, and treating such values as
  nonexistent. If you read from replicas, handle expiry yourself.

### 7.3 The local plus global hybrid

This is the heart of the design and the answer to the 1 ms budget.

```mermaid
sequenceDiagram
    participant Cl as Client
    participant G as Gateway filter
    participant LB as Local bucket
    participant R as Redis shard
    participant B as Backend
    Cl->>G: POST /v1/search (tenant t_8812)
    G->>LB: take 1 token
    alt local tokens available
        LB-->>G: granted (about 2 microseconds)
        G->>B: forward request
        B-->>Cl: 200 OK with RateLimit headers
    else local lease exhausted
        LB-->>G: empty
        G-->>Cl: 429 Retry-After
    end
    Note over LB,R: Background, when lease falls below low-water mark
    LB-)R: EVALSHA token_bucket (request lease of 50)
    alt global bucket has tokens
        R-->>LB: granted 50
    else global bucket empty
        R-->>LB: granted 0, retry after 120 ms
    end
```

**How big should a lease be?** Size it from the node's share of the key's traffic. If tenant `t_8812`
has a 2,000 RPS limit and its traffic spreads over 40 gateway nodes, each node sees ~50 RPS. A lease of
~10–20% of one second's local demand (5–10 tokens) refreshes every 100–200 ms per node, so Redis sees
\( 40 \times 5\text{–}10 = 200\text{–}400 \) lease calls/s for this key instead of 2,000 checks/s,
a 5–10x reduction. For high-volume keys the ratio improves further, because lease size grows with
local rate.

**Overshoot bound.** The worst case is every node holding a full unused lease when the global bucket
hits zero: overshoot is at most \( \text{nodes} \times \text{lease size} \). With 40 nodes x 10 tokens
= 400 extra requests, a one-time overshoot of 20% of one second of quota, i.e. well under 1% of a
minute's traffic. That fits the 5% accuracy requirement; tune lease size per rule if not.

**Low-volume keys.** Most keys see a few requests per second spread across many nodes, so leases would
be tiny and mostly wasted. For keys below a threshold, use the remaining-quota hint the last sync
returned ("you have 37 left until reset") and allow locally while the hint is positive, syncing
counts every 100 ms in a batched pipeline. The error is again bounded by nodes x local allowance.

**Alternative: async counting with mitigation flags.** Count asynchronously and, once a key crosses
its threshold, publish a "blocked until T" flag that every node caches locally until T. Cloudflare
described this approach for their edge. It is simpler and very cheap, but it reacts with a delay of
one sync interval, which is fine for abuse protection and less fine for strict commercial quotas.

| Approach | Hot-path latency | Accuracy | Redis load | Complexity |
|---|---|---|---|---|
| Synchronous Redis check per request | 0.5–2 ms | Exact (modulo failover) | 3M ops/s | Low |
| Local-only per node (limit / N) | Microseconds | Poor when traffic is uneven across nodes | None | Low |
| Lease-based hybrid | Microseconds | Bounded overshoot (nodes x lease) | 10–50x lower | Medium |
| Async counts + block flags | Microseconds | Lags by one sync interval | Low | Low–medium |

**Decision:** lease-based hybrid for commercial per-tenant limits, async counting with block flags
for IP-based abuse limits, and synchronous checks only for security limits that are low volume and
must be exact (5 login attempts per minute must mean 5, not 25).

### 7.4 Multi-region quotas

A customer buys "1,000 RPS globally" and sends traffic to three regions. A truly global counter
requires a cross-region round trip (70–150 ms) per sync, so:

- **Split the quota by observed demand.** Each region holds a regional bucket sized as a share of the
  global limit. A quota balancer reads per-region consumption every few seconds and rebalances shares
  (for example, us-east 60%, eu-west 30%, ap-south 10%), keeping a small unallocated reserve that any
  region can claim.
- **Floors.** Never let a region's share drop to zero, or a tenant who suddenly shifts traffic gets
  rejected until the next rebalance. Give each region a floor (for example, 5%) and accept that the sum
  of floors is a bounded global overshoot.
- **Partition between regions.** If the balancer cannot reach a region, every region keeps its last
  share. The global limit still holds approximately because shares sum to the limit.

The alternative, enforcing per-region limits and selling them that way ("1,000 RPS per region"), is
simpler and perfectly honest; many platforms do exactly this. Which one you pick is a product decision.
Make it consciously. See [multi-region architecture](../patterns/multi-region-cells.md).

### 7.5 Fail-open vs fail-closed

When Redis is slow or unreachable the filter cannot sync. What happens next is a per-rule policy:

| Policy | Behavior | Risk | Use for |
|---|---|---|---|
| Fail open | Allow, keep counting locally with a conservative local-only limit (global limit / node count, with a multiplier) | Abusers get through for the outage | Most API limits |
| Fail closed | Reject | You create an outage out of a limiter outage | Login, OTP, password reset, expensive operations that would cause real harm |
| Fail to static | Fall back to a local limit computed from the last known rate | Slight inaccuracy | Default recommended behavior for "fail open" rules |

Three rules make this safe:

1. **Strict timeouts.** Sync calls time out in a few milliseconds and trip a circuit breaker after a
   burst of failures (see [resilience patterns](../patterns/resilience.md)). Because sync is off the
   request path, a slow Redis degrades accuracy, not latency.
2. **Local fallback is never "unlimited".** A fail-open node still enforces `limit / expected_nodes x 2`
   locally. That stops a single node from becoming a firehose.
3. **Alert on mode.** The fraction of decisions made in fallback mode is a first-class SLI.

### 7.6 Hot tenants and hot keys

One tenant sending 200K RPS concentrates on one counter key, which lives on one Redis shard. Even with
leases, that shard is busier than others, and Redis is single-threaded per shard.

- **Leases scale with volume.** At 200K RPS across 400 nodes, each node sees 500 RPS and leases ~100
  tokens at a time: ~2,000 lease calls/s for this key. Manageable on one shard.
- **Split the counter.** For truly huge tenants, shard the bucket into k sub-buckets
  (`rl:{t_8812#3}:...`), each holding limit/k, with nodes picking a sub-bucket by hashing their node ID.
  Accuracy drops slightly; the hot spot disappears.
- **Protect neighbors.** A tenant at its limit still costs you: every rejected request is parsed,
  authenticated and answered. Push long blocks to the edge ("tenant t_8812 is blocked for 10 s")
  so the rejection is cheap. Combine with [shuffle sharding](https://aws.amazon.com/builders-library/workload-isolation-using-shuffle-sharding/)
  of gateway capacity so one tenant's flood cannot exhaust every node.

### 7.7 Rate limiting is not load shedding

Rate limits protect fairness between tenants based on a *contract*. They do not protect the backend
from overload: 1,000 tenants all within their limits can still exceed backend capacity. Add separate,
adaptive mechanisms in the services themselves: concurrency limits, queue-time-based shedding, and
priority classes. Amazon's [fairness in multi-tenant systems](https://aws.amazon.com/builders-library/fairness-in-multi-tenant-systems/)
article covers this layering well. In an interview, saying this unprompted is a strong signal.

## 8. Scaling and evolution

| Stage | Load | Design | What breaks next |
|---|---|---|---|
| v1 | One service, 5K RPS | In-process token buckets per node, limits divided by node count | Uneven load balancing makes per-node limits inaccurate |
| v2 | 50K RPS, 20 nodes | Central Redis, synchronous Lua check per request | Latency (1–2 ms per request); Redis is a single point of failure |
| v3 | 1M RPS, 400 nodes, 3 regions | Lease-based hybrid, Redis Cluster per region, quota balancer, pushed config | Hot tenants; operational burden of rule sprawl |
| v4 | 10M RPS, many products | Rate limiting as a platform: self-service rules, shadow mode, per-product domains, limit analytics | Governance: who may set which limits; cost attribution |

What breaks first in practice is rarely Redis throughput. It is usually configuration: a bad rule
(a typo that sets a limit of 10 instead of 10,000) rejects legitimate traffic globally within seconds.
Treat rules as code: review, validation (reject drops of more than 50% without an explicit flag),
shadow mode first, staged rollout by region.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Redis shard down | Keys on that shard cannot sync | Sync error rate, circuit breaker state | Fail open to local limits; replica promotion; overshoot bounded by local fallback |
| Redis slow (latency spike) | Lease refills delayed; buckets drain | Sync p99 latency | Sync is async; generous low-water marks; circuit breaker |
| Bad rule pushed | Legitimate traffic rejected platform-wide | 429 rate by rule, by tenant; shadow vs enforce diff | Validation, shadow mode, staged rollout, one-click rollback to previous snapshot version |
| Config distributor down | Gateways keep running on last snapshot | Snapshot age metric | Gateways never discard a valid snapshot; snapshot persisted locally for restarts |
| Gateway clock skew | Refill errors if clients compute time | Compare node time to NTP | Compute refills with the Redis server clock (`TIME` in Lua) |
| Hot tenant saturates shard | Other tenants on that shard see slower syncs | Per-shard ops and CPU skew | Split counters, larger leases, push blocks to edge |
| Retry storm after 429 | Clients hammer the API on reset | Request rate right after reset | `Retry-After` with jitter guidance, docs for exponential backoff, cheaper rejections at edge |
| Region partition | Quota balancer cannot rebalance | Balancer staleness | Regions keep last shares; bounded overshoot from floors |
| Gateway restart | Local leases lost (under-use, not overshoot) | None needed | Accept: lost leases mean slightly fewer requests allowed |

## 10. Trade-offs and alternatives

- **Accuracy vs latency:** synchronous global checks are exact and cost a network round trip each;
  the hybrid is microseconds with bounded overshoot. Pick exact only where the volume is tiny.
- **Sidecar vs library vs central service:** a central rate limit service (as with Envoy's
  [reference implementation](https://github.com/envoyproxy/ratelimit)) is easy to adopt across many
  languages but adds a hop; an in-process library is fastest but must be written per language; a
  sidecar is a middle ground. For one gateway fleet, the library wins.
- **Redis vs purpose-built counter store:** Redis is good enough well past 10M RPS with the hybrid. A
  custom store only pays off at hyperscale or for exotic semantics.
- **Per-region vs global limits:** per-region is simpler and partition-tolerant; global needs quota
  balancing. A product decision with engineering cost attached.
- **Token bucket vs sliding window for customers:** token bucket expresses bursts; sliding window is
  easier to explain ("100 per rolling minute"). Many platforms expose both.

!!! tip "Principal's lens"
    - **A rate limit is a product contract.** Limits appear in pricing pages and enterprise
      contracts, so changing them is a customer-facing event. The engineering design must support
      overrides, auditing and gradual rollout, not just fast counters.
    - **The limiter must be less critical than what it protects.** Design every dependency (Redis,
      config, quota balancer) so its failure degrades accuracy, never availability. If you cannot
      say what happens when Redis is gone, the design is not done.
    - **Most incidents are configuration, not capacity.** Invest in validation, shadow mode, diffs of
      "who would be limited by this change" from yesterday's traffic, and instant rollback.
    - **Rejections are not free.** At scale, the cost of serving 429s to an abusive client can rival
      serving real requests. Push blocks as far toward the edge as possible.
    - **Observe per rule and per tenant.** "Which customers hit limits yesterday and how often" is
      both an operational signal and a sales signal (they need a bigger plan).

## 11. Interview follow-ups

??? question "Why not just call Redis on every request? It is fast."
    A same-datacenter round trip is ~0.5 ms before Redis does any work, and p99 under load is higher,
    so you blow a 1 ms budget on the limiter alone. It also makes Redis a synchronous dependency of
    every request: a Redis brownout becomes an API brownout. Local decisions with background lease
    refills keep the hot path in memory and turn Redis issues into accuracy issues.

??? question "How do you limit concurrent in-flight requests instead of rate?"
    Use a counter incremented on request start and decremented on completion, with a per-request
    lease that expires (so a crashed gateway does not leak slots forever). In Redis, a sorted set keyed
    by request ID with an expiry score works: add on start, remove on finish, purge expired members
    before counting.

??? question "A customer complains they were limited at 80% of their quota. How do you debug it?"
    Check per-rule decision logs for their tenant: which rule rejected them (maybe an endpoint or IP
    rule, not the tenant rule), whether a region's quota share was too small after a traffic shift,
    whether any gateways were in fallback mode (local limits are conservative), and whether their
    traffic is bursty (token bucket rejects bursts above capacity even if the average is under the
    rate). Expose the `rule_id` in the 429 body so support can see it immediately.

??? question "How would you make the login limit exact and fail closed without hurting availability?"
    Login traffic is low volume, so a synchronous Redis check with a sliding log is affordable. Failing
    closed means no logins during a Redis outage, so make that Redis highly available (replicas across
    zones), keep its footprint tiny and separate from the bulk API counters, and fall back to a
    stricter local limit rather than a hard reject if you can tolerate slight inaccuracy.

??? question "How do you test a rate limiter?"
    Unit-test algorithms with a fake clock. Property-test invariants (never allow more than
    `limit + burst + bounded overshoot` in any window). Load-test the hybrid with uneven traffic across
    nodes. Chaos-test Redis failover and partitions and assert the fallback mode engages. Replay a day
    of production traffic against new rules in shadow mode before enforcing.

??? question "What headers should a 429 return, and how should clients react?"
    `Retry-After` in seconds, plus remaining-quota and reset information (the IETF RateLimit fields or
    the common `X-RateLimit-*`). Clients should back off exponentially with jitter (see
    [timeouts, retries and backoff with jitter](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/))
    rather than retrying at the reset instant, which creates synchronized spikes.

??? question "How does this change if the limiter runs at the CDN edge in 300 PoPs?"
    Global sync across 300 PoPs per key is far too chatty. Count per PoP (each PoP gets a share or
    simply enforces the limit locally for abuse protection), propagate block decisions globally, and
    accept larger error. Commercial per-tenant quotas are usually better enforced at the regional
    gateway where traffic is concentrated.

## References

- [Stripe: Scaling your API with rate limiters](https://stripe.com/blog/rate-limiters) — the four
  kinds of limiters Stripe runs, including concurrency limiters and load shedders.
- [Cloudflare: How we built rate limiting capable of scaling to millions of domains](https://blog.cloudflare.com/counting-things-a-lot-of-different-things/) —
  sliding window approximation, per-PoP counting and measured accuracy.
- [GitHub: How we scaled the GitHub API with a sharded, replicated rate limiter in Redis](https://github.blog/engineering/infrastructure/how-we-scaled-github-api-sharded-replicated-rate-limiter-redis/) —
  Lua scripts, replicas and expiry pitfalls.
- [Envoy global rate limiting](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/other_features/global_rate_limiting)
  and the [envoyproxy/ratelimit](https://github.com/envoyproxy/ratelimit) service — the descriptor
  model used for the API sketch above.
- [Redis: Scripting with Lua](https://redis.io/docs/latest/develop/programmability/eval-intro/) — atomicity
  of scripts.
- [IETF draft: RateLimit header fields for HTTP](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/)
  and [RFC 6585](https://www.rfc-editor.org/rfc/rfc6585) (status 429).
- [Amazon Builders' Library: Fairness in multi-tenant systems](https://aws.amazon.com/builders-library/fairness-in-multi-tenant-systems/).
- Related pages: [rate limiting](../building-blocks/rate-limiting.md),
  [rate limiter lab](../labs/rate-limiter.md),
  [API gateway](../building-blocks/gateway-discovery.md), [caching](../building-blocks/caching.md),
  [resilience patterns](../patterns/resilience.md).
