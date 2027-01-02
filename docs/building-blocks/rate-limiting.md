# Rate Limiting

!!! abstract "In one minute"
    A rate limiter decides, per request, whether a caller is within its allowed rate, and rejects
    (or delays) the excess. It protects services from overload and abuse, enforces fairness between
    tenants, and caps cost. The algorithms trade accuracy, burst tolerance and memory: **token
    bucket** (or its single-number cousin **GCRA**) is the default because it allows controlled
    bursts with O(1) state; **sliding window counter** approximates exact windows cheaply. In a
    fleet, the hard part is shared state: a central Redis with atomic Lua scripts is accurate but
    adds a network hop and a dependency; local buckets are fast but approximate. Rate limits are
    per-caller policy; they are not a substitute for load shedding, which protects the server
    regardless of who is calling.

## Why it matters

Without limits, one misbehaving client (a retry loop, a scraper, a customer's runaway batch job)
can consume the capacity everyone else shares. Rate limiting gives you:

- **Protection**: cap the load any single caller can impose so a spike cannot cascade into a
  fleet-wide outage.
- **Fairness**: one tenant's traffic cannot starve another's in a multi-tenant system.
- **Cost control**: expensive operations (LLM calls, SMS, third-party APIs billed per request)
  get hard ceilings.
- **Abuse resistance**: credential stuffing, enumeration, spam and scraping become slower and
  noisier.
- **Contract**: published limits tell API consumers what they can rely on, and quotas map to
  pricing tiers.

You can explore every algorithm interactively in the [rate limiter lab](../labs/rate-limiter.md),
and the [distributed rate limiter case study](../case-studies/rate-limiter.md) designs a full
system around this page.

## Core ideas

### The algorithms

All examples use a limit of 100 requests per 60 seconds per key (a user, API key or IP).

=== "Fixed window"

    Count requests in aligned windows (`12:00:00-12:00:59`); reset at each boundary.

    ```python
    def allow(key, now):
        window = now // 60
        k = f"{key}:{window}"
        count = incr(k)            # atomic increment
        if count == 1:
            expire(k, 60)
        return count <= 100
    ```

    **Bursts**: a caller can send 100 at 12:00:59 and 100 at 12:01:00, so **200 in 2 seconds**,
    twice the intended rate at the boundary. **Memory**: one counter per key. **Use** for coarse
    quotas (daily limits) where boundary bursts do not matter.

=== "Sliding log"

    Store the timestamp of every accepted request; count those in the last 60 s.

    ```python
    def allow(key, now):
        log = timestamps[key]                 # sorted set
        remove_older_than(log, now - 60)
        if len(log) < 100:
            log.add(now)
            return True
        return False
    ```

    **Bursts**: exact; never more than 100 in any 60 s window. **Memory**: one entry per accepted
    request, so up to 100 timestamps per key; in a Redis sorted set that is several KB per key,
    which is too much for millions of keys or high limits. **Use** when exactness matters and
    limits are small (for example 5 login attempts per 15 minutes).

=== "Sliding window counter"

    Keep counters for the current and previous fixed windows and weight the previous one by how
    much of it still overlaps the sliding window:

    $$
    \text{estimate} = \text{prev} \times \left(1 - \frac{\text{elapsed in current window}}{\text{window}}\right) + \text{curr}
    $$

    ```python
    def allow(key, now):
        w = now // 60
        elapsed = now % 60
        prev = get(f"{key}:{w-1}") or 0
        curr = get(f"{key}:{w}") or 0
        estimate = prev * (1 - elapsed / 60) + curr
        if estimate >= 100:
            return False
        incr(f"{key}:{w}")       # expire after 2 windows
        return True
    ```

    Example: 84 requests in the previous minute, 36 so far, 15 s into the current minute:
    \( 84 \times 0.75 + 36 = 99 \), so one more request is allowed. **Bursts**: smooths the
    boundary problem; error comes from assuming the previous window's requests were evenly
    spread. **Memory**: two counters per key. Cloudflare reported this approximation to be very
    close to exact on real traffic. **Use** as a cheap, accurate default for "N per window" limits.

=== "Token bucket"

    A bucket holds up to `capacity` tokens and refills at `rate` tokens/s. Each request takes a
    token; no token, no entry.

    ```python
    def allow(key, now, cost=1):
        tokens, last = state.get(key, (CAPACITY, now))
        tokens = min(CAPACITY, tokens + (now - last) * RATE)
        if tokens >= cost:
            state[key] = (tokens - cost, now)
            return True
        state[key] = (tokens, now)
        return False
    ```

    With `RATE = 100/60` and `CAPACITY = 20`, the long-run rate is 100/min but an idle client may
    burst 20 at once. **Bursts**: explicitly controlled by capacity, decoupled from rate.
    **Memory**: two numbers per key. Refill is computed lazily on access, so there is no timer.
    **Use** as the default for APIs (AWS API Gateway and Stripe describe their limiters in token
    bucket terms). Weighted costs (an expensive endpoint costs 10 tokens) come for free.

=== "Leaky bucket"

    Requests enter a FIFO queue drained at a constant rate; if the queue is full, reject.

    ```python
    def submit(key, req):
        q = queues[key]
        if len(q) >= QUEUE_SIZE:
            return reject(req)
        q.append(req)          # a worker drains at RATE per second
    ```

    **Bursts**: absorbed by the queue but **output is perfectly smooth**, which is what you want
    when the downstream cannot handle bursts at all (a partner API, a hardware device). The cost
    is **added latency**: a request at the back of a 50-deep queue drained at 10/s waits 5 s.
    **Memory**: the queue. As a *meter* (no queue, just reject what would overflow) it is
    mathematically equivalent to GCRA.

=== "GCRA"

    The Generic Cell Rate Algorithm (from ATM networks) stores a single timestamp per key, the
    **theoretical arrival time (TAT)**: when the next request would be on schedule. With emission
    interval \( T = 60/100 = 0.6 \) s and burst tolerance \( \tau \) (for example \( 19 \times T \)
    to allow a burst of 20):

    ```python
    def allow(key, now):
        tat = state.get(key, now)
        tat = max(tat, now)
        if tat - now > TAU:            # too far ahead of schedule
            return False, tat - TAU - now   # retry after this many seconds
        state[key] = tat + T
        return True, 0
    ```

    **Bursts**: identical behavior to a token bucket with capacity \( \tau / T + 1 \).
    **Memory**: one number per key, and a single atomic compare-and-set update, which makes it
    ideal for Redis. It also yields an exact `Retry-After` for free. Used by libraries such as
    redis-cell and Go's throttled. Redis 8.8 also has a built-in counter-with-expiry command for
    window limits, [`INCREX`](https://redis.io/docs/latest/develop/whats-new/8-8/), which replaces
    the usual `INCR` + `EXPIRE` Lua script.

### Comparison

| Algorithm | State per key | Boundary bursts | Burst control | Accuracy | Smooths output | Typical use |
|---|---|---|---|---|---|---|
| Fixed window | 1 counter | Up to 2x limit | No | Low at boundaries | No | Daily/monthly quotas |
| Sliding log | 1 entry per request | None | No | Exact | No | Low limits needing exactness (logins) |
| Sliding window counter | 2 counters | Small approximation error | No | High | No | General "N per window" at scale |
| Token bucket | 2 numbers | None | Yes, capacity | Exact for its model | No | Default API limiter |
| Leaky bucket (queue) | Queue | None | Queue depth | Exact | **Yes** | Protecting burst-intolerant downstreams |
| GCRA | 1 timestamp | None | Yes, tau | Exact for its model | No (meter) | Token-bucket semantics with minimal state |

### Where to enforce

```mermaid
flowchart LR
    CL["Client SDK<br/>self-throttle, backoff"] --> EDGE["Edge or CDN, WAF<br/>per-IP, bot rules"]
    EDGE --> GW["API gateway<br/>per API key, per plan"]
    GW --> SVC["Service<br/>per tenant, per operation cost"]
    SVC --> DEP["Outbound client<br/>per dependency budget"]
    DEP --> EXT["Database or partner API"]
```

| Layer | Keyed by | Strength | Weakness |
|---|---|---|---|
| Client | Self | Prevents load at the source; cheapest | Cannot be trusted; only helps well-behaved clients |
| Edge / CDN / WAF | IP, ASN, fingerprint | Stops floods before they reach your network | Knows little about identity or business cost; NAT and shared IPs cause false positives |
| API gateway | API key, user, plan | Central, consistent policy; knows identity | Does not know the *cost* of an operation |
| Service | Tenant, operation, cost | Knows real cost (rows scanned, tokens generated) | Each team reimplements unless there is a shared library |
| Per-dependency | Downstream name | Protects fragile dependencies and enforces partner contracts | Needs global coordination if the partner limit is global |

Defense in depth is normal: coarse IP limits at the edge, plan limits at the gateway, cost-aware
limits in the service, and outbound budgets to dependencies.

## How it works under the hood

### Distributed rate limiting

A gateway fleet of 50 nodes enforcing "1,000 requests/min per API key" needs shared state. Three
designs:

**1. Centralized store (Redis) with atomic scripts.** Each request runs a Lua script in Redis that
reads, updates and decides atomically. Accurate and simple. Costs: one network round trip
(about 0.5 ms in-region) per decision, and Redis becomes a critical dependency.

```lua
-- Token bucket. KEYS[1]=bucket. ARGV: capacity, refill_per_sec, cost
local capacity = tonumber(ARGV[1])
local rate     = tonumber(ARGV[2])
local cost     = tonumber(ARGV[3])
local t        = redis.call('TIME')                 -- server clock, not client clock
local now      = tonumber(t[1]) + tonumber(t[2]) / 1e6
local s        = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens   = tonumber(s[1]) or capacity
local ts       = tonumber(s[2]) or now
tokens = math.min(capacity, tokens + math.max(0, now - ts) * rate)
local allowed = 0
if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
end
redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now)
redis.call('EXPIRE', KEYS[1], math.ceil(capacity / rate) + 1)
return {allowed, math.floor(tokens)}
```

Notes: the script runs atomically, so concurrent requests cannot both spend the last token; using
Redis `TIME` avoids skew between gateway clocks; the `EXPIRE` lets idle keys vanish; and in Redis
Cluster all keys a script touches must be in one hash slot, which is natural when the key is the
caller ID. Throughput: a single Redis shard handles on the order of 100K simple script calls per
second, so 1M decisions/s needs roughly 10-20 shards keyed by caller.

**2. Local buckets with periodic synchronization.** Each node keeps in-memory buckets and every
100-1,000 ms pushes its local counts to a shared store and pulls the global total. Decisions are
local (nanoseconds, no dependency in the request path). Accuracy suffers: in a sync interval, every
node can admit its share, so overshoot of up to `nodes x local_rate x interval` is possible. Good for
high-volume, loose limits.

**3. Divide the limit.** Give each of N nodes `limit / N`. Zero coordination, but wrong if load is
uneven across nodes (sticky clients, uneven load balancing) and wrong whenever N changes. Acceptable
only for very coarse protection.

| Approach | Accuracy | Added latency | Dependency risk | Best for |
|---|---|---|---|---|
| Central Redis + Lua | High | ~0.5-1 ms | Redis outage affects every request | Paid API quotas, strict per-key limits |
| Local + periodic sync | Approximate (bounded overshoot) | ~0 | Degrades gracefully | Very high QPS, abuse protection |
| Static split | Low | 0 | None | Coarse backstops |
| Hybrid: local token cache, lease batches of tokens from central | Good | ~0 for most requests | Moderate | High QPS with real quotas |

The hybrid row is worth knowing: a node leases, say, 50 tokens at a time from the central store and
spends them locally, returning to the store only when its lease runs out. Envoy's global rate
limiting service and many internal systems follow this general idea of local fast-path with a
global authority.

### Race conditions to avoid

- **Read-modify-write without atomicity**: `GET count`, compare, `SET count+1` from two nodes admits
  both. Use `INCR`, Lua, or compare-and-set.
- **INCR then EXPIRE as two commands**: a crash between them leaves a counter that never expires,
  locking the caller out forever. Do both in one script, or use `SET key 0 EX 60 NX` first.
- **Client clock skew**: gateways with clocks 2 s apart disagree about window boundaries. Use the
  store's clock or monotonic time on one authority.
- **Hot keys**: one huge tenant's key lands on one Redis shard. Split the key into sub-buckets
  (`tenant:shard-0..7`, each with 1/8 of the limit) or use local pre-aggregation.

### Failure policy: fail open or fail closed?

If the limiter's store is down, you must choose. **Fail open** (allow all) keeps the product
working but removes protection exactly when something is already wrong. **Fail closed** (reject
all) turns a limiter outage into a full outage. The common principal-level answer: fail open with a
**local fallback limiter** (generous per-node buckets) so you keep coarse protection, alert loudly,
and keep the limiter's own timeout tight (a few ms) so it never becomes the latency bottleneck.

## Response semantics

When rejecting, tell the client what happened and when to retry:

```http
HTTP/1.1 429 Too Many Requests
Content-Type: application/problem+json
Retry-After: 12
RateLimit-Policy: "default";q=1000;w=60
RateLimit: "default";a=0;w=12

{"type": "https://example.com/probs/rate-limited",
 "title": "Rate limit exceeded", "detail": "1000 requests per 60s per API key"}
```

- **429 Too Many Requests** is defined in [RFC 6585](https://www.rfc-editor.org/rfc/rfc6585); it
  means *this client* exceeded its allowance. Use **503 Service Unavailable** (also with
  `Retry-After`) when the *server* is overloaded regardless of client, so clients and dashboards
  can tell the difference.
- **Retry-After** ([RFC 9110](https://www.rfc-editor.org/rfc/rfc9110)) gives
  seconds or an HTTP date.
- **RateLimit and RateLimit-Policy** headers are being standardized in the IETF
  [draft-ietf-httpapi-ratelimit-headers](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/);
  the example follows draft 12 (November 2026), where `a` is what is still available and `w` is the
  window in seconds. Earlier drafts used `r` and `t`, and the syntax may change again before it becomes
  an RFC, so check the current version. Many APIs still use
  the older de facto `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset`.
- Clients must respond with **exponential backoff and jitter**; synchronized retries after a fixed
  `Retry-After` produce a thundering herd at the same instant. Adding a little random spread to the
  value you return helps.
- **Shaping instead of rejecting**: for internal batch callers, delaying (queueing) can be kinder than
  rejecting, as long as the queue is bounded.

## Quotas, fairness and overload

### Quotas versus rate limits

A **rate limit** bounds instantaneous throughput (100 RPS). A **quota** bounds total consumption over
a long period (1M calls per month, $500 of compute per day). Quotas are usually billing-coupled,
stored durably (a database, not just Redis), tolerant of small overshoot, and checked asynchronously
against usage records. Most public APIs have both: rate limits to protect the service and quotas to
enforce the plan.

### Per-tenant fairness

A single global limit lets the noisiest tenant consume all of it. Patterns:

- **Hierarchical buckets**: a request must pass both the tenant's bucket and the global bucket, so
  each tenant is capped and the total is capped.
- **Weighted fair queuing**: under contention, serve tenants round-robin (weighted by plan) rather
  than first-come-first-served, so a tenant with 10,000 queued requests does not block a tenant with
  one.
- **Shuffle sharding**: assign each tenant to a small random subset of workers so that a poisonous
  tenant can only saturate its own subset; few other tenants share the exact same subset.
- **Cost-based limits**: count work, not requests. A search scanning 1M rows or an LLM call
  generating 4,000 tokens should spend more budget than a cheap read.

### Rate limiting versus load shedding and adaptive concurrency

Rate limits are **static policy about callers**. They do not know whether the server is healthy:
a fleet that lost half its capacity still admits every caller up to their limit and falls over.
Complement them with server-side protection:

- **Load shedding**: when the server is saturated (CPU, queue depth, in-flight requests), reject
  low-priority work first (prefetch, analytics, retries) to protect high-priority work (checkout).
  Stripe described layering a request-rate limiter, a concurrent-request limiter and load shedders
  in [Scaling your API with rate limiters](https://stripe.com/blog/rate-limiters).
- **Adaptive concurrency limits**: by Little's law, in-flight requests = throughput x latency. Rather
  than fixing a number, measure latency and adjust the allowed concurrency like TCP congestion
  control: increase while latency is near its baseline, cut multiplicatively when it rises.
  Netflix's [concurrency-limits](https://github.com/Netflix/concurrency-limits) library implements
  this.
- **Client-side adaptive throttling**: Google's SRE book describes clients tracking their own
  accept ratio and rejecting locally with probability
  \( \max(0, \frac{\text{requests} - K \cdot \text{accepts}}{\text{requests} + 1}) \) (with \( K \)
  around 2), which stops overloaded backends from wasting work on requests they will reject anyway;
  see [Handling Overload](https://sre.google/sre-book/handling-overload/).

See [Resilience Patterns](../patterns/resilience.md) for circuit breakers, retry budgets and
bulkheads, which work alongside all of the above.

## Trade-offs

| Decision | Choice A | Choice B | Guidance |
|---|---|---|---|
| Algorithm | Token bucket / GCRA | Sliding window counter | Token bucket when bursts should be allowed explicitly; sliding window when the contract is "N per window" |
| State location | Central | Local | Central for money-bearing quotas, local for abuse/overload backstops |
| On limiter failure | Fail open | Fail closed | Fail open with a local fallback, except for security-critical limits (login attempts) |
| Excess handling | Reject (429) | Queue/delay | Reject for interactive traffic; queue for internal batch with bounded depth |
| Key | IP | Authenticated identity | Identity whenever possible; IP only pre-auth, with care for NAT and IPv6 ranges |

## Numbers to remember

- Redis round trip in-region: **about 0.5 ms**; a single Redis shard: **roughly 100K** simple ops/s.
- Fixed window worst case: **2x** the limit across a boundary.
- Token bucket state: **2 numbers** per key; GCRA: **1**. Ten million keys at about 100 bytes each
  in Redis is about **1 GB**.
- Sliding log memory grows with the limit: a 10,000/hour limit means up to 10,000 entries per key.
- Local-sync overshoot bound: `nodes x per-node rate x sync interval`, e.g. 50 nodes x 20 RPS x 1 s
  = up to 1,000 extra requests per interval.

## Failure modes and gotchas

- **Limiter as single point of failure**: a Redis outage that fails closed is an outage of everything.
- **Limiter latency** on every request: keep timeouts tight and the store close (same zone).
- **IP-based limits** hurting users behind carrier-grade NAT or corporate proxies, and being trivial
  to evade with IPv6 (limit per /64 prefix, not per address).
- **Retry storms**: clients that retry 429s immediately multiply load; publish backoff guidance and
  enforce retry budgets in SDKs.
- **Counting rejected requests** toward the limit, which locks out a client that keeps retrying
  forever; usually only count admitted requests.
- **Limits nobody can see**: when customers cannot see their usage, every 429 becomes a support
  ticket. Return headers and expose a usage dashboard.

## In the real world

- **Stripe**: [Scaling your API with rate limiters](https://stripe.com/blog/rate-limiters) describes four
  limiter types in production and their rollout.
- **Cloudflare**: [How we built rate limiting capable of scaling to millions of domains](https://blog.cloudflare.com/counting-things-a-lot-of-different-things/)
  explains the sliding window counter at the edge.
- **Envoy**: the [global rate limiting](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/other_features/global_rate_limiting)
  architecture pairs local limits with a central rate limit service.
- **Amazon**: [Using load shedding to avoid overload](https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/)
  covers why per-client limits are not enough.
- **GCRA** explained by Brandur Leach: [Rate limiting, cells, and GCRA](https://brandur.org/rate-limiting).

!!! tip "Principal's lens"
    The algorithm is the easy 10%. The hard 90% is **policy and product**: what is the unit (request,
    row, token, dollar), who is the principal (user, API key, org, IP), what happens at the limit
    (reject, queue, degrade), and how customers see and raise their limits. Rate limits are a
    commercial contract; changing them silently breaks customers. Design limits as configuration with
    per-tenant overrides, ship them in **shadow mode** first (log what would have been rejected), and
    review the shadow data before enforcing. Second, distinguish protection from monetization: abuse
    and overload limits should fail open and be approximate; billing quotas should be durable and
    auditable. Conflating them yields either fragile billing or a limiter that takes down the site.

## Interview angle

"Design a rate limiter" is a classic. Strong answers:

- Clarify: per what key, what limit shape, hard or soft, where it runs, what happens on reject.
- Compare at least token bucket, fixed window and sliding window counter, and pick with a reason.
- Make it distributed: Redis with an atomic Lua script, sharding by key, latency budget, and the
  fail-open versus fail-closed decision.
- Return 429 with `Retry-After` and rate limit headers; mention client backoff with jitter.
- Distinguish rate limits from load shedding and quotas.

Sample questions:

1. Design a distributed rate limiter for a public API with 10M API keys and 1M RPS.
2. How would you limit login attempts to defeat credential stuffing without locking out real users?
3. Your Redis-based limiter adds 3 ms at p99. How do you reduce it?
4. How do you ensure fairness between tenants of very different sizes?
5. Why is a rate limiter not enough to prevent overload?

## Check yourself

??? question "With a fixed window of 100/min, what is the worst-case number of requests in any 60-second span?"
    200: 100 in the last moments of one window and 100 at the start of the next. Sliding window
    counters, token buckets and GCRA avoid this.

??? question "Compute the sliding window counter estimate: limit 50/min, previous window 40, current 20, 30 s elapsed."
    \( 40 \times (1 - 30/60) + 20 = 20 + 20 = 40 \). Under 50, so the request is allowed.

??? question "Why is GCRA attractive for a Redis-based limiter?"
    It stores one timestamp per key and makes a decision with a single read-compare-write, which is
    trivially atomic in a Lua script; it provides token-bucket semantics with explicit burst
    tolerance; and the distance to the theoretical arrival time gives an exact `Retry-After`.

??? question "Your limiter's Redis cluster goes down. What should happen?"
    For most API limits, fail open to a local in-memory fallback limiter with generous per-node
    limits, alert, and keep tight timeouts so requests are not slowed. For security-sensitive limits
    such as login attempts or OTP sends, failing closed (or to a very strict local limit) may be
    correct because the abuse risk outweighs the availability cost.

??? question "A tenant complains they get 429s while their dashboard shows them under the limit. Possible causes?"
    Different windows or keys between dashboard and limiter (per-region vs global, per-key vs
    per-org), local-sync limiters admitting unevenly across nodes, retries counted toward the limit,
    clock skew at window boundaries, or a weighted cost model the dashboard does not show. Fix by
    exposing the limiter's own counters in headers and in the dashboard.

## Further reading

- [Stripe: Scaling your API with rate limiters](https://stripe.com/blog/rate-limiters)
- [Cloudflare: counting things, a lot of different things](https://blog.cloudflare.com/counting-things-a-lot-of-different-things/)
- [IETF draft: RateLimit header fields for HTTP](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/)
- [Google SRE book: Handling Overload](https://sre.google/sre-book/handling-overload/)
- [Amazon Builders' Library: Using load shedding to avoid overload](https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/)
- [Netflix concurrency-limits](https://github.com/Netflix/concurrency-limits)
- Related: [Rate Limiter lab](../labs/rate-limiter.md), [Distributed Rate Limiter case study](../case-studies/rate-limiter.md),
  [Resilience Patterns](../patterns/resilience.md)
