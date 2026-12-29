# Design E-commerce Checkout and Inventory (with Flash Sales)

!!! abstract "The problem in one minute"
    Build the buying half of a large online store: shoppers browse a cached catalog, fill a cart,
    check out, pay, and receive a shipment, while the inventory count stays correct across warehouses.
    On normal days the load is modest and the hard part is **correctness across services**: an order
    touches inventory, pricing, promotions, payment and fulfillment, and no single database spans
    them. On flash-sale days, millions of people try to buy the same few thousand units in seconds, and
    the hard part becomes **contention on one hot inventory row**. The core trade-offs: when to take
    stock out of circulation (at cart, at checkout, or at payment), how to make "never oversell" hold
    under extreme concurrency without serializing everyone on one row, and how to keep an order
    consistent across services with a **saga** instead of a distributed transaction.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
| --- | --- | --- |
| Scale? | ~100M daily active users, ~10M orders/day, ~50M SKUs | Sizing every tier |
| Seller model? | First-party inventory in ~20 warehouses, plus marketplace sellers with their own stock | Inventory is per SKU per location |
| Is overselling ever acceptable? | Not for flash sales or limited items; tolerable for a tiny fraction of backorderable items | Strict conditional decrements on the hot path |
| When is the card charged? | Authorize at order placement, capture at shipment | Saga ordering, holds |
| Flash sales? | Yes: e.g., 10,000 units of one SKU, ~2M shoppers in the first 10 seconds | Admission control, hot-row strategy |
| Promotions? | Percentage and fixed discounts, single-use coupons, limited-budget promos | Promo budgets are inventory too |
| Guest checkout? | Yes, carts survive login | Cart identity and merging |
| Regions? | One primary region per market | Inventory is local to a market |

## 2. Requirements

**Functional**

- Browse and search the catalog; see price and coarse availability ("in stock", "only 3 left").
- Add, update and remove cart items; carts persist across devices and merge on login.
- Checkout: shipping address and method, tax, promotions, a final price quote, then place the order.
- Reserve inventory during checkout; commit on payment; release on cancel or timeout.
- Order lifecycle: placed, paid, fulfilling, shipped, delivered, canceled, returned, refunded.
- Flash sales: scheduled start, per-customer purchase limits, fair admission.

**Non-functional**

- **No overselling** for limited stock; **no double orders** from retries or double clicks.
- **Price integrity**: the customer pays the price and discounts they were shown at confirmation.
- **Availability** 99.99% for checkout; browsing degrades gracefully (stale cache is fine).
- **Latency**: product page p99 < 200 ms (mostly cache); place-order p99 < 1 s excluding the
  payment provider's own latency.
- **Isolation**: a flash sale must not take down the rest of the store.

**Out of scope:** recommendations, seller onboarding, warehouse management internals, the payment
platform itself (see [payment system](payment-system.md)).

## 3. Back-of-the-envelope estimates

**Orders.**

$$
\frac{10^7 \text{ orders/day}}{10^5 \text{ s/day}} = 100 \text{ orders/s average}
$$

Daily peak at 3× is **300 orders/s**. A holiday peak at 10× the daily average is **~1,000 orders/s**.
With ~3 line items per order, that is ~3,000 inventory reservations/s, spread over many SKUs: easy for
a sharded relational inventory store.

**Browsing.** 100M DAU × ~20 product and search views:

$$
2 \times 10^9 \text{ views/day} \div 10^5 = 20{,}000 \text{ RPS average},\ \sim 60{,}000 \text{ RPS at daily peak}
$$

At a 95% CDN and cache hit rate, origin services see ~3,000 RPS at peak. Browsing is a caching problem.

**Carts.** ~30M active carts × ~2 KB = **~60 GB**. Cart operations: if 20M users touch their cart ~5
times a day, that is 10^8 ops/day ≈ **1,000/s average, ~3,000/s peak**. Small for a key-value store.

**Inventory rows.** 50M SKUs × ~4 locations on average = 2 × 10^8 rows × ~100 B = **~20 GB**. Fits on
a modest sharded cluster, with room for reservation rows.

**The flash sale.** 2M shoppers clicking "buy" in the first 10 seconds:

$$
\frac{2 \times 10^6}{10 \text{ s}} = 200{,}000 \text{ RPS of purchase attempts on one SKU}
$$

A single relational row updated with a conditional decrement holds its lock for the length of the
transaction, a millisecond or two with commit, so it tops out at roughly **500–1,000 updates/s**. Selling
10,000 units through that row alone would take 10–20 seconds *if only the winners reached it*; with
200K RPS of attempts queuing for the lock, the database would stall and drag down every other SKU on
that shard. The design must (1) admit far fewer than 200K RPS to the buy path, (2) answer the losers
from memory, and (3) let only ~10,000 winners touch the database. Section 7.2 shows how.

