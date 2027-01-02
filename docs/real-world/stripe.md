# Stripe

!!! abstract "Why read this"
    Stripe's public engineering writing is less about exotic infrastructure and more about the **contract
    between a platform and its callers**: how to make retries safe when money moves (idempotency keys), how to
    change an API for a decade without breaking integrations (date-based versions with compatibility
    transforms), how to protect a shared API from its own users (four layers of rate limiting and load
    shedding), and how to move hundreds of millions of records to a new data model with no downtime (the
    four-phase dual-write migration). These four patterns appear, in some form, in every payments interview
    and in most API design discussions. Read this page to learn them as Stripe described them, and to see how
    they combine in a payment flow.

## Context: the problem they faced

Stripe's customers are developers who write code against its API, then leave that code running for years.
Four facts follow:

- **Networks fail at the worst moment.** A charge request can fail before reaching Stripe, fail halfway
  through, or succeed while the response is lost. The client cannot tell which, and a blind retry could
  charge a customer twice ([Leach, 2017a](https://stripe.com/blog/idempotency)).
- **Integrations cannot be forced to upgrade.** Stripe says it has kept compatibility with every API version
  since 2011, while making almost a hundred backwards-incompatible changes in its first six years
  ([Leach, 2017b](https://stripe.com/blog/api-versioning)).
- **Traffic is spiky and shared.** One user's runaway script or a flash sale can starve everyone else on the
  same infrastructure ([Tarjan, 2017](https://stripe.com/blog/rate-limiters)).
- **The data model must evolve under load.** Features such as multiple subscriptions per customer required
  restructuring live data with hundreds of millions of objects ([Xu, 2017](https://stripe.com/blog/online-migrations)).

## Key ideas and architecture

### 1. Idempotency keys: making retries safe

**The idea.** On any mutating request, the client sends a unique value in the `Idempotency-Key` header. The
server associates the key with the outcome of the first request. A retry with the same key gets that saved
outcome instead of performing the operation again. Clients should retry with **exponential backoff** (wait
grows with 2^n after n failures) plus **random jitter**, so that thousands of clients recovering from the
same outage do not retry in lockstep ([Leach, 2017a](https://stripe.com/blog/idempotency)).

Stripe's API reference spells out the server-side rules for its v1 API
([Stripe docs: Idempotent requests](https://docs.stripe.com/api/idempotent_requests)):

| Rule | Why it matters |
|---|---|
| The status code and body of the first request are saved **once endpoint execution begins**, including `500` errors | A retry returns the same answer the first attempt produced; no double execution |
| Requests that fail validation, or conflict with a concurrent request using the same key, are **not** saved | Those never started executing, so they are safe to retry |
| Reusing a key with **different parameters** returns an error | Catches client bugs that would otherwise silently return the wrong saved result |
| Keys are up to 255 characters; V4 UUIDs are suggested | Enough entropy to avoid collisions across all clients |
| Keys are removed after they are **at least 24 hours old** | Bounds storage; a retry after that is treated as a new request |
| All `POST` requests accept keys; `GET` and `DELETE` are idempotent already | Keys only where they change behavior |

The docs also note that Stripe's newer API v2 goes further: on retry, Stripe tries to drive failed or
partially failed work to completion and returns an updated response, instead of replaying a saved error.

```mermaid
sequenceDiagram
    participant C as Client
    participant API as Payments API
    participant K as Idempotency store
    participant P as Card network
    C->>API: POST /charges, Idempotency-Key k1
    API->>K: insert k1 with request params (lock)
    API->>P: authorize card
    P-->>API: approved
    API->>K: save status 200 and body for k1
    API--xC: response lost (timeout)
    Note over C: back off with jitter, retry with same key
    C->>API: POST /charges, Idempotency-Key k1
    API->>K: lookup k1, params match
    K-->>API: saved 200 and body
    API-->>C: 200, same charge (no second authorization)
```

*Simplified, based on Stripe's idempotency post (2017) and API reference.*

**How you might implement it.** Brandur Leach, who wrote Stripe's idempotency post, published a separate
reference design on his own blog for building Stripe-style keys on Postgres. It is not Stripe's internal
code, but it shows the hard part: work that calls external systems cannot be rolled back by your database.
The design splits a request into **atomic phases** (local transactions) separated by **foreign state
mutations** (calls to other services), records a **recovery point** after each phase, locks the key while a
request is in progress, and stores the final response for replay. Background processes finish abandoned
requests and delete old keys ([Leach, 2017c](https://brandur.org/idempotency-keys)).

```sql
-- Sketch, after Brandur Leach's Postgres reference design (not Stripe's schema)
CREATE TABLE idempotency_keys (
  id              bigserial PRIMARY KEY,
  user_id         bigint      NOT NULL,
  idempotency_key text        NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  locked_at       timestamptz,          -- set while a request is executing
  request_method  text        NOT NULL,
  request_path    text        NOT NULL,
  request_params  jsonb       NOT NULL, -- compared on retry; mismatch is an error
  recovery_point  text        NOT NULL, -- 'started', 'charge_created', 'finished', ...
  response_code   int,
  response_body   jsonb,
  UNIQUE (user_id, idempotency_key)
);
```

Notice that the unique constraint is per user: one client's keys can never collide with another's.

### 2. API versioning: date-named versions with backward transforms

Stripe does not ship `/v2` every few years. Instead ([Leach, 2017b](https://stripe.com/blog/api-versioning)):

- **Versions are dates**, such as `2017-05-24`. Each contains a small set of incompatible changes, so
  upgrading is incremental.
- **Accounts are pinned** to the newest version on their first API request, and keep it until they upgrade.
- **Per-request override** with the `Stripe-Version` header lets a developer test a newer version before
  committing to it. Requests made through an OAuth application use that application's version.
- **What counts as compatible** is defined narrowly: adding endpoints or fields is safe; removing, renaming
  or retyping a field is not.

The implementation keeps the core code clean. The application always produces the **current** response
shape. Each breaking change is a **version change module** with documentation, a transformation and the
resource types it affects. To serve an older version, Stripe walks the list of changes newer than the
caller's version and applies each transformation **in reverse**, newest first.

```mermaid
flowchart LR
    REQ["Request<br/>pinned to 2014-xx-xx"] --> CORE["Core code<br/>always current shape"]
    CORE --> R0["Response in<br/>latest version"]
    R0 --> T3["Undo change 3<br/>newest"]
    T3 --> T2["Undo change 2"]
    T2 --> T1["Undo change 1<br/>oldest after pin"]
    T1 --> OUT["Response in the<br/>caller's version"]
```

*Simplified, based on "APIs as infrastructure: future-proofing Stripe with versioning" (2017).*

Two subtleties from the post. Changes with **side effects** beyond the response shape (for example, behavior
that differs by version) cannot be expressed as a transform; they are flagged and checked explicitly in code,
and Stripe tries hard to avoid them. And the public **changelog is generated** from the change modules, so
documentation cannot drift from behavior. The post's 2014 example replaced a boolean `verified` field with a
`status` field: new versions see `status`, old versions keep seeing `verified`.

**What changed in 2024.** Developers told Stripe that unpredictable release timing made upgrades hard to
plan. Since the `2024-09-30.acacia` release, Stripe ships **monthly** versions with no breaking changes and
**two major releases a year**, named after plants (Acacia, Basil, and so on), which are the only ones that
may break integrations. SDK versions now map directly to API releases
([Stripe, 2024](https://stripe.com/blog/introducing-stripes-new-api-release-process);
[Stripe docs: Versioning](https://docs.stripe.com/api/versioning)). The pinning and transform machinery is
the same idea; what changed is the cadence and how breaking changes are batched.

### 3. Rate limiters and load shedders

Stripe described four limiters, each protecting against a different failure
([Tarjan, 2017](https://stripe.com/blog/rate-limiters)):

| Limiter | What it limits | Protects against |
|---|---|---|
| Request rate limiter | Requests per second per user, with a short burst allowance | One user sending too much; the most important limiter and the one to build first |
| Concurrent requests limiter | Requests in flight per user (example: 20) | Expensive endpoints and retry storms piling up on CPU |
| Fleet usage load shedder | Share of the fleet used by non-critical traffic; for example, reserve 20% for critical methods like creating charges | Non-critical traffic (like listing charges) starving critical traffic; excess gets `503` |
| Worker utilization load shedder | Per-worker traffic by priority: critical methods, then POSTs, then GETs, then test mode | Last line of defense in an incident; sheds test mode first, and changes slowly to avoid flapping |

The first two are **rate limiters** (per user, reply `429`); the last two are **load shedders** (protect the
system as a whole, reply `503`). Stripe implemented them with the **token bucket** algorithm on Redis. The
operational advice is as valuable as the algorithms: **dark launch** each limiter and watch what it would
have blocked before enforcing it; **fail open** if Redis is unavailable; put limiters behind feature flags;
return clear errors. In one month, the request rate limiter rejected millions of requests (many from test
mode scripts), the concurrent limiter triggered about 12,000 times and the worker utilization shedder
rejected only 100 requests. See [Rate Limiting](../building-blocks/rate-limiting.md) and the
[rate limiter lab](../labs/rate-limiter.md).

### 4. Online migrations: four phases of dual writing

Early Stripe stored at most one subscription on each Customer record, then an array of subscriptions, and
updating one subscription meant rewriting the whole customer. Stripe moved subscriptions to their own table
using four steps ([Xu, 2017](https://stripe.com/blog/online-migrations)):

```mermaid
stateDiagram-v2
    [*] --> DualWrite: start writing new data to both stores
    DualWrite --> Backfill: copy existing records offline
    Backfill --> ReadsMoved: compare reads, then switch readers
    ReadsMoved --> WritesMoved: switch writers to the new store
    WritesMoved --> Cleanup: remove old code paths and old data
    Cleanup --> [*]
```

*Simplified, based on "Online migrations at scale" (2017). Backfill is part of the dual-write phase.*

1. **Dual write**: write to old and new stores, then **backfill** existing records so both match. Stripe found
   the records to migrate with Hadoop/MapReduce jobs (written in Scalding) over database snapshots, so the
   search did not load production. At one second per object, migrating 100 million objects sequentially would
   take over three years, which is why the backfill had to be parallel.
2. **Move reads** to the new store. Stripe used GitHub's Scientist library to run old and new read paths
   side by side and alert on mismatches.
3. **Move writes** to the new store. Stripe added a hard error if code still touched the old subscriptions
   array.
4. **Remove old data** and the code that wrote it.

Stripe reports that no single change touched more than a few hundred lines of code, even though the whole
migration changed thousands, and that it ramped up the share of objects being dual-written gradually. A
property of the pattern itself is that, until writes move, rolling back is cheap: the old store is still
being written, so readers can be pointed back at it at any time.

### How these show up in payment design

Stripe's own payment API evolved into the clearest example of these principles working together. Charges
were designed for cards, which succeed or fail immediately. Asynchronous methods (ACH debits that take days,
redirect-based methods like iDEAL, 3D Secure authentication) overloaded that model. In 2018 Stripe introduced
**PaymentIntents** (what is being paid, and its state) and **PaymentMethods** (how), and spent almost two
years rolling them out on top of the existing Charges so reporting integrations kept working
([Bu, 2020](https://stripe.dev/blog/payment-api-design)).

```mermaid
stateDiagram-v2
    [*] --> requires_payment_method
    requires_payment_method --> requires_confirmation: method attached
    requires_confirmation --> requires_action: customer step needed
    requires_confirmation --> processing: confirmed
    requires_action --> processing: e.g. 3D Secure completed
    processing --> succeeded: funds confirmed
    processing --> requires_payment_method: attempt failed, try another method
    succeeded --> [*]
```

*Simplified, based on Michelle Bu's "Stripe's payments APIs: the first ten years" (2020).*

There is no `failed` terminal state: a failed attempt returns the intent to `requires_payment_method` so the
customer can try again. Put together, a payment request is **idempotent** (safe to retry), **versioned**
(the response shape matches what the integration was written for), **rate limited and prioritized**
(charge creation is critical traffic), and its data model can be migrated **online**. See
[Payment System](../case-studies/payment-system.md).

## What was clever

- **Moving the hard part to the server.** Idempotency keys make exactly-once *effects* possible over an
  at-least-once network, and the server enforces it (parameter checks, saved responses) rather than trusting
  every client to get it right.
- **Versioning as code, not as branches.** One current implementation plus a stack of reversible transforms
  keeps the cost of an old version roughly fixed, and generates the changelog from the same source.
- **Separating "who is abusing us" from "are we overloaded".** Per-user limiters and fleet-wide shedders
  answer different questions and return different status codes.
- **Migrations as a sequence of small, reversible steps,** with offline discovery and automated comparison
  instead of a big-bang cutover.
- **State machines in the API.** PaymentIntents gives every payment method the same predictable lifecycle,
  which is simpler for integrators than a different flow per method.

## What they got wrong or what changed later

- **The card-centric Charges API** did not fit asynchronous payment methods; Sources was an intermediate
  attempt, and PaymentIntents replaced both. The rollout took almost two years, and the simplest card
  integration got more complex, which Stripe acknowledges as a perception problem
  ([Bu, 2020](https://stripe.dev/blog/payment-api-design)).
- **Shipping breaking changes whenever ready** made upgrades hard to plan; Stripe moved to a fixed cadence
  with twice-yearly breaking releases in 2024 ([Stripe, 2024](https://stripe.com/blog/introducing-stripes-new-api-release-process)).
- **Replaying saved errors** is the v1 idempotency behavior; API v2 instead tries to complete partially failed
  work on retry. v2 also accepts keys on `DELETE` as well as `POST`, and treats a repeat within **30 days**
  (not 24 hours) as a replay ([API v2 overview](https://docs.stripe.com/api-v2-overview)).
- **Old versions still cost something.** Stripe's 2017 post admits that side-effect changes are hard to
  maintain and that older versions add code that must be kept working
  ([Leach, 2017b](https://stripe.com/blog/api-versioning)).

## Lessons you can reuse

1. **Require an idempotency key on every mutating endpoint that moves money or creates resources.** Store
   the first outcome, reject key reuse with different parameters, and expire keys after a defined window.
2. **Retry with exponential backoff and jitter, and only with the same key.** Retrying without a key, or
   retrying in lockstep, turns a blip into duplicates or a thundering herd.
3. **Split work around external calls into atomic phases with recovery points.** Your database can roll back
   its own writes, not a card authorization.
4. **Version APIs by date and pin each client.** Write core code once in the newest shape and translate
   responses backward through small, documented change modules.
5. **Layer protection: per-user rate limits, per-user concurrency limits, then fleet-wide load shedding by
   priority.** Dark launch each one and fail open on limiter errors.
6. **Migrate data in four reversible steps: dual write and backfill, move reads, move writes, delete.**
   Compare old and new reads automatically before switching.
7. **Model payments as explicit state machines** with retryable states rather than terminal failures where a
   customer can recover.

## Where it shows up in interviews

- **"Design a payment system"**: idempotency keys, a payment state machine, a double-entry ledger, webhooks
  and reconciliation. Interviewers expect you to explain what happens when the response is lost after the
  card is charged. See [Payment System](../case-studies/payment-system.md).
- **"Design a rate limiter"**: token bucket in Redis, per-user versus global limits, `429` versus `503`,
  fail-open behavior. See [Distributed Rate Limiter](../case-studies/rate-limiter.md).
- **API design questions**: versioning strategy, backward compatibility rules, retries and idempotency. See
  [API Design](../foundations/api-design.md).
- **"How would you migrate this to a new schema/store with zero downtime?"**: the four-phase dual-write
  pattern is the expected answer, with backfill, shadow reads and rollback at each step.

## Check yourself

??? question "A charge request times out at the client. Walk through what happens on retry with an idempotency key."
    The client retries with the same key after a backoff with jitter. If the first request never reached
    Stripe, or failed validation, nothing was saved and the retry executes normally. If the first request
    started executing, Stripe saved its status and body, and the retry returns that saved response (even a
    `500` in API v1) without charging again. If the retry's parameters differ from the original, the API
    returns an error.

??? question "Why does Stripe compare request parameters when a key is reused?"
    A client bug might reuse a key for a different operation, for example a different amount. Without the
    check, the server would silently return the first operation's result and the second operation would
    never happen. Comparing parameters turns that silent error into a visible one.

??? question "How does Stripe serve an old API version without old code paths everywhere?"
    The core always produces the newest response shape. Each breaking change is a module with a
    transformation; for a caller pinned to an older date, Stripe applies the transformations for every newer
    change in reverse order until the response matches the caller's version. Only changes with side effects
    need explicit checks in business logic.

??? question "What is the difference between Stripe's rate limiters and its load shedders?"
    Rate limiters (request rate, concurrent requests) are per user and protect fairness: one user cannot use
    more than their share, and they get `429`. Load shedders (fleet usage, worker utilization) protect the
    whole system when it is overloaded, dropping lower-priority traffic first, and return `503`.

??? question "In the four-phase migration, why move reads before writes?"
    While dual writing, both stores are up to date, so reads can be switched (and compared) without risk:
    if results differ, you switch reads back. Moving writes first would make the old store stale while
    readers still depend on it. Once reads are verified on the new store, writes can move and the old store
    becomes write-only, then removed.

??? question "Why does PaymentIntent have no failed terminal state?"
    A failed card or bank attempt is usually recoverable: the customer can try another method. Returning the
    intent to `requires_payment_method` keeps one object for the whole purchase, so integrations follow one
    lifecycle instead of creating new objects and reconciling them.

## Sources

- Leach (2017a). [Designing robust and predictable APIs with idempotency](https://stripe.com/blog/idempotency).
- Stripe API reference. [Idempotent requests](https://docs.stripe.com/api/idempotent_requests).
- Stripe docs. [API v2 overview](https://docs.stripe.com/api-v2-overview) (idempotency differences between v1 and v2).
- Leach (2017b). [APIs as infrastructure: future-proofing Stripe with versioning](https://stripe.com/blog/api-versioning).
- Stripe (2024). [Introducing Stripe's new API release process](https://stripe.com/blog/introducing-stripes-new-api-release-process).
- Stripe API reference. [Versioning](https://docs.stripe.com/api/versioning).
- Tarjan (2017). [Scaling your API with rate limiters](https://stripe.com/blog/rate-limiters).
- Xu (2017). [Online migrations at scale](https://stripe.com/blog/online-migrations).
- Bu (2020). [Stripe's payments APIs: the first ten years](https://stripe.dev/blog/payment-api-design).
- Leach (2017c), personal blog. [Implementing Stripe-like Idempotency Keys in Postgres](https://brandur.org/idempotency-keys).
