# Design a Ticket Booking System (Ticketmaster) with Flash Sales

!!! abstract "The problem in one minute"
    Sell a fixed set of seats for an event so that **no seat is ever sold twice**, while surviving on-sale
    moments where millions of people arrive in the same minute for tens of thousands of seats. The inventory
    problem itself is small — a stadium has ~50K seats — but contention on it is extreme, and the demand spike
    is two to three orders of magnitude above normal traffic. The design combines a **strongly consistent
    inventory store** with atomic conditional writes, **time-limited holds** that let a buyer pay without losing
    the seat, **idempotent payment and confirmation**, and — the part that actually saves the system — a
    **virtual waiting room** that converts an uncontrollable stampede into a metered queue, with bot defense
    deciding who gets into it fairly.

## 1. Clarify the problem

| Question | Why it matters | Assumed answer |
|---|---|---|
| Reserved seating or general admission? | Inventory model (individual rows vs counters) | Both; reserved seating is the hard case |
| Can users pick seats, or "best available"? | Contention pattern and allocation logic | Both: seat map selection and best-available |
| Peak scenario? | Waiting room sizing | 2M users arriving within 10 minutes for a 50K-seat show |
| How long may a user hold seats while paying? | Hold TTL | 8 minutes |
| Ticket limits per buyer? | Bot/scalper defense | Max 4–8 per account per event |
| Payment provider? | Payment flow and failure handling | External processor with authorization + capture |
| Resale, transfers? | Out of scope mostly | Out of scope; mention |
| Normal (non-flash) load? | Baseline sizing | ~500K tickets/day across all events |

## 2. Requirements

**Functional**

- Browse events and view seat maps with availability.
- Select seats (or request N best available) and place a **hold** for a limited time.
- Pay and receive tickets; release holds on expiry or abandonment.
- Join a waiting room for high-demand on-sales and be admitted fairly.
- Enforce purchase limits and presale access (codes, verified fans).

**Non-functional**

- **Correctness**: never sell the same seat twice; never charge without issuing a ticket (or refund if it happens).
- **Fairness**: admission order is defensible (first-come or randomized among early arrivals), and bots do not win.
- **Availability under spike**: the site stays up and responsive for people in the queue even if purchase
  throughput is capped.
- **Latency**: seat hold attempt < 500 ms; queue status updates every few seconds.
- **Durability**: orders and tickets are financial records.

**Out of scope**: event creation tools, venue mapping, resale marketplace, refund policies, entry scanning.

## 3. Back-of-the-envelope estimates

**Normal day**

- 500K tickets/day → ~5 tickets/s average. Browsing at ~100× that: ~500 RPS. Trivial.

**Flash on-sale (the design point)**