## 4. API design

```http
POST /v1/carts/{cart_id}/items
{ "sku": "SKU-123-BLK-M", "qty": 2 }
-> 200 { "cart_id": "c_9a1", "items": [...], "display_subtotal": 5998, "currency": "USD" }

POST /v1/checkouts
{ "cart_id": "c_9a1", "shipping_address_id": "addr_7", "shipping_method": "standard",
  "coupon_codes": ["WELCOME10"] }
-> 201 { "checkout_id": "co_51f", "quote": { "quote_id": "q_88", "lines": [...], "discounts": [...],
         "tax": 480, "shipping": 0, "total": 5878, "expires_at": "2026-12-28T10:15:00Z" },
         "reservation_expires_at": "2026-12-28T10:15:00Z" }

POST /v1/orders
Idempotency-Key: co_51f-place
{ "checkout_id": "co_51f", "quote_id": "q_88", "payment_method_token": "tok_psp_abc" }
-> 201 { "order_id": "ord_3301", "status": "paid" }
-> 409 { "error": "quote_changed", "new_quote": {...} }     // price, stock or promo changed
```

| Endpoint | Purpose |
| --- | --- |
| `GET /v1/products/{id}` | Catalog page data (CDN-cached), coarse availability fetched separately |
| `GET /v1/search?q=` | Search over the catalog index |
| `POST /v1/checkouts` | Creates a checkout session, computes a quote, **reserves inventory** with a TTL |
| `POST /v1/orders` | Places the order: validates the quote, authorizes payment, commits inventory |
| `POST /v1/orders/{id}/cancel` | Cancels before shipment: release or restock inventory, void or refund payment |
| `POST /v1/flash/{campaign}/attempts` | Flash-sale purchase attempt, requires an admission token |

The checkout id doubles as the **idempotency key** for order creation: a double click or a client retry
with the same `checkout_id` returns the same order.

## 5. Data model

```mermaid
erDiagram
    CART ||--o{ CART_ITEM : "contains"
    CHECKOUT ||--o{ RESERVATION : "holds"
    CHECKOUT ||--o| ORDER : "becomes"
    ORDER ||--|{ ORDER_LINE : "contains"
    INVENTORY ||--o{ RESERVATION : "reserved from"
    ORDER ||--o{ ORDER_EVENT : "history"
    CART {
        string cart_id PK
        string user_id
        timestamp updated_at
    }
    CART_ITEM {
        string cart_id FK
        string sku
        int qty
    }
    CHECKOUT {
        string checkout_id PK
        string user_id
        string quote_id
        string status
        timestamp expires_at
    }
    INVENTORY {
        string sku PK
        string location_id PK
        int bucket PK
        int on_hand
        int reserved
        bigint version
    }
    RESERVATION {
        string reservation_id PK
        string checkout_id FK
        string sku
        string location_id
        int qty
        string status
        timestamp expires_at
    }
    ORDER {
        string order_id PK
        string user_id
        string checkout_id
        string status
        bigint total_minor
        string currency
        bigint version
    }
    ORDER_LINE {
        string order_id FK
        string sku
        int qty
        bigint unit_price_minor
        bigint discount_minor
    }
    ORDER_EVENT {
        bigint seq PK
        string order_id FK
        string event_type
        timestamp at
    }
```

**Stores and why.**

| Data | Access pattern | Store | Why |
| --- | --- | --- | --- |
| Catalog (titles, images, attributes) | Read-heavy, changes rarely | Document store + CDN + cache | Cacheable, schema varies by category |
| Search | Full-text, facets, ranking | Search index fed by change events ([search](../building-blocks/search.md)) | Inverted index; tolerates seconds of lag |
| Carts | Key lookup by cart id, frequent small writes | Key-value store (DynamoDB, Cassandra, or Redis with persistence) | Single-key access, high availability over strict consistency |
| Inventory and reservations | Conditional updates, multi-row transactions per SKU | Relational, sharded by SKU | Atomic "check and reserve"; constraints prevent negatives |
| Orders | Point reads, state transitions, history | Relational, sharded by order id or user id | ACID for state + outbox in one transaction |
| Hot flash-sale stock | Very high rate atomic decrements | Redis (in-memory) in front of the inventory DB | 10^5 ops/s per shard; atomic scripts |

`CHECK (on_hand >= 0 AND reserved >= 0 AND reserved <= on_hand)` on `INVENTORY` is the last line of
defense against overselling, regardless of application bugs.

