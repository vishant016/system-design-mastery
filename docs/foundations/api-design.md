# API Design

!!! abstract "In one minute"
    An API is a contract that outlives the code behind it. Good APIs model **resources and their
    lifecycles**, make retries safe (idempotency), paginate with stable cursors, report errors in a
    machine-readable format, and evolve **additively** so old clients never break. The protocol
    choice (REST, gRPC, GraphQL) matters less than those disciplines, but it sets your defaults:
    REST for public and cacheable surfaces, gRPC for internal high-QPS calls with strict schemas,
    GraphQL for client-driven aggregation over many backends. The main trade-off is flexibility
    for clients against predictability and cost for servers.

## Why it matters

An internal function can be renamed in an afternoon. A public API endpoint cannot. Mobile apps
from three years ago are still calling it, partners have scripts nobody remembers writing, and
behaviors you never documented (field ordering, error text, timing) have become load-bearing. This
is **Hyrum's Law**: with enough users, every observable behavior of your system will be depended on
by somebody.

APIs are also where distributed-systems problems meet product decisions. A client retries a
`POST /payments` after a timeout: was the customer charged once or twice? A list endpoint uses
`OFFSET 500000`: why is the database on fire? A webhook arrives before the event that caused it:
which state wins? The answers are design choices you make *before* launch, because changing them
later is a breaking change.

## Core ideas

### Resource modeling

Model the **nouns** of your domain as resources with stable identifiers, and model state changes as
operations on them.

```text
/v1/customers/{customer_id}
/v1/customers/{customer_id}/orders/{order_id}
/v1/orders/{order_id}/items
/v1/orders/{order_id}:cancel          # custom method (Google AIP style)
```

Principles:

- **Collections are plural, items are addressed by opaque IDs.** Do not expose auto-increment
  integers. They leak volume and invite enumeration. See [Unique ID Generation](../building-blocks/id-generation.md).
- **Nest only for true containment.** `/orders/{id}/items` is fine. `/customers/{c}/orders/{o}/items/{i}/discounts`
  forces clients to know the whole ancestry. If an item can be addressed by its own ID, give it a top-level path.
- **Actions that are not CRUD** (cancel, refund, approve) are either a custom method
  (`POST /orders/{id}:cancel`) or a sub-resource you create (`POST /orders/{id}/cancellations`).
  The sub-resource form is useful when the action has its own lifecycle and audit trail (a refund).
- **Model the state machine.** An order is `PENDING → PAID → SHIPPED → DELIVERED` or `→ CANCELLED`.
  Expose state as an enum field, and reject invalid transitions with `409 Conflict`.
- **Design for the access pattern.** If every mobile screen needs order + items + shipment, either
  allow field expansion (`?expand=items,shipment`) or provide a purpose-built read model. Don't make
  the client do five round trips on a 200 ms mobile link.

### Methods: safety and idempotency

**Safe** means no intended side effect. **Idempotent** means doing it N times has the same effect
on server state as doing it once. The response can differ: a second `DELETE` may return 404.

