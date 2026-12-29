# Design a Food Delivery Platform (DoorDash / Swiggy-like)

!!! abstract "The problem in one minute"
    A customer orders from a restaurant; the restaurant cooks; a courier picks up and delivers — all within
    about 30–45 minutes, with every party watching the same order on a different app. It is a **three-sided
    marketplace** with three hard problems layered on ordinary e-commerce. First, **one order, three parties,
    one truth**: customer, restaurant and courier act concurrently (cancel, accept, mark ready, pick up) on
    unreliable phones and tablets, and the order state must never fork. Second, **dispatch**: deciding which
    courier gets which orders, and *when*, depends on predictions of food prep time and travel time, and batching
    two orders onto one courier is where the economics live. Third, **the dinner peak**: demand is concentrated
    into two daily spikes several times the daily average, local to each time zone, and the supply of couriers is
    elastic only with incentives and lead time.

## 1. Clarify the problem

| Question | Why it matters | Assumed answer |
|---|---|---|
| Scale? | Every estimate | 10M orders/day, 500K restaurants, 40M daily active customers |
| Delivery fleet? | Dispatch model | Independent couriers who accept or decline offers; up to ~750K online at peak |
| Delivery promise? | Dispatch objective | Quoted ETA at checkout; typical 30–45 min |
| Batching (one courier, several orders)? | Dispatch complexity | Yes, up to 2–3 orders when routes are compatible |
| Restaurant integration? | Reliability of signals | Mix: our tablet app, POS integrations via API, and a phone fallback |
| Payments? | Boundary, tips, refunds | Cards and wallets via a payment service; tips before and after delivery; partial refunds |
| Geographic footprint? | Sharding, peaks | Many cities across several time zones |
| Grocery / retail? | Catalog size | Restaurants only; grocery as an extension |

## 2. Requirements

**Functional**

- Customers browse nearby restaurants and menus, customize items, check out with a quoted ETA and fees, tip,
  track the order and courier live, and get refunds for problems.
- Restaurants receive orders, accept or reject, report prep time, mark items unavailable, mark orders ready,
  and pause the store when overwhelmed.
- Couriers go online, receive offers (sometimes batched), accept or decline, navigate to pickup and drop-off,
  and confirm each step.
- The platform dispatches couriers, predicts prep and delivery times, sends notifications, charges customers and
  pays restaurants and couriers.

**Non-functional**

- **Order integrity**: an order is never lost, never charged twice, never delivered by two couriers, and every
  party converges on the same state within seconds.
- **Availability**: 99.99% for checkout and order flow during meal peaks; browse can degrade to cached results.
- **Latency**: browse p99 < 300 ms; checkout p99 < 1.5 s (includes payment authorization); state changes visible
  to other parties in < 5 s.
- **Freshness**: an item marked unavailable disappears from menus within a minute; courier location on the
  customer's map is at most ~10 s old.
- **Peak handling**: the system is sized for the dinner peak minute, not the daily average.

**Out of scope**: courier onboarding and background checks, restaurant onboarding, ads, the internals of the
recommendation and search ranking models, grocery picking.

## 3. Back-of-the-envelope estimates

**Orders and the peak.**

- 10M orders/day → \( 10^{7} / 10^{5} = 100 \) orders/s on average.
- Food is not uniform over the day. Assume 30% of daily orders land in the 2-hour dinner window:
  3 × 10^6 / 7,200 s ≈ **417 orders/s** across the window, and the busiest minute is ~2× that ≈ **800 orders/s**.
- Peak-to-average is therefore **4–8×**, well above the generic 2–3× rule. Every number below uses 417/s for
  sustained dinner load.