**Carts are a special case.** Amazon's [Dynamo paper](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)
used the shopping cart as its motivating example: "add to cart" must never be rejected, so the store
favors availability and merges divergent cart versions, accepting that a deleted item can occasionally
reappear. That is the right trade for carts precisely because the cart is **not** the source of truth
for price or stock; checkout re-validates everything.

## 6. High-level design

```mermaid
flowchart LR
    U["Shopper"] --> CDN["CDN / edge<br/>static pages, waiting room"]
    CDN --> GW["API gateway<br/>auth, rate limits"]
    GW --> CAT["Catalog service"]
    CAT --> CC[("Catalog cache")]
    GW --> SRCH["Search service"]
    GW --> CART["Cart service"]
    CART --> CS[("Cart KV store")]
    GW --> CO["Checkout and order service<br/>saga orchestrator"]
    CO --> PR["Pricing and promotions"]
    CO --> INV["Inventory service"]
    INV --> IDB[("Inventory DB<br/>sharded by SKU")]
    INV --> HOT[("Redis hot stock<br/>flash sales")]
    CO --> PAY["Payment service"]
    CO --> ODB[("Orders DB + outbox")]
    ODB --> BUS["Event log"]
    BUS --> FUL["Fulfillment"]
    BUS --> SRCH
    BUS --> NOTIF["Notifications"]
```

**Read path (browse).** Product pages are rendered from cached catalog data at the CDN. The dynamic,
small parts (price, coarse availability, delivery estimate) come from separate endpoints with short
TTLs, so a price change does not require purging the whole page. Availability shown on the page is
**advisory**; the reservation at checkout is authoritative.

**Write path (checkout).**

1. **Start checkout.** The checkout service loads the cart, asks pricing for an authoritative quote
   (prices, promotions, tax, shipping), and asks inventory to **reserve** each line with a TTL. Lines
   that cannot be reserved are reported back immediately ("only 1 left").
2. **Place order.** With the same `checkout_id` as the idempotency key, the order service validates the
   quote, creates the order in `PENDING_PAYMENT`, and asks payment to **authorize**.
3. **Commit.** On authorization, inventory converts the reservations into committed decrements, the
   order moves to `PAID`, and an outbox event (`order.placed`) is written in the same transaction.
4. **Fulfill.** Fulfillment consumes the event, allocates warehouses and creates shipments; payment is
   **captured** at shipment.

```mermaid
sequenceDiagram
    autonumber
    participant U as Shopper
    participant O as Order service
    participant P as Pricing
    participant I as Inventory
    participant Y as Payment
    participant F as Fulfillment
    U->>O: POST checkouts (cart c_9a1)
    O->>P: quote(lines, address, coupons)
    P-->>O: quote q_88, total 58.78, expires 15 min
    O->>I: reserve(checkout co_51f, lines, ttl 15 min)
    I-->>O: reserved r1, r2
    O-->>U: checkout co_51f with quote
    U->>O: POST orders (key co_51f-place, quote q_88)
    O->>O: insert order PENDING_PAYMENT (unique checkout_id)
    O->>I: extend reservations by grace period
    O->>Y: authorize(58.78, idem key ord_3301-a1)
    alt authorized
        Y-->>O: authorized
        O->>I: commit reservations for ord_3301
        I-->>O: committed
        O->>O: order PAID plus outbox event, one txn
        O-->>U: 201 paid
        O-)F: order.placed via event log
    else declined
        Y-->>O: declined
        O-->>U: 402, retry as attempt a2 with another method (reservations kept until TTL)
    end
```

## 7. Deep dives

### 7.1 When to take stock: cart, checkout or payment?

| Option | How it works | Oversell risk | Stock locked up by non-buyers | Verdict |
| --- | --- | --- | --- | --- |
| Decrement at add-to-cart | Stock leaves when an item enters a cart | None | Severe: most carts are abandoned, and bots can hoard | Only for tiny, high-value inventories (and with short TTLs) |
| **Reserve at checkout with TTL** | Stock is held from "start checkout" until payment or expiry | None | Bounded by TTL × checkout rate | **Default** |
| Decrement at payment success | Stock leaves only after payment authorizes | Real: many buyers can pay for the last unit at once | None | Abundant stock and backorderable items only |

Decision: **reserve at checkout**, with a TTL of ~10–15 minutes normally and ~3–5 minutes during a
flash sale (where every held unit is a unit someone else could buy). For abundant, replenishable SKUs,
you can skip reservation and decrement at payment, accepting rare backorders, because reservations cost
writes.