- 2M users arrive in ~10 minutes, many before the sale opens. Without control, each refreshes and polls the
  seat map every 1–2 s: \( 2 \times 10^{6} \times 0.5\text{–}1 \approx 1\text{–}2 \text{M RPS} \) on dynamic
  endpoints, plus bots multiplying that. Ticketmaster reported 3.5 billion total system requests during the
  2022 Taylor Swift presale — four times its previous peak — in its
  [public explanation](https://business.ticketmaster.com/press-release/taylor-swift-the-eras-tour-onsale-explained/).
- Inventory: 50K seats. If the sale takes ~20 minutes, that is ~40 seats/s sold; with an average of 2.5 seats
  per order, ~17 orders/s. Each order involves a hold, a payment and a confirm: tens of inventory writes per
  second. **Any single primary database handles that easily.**
- The problem is purely **contention and fan-in**: 2M people trying to write to 50K rows in the same minutes,
  with the most desirable rows (front sections) receiving the majority of attempts.

**Shaping with a waiting room**

- Suppose the purchase flow takes ~5 minutes per shopper. To sell 20K orders in ~20 minutes, about
  \( 20{,}000 \times 5 / 20 = 5{,}000 \) shoppers must be active concurrently — admit ~1,000 users/min from the
  queue, adjusted dynamically by observed conversion and inventory left.
- Waiting room traffic: 2M queued users polling status every 15 s ≈ 130K RPS of cheap, static-ish requests
  that can be served from the edge.
- The remaining ~1.98M users (only ~20K are admitted over the whole sale) must be told, as early as possible, that inventory is gone — a feature, not an
  afterthought.

!!! info "The core insight"
    The database can sell 40 seats/s all day. What it cannot do is arbitrate 1M concurrent attempts on the same
    rows. Rather than make the inventory store absorb the spike, **put a queue in front of the people**, not just
    in front of the requests.

## 4. API design

```http
POST /v1/queue/events/e_1989/join          (at the edge; returns a signed queue token)
-> { "queue_token": "qt_...", "position": 184233, "estimated_wait_s": 1100 }

GET  /v1/queue/status?token=qt_...         (polled every 10-20 s, cacheable per token for a few s)
-> { "state": "WAITING" | "ADMITTED" | "SOLD_OUT", "position": 1203, "access_token": "at_..." }

GET  /v1/events/e_1989/availability?section=104      (requires access_token during on-sale)
-> { "seats": [ {"seat_id": "104-K-12", "status": "AVAILABLE", "price": 15900}, ... ], "as_of": "..." }

POST /v1/holds
Idempotency-Key: 2b7f...
{ "event_id": "e_1989", "seat_ids": ["104-K-12", "104-K-13"] }          // or { "section": "104", "quantity": 2 }
-> 201 { "hold_id": "h_55", "seats": [...], "expires_at": "2026-12-26T18:08:00Z" }
-> 409 { "reason": "seats_unavailable", "unavailable": ["104-K-13"] }

POST /v1/orders
Idempotency-Key: 8c1a...
{ "hold_id": "h_55", "payment_method": "pm_7" }
-> 202 { "order_id": "o_901", "state": "PAYMENT_PENDING" }

GET  /v1/orders/o_901      -> { "state": "CONFIRMED", "tickets": [...] } | { "state": "FAILED", "reason": "..." }
DELETE /v1/holds/h_55      (user abandons; releases immediately)
```

The `access_token` issued on admission is required by every purchase endpoint during an on-sale, is bound to
the session and account, and expires — so skipping the queue by calling the API directly does not work.

## 5. Data model

```mermaid
erDiagram
    EVENT ||--o{ SEAT : "has"
    EVENT ||--o{ GA_INVENTORY : "has"
    HOLD ||--o{ SEAT : "reserves"
    HOLD ||--o| ORDER : "becomes"
    ORDER ||--o{ TICKET : "issues"
    EVENT {
        bigint event_id
        string venue_id
        timestamp onsale_at
        int per_account_limit
    }
    SEAT {
        bigint event_id
        string seat_id
        string section
        string status
        string hold_id
        timestamp hold_expires_at
        bigint version
        int price
    }
    GA_INVENTORY {
        bigint event_id
        string tier
        int total
        int available
    }
    HOLD {
        string hold_id
        bigint user_id
        bigint event_id
        timestamp expires_at
        string state
    }
    ORDER {
        string order_id
        string hold_id
        bigint user_id
        string state
        string idempotency_key
        string payment_ref
    }
    TICKET {
        string ticket_id
        bigint event_id
        string seat_id
        string order_id
        string status
    }
```

- **SEAT** rows are the inventory for reserved seating: one row per (event, seat) with status
  `AVAILABLE | HELD | SOLD`, the owning hold and expiry, and a version for optimistic concurrency.
- **GA_INVENTORY** is a counter per price tier for general admission.
- **Price** shown anywhere, including the seat map, is the total with mandatory fees. In the US the FTC's rule on
  unfair or deceptive fees ([16 CFR Part 464](https://www.ecfr.gov/current/title-16/chapter-I/subchapter-D/part-464),
  in force since May 2025) covers live-event tickets, so store the fee breakdown but return the total first.
- **TICKET** has a **unique constraint on (event_id, seat_id) among active tickets** — a partial unique index
  `WHERE status = 'ACTIVE'`, so a refunded seat (old ticket voided) can be resold — the last line of defense
  against double selling even if application logic is wrong.
- **Store choice**: a relational database (or a strongly consistent distributed SQL store) partitioned by
  `event_id`, so all of an event's inventory and its transactions live on one shard. An event's 50K rows are
  tiny; co-location makes every hold a single-shard transaction. See
  [relational databases](../building-blocks/databases-relational.md).

Seat lifecycle:

```mermaid
stateDiagram-v2
    [*] --> Available
    Available --> Held: hold placed, conditional write
    Held --> Available: hold expired or released
    Held --> Sold: payment authorized, hold still valid
    Held --> Held: hold extended while payment in flight
    Sold --> Available: order refunded or cancelled
    Sold --> [*]
```

## 6. High-level design

```mermaid
flowchart LR
    U["Users and bots"]
    EDGE["CDN / edge<br/>WAF, bot scoring, static pages"]
    WR["Virtual waiting room<br/>queue tokens, admission rate"]
    API["Booking API<br/>requires access token"]
    CAT["Catalog + seat map<br/>cached, slightly stale"]
    INV["Inventory service<br/>holds, conditional writes"]
    DB[("Inventory DB<br/>partitioned by event")]
    ORD["Order service<br/>state machine"]
    PAY["Payment service<br/>idempotent"]
    PSP["Payment processor"]
    EXP["Hold expiry sweeper"]
    BUS["Event bus"]
    TIX["Ticket issuance<br/>+ notifications"]

    U --> EDGE
    EDGE --> WR
    WR -->|"admitted"| API
    EDGE --> CAT
    API --> CAT
    API --> INV
    INV --> DB
    API --> ORD
    ORD --> PAY
    PAY --> PSP
    ORD --> INV
    EXP --> DB
    ORD --> BUS
    BUS --> TIX
    INV -->|"availability changes"| CAT
```

**Browse path.** Event pages and seat maps are served from caches/CDN; availability shown on the map is
**slightly stale** (seconds). That is acceptable because the hold is the real check.

**Hold path.** An admitted user selects seats; the inventory service attempts an atomic conditional update of
those seat rows from `AVAILABLE` to `HELD` with an expiry. Success returns a hold; failure returns which seats
were taken so the UI can update.

**Purchase path.** The order service creates an order for the hold (idempotently), authorizes payment, and on
success atomically flips the held seats to `SOLD` and issues tickets — but only if the hold is still valid.
Expired holds are released by a sweeper and lazily by any write that finds `hold_expires_at < now()`.

```mermaid
sequenceDiagram
    participant U as Buyer
    participant A as Booking API
    participant I as Inventory service
    participant D as Inventory DB
    participant O as Order service
    participant P as Payment service
    U->>A: POST holds seats K12 K13, idempotency key
    A->>I: hold request
    I->>D: UPDATE seats SET HELD WHERE status AVAILABLE or hold expired
    D-->>I: 2 rows updated
    I-->>U: hold h55 expires in 8 min
    U->>A: POST orders hold h55, idempotency key
    A->>O: create order o901 PAYMENT_PENDING
    O->>I: extend hold h55 while paying
    O->>P: authorize amount, key o901
    P-->>O: authorized
    O->>D: txn - seats HELD by h55 and not expired to SOLD, insert tickets
    alt hold still valid
        D-->>O: committed
        O->>P: capture, key o901
        O-->>U: CONFIRMED with tickets
    else hold lost
        D-->>O: 0 rows
        O->>P: void authorization
        O-->>U: FAILED, seats no longer held
    end
```

## 7. Deep dives

### 7.1 Preventing double booking

Three mechanisms, all of which work for this load; the differences are contention behavior and ergonomics.

=== "Conditional write (recommended)"

    A single statement that succeeds only if every seat is still available (or its hold expired):

    ```sql
    UPDATE seat
       SET status = 'HELD', hold_id = :hold, hold_expires_at = now() + interval '8 minutes',
           version = version + 1
     WHERE event_id = :event
       AND seat_id = ANY(:seat_ids)
       AND (status = 'AVAILABLE' OR (status = 'HELD' AND hold_expires_at < now()));
    -- rows updated == number requested  -> commit
    -- otherwise                          -> rollback, report the missing seats
    ```

    Runs inside a transaction so a multi-seat hold is all-or-nothing. The database's row locks are held only
    until the immediate commit — milliseconds. Sort `seat_ids` (or lock with `SELECT ... ORDER BY seat_id
    FOR UPDATE` first) so two overlapping multi-seat holds always lock rows in the same order and cannot
    deadlock. The same pattern maps to DynamoDB
    [condition expressions](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Expressions.ConditionExpressions.html)
    for single items (with `TransactWriteItems` for multi-seat holds).

=== "Pessimistic row locks"

    ```sql
    BEGIN;
    SELECT seat_id FROM seat
     WHERE event_id = :event AND section = '104' AND status = 'AVAILABLE'
     ORDER BY row_rank, seat_rank
     LIMIT 2
     FOR UPDATE SKIP LOCKED;
    UPDATE seat SET status = 'HELD', ... WHERE seat_id IN (...);
    COMMIT;
    ```

    Best for **best-available** allocation: `SKIP LOCKED` (see the
    [PostgreSQL SELECT docs](https://www.postgresql.org/docs/current/sql-select.html)) lets concurrent
    transactions grab different seats instead of queueing on the same ones. Never hold such a lock across a
    user's think time or a payment call.

=== "Optimistic concurrency"

    Read seats with their `version`, then `UPDATE ... WHERE version = :read_version`. Conflicts cause a retry.
    Works well at low contention; under on-sale contention, retry storms waste work, which is why the
    conditional write (which needs no prior read) is usually better.

**Defense in depth**: the partial unique index on `ticket(event_id, seat_id) WHERE status = 'ACTIVE'`
guarantees that even a buggy path cannot issue two live tickets for one seat. See [consistency models](../distributed/consistency-models.md).

**Hot rows and best-available.** When thousands of admitted users all want "2 best available in the floor
section", row-level contention concentrates on the same few rows. Two mitigations:

1. **Single-writer allocator per section**: route all best-available requests for a section to one in-memory
   actor (partitioned by `event_id, section`), which processes them serially — no lock contention, thousands of
   allocations per second — and persists results with conditional writes as a safety net.
2. **Randomize among equivalent seats**: do not offer everyone the literal best row; pick among seats of similar
   quality to spread contention.

**General admission** uses a counter: `UPDATE ga_inventory SET available = available - :n WHERE ... AND
available >= :n`. A single hot counter caps out at a few thousand updates/s; for larger GA sales, pre-split the
inventory into N sub-pools (sharded counters) or pre-generate ticket tokens in a queue and let buyers pop them.

### 7.2 Holds with TTL

A hold gives a buyer exclusive rights to seats for a bounded time so they can enter payment details.

- **Where the TTL lives**: in the inventory row (`hold_expires_at`), the source of truth. A cache like Redis
  with key TTLs is tempting, but if the cache and DB disagree you either oversell or strand seats. Use Redis
  only as an accelerator.
- **Expiry is lazy and active**: any hold attempt treats `HELD AND hold_expires_at < now()` as available
  (lazy), and a sweeper periodically resets expired holds to `AVAILABLE` and publishes availability changes
  (active), so seat maps update.
- **Clock source**: use the database clock (`now()`) in conditions, not application server clocks, so all
  writers agree on expiry. See [time & clocks](../distributed/time-clocks.md).
- **TTL length** is a product trade-off: too short and buyers lose seats while typing card numbers (and support
  tickets spike); too long and abandoned holds lock inventory during the hottest minutes. 5–10 minutes is
  typical, with a visible countdown.
- **Hold limits**: one active hold per account per event, capped seat count — otherwise bots hold inventory
  they never buy (a denial-of-inventory attack).

### 7.3 Payment, idempotency and hold expiry

Payment is the step most likely to be slow, to time out ambiguously, or to be retried. Rules:

1. **Idempotency keys everywhere**: the client sends an `Idempotency-Key` for order creation; the order service
   uses the `order_id` as the idempotency key with the payment processor. A retried request returns the
   original result rather than charging twice ([Stripe on idempotency](https://stripe.com/blog/idempotency)).
2. **Authorize, then confirm inventory, then capture**: authorization reserves funds without moving money. The
   inventory transaction `HELD(h55) → SOLD` runs only after authorization. Capture follows a successful
   transaction; a failed transaction voids the authorization. The worst case — captured money but no seats — is
   eliminated, leaving only "authorized but voided", which the processor releases.
3. **Extend the hold when payment starts**: the order service extends `hold_expires_at` by a short grace
   (e.g. +2 minutes) when it begins authorization, so a hold does not expire in the middle of a valid payment.
   Payment calls have timeouts shorter than the grace period.
4. **Ambiguous timeouts** (did the authorization happen?) are resolved by querying the processor with the
   idempotency key, never by blindly retrying with a new key.
5. **Reconciliation job**: periodically compare orders, payments and tickets; refund any captured payment
   without tickets, and alert. This is a distributed transaction implemented as a
   [saga](../distributed/distributed-transactions.md) with compensations.

The full payment design is in [payment system](payment-system.md).

### 7.4 The virtual waiting room

The waiting room is a separate, extremely scalable, mostly static system that sits at the edge:

1. **Before the on-sale**, users who arrive land in a pre-queue. At the start time, everyone in the pre-queue is
   assigned a **random position** (arriving 20 minutes early should not beat arriving 2 minutes early — that
   rewards bots that never sleep). Later arrivals join at the back in arrival order.
2. Each user gets a **signed queue token** (HMAC over user/session, event, position, issue time) so the queue
   state can be verified statelessly at the edge.
3. Clients poll status every 10–20 s. Status responses are cheap: a comparison of the user's position with the
   current "admitted up to" watermark, which can be published to the edge as a single number per event.
4. An **admission controller** advances the watermark based on feedback: active shoppers, hold/checkout
   conversion, inventory service latency and remaining inventory. It is a control loop, not a fixed rate.
5. Admitted users receive a short-lived **access token** required by the booking API.
6. When inventory reaches zero (counting active holds that might expire), the controller tells the remaining
   queue it is **sold out** — or offers a waitlist — rather than letting people wait an hour for nothing.

Off-the-shelf options exist (for example [Cloudflare Waiting Room](https://developers.cloudflare.com/waiting-room/)),
and the pattern generalizes to any flash sale. It is [rate limiting](../building-blocks/rate-limiting.md) applied
to people instead of requests, with fairness and transparency added — try the algorithms in the
[rate limiter lab](../labs/rate-limiter.md).

```mermaid
sequenceDiagram
    participant U as User
    participant E as Edge waiting room
    participant C as Admission controller
    participant B as Booking API
    U->>E: arrive before on-sale
    E-->>U: pre-queue page, signed token
    Note over E: at on-sale time, shuffle pre-queue positions
    loop every 15 s
        U->>E: status with token
        E->>E: compare position to admitted watermark
        E-->>U: position 1203, est 4 min
    end
    C->>E: watermark advanced to 1500
    U->>E: status with token
    E-->>U: admitted, access token valid 15 min
    U->>B: browse and hold with access token
```

### 7.5 Bot defense

Bots exist because underpriced tickets resell at a profit. Layers:

- **Identity before demand**: presale registration ("verified fan") lets you vet accounts days in advance and
  issue invitation codes, turning an anonymous stampede into a known population.
- **Edge bot scoring**: TLS and HTTP fingerprints, behavioral signals, IP reputation, headless browser
  detection; challenges (CAPTCHA or proof-of-work) at queue entry, not mid-checkout.
- **Token binding**: queue and access tokens bound to account + device, single use, short lived.
- **Limits**: per-account, per-payment-card and per-address ticket limits; one active hold per account.
- **Post-hoc enforcement**: cancel orders that violate limits; delayed ticket delivery (mobile tickets that
  appear close to the event and are tied to the app) reduces resale value of bot purchases.

Keep an audit trail of every limit decision. In the US, the FTC sued Ticketmaster under the BOTS Act, alleging
that it let brokers get around its purchase limits, and in 2026 the court
[refused to dismiss the case](https://www.ticketnews.com/2026/09/ticketmaster-ftc-bots-act-lawsuit-dismissal-denied/)
(a ruling that the claim can proceed, not a finding of violation). A limit that is displayed but not enforced
across linked accounts is therefore a legal risk as well as a product one.

There is no single fix; the goal is to raise bot cost above resale margin. See
[security architecture](../operations/security.md).

### 7.6 Consistency vs availability, explained

| Part of the system | Choice | Why |
|---|---|---|
| Seat inventory (holds, sales) | **Consistency** (CP): refuse the write rather than risk overselling | Overselling a reserved seat is an unrecoverable customer and legal problem; a rejected hold costs one retry |
| Seat map / availability display | **Availability** (AP): stale by seconds | The hold re-checks; showing a just-taken seat costs one "sorry, try another seat" |
| Waiting room | Availability, stateless at the edge | Must stay up under any load; correctness comes from signed tokens |
| Order and payment | Consistency with idempotency, eventual completion via saga | Money must be exactly-once in effect |
| Notifications, emails | Eventual | Can lag minutes |

This is a textbook example of applying [CAP & PACELC](../distributed/cap-pacelc.md) per data item rather than per
system. During a network partition between the booking service and the inventory DB's primary, holds fail
(unavailable) instead of being accepted on a replica that might accept the same seat for someone else.

### 7.7 Variant: hotels and airlines

- **Inventory as counts, not seats**: a hotel sells "room type X on night N" (a counter per room type per
  night); airlines sell fare buckets per flight. A booking for nights 1–3 must decrement **three** counters
  atomically — a multi-row transaction (fine when partitioned by hotel).
- **Overbooking is a policy, not a bug**: because a predictable fraction of bookings no-show or cancel,
  airlines and hotels deliberately sell more than physical capacity, using forecasts of no-show probability
  per flight or date. The inventory check becomes `sold < capacity × (1 + overbook_ratio)`. When the bet loses,
  there is an operational process (re-accommodation, compensation). Concert tickets cannot use this — a seat
  is a specific physical object — which is why the ticketing design forbids overselling absolutely.
- **Seat assignment** on flights is often separate from the sale (you buy a fare, then pick a seat), which
  decouples the contended resource from the payment.
- **Distribution**: inventory is sold through many channels (GDS, OTAs), so a central inventory service with
  holds and expiry is shared across channels, and channel caches are intentionally conservative.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks first |
|---|---|---|---|
| v1 | Local venue | Monolith, Postgres, conditional updates for holds, payment inline | A popular show's on-sale melts the web tier |
| v2 | National, occasional big on-sales | CDN for event pages, inventory service with holds + sweeper, async order saga, idempotent payments, basic rate limiting | Spikes from bots and refresh storms still overwhelm dynamic endpoints |
| v3 | Global, mega on-sales | Edge waiting room with randomized pre-queue and admission control, verified-fan presales, per-section allocators, inventory partitioned by event, reconciliation jobs, load-tested on-sale playbooks | Fairness and trust become the public metric; operational readiness per on-sale |

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Spike overwhelms dynamic tier | Site errors for everyone | RPS, error rate at the edge | Waiting room in front of all purchase flows; static, edge-served pages |
| Inventory DB shard hot | Hold latency, timeouts | p99 per event shard | Admission control slows intake; per-section allocator; dedicated shard for mega events |
| Payment processor slow | Holds expire mid-payment | Authorization latency | Hold extension during payment; timeouts shorter than grace; void on failure |
| Captured payment, no seats | Customer charged without ticket | Reconciliation job | Authorize-confirm-capture ordering; automatic refunds |
| Sweeper stopped | Seats stuck as HELD | Count of expired holds | Lazy expiry in the hold condition makes inventory self-healing; alert |
| Bots hold inventory | Real fans see sold out, then seats reappear | Holds without orders per account | One hold per account, short TTL, bot scoring at queue entry |
| Queue token forged or shared | Queue skipping | Token validation failures, multi-device use | HMAC-signed tokens bound to account/device, short expiry |
| Waiting room misconfigured (admits too fast) | Back-end overload | Active shopper count vs target | Feedback-based admission with a hard ceiling and a kill switch |
| Duplicate order from retries | Double charge | Same idempotency key | Idempotency keys at API and processor |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why / when to switch |
|---|---|---|---|
| Double-booking guard | Conditional writes + unique constraint | Distributed lock service | Locks add a failure mode (lock holder dies) without adding safety |
| Best-available | Single-writer allocator per section | SKIP LOCKED in the DB | SKIP LOCKED is enough until a section sees thousands of attempts per second |
| Hold storage | In inventory rows with DB clock | Redis keys with TTL | Redis only as cache; two sources of truth oversell |
| Demand shaping | Waiting room with admission control | Autoscale everything | Inventory contention does not autoscale; queues are fairer |
| Queue order | Randomized pre-queue, then FIFO | Strict FIFO | Strict FIFO rewards bots and people who arrive absurdly early |
| Payment | Authorize, confirm inventory, capture | Capture first | Capture-first creates refunds whenever inventory is lost |
| Display availability | Cached, seconds-stale | Live from DB | Live reads would make the DB serve millions of map views |

!!! tip "Principal's lens"
    - **Shape demand instead of scaling contention.** The inventory is tiny; the crowd is huge. Spending on a
      waiting room, presale identity and clear sold-out messaging beats any amount of database tuning, and it is
      what users perceive as fairness.
    - **On-sales are planned events — run them like launches.** Capacity reviews, pre-warming, bot-mitigation
      rules, admission targets, a war room, kill switches and a public communication plan. The highest-risk
      moments are known weeks in advance; use that.
    - **Make the dangerous outcome structurally impossible.** A unique constraint on (event, seat) and
      authorize-before-confirm ordering mean that application bugs degrade into errors and refunds rather than
      oversold seats or unearned charges.
    - **Fairness is a requirement with a definition.** Write down the admission policy (randomized pre-queue,
      limits, presale eligibility) and make it auditable, because after a failed on-sale, it will be examined
      publicly.

## 11. Interview follow-ups

??? question "Why not just put a lock around the seat while the user is paying?"
    Holding a database lock for minutes of user think time blocks other transactions, and if the session dies
    the lock lingers. A hold is a *logical* lock — a row state with an expiry — that costs nothing while idle and
    expires automatically.

??? question "What happens if the hold expires one second before payment authorization succeeds?"
    The confirm transaction checks that the seats are still held by this hold; if another buyer took them, it
    fails and the authorization is voided — the buyer is not charged. Extending the hold when payment begins
    makes this rare.

??? question "How would you sell 500K general admission tickets in a few minutes?"
    A single counter row would be the bottleneck. Split inventory into many sub-pools (sharded counters), each
    decremented with a conditional write, and route buyers randomly across pools; or pre-create ticket tokens in
    a partitioned queue where each purchase pops one. Rebalance pools as they empty.

??? question "How do you show near-real-time seat availability to 100K admitted users?"
    Publish availability changes (holds, releases, sales) from the inventory service to a pub/sub channel per
    event section; a fan-out tier pushes deltas over WebSockets or SSE, or clients poll a per-section snapshot
    cached for 1–2 s. Staleness is acceptable because the hold re-checks.

??? question "How would you test that the system survives an on-sale?"
    Load test with realistic behavior (refresh storms, bots, abandoned holds) against a production-like
    environment, including the waiting room and payment sandbox; run game days that kill the sweeper, slow the
    payment processor and fail a DB primary mid-sale; verify invariants (no double-sold seats, no charge without
    ticket) with reconciliation after each run.

??? question "Can you make the inventory multi-region active-active?"
    Not for the same event without giving up the no-oversell guarantee or paying cross-region consensus latency
    on every hold. Instead, home each event's inventory in one region (near the venue), replicate for disaster
    recovery, and serve browse and waiting room traffic globally from the edge.

## References

- Ticketmaster, [Taylor Swift | The Eras Tour Onsale Explained](https://business.ticketmaster.com/press-release/taylor-swift-the-eras-tour-onsale-explained/) (2022).
- Stripe, [Designing robust and predictable APIs with idempotency](https://stripe.com/blog/idempotency).
- PostgreSQL, [SELECT ... FOR UPDATE / SKIP LOCKED](https://www.postgresql.org/docs/current/sql-select.html).
- AWS, [DynamoDB condition expressions](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Expressions.ConditionExpressions.html).
- Cloudflare, [Waiting Room documentation](https://developers.cloudflare.com/waiting-room/).
- Related on this site: [Payment system](payment-system.md), [Rate limiting](../building-blocks/rate-limiting.md), [Distributed rate limiter](rate-limiter.md), [Distributed transactions](../distributed/distributed-transactions.md), [CAP & PACELC](../distributed/cap-pacelc.md), [Shopify](../real-world/shopify.md) (flash sales), [Resilience patterns](../patterns/resilience.md).