| Method | Safe | Idempotent | Typical use | Notes |
|---|---|---|---|---|
| `GET` | Yes | Yes | Read a resource or collection | Cacheable. Never mutate state on GET (crawlers and prefetchers will call it) |
| `HEAD` | Yes | Yes | Metadata, existence checks | Same headers as GET, no body |
| `OPTIONS` | Yes | Yes | CORS preflight, capabilities | |
| `PUT` | No | Yes | Full replace at a known URI, or create with client-chosen ID | Retry-safe by definition |
| `DELETE` | No | Yes | Remove a resource | Retry-safe. Consider soft delete for recovery |
| `PATCH` | No | Not guaranteed | Partial update | JSON Merge Patch `{"name":"x"}` is idempotent. "Increment by 1" is not |
| `POST` | No | No | Create in a collection, trigger an action | Needs an **idempotency key** to be retry-safe |
| `QUERY` | Yes | Yes | Read with a request body: complex filters, search | New in [RFC 10008](https://www.rfc-editor.org/rfc/rfc10008) (June 2026). Cacheable, with the body in the cache key. Check that your gateway, CDN and clients pass it through; until then use `POST /orders:search` |

Retries are not optional in distributed systems. Load balancers, client libraries and users all
retry. Every non-idempotent write path therefore needs a deduplication story. That is the job of
[idempotency keys](#idempotency-keys).

### Status codes that matter

You do not need all 60-odd codes. You need these, used consistently:

| Code | Meaning | Client should |
|---|---|---|
| `200 OK` / `201 Created` | Success. 201 includes `Location` of the new resource | Proceed |
| `202 Accepted` | Work queued, not done | Poll the operation resource |
| `204 No Content` | Success, no body | Proceed |
| `304 Not Modified` | Conditional GET, cached copy still valid | Use cache |
| `400 Bad Request` | Malformed or invalid input | Fix the request. **Do not retry** |
| `401 Unauthorized` | Missing/invalid credentials | Re-authenticate |
| `403 Forbidden` | Authenticated but not allowed | Do not retry |
| `404 Not Found` | No such resource (or hidden for authz reasons) | Do not retry |
| `409 Conflict` | State conflict: invalid transition, duplicate, concurrent idempotent request | Re-read state, then decide |
| `412 Precondition Failed` | `If-Match` ETag mismatch (optimistic concurrency) | Re-read, merge, retry |
| `422 Unprocessable Content` | Syntactically valid, semantically invalid | Fix the request |
| `429 Too Many Requests` | Rate limited | Back off per `Retry-After` |
| `500 Internal Server Error` | Server bug | Retry only if the operation is idempotent |
| `502` / `503` / `504` | Upstream failure, overload / maintenance, upstream timeout | Retry with backoff and jitter. Honor `Retry-After` on 503 |

The most important split is **4xx vs 5xx**: 4xx means "your fault, retrying won't help", 5xx means
"our fault, retrying might". Returning 500 for validation errors causes retry storms. Returning 400
for overload hides capacity problems from clients' retry logic.

### Error format: RFC 9457 problem details

Use one error shape everywhere. RFC 9457 (which obsoletes RFC 7807) defines
`application/problem+json`:

```http
HTTP/1.1 422 Unprocessable Content
Content-Type: application/problem+json

{
  "type": "https://api.example.com/problems/insufficient-funds",
  "title": "Insufficient funds",
  "status": 422,
  "detail": "Account acct_93f has balance 30.00 USD, transfer requires 50.00 USD.",
  "instance": "/v1/transfers/req_7Hq2",
  "balance": "30.00",
  "currency": "USD",
  "request_id": "req_7Hq2"
}
```

- `type` is a stable URI clients can **switch on**. Never make clients parse `detail` text.
- Extension members (`balance`, `request_id`) carry machine-usable context.
- Always include a request or trace ID so support can find the logs.
- Do not leak internals (stack traces, SQL, hostnames). Those belong in logs, keyed by request ID.

### Pagination: offset vs cursor (keyset)

**Offset pagination** (`?limit=20&offset=40`) is simple and supports "jump to page 7", but:

1. **Cost grows with depth.** `OFFSET 100000 LIMIT 20` makes the database read and discard
   100,000 rows. Page 5,000 is about 5,000× more expensive than page 1.
2. **Unstable under writes.** If a row is inserted at the top while a client pages, every item
   shifts by one: the client sees a duplicate. A delete makes it skip one.

```sql
-- Offset: O(offset + limit) rows touched
SELECT id, created_at, total
FROM orders
WHERE customer_id = $1
ORDER BY created_at DESC, id DESC
LIMIT 20 OFFSET 100000;
```

**Cursor / keyset pagination** remembers *where you stopped* and seeks there via an index:

```sql
-- Keyset: O(log n + limit) with an index on (customer_id, created_at DESC, id DESC)
SELECT id, created_at, total
FROM orders
WHERE customer_id = $1
  AND (created_at, id) < ($2, $3)      -- values from the last row of the previous page
ORDER BY created_at DESC, id DESC
LIMIT 21;                              -- fetch one extra to know if there is a next page
```

Return the position as an **opaque cursor** (for example base64 of `{"c":"2026-12-01T10:00:00Z","i":"ord_91"}`,
ideally signed or encrypted so clients cannot forge or depend on its structure):

```json
{
  "data": [ { "id": "ord_93" }, { "id": "ord_92" } ],
  "next_page_token": "eyJjIjoiMjAyNi0xMi0wMVQxMDowMDowMFoiLCJpIjoib3JkXzkxIn0",
  "has_more": true
}
```

Rules that keep cursors sane:

- The sort must be **total**. Add a unique tie-breaker (`id`), or rows with equal timestamps are
  skipped or duplicated.
- Tie the cursor to the query. Changing filters with an old cursor returns `400`.
- **Avoid total counts** on large collections. `COUNT(*)` over millions of rows is a full scan. Return
  `has_more`, or an approximate count if the product truly needs it.
- Cap page size (for example default 50, max 1,000) so one request cannot ask for everything.

Slack's engineering blog describes migrating its APIs from offset to cursor pagination for exactly
these reasons (see [In the real world](#in-the-real-world)).

### Filtering and sorting

- **Allow-list filterable and sortable fields**, and make sure each one is backed by an index. An
  arbitrary `?sort=description` on a 500M-row table is a denial-of-service endpoint.
- Simple equality filters (`?status=shipped&created_after=...`) cover most needs. If you need
  expressions, adopt a small, specified grammar (Google's AIP-160 filter syntax is one example)
  instead of passing SQL fragments through.
- For full-text or many-field faceted queries, route to a search index rather than the primary
  database. See [Search & Inverted Indexes](../building-blocks/search.md).

### Versioning strategies

| Strategy | Example | Pros | Cons |
|---|---|---|---|
| URI major version | `/v1/orders`, `/v2/orders` | Obvious, easy to route and cache, easy to log | Coarse. A v2 tends to become a rewrite. Two stacks to run |
| Header / media type | `Accept: application/vnd.example.v2+json` | Clean URIs, per-resource versions | Invisible in logs and browsers. Easy to forget. Caches need `Vary` |
| Date-based pinned versions (Stripe-style) | `Stripe-Version: 2026-12-16.endive`, account pinned at first use | Ship small breaking changes continuously. Each client upgrades on its own schedule | Requires a version-transformation layer and serious discipline |
| No versions, additive only | Evolve one version forever | Simplest for clients | Only works if you *never* need a breaking change. Eventually you will |

A practical default: **a major version in the URI, additive evolution within it**, and a new major
version only for a real redesign, maybe once every several years. Stripe's approach is the
gold standard when you have thousands of integrators and want to keep improving the API: the core
code speaks only the latest version, and a stack of small "version change" modules transforms
responses backward for older pinned clients. Since late 2024 Stripe also
[batches breaking changes](https://docs.stripe.com/api/versioning) into two named major releases a
year, with non-breaking monthly versions in between, so integrators can plan upgrades.

### Backward and forward compatibility rules

*Backward compatible*: new server, old client still works. *Forward compatible*: old server or
client tolerates data from a newer version.

**Safe (non-breaking) changes:**

- Adding a new endpoint, a new optional request field, or a new response field.
- Adding a new optional query parameter with a default that preserves old behavior.
- Relaxing a validation (accepting a longer string).

**Breaking changes, which need a new version or a migration program:**

- Removing or renaming a field, endpoint, or enum value.
- Changing a field's type, units, format or meaning (cents → dollars, local time → UTC).
- Making an optional field required, or tightening validation.
- Changing default behavior, pagination order, or error codes clients branch on.
- **Adding an enum value can break clients** that `switch` exhaustively. Document from day one that
  clients must handle unknown values, and test that your SDKs do.

**Tolerant reader:** clients must ignore unknown fields and unknown enum values. Servers should
ignore unknown request fields, or reject them only when silently dropping them would be dangerous.

### Idempotency keys

The client generates a unique key (UUIDv4) per *logical* operation and sends it with every retry of
that operation. The server stores the key with the result and replays the stored result on retries.

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API server
    participant K as Idempotency store
    participant P as Payment processor
    C->>A: POST /payments, Idempotency-Key k1
    A->>K: INSERT k1 status=in_progress, request hash
    K-->>A: inserted (first time)
    A->>P: charge 50 USD
    P-->>A: charged ch_77
    A->>K: UPDATE k1 status=done, response=201 ch_77
    A--xC: response lost (timeout)
    C->>A: retry POST /payments, Idempotency-Key k1
    A->>K: INSERT k1
    K-->>A: exists, status=done
    A-->>C: replay stored 201 ch_77 (no second charge)
```

Implementation details that separate a correct design from a naive one:

- **Scope keys** per account or API key, so two customers cannot collide.
- **Fingerprint the request** (hash of method, path and body). The same key with a different body
  is a client bug: return `422` or `400`, never silently replay the wrong response.
- **Concurrent duplicates.** If the second request arrives while the first is still `in_progress`,
  return `409 Conflict` (retry later) rather than executing twice. The atomic `INSERT ... ON CONFLICT`
  on the key is the lock.
- **Atomicity with side effects.** Ideally the key record and the business write commit in the
  **same database transaction**. When the side effect is external (a card network), record
  "recovery points" so a retried request can resume where the crashed one stopped, and pass your
  own idempotency key downstream.
- **Retention.** Keys are kept for a bounded window. Stripe documents removing v1 keys once they are
  at least 24 hours old. After that, the same key is treated as a new request.
- **What to store.** Store the status code and body of the first execution. Stripe's v1 API
  replays even a stored `500`, so the client sees a consistent answer. Its v2 API instead retries
  failed work and returns an updated response
  ([docs](https://docs.stripe.com/api/idempotent_requests)). Choose one behavior and document it.

An IETF draft (still not an RFC as of January 2027) standardizes the `Idempotency-Key` header. Payments, orders, bookings and any
`POST` that creates something a human cares about should require it. Amazon's Builders' Library
covers the same pattern from the service-owner side. See [Payment System](../case-studies/payment-system.md)
for an end-to-end use.

### Long-running operations

If work takes longer than a request should stay open (usually more than a few seconds), do not hold
the connection. Return `202 Accepted` with an **operation resource**:

```http
POST /v1/videos/vid_12:transcode
Idempotency-Key: 5d1c...

HTTP/1.1 202 Accepted
Location: /v1/operations/op_88
Retry-After: 5

{ "name": "operations/op_88", "done": false, "metadata": { "progress_percent": 0 } }
```

The client polls `GET /v1/operations/op_88` (honoring `Retry-After`) until
`"done": true`, then reads either `response` or `error`. Optionally it also gets a webhook on
completion. Make operations **listable and cancellable** (`POST /operations/{id}:cancel`), and
give them a retention period. Google's AIP-151 specifies this pattern. Behind it sits a queue and
workers. See [Queues, Pub/Sub & Logs](../building-blocks/messaging.md) and
[Distributed Job Scheduler](../case-studies/job-scheduler.md).

### Webhooks

Webhooks invert the call direction: your system calls the customer's endpoint when something
happens. They are harder than they look because **you are now the client of an unreliable server
you don't control**.

```mermaid
flowchart LR
    EV["Domain event<br/>(order.paid)"] --> OB["Outbox table<br/>(same txn as state change)"]
    OB --> Q["Delivery queue<br/>(per-endpoint)"]
    Q --> W["Delivery workers<br/>sign + POST"]
    W -->|"2xx"| OK["Mark delivered"]
    W -->|"timeout / 5xx"| RT["Retry with backoff<br/>(hours to days)"]
    RT --> Q
    RT -->|"exhausted"| DLQ["Dead letter + alert<br/>+ disable endpoint"]
```

- **Sign every payload.** HMAC-SHA256 over `timestamp + "." + body` with a per-endpoint secret,
  sent in a header (Stripe uses a `t=...,v1=...` format). Receivers verify the signature with a
  constant-time compare and **reject old timestamps** (for example older than 5 minutes) to block replays.
  Support two active secrets during rotation.
- **At-least-once delivery.** Retries make duplicates inevitable. Include a unique `event_id`;
  receivers deduplicate on it.
- **No ordering guarantee.** Retries reorder events (`order.updated` may arrive after
  `order.cancelled`). Include a version or `occurred_at` and tell receivers to ignore stale
  versions, or send **thin events** ("order 123 changed") and have receivers fetch current state.
- **Retries with backoff over a long window.** Stripe documents automatic resends of undelivered
  events for up to three days. After persistent failure, disable the endpoint and notify the owner.
- **Isolate endpoints.** One customer's slow endpoint must not block delivery to others. Use
  per-endpoint queues or concurrency limits, short timeouts (5–10 s), and expect receivers to
  respond `2xx` immediately and process asynchronously.
- **Write events through an outbox** in the same transaction as the state change, so you never
  emit an event for a rolled-back change or lose one for a committed change. See
  [Event-Driven, CQRS & Event Sourcing](../patterns/event-driven.md).
- Offer an **events list API** so receivers can reconcile anything they missed.

The [Standard Webhooks](https://www.standardwebhooks.com/) specification codifies these conventions.

### Rate-limit headers

When you throttle, tell clients how to behave:

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 12
RateLimit-Policy: "default";q=100;w=60
RateLimit: "default";a=0;w=12
Content-Type: application/problem+json
```

`Retry-After` is standard HTTP and the one clients most reliably honor. The `RateLimit` /
`RateLimit-Policy` fields come from an IETF httpapi working-group draft that is still changing: the
example follows [draft 12](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/)
(November 2026), where `a` is the available quota and `w` the seconds it covers; earlier drafts used
`r` and `t`. Pin and document the version you implement. Many APIs still use the
older de facto `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset`. Whichever you
pick, send it on successful responses too, so well-behaved clients slow down *before* hitting the
wall. Algorithms are covered in [Rate Limiting](../building-blocks/rate-limiting.md).

### gRPC and Protocol Buffers

gRPC defines services and messages in `.proto` files and generates clients and servers. Messages are
encoded in a compact binary format keyed by **field numbers**, not names, which is what makes schema
evolution work:

```protobuf
syntax = "proto3";

message Order {
  string id = 1;
  int64 total_micros = 2;
  OrderState state = 3;
  reserved 4;                  // was: string coupon_code, removed in 2025
  reserved "coupon_code";
  repeated LineItem items = 5;
  optional string gift_note = 6;   // added later: old readers skip it
}

enum OrderState {
  ORDER_STATE_UNSPECIFIED = 0;     // zero value must mean "unknown/unset"
  ORDER_STATE_PENDING = 1;
  ORDER_STATE_PAID = 2;
}
```

Newer files can declare an [edition](https://protobuf.dev/editions/overview/) (`edition = "2024";`)
instead of `syntax`. Editions replace the proto2/proto3 split with per-feature settings and keep the
same wire format, so the rules below apply to both.

**Schema evolution rules:**

1. **Never change or reuse a field number.** When you delete a field, `reserved` its number *and*
   name so nobody recycles them. Old data with tag 4 would be misread as the new field.
2. **Adding fields is safe.** Old readers skip unknown tags, and new readers see defaults for missing fields.
3. **Don't change types** except within documented wire-compatible groups (for example
   `int32`/`int64`/`uint32`/`uint64`/`bool` share a wire type, but values can truncate). Treat type
   changes as breaking in practice.
4. **Don't make things `required`.** proto3 removed `required` because a required field can
   never be removed without breaking someone.
5. **Enums need an `UNSPECIFIED = 0`** default, and readers must handle unknown values.
6. **Renaming a field is wire-safe but breaks JSON mapping and generated code.** It is still a
   breaking change for anyone using the JSON transcoding or the source API.
7. **Don't move fields into or out of a `oneof`.**

Enforce these mechanically with a breaking-change checker in CI (for example `buf breaking`), not
by code review memory.

### GraphQL

GraphQL exposes a typed graph. Clients send a query that names exactly the fields they want, and
one request can traverse many entities:

```graphql
query {
  viewer {
    orders(first: 10) {
      edges { node { id total items { product { name } } } }
    }
  }
}
```

**Where it fits:** many client types (web, iOS, Android, partners) with different data needs over
a large domain model, where over-fetching and round trips on mobile hurt. Facebook built it for
exactly that, and GitHub and Shopify expose public GraphQL APIs.

**What it costs:**

- **N+1 queries.** Resolvers run per field. Naively, `orders → items → product` issues 1 + 10 + 10×k
  backend calls. The standard fix is batching and per-request caching via a DataLoader-style
  utility, which collects all `product(id)` lookups in a tick and issues one batched fetch.
- **Unbounded cost.** One query can request a huge or deeply nested graph. You need **depth limits,
  complexity/cost analysis** (assign each field a cost, multiply by requested page sizes, reject
  over budget), and rate limiting by *cost* rather than request count. GitHub and Shopify both
  publish their point-based cost models.
- **HTTP caching mostly disappears.** Queries are usually `POST`s to one URL. Use **persisted
  queries** (clients send a hash of a pre-registered query, which also allow-lists queries for
  first-party apps) and cache at the resolver or data layer.
- **Errors are in the body** with `200 OK`, which confuses HTTP-level monitoring. Instrument per field.
- **Authorization per field and per object**, not per endpoint. It is easy to leak data through an
  unexpected traversal path.

### REST vs gRPC vs GraphQL

| | REST + JSON | gRPC + Protobuf | GraphQL |
|---|---|---|---|
| Best for | Public APIs, CRUD resources, cacheable reads | Internal service-to-service, high QPS, streaming | Client-driven aggregation, many frontends |
| Contract | OpenAPI (optional, often drifts) | `.proto`, mandatory and code-generated | Schema SDL, mandatory and introspectable |
| Payload | Text JSON, verbose, human-readable | Binary, compact, fast to parse | JSON responses shaped by the query |
| Transport | HTTP/1.1 or 2 | HTTP/2 (browser needs gRPC-Web) | Usually HTTP POST |
| HTTP caching / CDN | Excellent (GET + ETag + Cache-Control) | None built in | Poor without persisted queries |
| Streaming | SSE / chunked, ad hoc | First-class (server, client, bidirectional) | Subscriptions (usually over WebSockets) |
| Evolution | Additive fields + versions | Field numbers + `reserved`, strong tooling | Add fields freely, deprecate with `@deprecated` |
| Over/under-fetching | Common | Shaped by the RPC design | Solved for clients, moved to the server |
| Operational risk | Low, universally understood | Needs L7-aware load balancing, tooling for debugging binary | Query cost control, N+1, per-field authz |

A common large-company shape: **gRPC between internal services, REST for public and partner APIs,
and GraphQL or a BFF at the edge for first-party apps**.

### API gateways and BFFs

An **API gateway** centralizes cross-cutting concerns at the edge: authentication, rate limiting,
request validation, routing, TLS, and protocol translation (REST ↔ gRPC). A **Backend for
Frontend (BFF)** is a thin service per client type (web BFF, mobile BFF) that aggregates and shapes
backend calls for that client. It is owned by the team that owns the client. The risks are business
logic leaking into the gateway (it becomes a distributed monolith) and an extra network hop. See
[API Gateway, Service Discovery & Mesh](../building-blocks/gateway-discovery.md).

### Designing for evolvability at a large company

At a company with thousands of engineers and APIs, consistency matters more than any one design's
elegance:

- **A written style guide plus linters.** Google publishes its API Improvement Proposals (AIPs),
  covering resource naming, standard methods, pagination, LROs and compatibility. Microsoft
  publishes its REST guidelines. Lint for them in CI (`api-linter` for protobuf, Spectral for OpenAPI).
- **API review** by a small group of experienced reviewers for every new public surface. They
  review the *resource model and lifecycle* (the expensive-to-change part) before implementation starts.
- **Schema-first.** The `.proto` or OpenAPI file is the source of truth, reviewed as a diff, with
  breaking-change detection in CI.
- **Deprecation policy**, published and boring: announce, mark deprecated in schema and docs, send
  `Deprecation` (RFC 9745) and `Sunset` (RFC 8594) headers, **measure remaining usage per caller**,
  contact top callers, run scheduled **brownouts** (short planned failures) to flush out forgotten
  integrations, then remove. Typical windows: 6–12 months for internal APIs, 12–24+ months for public ones.
- **Usage telemetry per field and per client version.** You cannot remove what you cannot see is
  unused.

## How it works under the hood

**Optimistic concurrency with ETags.** Two clients read an order, both edit it, both write: the
last writer silently wins. Fix it with conditional requests:

```http
GET /v1/orders/ord_9          ->  200 OK, ETag: "v17"
PATCH /v1/orders/ord_9
If-Match: "v17"               ->  200 OK, ETag: "v18"      (first writer)
PATCH /v1/orders/ord_9
If-Match: "v17"               ->  412 Precondition Failed  (second writer must re-read)
```

On the server, the ETag is the row's version column, and the update is
`UPDATE orders SET ..., version = version + 1 WHERE id = $1 AND version = 17`. Zero rows updated
means 412. The same ETag powers `If-None-Match` → `304 Not Modified` for cheap cache revalidation.

**Idempotency storage sizing.** At 2,000 write RPS with 24-hour retention:
\( 2{,}000 \times 86{,}400 \approx 1.7 \times 10^8 \) keys. At ~1 KB per stored response that is about 170 GB.
That fits in a partitioned table or a key-value store with TTL, but it is not "just put it in Redis on
one box". Store large responses by reference, or store only enough to reconstruct the response.

**Cursor encoding.** A cursor is serialized position plus query fingerprint plus an expiry,
optionally HMAC-signed. Signing prevents clients from crafting cursors to probe the data, and the
fingerprint lets you reject a cursor used with different filters.

## Trade-offs

| Decision | Option A | Option B | Rule of thumb |
|---|---|---|---|
| Pagination | Offset | Cursor/keyset | Cursor for feeds, large or fast-changing collections and all public APIs. Offset only for small admin tables needing page jumps |
| Partial update | `PATCH` (merge patch) | `PUT` full replace | PATCH for large resources and mobile clients. PUT when resources are small and idempotency matters most |
| Action modeling | Custom method `:cancel` | Create a sub-resource | Sub-resource when the action has its own lifecycle, audit or ID (refunds). Custom method otherwise |
| Long work | Synchronous with long timeout | 202 + operation resource | Anything over ~2–5 s, or anything that may be retried, should be asynchronous |
| Event notification | Webhooks (push) | Events list API (pull) | Offer both: push for latency, pull for reconciliation and recovery |
| Versioning | URI major version | Date-pinned versions | URI for most companies. Date-pinned if you have thousands of external integrators and a platform team to own transformations |
| Errors | Ad hoc JSON | RFC 9457 problem details | Always standardize. RFC 9457 is free interoperability |

## Numbers to remember

| Quantity | Typical value |
|---|---|
| Default / max page size | 20–100 / 100–1,000 items |
| Idempotency key retention | ~24 hours (Stripe v1 documents at least 24 h) |
| Webhook delivery timeout | 5–30 s per attempt. Retries over hours to ~3 days |
| Webhook signature timestamp tolerance | ~5 minutes |
| Deep `OFFSET` cost | Proportional to offset: page 5,000 at 20/page reads ~100K rows |
| Protobuf vs JSON | Protobuf payloads are commonly several times smaller and faster to parse. Measure your own messages |
| Deprecation windows | 6–12 months internal, 12–24+ months public |
| Mobile RTT | 50–300 ms, so every avoided round trip is visible to users |

## Failure modes and gotchas

- **Retry without idempotency** → duplicate orders and double charges. The classic: the client times out
  at 30 s, the server completes at 31 s, and the client retries.
- **Retry storms** from clients treating 4xx as retryable, or retrying without backoff and jitter.
  Combine with [Resilience Patterns](../patterns/resilience.md) (retry budgets, circuit breakers).
- **Deep pagination as DoS** — crawlers walking `offset=` to the end. Cap offsets or switch to cursors.
- **Breaking changes disguised as fixes**: correcting a misspelled field, tightening validation,
  changing a default sort. Each breaks someone (Hyrum's Law).
- **New enum value crashes old mobile clients** with exhaustive switches. Old app versions stay
  in the field for years.
- **Webhook endpoints that do work synchronously** time out under load, triggering retries and
  duplicates, and making things worse. Ack fast, process async.
- **GraphQL query of death**: a deeply nested query fans out to millions of resolver calls. Enforce
  depth and cost limits *before* execution.
- **Leaky error messages**: SQL errors or internal hostnames in `detail`. That is a security and
  compatibility problem, because clients start parsing them.

## In the real world

- **Stripe** describes its idempotency design and why every mutating request accepts a key in
  [Designing robust and predictable APIs with idempotency](https://stripe.com/blog/idempotency),
  and its date-based version pinning and backward transformation modules in
  [APIs as infrastructure: future-proofing Stripe with versioning](https://stripe.com/blog/api-versioning).
- **Google** publishes its API design rules as [AIPs](https://google.aip.dev/), including
  [pagination (AIP-158)](https://google.aip.dev/158),
  [long-running operations (AIP-151)](https://google.aip.dev/151) and
  [backwards compatibility (AIP-180)](https://google.aip.dev/180).
- **Slack** explains its move from offset to cursor-based pagination in
  [Evolving API Pagination at Slack](https://slack.engineering/evolving-api-pagination-at-slack/).
- **GitHub** and **Shopify** publish point-based cost limits for GraphQL:
  [GitHub GraphQL rate limits](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api),
  [Rate limiting GraphQL APIs by calculating query complexity](https://shopify.engineering/rate-limiting-graphql-apis-calculating-query-complexity).
- **Microsoft** maintains public [REST API Guidelines](https://github.com/microsoft/api-guidelines).
- **Amazon** covers idempotency from the service owner's side in
  [Making retries safe with idempotent APIs](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/).
  See also [Stripe](../real-world/stripe.md) in this site's real-world section.

!!! tip "Principal's lens"
    - **The resource model is the expensive decision.** Field names can be deprecated. A wrong
      resource boundary (orders that embed payments, or a user ID that is really an account ID)
      shapes every client and database for a decade. Spend review time there.
    - **Design the deprecation before the launch.** Every public API needs owner, usage
      telemetry by caller and a written deprecation policy from day one. Otherwise removing
      anything requires a company-wide hunt.
    - **Idempotency and pagination are platform features, not per-team choices.** Build them once
      in a shared library or gateway so 200 teams don't implement 200 subtly different versions.
    - **Your SDKs are part of the API.** Most customers call your SDK, not raw HTTP. Retry policy,
      timeouts, unknown-enum handling and idempotency key generation live there. Get them right and
      you control client behavior at scale.
    - **APIs follow org boundaries (Conway's Law).** If an endpoint needs three teams to change, the
      boundary is wrong. That is an org design problem as much as an API one.

## Interview angle

Every case study has an API step. Interviewers want resource-oriented endpoints with clear request
and response shapes, correct methods and status codes, pagination for every list, and, for
anything involving money or bookings, **idempotency without prompting**. Senior candidates also
mention versioning, rate limits and long-running work.

Sample questions:

1. Design the API for a payments service. How do you guarantee a customer isn't charged twice?
2. Your feed endpoint uses offset pagination and users see duplicate posts while scrolling. Why, and how do you fix it?
3. How would you remove a field from a public API used by 10,000 integrators?
4. When would you choose GraphQL over REST? What new problems does it bring?
5. Design webhook delivery for a SaaS platform with 50,000 customer endpoints, some of them slow or down.

## Check yourself

??? question "Is PATCH idempotent?"
    Not inherently. A JSON Merge Patch that sets fields to values (`{"status":"shipped"}`) is
    idempotent. Applying it twice gives the same state. A patch that says "append item" or "increment
    quantity" is not. If clients may retry PATCHes, design them as "set" operations, or protect them
    with `If-Match` ETags or idempotency keys.

??? question "Why does keyset pagination need a unique tie-breaker column?"
    If the sort key isn't unique (many rows share `created_at`), the cursor "after created_at = T"
    is ambiguous. Rows with timestamp T are either skipped (using `<`) or repeated (using `<=`)
    across a page boundary. Sorting by `(created_at, id)` and comparing tuples makes the order total,
    so every row has exactly one position.

??? question "A client sends the same Idempotency-Key with a different amount. What should the server do?"
    Reject it with a client error (400 or 422). The server stores a fingerprint of the original
    request. A mismatch means the client reused a key for a different operation, which is a bug.
    Replaying the first response would mislead the client, and executing the new request would break
    the key's guarantee.

??? question "Why should webhook receivers not rely on delivery order, and what should you give them instead?"
    Deliveries are retried independently with backoff, so a failed earlier event can arrive after a
    later one, and parallel workers reorder events anyway. Give each event a unique ID (for dedup)
    and a monotonic version or timestamp per object (to discard stale updates), or send thin events
    and let receivers fetch the current state. Also offer an events API for reconciliation.

??? question "What breaks if you reuse a deleted protobuf field number for a new field?"
    Old clients and old stored data still encode the old field under that number. New readers decode
    those bytes as the new field: wrong values, or parse errors if the wire types differ. That
    corruption is silent. Always `reserved` deleted numbers and names.

??? question "Why is adding an enum value potentially a breaking change?"
    Clients that switch exhaustively over the enum (or deserialize into a closed enum type) may throw
    or take a wrong default branch when they see an unknown value. Old mobile app versions can't be
    updated quickly. Mitigate by documenting from day one that unknown values must be tolerated, by
    shipping SDKs that map unknowns to an `UNKNOWN` case, and by gating new values behind a version
    when necessary.

## Further reading

- [RFC 9457: Problem Details for HTTP APIs](https://www.rfc-editor.org/rfc/rfc9457)
- [RFC 9110: HTTP Semantics](https://www.rfc-editor.org/rfc/rfc9110): authoritative definitions of safe and idempotent methods and status codes.
- [Google API Improvement Proposals](https://google.aip.dev/) and the [Google Cloud API design guide](https://docs.cloud.google.com/apis/design)
- [Stripe: Designing robust and predictable APIs with idempotency](https://stripe.com/blog/idempotency)
- [IETF draft: The Idempotency-Key HTTP Header Field](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/)
- [IETF draft: RateLimit header fields for HTTP](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/)
- [Protocol Buffers: Proto Best Practices (dos and don'ts)](https://protobuf.dev/programming-guides/dos-donts/)
- [Hyrum's Law](https://www.hyrumslaw.com/)