**Reservation mechanics.** The inventory row keeps `on_hand` and `reserved`; available is
`on_hand - reserved`. All three operations are single conditional statements in one transaction with
the reservation row:

```sql
-- reserve
UPDATE inventory SET reserved = reserved + :q, version = version + 1
 WHERE sku = :sku AND location_id = :loc AND bucket = :b
   AND on_hand - reserved >= :q;                        -- 0 rows -> not enough stock
INSERT INTO reservation (reservation_id, checkout_id, sku, location_id, qty, status, expires_at)
VALUES (:rid, :co, :sku, :loc, :q, 'ACTIVE', now() + interval '15 minutes');

-- commit (on payment authorization)
UPDATE reservation SET status = 'COMMITTED'
 WHERE reservation_id = :rid AND status = 'ACTIVE';     -- 0 rows -> expired or released: see below
UPDATE inventory SET on_hand = on_hand - :q, reserved = reserved - :q
 WHERE sku = :sku AND location_id = :loc AND bucket = :b;

-- expire (sweeper) or release (cancel)
UPDATE reservation SET status = 'EXPIRED'
 WHERE reservation_id = :rid AND status = 'ACTIVE' AND expires_at < now();
UPDATE inventory SET reserved = reserved - :q WHERE ...;   -- only if the status update matched
```

**The race that matters: expiry vs payment.** A sweeper expires a reservation at the same moment the
payment authorization returns. Both the commit and the expiry are conditional on `status = 'ACTIVE'`,
so exactly one wins. Make the bad outcome rare and safe:

1. **Extend the reservation** by a grace period when order placement starts, and keep the payment
   timeout shorter than the grace period.
2. **Authorize, then commit, then capture.** If the commit loses the race, try to re-reserve; if stock
   is gone, **void the authorization**. The customer was never charged, only temporarily authorized.
   The same ordering appears in [ticket booking](ticket-booking.md).
3. Use the **database clock** (`now()`) in conditions, never application server clocks.

### 7.2 Never oversell, even on a hot SKU

At normal load, the conditional `UPDATE ... WHERE on_hand - reserved >= :q` is the whole answer:
the row lock serializes concurrent reservations for one SKU and location, and the `CHECK` constraint
backs it up. The problem is a single SKU receiving hundreds of thousands of attempts per second.