**Orders in flight (Little's law, \( L = \lambda W \)).**

- An order lives ~40 minutes from checkout to delivery: 417/s × 2,400 s ≈ **1.0M active orders** at dinner peak.

**Couriers.**

- A courier is busy ~30 minutes per order (from assignment to drop-off); batching ~1.2 orders per trip brings
  that to ~25 minutes of courier time per order. Busy couriers = 417/s × 1,500 s ≈ 625K.
- Add ~20% idle couriers waiting near restaurants: **~750K online couriers at peak**.
- Location every 5 s: 750K / 5 = **150K location updates/s** at peak.
- History: courier time per day ≈ 10^7 orders × 25 min ≈ 2.5 × 10^8 courier-minutes busy, plus 20% idle ≈
  3 × 10^8 minutes = 1.8 × 10^10 s; one point per 5 s = 3.6 × 10^9 points/day × 100 B ≈ **360 GB/day**.

**Tracking reads.**

- Suppose 30% of the 1M active orders have the tracking screen open: 300K watchers; pushing the courier's
  position every 5 s = **60K pushes/s**.

**Browse.**

- 40M daily customers × 25 views (home feed, store page, item modals, search) = 10^9 views/day →
  10,000 RPS average; with the 4× meal-time peak, **~40K RPS**. Read-mostly and cacheable per area.

**Catalog storage.**

- 500K restaurants × 300 items × ~1.5 KB (name, description, price, option groups, tags) ≈ **225 GB** of menu
  data; photos live in object storage behind a CDN.
- Item availability toggles: 500K stores × ~20 toggles/day = 10^7/day ≈ 100/s average.

**Order state writes.**

- ~10 state transitions per order → 10^8/day → 1,000 writes/s average; 417 × 10 ≈ **4.2K writes/s** at dinner
  peak, ~8K/s in the peak minute. Each transition also emits an event.

**Notifications.**

- ~8 per order (confirmations, ready, picked up, arriving, delivered; restaurant and courier alerts) → 8 × 10^7/day
  ≈ 800/s average; in the dinner peak minute, 800 orders/s × 8 ≈ **6.4K/s** (more with retries).

**Payments.**

- One authorization and one capture per order plus tip adjustments and refunds: ~2.2 payment calls per order →
  ~220/s average, **~1.8K/s** in the peak minute (800 × 2.2).

**Dispatch.**

- Divide the world into ~5,000 dispatch zones. If unassigned orders wait ~2 minutes on average before assignment
  (often on purpose, see 7.2), the unassigned pool at peak is 417 × 120 ≈ 50K orders — ~10 per zone on average,
  but a dense downtown zone may hold several hundred orders and a couple of thousand couriers.

!!! info "The shape of the load"
    Browse and tracking are big but forgiving (caches, staleness OK). Order state and payments are small (a few
    thousand writes/s) but must be exact. Dispatch is tiny in QPS and huge in compute per decision. Size each
    separately, and size everything for the dinner peak minute.

## 4. API design

```http
GET  /v1/feed?lat=12.97&lng=77.59                        -> ranked stores with ETA ranges and fees
GET  /v1/stores/s_42/menu                                -> menu version, categories, items, option groups
POST /v1/carts/c_9/checkout
Idempotency-Key: 6f1c...
{ "payment_method_id": "pm_3", "tip": {"amount": 300}, "address_id": "a_1", "quote_id": "q_88" }
-> 201 { "order_id": "o_5521", "state": "PLACED", "eta": {"from": "19:32", "to": "19:42"} }

POST /v1/orders/o_5521/cancel          (customer)       { "reason": "..." } -> 200 | 409 { "state": "PICKED_UP" }
POST /v1/orders/o_5521/tip             (customer)       { "amount": 500 }   -> 200 (within adjustment window)
POST /v1/orders/o_5521/issues          (customer)       { "items": ["i_3"], "type": "MISSING" } -> refund decision

POST /v1/merchant/orders/o_5521/accept   { "prep_minutes": 18, "command_id": "..." }
POST /v1/merchant/orders/o_5521/ready    { "command_id": "..." }
POST /v1/merchant/items/i_77/availability { "available": false }
POST /v1/merchant/stores/s_42/pause      { "minutes": 20 }

POST /v1/courier/location                { "lat": ..., "lng": ..., "ts": ..., "seq": ... }
POST /v1/courier/offers/of_19/accept     -> 200 { "delivery_id": "d_7" } | 409 { "reason": "offer_expired" }
POST /v1/courier/deliveries/d_7/events   { "type": "ARRIVED_AT_STORE" | "PICKED_UP" | "DELIVERED", "proof": {...} }

WS   /v1/stream                          -> order state changes (with per-order sequence numbers), courier location, offers
```

Every mutating call carries an idempotency key or `command_id`, because all three clients retry on flaky
networks. The checkout `Idempotency-Key` stops a double tap from producing two orders and two charges; the
merchant `command_id` stops a tablet retry from double-accepting. See [API design](../foundations/api-design.md).

## 5. Data model

| Entity | Key | Store | Consistency | Notes |
|---|---|---|---|---|
| Store | store_id | Relational, replicated | Strong for writes; cached for reads | Location, hours, delivery radius, status (open, paused) |
| Menu | (store_id, menu_version) | Document store + cache/CDN | Versioned snapshots | Items, option groups, prices; immutable per version |
| Item availability | (store_id, item_id) | KV, pushed to cache | Seconds-fresh | Overlays the menu snapshot |
| Order | order_id | Sharded relational (by order_id) | Strong per order, conditional transitions | Items and prices snapshotted at checkout |
| Order event | (order_id, seq) | Same DB (outbox) → log | Append-only | Drives every other system |
| Delivery | delivery_id | Logistics DB, sharded by zone | Strong per delivery | Courier assignment, stops, batching group |
| Courier dispatch state | courier_id | Linearizable KV per zone | CAS | AVAILABLE, OFFERED, ON_DELIVERY; the double-assignment guard |
| Courier live location | courier_id | In-memory geo index by zone | Last-write-wins | As in [ride hailing](ride-hailing.md) |
| Payment records | payment_id, idempotency key | Payment service ledger | Strong, double-entry | See [payment system](payment-system.md) |
| Predictions | (order_id, model_version) | Feature store + log | Append-only | Prep time, travel time, quoted ETA, for training and audits |

```mermaid
erDiagram
    CUSTOMER ||--o{ ORDER : "places"
    STORE ||--o{ ORDER : "fulfills"
    STORE ||--o{ MENU_VERSION : "publishes"
    ORDER ||--|{ ORDER_ITEM : "contains"
    ORDER ||--o{ ORDER_EVENT : "records"
    ORDER ||--|| DELIVERY : "fulfilled by"
    COURIER ||--o{ DELIVERY : "performs"
    ORDER ||--o{ PAYMENT : "charged by"
    ORDER {
        string order_id
        string state
        bigint version
        bigint subtotal
        bigint tip
        timestamp quoted_eta
    }
    DELIVERY {
        string delivery_id
        string courier_id
        string batch_id
        string state
        timestamp predicted_ready
    }
```

Two modeling choices carry the design:

- **Order and Delivery are separate aggregates.** The order is the commercial contract (customer, restaurant,
  items, money); the delivery is logistics (courier, stops, route). They have different owners, different
  sharding (orders by id, deliveries by zone) and different change rates. They coordinate through events, not a
  shared transaction. See [microservices & DDD](../patterns/microservices.md).
- **The order snapshots the menu.** Item names, prices and options are copied into the order at checkout, so a
  restaurant editing its menu at 19:05 cannot change what a 19:00 order costs.

## 6. High-level design

```mermaid
flowchart LR
    CA["Customer app"]
    MA["Merchant tablet / POS"]
    KA["Courier app"]
    GW["Edge gateway<br/>REST + persistent connections"]
    CAT["Catalog + search<br/>menus, availability"]
    ORD["Order service<br/>state machine owner"]
    ODB[("Order DB<br/>+ outbox")]
    BUS["Event log<br/>order and delivery events"]
    PAY["Payment service"]
    PRED["Prediction service<br/>prep, travel, ETA"]
    DSP["Dispatch<br/>per-zone optimizer"]
    LOC["Courier location<br/>geo index"]
    CST[("Courier dispatch state<br/>CAS store")]
    NOTIF["Notification service"]
    TRK["Tracking fan-out"]

    CA --> GW
    MA --> GW
    KA --> GW
    GW --> CAT
    GW --> ORD
    GW --> LOC
    ORD --> ODB
    ORD --> PAY
    ODB -->|"outbox relay"| BUS
    BUS --> DSP
    BUS --> NOTIF
    BUS --> TRK
    DSP --> PRED
    DSP --> LOC
    DSP --> CST
    DSP -->|"delivery events"| BUS
    LOC --> TRK
    TRK --> GW
```

**Browse path.** The feed and menus come from the catalog service, cached per (area, menu_version) in a CDN or
regional cache; availability toggles overlay the cached snapshot. ETAs on the feed come from the prediction
service, cached per store for ~1 minute. See [caching](../building-blocks/caching.md).

**Checkout path.** The order service validates the cart against the current menu version and availability, gets a
quote (fees, taxes, ETA), asks payments to **authorize** the total, writes the order in `PLACED` together with an
outbox event in one local transaction, and returns. Everything else reacts to the event.

**Fulfillment path.** The merchant app receives the order and accepts with a prep estimate. Dispatch, consuming
order events, plans when and to whom to offer the delivery. The courier accepts, arrives, picks up and delivers;
each step is a delivery event that the order service folds into the order state. Notifications and tracking
fan-out subscribe to the same events.

```mermaid
sequenceDiagram
    participant C as Customer app
    participant O as Order service
    participant P as Payment service
    participant M as Merchant tablet
    participant D as Dispatch
    participant K as Courier app
    C->>O: checkout with idempotency key
    O->>P: authorize total incl. tip, key o5521-auth
    P-->>O: authorized
    O->>O: write PLACED + outbox event
    O-->>C: 201 order o5521, ETA 19:32-19:42
    O->>M: new order
    M->>O: accept, prep 18 min
    O->>D: order accepted, predicted ready 19:21
    Note over D: holds the order until ready time minus courier travel time
    D->>K: offer, expires in 30 s
    K->>D: accept
    D->>O: courier assigned
    K->>D: picked up at 19:22
    D->>O: picked up
    K->>D: delivered, photo proof
    D->>O: delivered
    Note over O: waits for the short tip-adjustment window
    O->>P: capture final amount, key o5521-capture
    P-->>O: captured
    O-->>C: delivered, receipt
```

## 7. Deep dives

### 7.1 One order, three parties: the state machine and consistency

Three apps act on the same order concurrently, over networks that drop and reorder messages. The rule that makes
this tractable: **the order service is the single writer of order state.** No app writes state; apps send
*commands* ("accept", "cancel", "mark ready"), and the order service decides whether the command is legal in the
current state, applies it with a conditional write, and publishes the resulting event.

```mermaid
stateDiagram-v2
    [*] --> Placed: payment authorized
    Placed --> Accepted: restaurant accepts
    Placed --> Rejected: restaurant rejects or times out
    Placed --> Cancelled: customer cancels, free
    Accepted --> Preparing: prep started
    Preparing --> ReadyForPickup: restaurant marks ready
    Preparing --> PickedUp: courier picks up, ready implied
    ReadyForPickup --> PickedUp: courier confirms pickup
    Accepted --> Cancelled: customer cancels, fee may apply
    Preparing --> Cancelled: support cancels, restaurant paid
    PickedUp --> Delivered: courier confirms drop-off
    PickedUp --> Undeliverable: customer unreachable
    Delivered --> Completed: capture done, tip window closed
    Rejected --> [*]
    Cancelled --> [*]
    Undeliverable --> [*]
    Completed --> [*]
```

**Conditional transitions.** Each transition is an update guarded by the expected state and version:

```sql
UPDATE orders
   SET state = 'CANCELLED', version = version + 1, cancelled_by = 'CUSTOMER', updated_at = now()
 WHERE order_id = :id AND state IN ('PLACED', 'ACCEPTED') AND version = :v;
-- 0 rows: someone else moved the order first; re-read, re-validate the command against the new state,
-- and retry with the new version if still legal, else answer 409 with the current state
INSERT INTO order_events (order_id, seq, type, payload) VALUES (:id, :v + 1, 'CANCELLED', :p);  -- same transaction
```

**Races resolved by serialization, not by luck.**

| Race | What happens |
|---|---|
| Customer cancels while restaurant taps accept | Both commands hit the order row; whichever commits first wins. If accept won, the cancel is re-evaluated against `ACCEPTED` (allowed, with a fee per policy); if cancel won, the accept gets 409 and the tablet shows "cancelled by customer". |
| Courier taps "picked up" before restaurant taps "ready" | Legal: pickup implies ready. The machine has an explicit `Preparing → PickedUp` edge rather than rejecting a true fact from the physical world. |
| Tablet retries "accept" after a timeout | The `command_id` is stored with the transition; a replay returns the original result. |
| Late "ready" event arrives after "picked up" | The state machine ignores transitions that move backwards; the event is recorded for prep-time training. |

**Every party converges.** The order service writes the event to an **outbox** table in the same transaction
as the state change; a relay publishes it to the log keyed by `order_id`, so events per order stay ordered
([event-driven patterns](../patterns/event-driven.md)). Each event carries a per-order sequence number. Clients
apply an update only if its `seq` is higher than what they have, and on every reconnect they fetch the current
order snapshot rather than trusting that they saw every push. **Push for latency, pull for correctness.**

**Restaurants are the least reliable party.** A tablet can be off, muted, or out of Wi-Fi. If a `PLACED` order is
not acknowledged in ~60–90 s, escalate: re-push, then an automated phone call, then an operator, then auto-reject
and refund. POS-integrated restaurants receive orders by webhook with retries and must acknowledge with an
idempotent callback; their unacknowledged orders follow the same escalation ladder.

**Why not a distributed transaction across order, delivery and payment?** Because the parties are separate
services with separate failure modes, and a lock held across a 40-minute physical process is absurd. Instead the
flow is a **saga**: each step is a local transaction plus an event, and failures trigger compensations (cancel the
delivery, void the authorization, refund). See [distributed transactions](../distributed/distributed-transactions.md).

### 7.2 Dispatch: who delivers what, and when

The dispatch question is not just "which courier" but **"when to assign"** and **"which orders travel
together"**. Assigning a courier the moment the order is placed sends them to wait 15 minutes at the counter
(wasted paid time and fewer deliveries per hour); assigning too late leaves food cooling on the shelf.

**Inputs for each order:**

- Predicted **ready time** (section 7.3).
- Predicted courier **travel time to the store** from their current location (road-network ETA, see
  [maps & navigation](maps-navigation.md)), and **store wait**: parking, walking in, handoff — some stores are
  notoriously slow.
- Predicted **drop-off time**: travel to the customer, plus building access time (apartment complexes are slow).
- The **promise** made at checkout (quoted ETA window) and how late the order already is.

**Just-in-time assignment.** Aim for the courier to arrive around the ready time:

$$
t_{\text{offer}} \approx t_{\text{ready}} - t_{\text{travel to store}} - t_{\text{acceptance buffer}}
$$

Orders whose offer time has not arrived stay in the unassigned pool and are reconsidered on every dispatch run.

**Batching.** Two orders from the same restaurant, or from restaurants a few hundred meters apart, with drop-offs
in the same direction, can share a courier. Batching saves a courier trip but delays the second drop-off, so it
is a constrained decision: accept a batch only if every order in it still meets its promise and no food waits
more than a few minutes after ready. This is a small vehicle-routing problem per candidate batch.

**Options.**

| Approach | How | Pros | Cons |
|---|---|---|---|
| Greedy, on event | When an order becomes due, offer it to the best nearby courier | Simple, low latency | Myopic: steals the only good courier from the order that becomes due 5 s later; no batching |
| Periodic batch optimization per zone | Every 10–30 s, build candidate (courier, route-of-orders) pairs, score them, solve an assignment problem | Global view, natural batching, tunable objective | Adds up to one run interval of delay; compute grows quickly with zone size |
| Decomposed optimization | Split dense zones into clusters, solve in parallel on stateless workers, reconcile | Scales to the biggest cities and peak loads | Reconciliation across cluster borders; more moving parts |

**Decision: periodic per-zone optimization, decomposed for dense zones.** Each run:

1. Snapshot unassigned and due-soon orders, and couriers who are available or about to become available near the
   zone (finishing a drop-off nearby counts).
2. Generate candidates: for each order, nearby couriers (from the geo index) and compatible batches (same store or
   nearby stores, compatible directions). Prune hard: tens of couriers per order, not all of them.
3. Score each candidate with predictions: courier idle and wait time, lateness against the promise (heavily
   penalized), distance, courier preferences.
4. Solve: a bipartite matching for single orders, or a mixed-integer program when batches compete for the same
   orders and couriers.
5. Emit offers for the chosen pairs whose offer time has arrived; everything else waits for the next run.

DoorDash has written about this layered design — offer generation, an ML layer for predictions, and an
optimization layer — in [Using ML and Optimization to Solve DoorDash's Dispatch
Problem](https://careersatdoordash.com/blog/using-ml-and-optimization-to-solve-doordashs-dispatch-problem/) and
about moving the optimizer to a mixed-integer formulation in [Next-Generation Optimization for Dasher
Dispatch](https://careersatdoordash.com/blog/next-generation-optimization-for-dasher-dispatch-at-doordash/). InfoQ
[reports](https://www.infoq.com/news/2026/11/doordash-dispatch-redesign/) a later redesign that splits a stateful
coordinator (lifecycle and global state) from stateless compute workers that solve geographic clusters in parallel
— the decomposition row above. Swiggy has described a [logistics
re-architecture](https://bytes.swiggy.com/re-architecting-swiggys-logistics-systems-ddf301a29fa0) into a shared
platform of core logistics services that every one of its delivery businesses builds on.

**Committing the decision.** The optimizer's output is a proposal, not a fact: by the time an offer goes out, the
courier may have gone offline or accepted something else. Reserve the courier with a compare-and-set on the
courier dispatch state (`AVAILABLE → OFFERED`, with offer id and expiry), exactly like [ride
hailing](ride-hailing.md)'s double-assignment guard. An accept is a second CAS (`OFFERED → ON_DELIVERY` where
`offer_id` matches and the offer has not expired). A decline or timeout releases the courier and puts the order
back in the pool with a higher priority. Offers go to **one courier at a time** for a given delivery; parallel
offers to several couriers create races and angry couriers.

**Run ownership.** Exactly one optimizer run per zone at a time, or two runs could offer the same order to two
couriers. Use a lease per zone (from a coordination service, see [Chubby & ZooKeeper](../papers/chubby-zookeeper.md))
with a fencing token written into the offers; the CAS on the delivery (`UNASSIGNED → OFFERED`) is the backstop if a
stale leaseholder slips through.

### 7.3 Prep time and ETA prediction

Dispatch and the customer promise are only as good as the predictions. Three predictions matter most:

| Prediction | Used for | Key signals |
|---|---|---|
| Food ready time | When to dispatch; batching feasibility | Store's historical prep times for this hour and weekday; **recent load** (orders received in the last 10–15 minutes); order size and items; merchant-entered prep estimate; whether the store is also busy with dine-in or other platforms (unobservable, inferred) |
| Courier time to store and wait | Candidate scoring | Road-network travel time for the vehicle type (car, bike, scooter, walker); parking and walk-in time per store |
| Delivery time to customer | Promise and lateness | Travel time; building-level drop-off time (gated communities, high-rises); weather |

Uber Eats described this decomposition — separate models for food prep, courier travel to the restaurant, and the
end-to-end delivery estimate, with features such as last-week averages, last-10-minute averages and order size —
in [Predicting Time to Cook, Arrive, and Deliver at Uber Eats](https://www.infoq.com/articles/uber-eats-time-predictions).

**Ground truth is censored.** The true "food ready" moment is rarely observed. The merchant's "ready" tap is often
late or skipped; if the courier arrived before the food was ready, pickup time ≈ ready time; if the courier arrived
after, you only know the food was ready *by* pickup time. Training naively on pickup times teaches the model that
food is slower than it is. Treat these as censored observations and use courier arrival and wait signals (phone
sensors, geofence entry) to infer the label.

**Quoting the customer.** The checkout ETA is a range drawn from the distribution of predicted total time, not the
mean: quoting the 80th or 90th percentile trades a slightly less attractive number for fewer late orders, which
matter far more to customers. Re-estimate the ETA after each milestone (accepted, courier assigned, picked up) and
push updates; never let the displayed ETA move silently backwards more than a threshold without an explanation.

**Feedback loop.** Predictions and actual timestamps are logged per order with the model version, so you can measure
calibration per store and per hour and retrain continuously. Stores whose prep times drift (new staff, renovation)
are exactly where static estimates fail.

### 7.4 Payments: authorization, tips, refunds and payouts

Money flows in one direction from the customer and splits three ways (restaurant, courier, platform). The
mechanics are in the [payment system](payment-system.md) case study; what is specific here:

- **Authorize at checkout, capture after delivery.** Authorize the order total (food, fees, taxes, pre-delivery
  tip). Capture the final amount after delivery, which may be lower (an item was unavailable and removed) but
  should not be higher without the customer's consent.
- **Post-delivery tip changes.** Two options:

    === "Delay capture"
        Keep the authorization open until the tip window closes (e.g. a few hours), then capture once with the final
        tip. One charge on the statement. Risk: authorizations expire after a network-defined window, and a long
        open window delays revenue recognition and courier pay.

    === "Capture now, charge the delta"
        Capture at delivery; a tip increase is a separate small charge with its own idempotency key. Simpler
        lifecycle; two lines on the statement and per-transaction fees on small amounts.

    Pick delay-capture with a short window for the common case, and the separate charge for late adjustments.

- **Idempotency everywhere.** Keys derived from the order and the step (`o5521-auth`, `o5521-capture`,
  `o5521-refund-<issue_id>`) make retries safe; a duplicate refund request for the same issue returns the
  existing refund.
- **Refunds are new ledger entries**, never edits of old ones. A missing-item refund records who bears the cost
  (the restaurant if it forgot the item, the platform for courier-caused issues or goodwill), which flows into the
  next payout. Automated refund decisions use risk scores; repeat claimants go to review.
- **Payouts are batched and decoupled.** Courier earnings (base pay, incentives and 100% of tips) and restaurant
  payouts (subtotal minus commission) accumulate in a ledger and are paid daily or weekly. Payment outages must
  never block delivery: the order completes, and capture retries asynchronously, moving the order to a
  `PaymentFailed` recovery path if it cannot be collected.

### 7.5 Surviving the dinner peak

The peak is predictable in time (local lunch and dinner, weekends, big sports events, bad weather) and the system
should treat it as a scheduled event, not a surprise.

**Capacity.** Pre-scale stateless services 30–60 minutes before local peaks per region; time zones naturally
stagger the load across a continent. Order and payment databases are sized for the peak minute (~8K order writes/s)
with headroom; sharding by `order_id` spreads load evenly. See [capacity, performance & cost](../operations/capacity-cost.md).

**The real bottlenecks are physical.** Servers scale in minutes; kitchens and couriers do not. Controls that
protect the experience:

- **Store throttling.** When a store's queue or predicted prep time crosses a threshold, lengthen its quoted ETA,
  then make it temporarily unavailable (auto-pause), rather than accepting orders that will be an hour late.
- **Dynamic delivery radius.** In a zone with too few couriers, shrink the radius in which stores are shown, so
  orders stay short.
- **Supply incentives.** Peak pay for couriers in undersupplied zones, announced ahead of time so supply arrives
  before demand; the signals come from forecasts of orders per zone per 15 minutes.
- **Demand shaping.** Higher delivery fees or "busy" labels in undersupplied zones.

**Graceful degradation order.** Keep checkout, order state, dispatch and payments at full fidelity; degrade
personalized feeds to cached popular lists, slow down non-critical notifications (marketing), lengthen tracking
push intervals from 5 s to 15 s, and lengthen dispatch run intervals if the optimizer falls behind — dispatch falls
back to greedy assignment if a run exceeds its time budget. Shed load at the edge with priority classes
([rate limiting](../building-blocks/rate-limiting.md), [resilience patterns](../patterns/resilience.md)).

**Notifications at the peak.** ~6–7K/s from order events is moderate, but provider limits (APNs/FCM, SMS) and
bursts after a regional outage matter: the [notification system](notification-system.md) design applies —
priority queues so "your courier is here" is never stuck behind a promo, and dedupe so a replayed event does not
send the same push twice.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks first |
|---|---|---|---|
| v1 | One city, 1K orders/day | Monolith + Postgres; restaurants called by phone; couriers assigned manually or greedily; card captured at checkout | Manual dispatch; refunds painful because money moved before fulfillment |
| v2 | 50 cities, 300K orders/day | Order, catalog, dispatch, payments services; outbox + event log; tablet app; authorize-then-capture; greedy dispatch with ETA scoring; Redis geo for couriers | Greedy dispatch wastes courier time at peak; prep-time guesses wrong; one global deployment is one blast radius |
| v3 | Hundreds of cities, 10M orders/day | Per-zone batch optimizer with batching and just-in-time assignment, ML prep/ETA models, regional cells, order DB sharded by order_id, store throttling and supply incentives, decomposed optimizer for dense zones | Optimizer compute in megacities, cross-zone boundaries, model drift, the operational cost of many regions |

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Merchant tablet offline | Orders not acknowledged, food never cooked | Ack timeout per order; tablet heartbeat | Escalation ladder (re-push, automated call, operator); auto-pause the store after repeated misses |
| Double checkout tap | Two orders, two charges | Same idempotency key | Idempotent checkout returns the first order |
| Dispatch run crashes mid-way | Orders not offered, late deliveries | Run age per zone, unassigned-order age | Lease expires, another worker runs the zone; offers are CAS-guarded so partial runs are safe to repeat |
| Two dispatchers offer the same courier | Double assignment | CAS failures | Courier CAS store is the source of truth; losing dispatcher retries with the next candidate |
| Courier app loses connectivity after pickup | Tracking stops, state stuck at PickedUp | Missing location heartbeats | Order continues; courier app queues events with timestamps and replays them; customer sees "location updating" |
| Event relay lag | Parties see stale states | Outbox backlog age | Clients pull the order snapshot on screen open; alert on relay lag; scale relay |
| Payment provider outage | Checkout fails | Authorization error rate | Second provider via routing; for trusted customers, accept the order and authorize asynchronously within risk limits |
| Prep-time model badly wrong for a store | Couriers wait or food sits | Calibration error per store | Fall back to the store's recent average; cap model influence when confidence is low |
| Menu cache serves an unavailable item | Order for an item the store cannot make | Item-unavailable rejections | Availability overlay checked at checkout; restaurant can substitute or remove with partial refund |
| Peak demand exceeds courier supply | Late deliveries everywhere | Supply/demand ratio per zone | Shrink radius, throttle stores, raise fees, peak pay; quote honest ETAs |
| Regional outage | No orders in that region | Health checks | Cell-based deployment per region so others are unaffected; failover with replicated order state ([multi-region & cells](../patterns/multi-region-cells.md)) |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why / when to switch |
|---|---|---|---|
| Order state ownership | Single writer (order service), commands from apps | Each app writes its own status fields | Single writer makes races a matter of serialization; per-app fields fork the truth |
| Cross-service flow | Saga with outbox events | Distributed transaction | 40-minute physical processes cannot hold locks; compensations are explicit |
| Dispatch | Periodic per-zone optimization, just-in-time | Greedy on event | Greedy is fine for sparse zones and as a fallback; optimization wins where couriers are contended |
| Assignment commit | CAS on courier and delivery state | Lock service | CAS has no lock-holder failure mode |
| Payment timing | Authorize at checkout, capture after delivery | Capture at checkout | Capture-first turns every cancellation and missing item into a refund with fees and delay |
| ETA quote | Upper percentile of predicted distribution | Mean prediction | Lateness hurts more than a slightly longer promise |
| Catalog reads | Versioned snapshots + availability overlay | Live reads from the menu DB | Snapshots cache perfectly; the overlay keeps availability fresh |

!!! tip "Principal's lens"
    - **Model the physical world honestly.** Restaurants forget to tap "ready", couriers pick up before it, tablets go
      offline. A state machine that rejects true facts because they arrived in the "wrong" order produces stuck
      orders and support tickets. Allow implied transitions and design for missing signals.
    - **Dispatch quality is the business.** A few minutes of courier idle time per order, multiplied by millions of
      orders, is a large fraction of courier cost; batching and just-in-time assignment are where the margin is.
      Invest in simulation and switchback experiments before changing the optimizer in production.
    - **Peaks are local and scheduled.** Plan capacity per region per meal, and remember that the binding constraint
      at 19:30 is usually couriers and kitchens, not CPUs. The best engineering lever is often a product control
      (throttling, radius, fees) wired to good forecasts.
    - **Three parties, three trust levels.** Every party has an incentive to game something: customers claim missing
      items, couriers mark delivered early, stores inflate prep times. Keep evidence (photos, geofences, timestamps)
      in the event history; it is your audit trail for refunds and disputes.

## 11. Interview follow-ups

??? question "The customer cancels at the exact moment the restaurant accepts. What happens?"
    Both commands are conditional updates on the same order row; the database serializes them. If accept commits
    first, the cancel is evaluated against `ACCEPTED` and is allowed with a fee (the restaurant may have started
    cooking); if cancel commits first, the accept returns 409 and the tablet shows the cancellation. Either way, one
    event sequence is published and all three apps converge on it.

??? question "Why not assign a courier as soon as the order is placed?"
    Because the food will not be ready for 15–20 minutes, so the courier would wait at the store, unpaid or paid for
    idle time, and do fewer deliveries per hour. Just-in-time assignment uses predicted ready time minus travel time.
    The exception is sparse areas where the nearest courier is far away: assign early so travel overlaps with prep.

??? question "How do you decide whether two orders can be batched?"
    Generate candidate pairs from the same or nearby stores, compute the best route for the combined stops, and check
    constraints: each order still meets its promised window, the second order's food does not wait long after ready,
    and the detour for the first customer is small. Score the batch against delivering each order separately; the
    optimizer picks batches only when they win.

??? question "How does the customer see the courier moving on the map?"
    Courier apps stream location every ~5 s to the location service (in-memory geo index, as in ride hailing). The
    tracking fan-out subscribes to the courier's position for each active order being watched and pushes it over the
    customer's persistent connection; the client interpolates along the road. Only ~300K watchers at peak, so 60K
    pushes/s — moderate, but keep it off the order database.

??? question "An item is out of stock after the order was placed. How do you handle it?"
    The restaurant marks the item unavailable on the order (a command to the order service), which offers the
    customer a substitute or removal; removal reduces the capture amount (or triggers a partial refund if already
    captured) with an idempotency key per adjustment. The menu availability overlay is updated so new orders cannot
    include the item.

??? question "How would you make dispatch scale in a megacity with thousands of couriers?"
    Decompose: partition the zone into clusters (by geography and by where orders are flowing), solve each cluster in
    parallel on stateless workers with a time budget, and reconcile conflicts at the borders in a final pass. Prune
    candidates aggressively, and fall back to greedy if a run exceeds its deadline so orders never wait on the solver.

??? question "What is your consistency model for the three apps?"
    Strong per order at the source (single writer, conditional transitions), eventual for the views: each app receives
    ordered events with per-order sequence numbers, ignores stale ones and re-fetches the snapshot on reconnect. The
    staleness window is seconds; correctness never depends on a push being delivered.

??? question "How do you handle the tip for the courier if the customer raises it two hours later?"
    Either the authorization is still open and capture includes the new tip, or a separate small charge is created
    with its own idempotency key. In both cases the courier's earnings ledger receives a new entry for the tip delta,
    paid in the next payout cycle.

## References

- DoorDash Engineering, [Using ML and Optimization to Solve DoorDash's Dispatch Problem](https://careersatdoordash.com/blog/using-ml-and-optimization-to-solve-doordashs-dispatch-problem/) and [Next-Generation Optimization for Dasher Dispatch at DoorDash](https://careersatdoordash.com/blog/next-generation-optimization-for-dasher-dispatch-at-doordash/).
- InfoQ, [DoorDash Scales Dispatch 10x While Maintaining 99.99% Peak Availability](https://www.infoq.com/news/2026/11/doordash-dispatch-redesign/) (coordinator and stateless workers).
- Zi Wang (Uber), [Predicting Time to Cook, Arrive, and Deliver at Uber Eats](https://www.infoq.com/articles/uber-eats-time-predictions), InfoQ.
- Swiggy Bytes, [Re-Architecting Swiggy's logistics systems](https://bytes.swiggy.com/re-architecting-swiggys-logistics-systems-ddf301a29fa0).
- Uber Engineering, [DeepETA: How Uber Predicts Arrival Times Using Deep Learning](https://www.uber.com/blog/deepeta-how-uber-predicts-arrival-times/).
- Chris Richardson, [Pattern: Transactional outbox](https://microservices.io/patterns/data/transactional-outbox.html) and [Pattern: Saga](https://microservices.io/patterns/data/saga.html).
- Related on this site: [Ride hailing](ride-hailing.md) (geo index, CAS dispatch), [Payment system](payment-system.md), [Notification system](notification-system.md), [Maps & navigation](maps-navigation.md), [Proximity service](proximity-service.md), [Event-driven patterns](../patterns/event-driven.md), [Distributed transactions](../distributed/distributed-transactions.md).