=== "1. Admission control first"
    The cheapest request is one that never reaches the buy path. A **virtual waiting room** at the edge
    admits shoppers at a rate the backend can serve and tells the rest their position (the full design
    is in [ticket booking](ticket-booking.md)). Admit roughly in proportion to remaining stock: there is
    no point admitting 2M people to buy 10,000 units at once. Shopify described a similar edge-level
    checkout throttle with a queue page, implemented in scriptable load balancers, in
    [Surviving flashes of high-write traffic](https://shopify.engineering/surviving-flashes-of-high-write-traffic-using-scriptable-load-balancers-part-i).

=== "2. Bucketed inventory rows"
    Split the SKU's stock into \(N\) rows (`bucket = 0..N-1`), each with a share of the units. A request
    picks a bucket (randomly or by `hash(user) mod N`); if that bucket is empty it tries others. With
    \(N = 20\) buckets at ~500–1,000 updates/s each, one SKU sustains ~10K–20K reservations/s. The
    catch is the **tail**: when most buckets are empty, requests probe several empty buckets before
    finding stock, so add a "bucket empty" bitmap in memory and periodically rebalance remaining units
    into fewer buckets. Bucketing is a sharded counter; the same idea as sub-accounts for
    [hot ledger accounts](digital-wallet.md).

=== "3. Redis pre-deduction + async DB"
    Keep the flash-sale stock as integers in Redis, one key per bucket, and decrement with an atomic
    Lua script. Redis serves ~10^5 such operations per second per shard entirely in memory, so losers
    get "sold out" in a millisecond. Only winners are written to the database, asynchronously through a
    queue at a rate the database can absorb. This is the pattern used for the biggest flash sales.

Decision for flash sales: **all three, layered**. Admission keeps the attempt rate at a few tens of
thousands per second; Redis decides winners in memory; the inventory DB (bucketed) stays the source of
truth and receives only ~10,000 winner writes. Normal SKUs use only the plain conditional update.

**The Redis script.** It must check and decrement atomically, enforce a per-customer limit, and be
idempotent for retries:

```lua
-- KEYS[1] = "{fs:42:b7}:stock"   KEYS[2] = "{fs:42:b7}:buyers"   (same hash slot via {...} tag)
-- ARGV[1] = user_id   ARGV[2] = qty   ARGV[3] = per_user_limit
local prev = tonumber(redis.call('HGET', KEYS[2], ARGV[1]) or '0')
local q = tonumber(ARGV[2])
if prev + q > tonumber(ARGV[3]) then return -2 end      -- over per-user limit
local stock = tonumber(redis.call('GET', KEYS[1]) or '0')
if stock < q then return -1 end                          -- sold out in this bucket
redis.call('DECRBY', KEYS[1], q)
redis.call('HINCRBY', KEYS[2], ARGV[1], q)
return stock - q                                          -- winner: remaining units
```

Redis runs a script atomically (no other command interleaves; see the
[Redis scripting docs](https://redis.io/docs/latest/develop/interact/programmability/eval-intro/)), so
the check and the decrement cannot race. In Redis Cluster, all keys used by one script must hash to the
same slot, hence the `{fs:42:b7}` hash tag that keeps each bucket's stock and buyer map together.
Route each user to a home bucket by `hash(user) mod N` so their purchase count lives in one place; if
the API falls back to another bucket when the home bucket is empty, the Redis limit check there is only
a fast filter, and the database (a per-user purchase counter or `UNIQUE (campaign_id, user_id)` when
the limit is one) remains the authoritative check.

```mermaid
sequenceDiagram
    autonumber
    participant S as Shopper
    participant E as Edge waiting room
    participant A as Flash-sale API
    participant R as Redis bucket
    participant Q as Order queue
    participant W as Order writer
    participant D as Inventory DB
    S->>E: buy, with queue token
    E->>A: admitted request
    A->>R: EVALSHA decrement script (user, qty 1, limit 1)
    alt winner
        R-->>A: remaining 4211
        A->>Q: enqueue order intent (attempt id, user, sku)
        A-->>S: 202 you got one, complete payment within 5 min
        Q->>W: deliver intent (at least once)
        W->>D: txn - unique (campaign, user), reserve from bucket, create order PENDING_PAYMENT
        alt DB rejects (duplicate user or bucket empty)
            W->>R: INCRBY stock back (compensation)
        end
    else sold out or over limit
        R-->>A: -1 or -2
        A-->>S: sold out (cacheable at edge for a few seconds)
    end
```

**Why this cannot oversell.** Redis is an **admission filter**, not the source of truth. The database
write still uses a conditional decrement and a `UNIQUE (campaign_id, user_id)` constraint, so even if
Redis over-admits (for example, a failover to a replica that missed recent decrements), the database
rejects the excess and the shopper sees "sorry, sold out". The failure you must manage is the opposite:
**undersell**, where Redis believes stock is gone but the database still has units (a lost compensation
increment, abandoned winners whose reservations expire). Fix it with a reconciliation loop during the
sale: `redis_stock = db_available - pending_intents_in_queue`, re-seeded every few seconds, and by
returning expired flash-sale reservations to Redis explicitly.

**Why not just Redis?** Redis replication is asynchronous; a failover can lose acknowledged writes. Using
it as the only record of sold units risks both oversell and lost orders. The layered design keeps
Redis's speed for the 99.5% of requests that lose and the database's guarantees for the 0.5% that win.

### 7.3 The order saga and idempotent order creation

An order touches four services, each with its own database. A distributed transaction across them is
not available (the payment provider will not join one) and would couple their availability. Instead,
the order service runs an **orchestrated saga**: each step is a local transaction with a compensating
action (see [distributed transactions](../distributed/distributed-transactions.md)).

| Step | Action | Compensation |
| --- | --- | --- |
| 1 | Create order `PENDING_PAYMENT`; reservations already held | Cancel order |
| 2 | Extend reservations; authorize payment | Void authorization |
| 3 | Commit reservations (stock leaves `on_hand`) | Restock (`on_hand += q`) |
| 4 | Mark `PAID`; publish `order.placed` via outbox | Publish `order.canceled` |
| 5 | Fulfillment allocates and ships; payment captured at shipment | Cancel shipment; refund if captured |

```mermaid
stateDiagram-v2
    [*] --> PendingPayment: order created, stock reserved
    PendingPayment --> Paid: authorized and stock committed
    PendingPayment --> Canceled: payment failed or user canceled
    PendingPayment --> Expired: reservation TTL passed
    Paid --> Fulfilling: warehouse allocated
    Paid --> Canceled: canceled before allocation, auth voided
    Fulfilling --> Shipped: label created, payment captured
    Fulfilling --> Canceled: out of stock at warehouse, restock and void
    Shipped --> Delivered: carrier confirms
    Delivered --> Returned: return received, refund issued
    Canceled --> [*]
    Expired --> [*]
    Returned --> [*]
    Delivered --> [*]
```

**Rules that make it robust:**

- **Idempotent creation.** `UNIQUE (checkout_id)` on `ORDER`. The first `POST /v1/orders` inserts;
  a retry hits the constraint, loads the existing order and returns it. The order id plus a payment
  attempt number (`ord_3301-a1`) is the idempotency key for the authorization, so a retried
  authorization is deduplicated by the payment provider, while a new attempt after a definitive decline
  (another card) gets a new key instead of replaying the stored decline (the full mechanics are in
  [payment system](payment-system.md)).
- **Transitions are conditional writes** (`UPDATE order SET status = 'PAID' WHERE order_id = ? AND
  status = 'PENDING_PAYMENT'`), so a late "payment succeeded" event cannot resurrect a canceled order.
  If it arrives anyway, the handler voids or refunds the payment.
- **Saga state is durable.** The orchestrator persists the current step with the order. A crashed
  orchestrator instance resumes from the last recorded step; every step is safe to repeat.
- **Unknown outcomes** (payment timeout) leave the order in `PENDING_PAYMENT` with a resolver that
  queries the provider. The reservation's grace period buys time; if it expires first, the commit
  step re-reserves or voids.
- **Events after commit only.** `order.placed` is written to the outbox in the same transaction as
  the `PAID` transition, so fulfillment never ships an order that was not paid, and an order that was
  paid is never missed.

**Split shipments and partial failures.** If one line cannot be fulfilled at the warehouse (the
physical count was wrong), the saga cancels that line, restocks or writes off, and refunds that
line's amount: compensation at line granularity, not just order granularity.

### 7.4 Price and promotion consistency

Prices and promotions change while a shopper is checking out. The rule: **the customer pays what they
confirmed, or is explicitly told it changed**.

- **Cart prices are display-only.** The cart stores SKUs and quantities, never authoritative prices.
- **Checkout creates a quote**: an immutable record (or a signed token) with line prices, the price
  versions used, discounts, tax, shipping and an expiry. Place-order references the `quote_id`.
- **Place-order validates the quote**: not expired, and the inputs it depends on unchanged (price
  version, promo still active, address unchanged). If valid, the order uses the quoted numbers even if a
  price changed one second ago (a business decision most retailers make for short quote windows). If
  invalid, return `409 quote_changed` with a new quote, and the client shows the difference.
- **Limited promotions are inventory.** A single-use coupon is a conditional update
  (`UPDATE coupon SET redeemed_order = :o WHERE code = :c AND redeemed_order IS NULL`); a promotion with
  a budget ("first 5,000 orders get 20% off") is a counter decremented exactly like stock, including
  bucketing for hot promos. Both are saga steps with compensations (un-redeem on cancel).
- **Rounding** of percentage discounts across lines follows a written rule (largest-remainder
  allocation, remainder to the last line), so per-line refunds add up to the order total.

### 7.5 Catalog, search and cache coherence

| Data | Freshness need | Strategy |
| --- | --- | --- |
| Product content (title, images, specs) | Minutes | CDN + cache, purge on publish ([CDN](../building-blocks/cdn.md)) |
| Price | Seconds for display; exact at checkout | Short-TTL cache; checkout reads pricing service |
| Availability | Coarse for display; exact at checkout | Cached buckets: "in stock", "low", "out"; updated from inventory events |
| Search index | Seconds to minutes | Change data capture → index; stock status as a filterable field |

Two lessons. First, **never decide with a cache**: the page may say "in stock" while the last unit is
being reserved; checkout re-checks, and the UI handles "sorry, just sold out" gracefully. Second,
**publish coarse states, not counts**: showing "only 3 left" from a cache that is 30 seconds stale
creates complaints; showing "low stock" does not. During a flash sale, cache the "sold out" state at
the edge for a few seconds so that millions of refreshes never reach the origin (see
[caching](../building-blocks/caching.md)).

### 7.6 Flash-sale isolation

The most important flash-sale design decision is not in inventory. It is keeping the flash sale from
taking the rest of the store down with it:

- **Separate capacity.** Route flash-sale endpoints to their own pool of API servers, their own Redis
  cluster, and their own queue, so their saturation cannot exhaust shared connection pools (a
  [bulkhead](../patterns/resilience.md)).
- **Pre-warm everything**: scale out before the start time, preload the product page into the CDN,
  load stock into Redis, warm database caches. Autoscaling reacts in minutes; the spike lasts seconds.
- **Static first.** The pre-sale page is static and cacheable; the countdown runs on the client; the
  "buy" button is enabled by a signed admission token, not by a server call per second per shopper.
- **Bot defense** at the waiting room (proof-of-work or CAPTCHA at entry, per-account and per-card
  limits), because underpriced limited items attract scalpers exactly like concert tickets.
- **Load test the real flow**, including the payment provider's sandbox limits. Shopify's
  [performance testing write-up](https://shopify.engineering/scale-performance-testing) describes
  dedicated flash-sale scenarios in its peak-season load tests.

## 8. Scaling and evolution

| Stage | Load | Architecture | What breaks first |
| --- | --- | --- | --- |
| v1 | ~10 orders/s | Monolith with one relational DB: catalog, carts, inventory, orders in one transaction | Read load on the primary; one slow query takes checkout down |
| v2 | ~100–1,000 orders/s | Services split (catalog, cart, checkout/order, inventory, pricing); CDN and caches for browsing; KV cart store; reservations with TTL; saga with outbox; search via CDC | Hot SKUs during promotions; cross-service consistency bugs; payment timeouts |
| v3 | Flash sales at 10^5+ attempts/s, multiple markets | Waiting room at the edge; Redis pre-deduction with bucketed DB inventory; isolated flash-sale cell; per-market regional deployments; inventory sharded by SKU with location-aware allocation | Undersell reconciliation, bot pressure, operational rehearsal |

The v1 → v2 split changes inventory from "a column updated in the order transaction" to "a reservation
held by another service". Migrate by introducing the reservation table inside the monolith first, then
extracting the inventory service behind the same API.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
| --- | --- | --- | --- |
| Double click on "Place order" | Two orders, two charges | Duplicate-key hits on `checkout_id` | Unique constraint + idempotent response; order id + attempt number as payment idempotency key |
| Reservation expires during payment | Paid order without stock | Commit-after-expiry counter | Grace extension; authorize-commit-capture; re-reserve or void |
| Payment provider timeout | Order stuck in `PENDING_PAYMENT` | Age of pending orders | Resolver queries provider; retry the same attempt key, never a new one, until the outcome is known |
| Hot SKU row contention | Timeouts on that SKU, shard-wide slowdown | Lock wait time by SKU | Buckets; Redis pre-deduction; admission control |
| Redis failover loses decrements | Over-admission | DB rejections after Redis "win" | DB conditional decrement and unique constraint; apologetic UX |
| Lost compensation increments | Undersell (stock stranded) | DB available vs Redis stock drift | Periodic re-seed from DB minus queued intents |
| Sweeper stops | Stock stuck in reservations | Count of expired-but-active reservations | Reserve path expires overdue reservations for that SKU before answering "sold out"; alert on sweeper lag |
| Event log outage | Fulfillment delayed | Outbox backlog | Outbox keeps events; fulfillment catches up; no order lost |
| Price changed mid-checkout | Customer charged different price | Quote mismatch rate | Quote validation; 409 with new quote |
| Physical stock mismatch at warehouse | Order cannot ship | Fulfillment exceptions | Line-level cancel and refund; cycle counts adjust `on_hand` |
| Flash sale saturates shared tiers | Whole store slow | Error rate outside flash endpoints | Bulkheads, separate pools, edge-cached sold-out state |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | When to switch |
| --- | --- | --- | --- |
| Stock timing | Reserve at checkout with TTL | Decrement at payment | Abundant, backorderable stock where reservation writes are wasted |
| Hot SKU | Admission + Redis + bucketed DB | Single row with a queue in front (serialize all buyers) | Small sales where 1,000/s is enough |
| Cross-service consistency | Orchestrated saga + outbox | Choreography by events | Few steps and teams that prefer decoupling over central visibility |
| Cart store | Highly available KV with merges | Relational cart table | Small scale, or when carts need complex queries |
| Price at order | Honor the quote within its TTL | Always reprice at placement | Highly volatile prices (e.g., marketplaces with dynamic pricing) |
| Charge timing | Authorize at order, capture at shipment | Capture at order | Digital goods and immediate fulfillment |
| Displayed stock | Coarse, cached | Exact live counts | Never at scale; exact counts are uncacheable and confusing |

!!! tip "Principal's lens"
    - **Overselling is a business decision before it is a technical one.** For a commodity item, a rare
      backorder with an apology coupon is cheaper than reservation infrastructure. For a limited
      sneaker drop, one oversold unit is a PR incident. Set the policy per product class.
    - **Design for undersell too.** Teams obsess over never overselling and then strand 3% of a flash
      sale's stock in expired reservations and lost compensations. Reconciliation during the sale is
      part of the design, with an owner watching it.
    - **Flash sales are an operational event.** Pre-scaling, game days, a clear abort switch, a war
      room and a communication plan matter more than the cleverness of the Lua script.
    - **The order is a contract across teams.** Write the state machine down, own it in one service,
      and make every other service react to its events. Most checkout outages are two services
      disagreeing about an order's state.
    - **Measure conversion, not just latency.** A 20-second queue that ends in a successful purchase
      beats a fast "error, please retry". Choose degradation modes with the business.

## 11. Interview follow-ups

??? question "Why not reserve stock when the item is added to the cart?"
    Most carts are abandoned and carts can live for weeks, so stock would be locked by people who never
    buy, and bots could hoard limited items. Reserving at checkout bounds held stock by (checkout rate ×
    TTL), which is small. Carts show advisory availability; checkout is where stock is taken.

??? question "Two shoppers try to buy the last unit at the same instant. Walk me through it."
    Both send a reservation. Each runs `UPDATE inventory SET reserved = reserved + 1 WHERE ... AND
    on_hand - reserved >= 1`. The row lock serializes them: the first commits and matches one row; the
    second re-evaluates the condition after the lock is released, matches zero rows, and gets "sold
    out". The `CHECK` constraint backs this up even if a code path forgets the condition.

??? question "Redis said the user won, but the database write failed. What does the user see?"
    The winner message is "you got one, complete payment". If the asynchronous DB write rejects it
    (duplicate purchase or the bucket is truly empty), the writer increments Redis back and the user
    is notified that the item sold out, before any payment is taken. Because payment happens after the DB
    order exists, nobody is charged for a unit they did not get.

??? question "How do you sell 10,000 units to 2 million people fairly?"
    A waiting room assigns random positions to everyone who arrived before the start and admits them in
    order at a controlled rate, with signed tokens bound to account and device. Per-customer limits
    are enforced in the Redis script and by a unique constraint in the DB. Edge-cached "sold out"
    ends the queue quickly once stock (including outstanding reservations) is gone.

??? question "The price changed while the user was on the payment page. What happens?"
    The order references an immutable quote with an expiry. If the quote is still valid, the order
    uses the quoted price. If it expired or a dependent input (promo, address) changed, place-order
    returns `409 quote_changed` with a new quote, and the UI shows the difference for explicit
    confirmation. Nobody is silently charged a different amount.

??? question "Payment succeeded but inventory commit failed. How do you recover?"
    Authorization holds funds without capturing them. The saga tries to re-reserve stock (maybe from
    another location); if it cannot, it voids the authorization and cancels the order, so the customer
    sees a temporary hold disappear rather than a refund. If capture had already happened (not in this
    design until shipment), compensation would be a refund.

??? question "How do you keep search results from showing out-of-stock items?"
    Inventory events update a coarse stock status in the search index through change data capture,
    usually within seconds. Search can filter or demote out-of-stock items; product pages fetch
    availability separately with a short TTL. Neither is trusted for the purchase decision: checkout
    always re-checks with the inventory service.

## References

- Shopify Engineering — [Surviving flashes of high-write traffic using scriptable load balancers (Part I)](https://shopify.engineering/surviving-flashes-of-high-write-traffic-using-scriptable-load-balancers-part-i)
- Shopify Engineering — [Performance testing at scale](https://shopify.engineering/scale-performance-testing)
- DeCandia et al. — [Dynamo: Amazon's highly available key-value store](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf) (the shopping cart use case)
- Redis docs — [Scripting with Lua](https://redis.io/docs/latest/develop/interact/programmability/eval-intro/)
- Alibaba Cloud — [Double Eleven technology series: flash sales optimization on PostgreSQL](https://www.alibabacloud.com/blog/double-eleven-technology-series-flash-sales-optimization-on-postgresql_594096)
- Chris Richardson — [Saga pattern](https://microservices.io/patterns/data/saga.html) and [Transactional outbox](https://microservices.io/patterns/data/transactional-outbox.html)
- Stripe Engineering — [Designing robust and predictable APIs with idempotency](https://stripe.com/blog/idempotency)

**Related pages on this site:** [Ticket booking](ticket-booking.md) · [Payment system](payment-system.md) ·
[Digital wallet](digital-wallet.md) · [Distributed transactions](../distributed/distributed-transactions.md) ·
[Event-driven, CQRS and event sourcing](../patterns/event-driven.md) · [Caching](../building-blocks/caching.md) ·
[Rate limiting](../building-blocks/rate-limiting.md) · [Resilience patterns](../patterns/resilience.md) ·
[Shopify architecture](../real-world/shopify.md) · [Rate limiter lab](../labs/rate-limiter.md)
