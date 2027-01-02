# Design a Hotel Reservation System (Booking.com / Airbnb-like)

!!! abstract "The problem in one minute"
    Guests search for a place to stay in a city for a range of dates, compare prices, and book a room;
    the property receives the reservation and the guest gets the room on arrival. It looks like the
    [ticket booking](ticket-booking.md) problem with beds instead of seats, and the core rule is the
    same: do not sell what you do not have. The hard parts are different. A hotel sells **counts of a
    room type per night**, not named seats, and a three-night stay must take **three** counters
    atomically. There is no on-sale stampede; instead **search outnumbers bookings by two to three
    orders of magnitude**, so search runs on a cached, slightly stale availability index and the booking
    path re-checks the source of truth. The same 50 rooms are sold at the same time by the hotel's own
    website, by several online travel agencies (OTAs) and by wholesalers, **synchronized by messages that
    take seconds to hours**, so overselling is a rate you manage rather than an impossibility you prove.
    Hotels also **overbook on purpose**, prices differ per night, per rate plan, per occupancy and per
    currency, and a cancellation policy is a contract evaluated in the property's time zone. This page
    designs a marketplace that lists both properties it manages directly and hotels connected through
    channel managers.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
|---|---|---|
| What kind of supply? | Both: ~0.5M hotels (many room types, many rooms each) and ~1.5M single-unit rentals | Inventory model must handle counts of 60 and counts of 1 |
| Who owns availability? | "Native" properties manage it in our extranet (we are the source of truth); "connected" properties push it from a property management system (PMS) or channel manager (they are) | Two consistency regimes in one system |
| Does the guest pick a specific room? | Hotels: no, the guest books a room type; the room number is assigned at check-in. Rentals: the listing *is* the unit | Counters per room type per night are enough |
| How far ahead can guests book? | 365 nights (some properties 500) | Number of inventory rows |
| Payment models? | Pay now (prepaid), pay later (charge at the free-cancellation deadline), pay at the property (card guarantee only) | Saga shape; when money moves |
| Cancellations and changes? | Yes, governed by the rate plan's policy, snapshotted at booking | Refund logic, inventory release |
| Overbooking? | Allowed per property as an explicit policy (for example up to 105% of physical rooms) | The inventory check is a policy, not a physical limit |
| Multi-currency? | Property prices in its own currency; guests see and may pay in theirs | FX snapshot and rounding |
| Global? | Guests and properties worldwide | Search in every region; a home region per property for writes |
| Out of scope? | Reviews, messaging, loyalty, host payouts and tax remittance in depth | Mentioned only where they touch booking |

## 2. Requirements

**Functional**

- Search by destination (city, map area or landmark), check-in and check-out dates, guests and rooms;
  filter and sort; see an indicative total price per property.
- See live offers for a property: each room type × rate plan with the total price, taxes and fees,
  cancellation policy and payment model.
- Place a short **hold** on an offer while paying, then **book**; receive a confirmation.
- Cancel or modify a booking; receive the refund the policy allows.
- Properties (or their channel managers) update availability, rates and restrictions (ARI), and receive
  reservations, modifications and cancellations reliably.

**Non-functional**

- **No unintended oversell** on native inventory: every sale passes an atomic check against the
  policy limit (physical rooms plus the configured overbooking allowance).
- **Bounded oversell on connected inventory**: minimize the window in which two channels can sell the
  same last room, measure the rate, and have a reconciliation path when it happens.
- **Exactly one booking per intent**: retries, double clicks and timeouts never create two bookings
  or two charges.
- **Price integrity**: the total shown on the offer is the total charged, or the guest is asked again.
- Search p99 < 500 ms; offer page p99 < 800 ms; booking confirmation p99 < 3 s excluding 3-D Secure.
- Booking path availability 99.95%; search 99.99% (degrading to staler data is acceptable).
- Search freshness: a change in availability reaches the search index within 60 s at p99.

**Out of scope**

- Seat-map style allocation and flash-sale waiting rooms (see [ticket booking](ticket-booking.md)),
  the full payment ledger (see [payment system](payment-system.md)), search ranking models.

## 3. Back-of-the-envelope estimates

All figures are assumptions for this exercise, not any company's data. Using 1 day ≈ 10⁵ s and peak ≈
3 × average (see [estimation](../foundations/estimation.md)):

**Sellable units and inventory rows.** 0.5M hotels × 4 room types + 1.5M rentals × 1 unit = 3.5 × 10⁶
sellable units. With a 365-night horizon:

$$
3.5 \times 10^6 \times 365 \approx 1.3 \times 10^9 \text{ room-night rows}
$$

At ~100 bytes per row including overhead, that is ~130 GB, or ~250 GB with the primary-key index. It
is large for one database and small for a sharded cluster.

**Bookings.** Assume 10⁶ bookings per day with an average stay of 2.5 nights:

$$
\frac{10^6}{10^5 \text{ s}} = 10 \text{ bookings/s average},\ \approx 30/\text{s peak}
$$

Each booking touches 2.5 room-night rows twice (hold, then confirm), plus hold and booking rows: a few
hundred row writes per second at peak, across the whole platform.

**Search.** Assume a look-to-book ratio of 1,000 availability requests per booking, including
metasearch and partner API traffic:

$$
10^6 \times 1{,}000 = 10^9 \text{ searches/day} \Rightarrow 10^4/\text{s average},\ \approx 3 \times 10^4/\text{s peak}
$$

A city search that considers 2,000 candidate properties for a 3-night stay evaluates 6,000
property-nights, so the peak is about \( 3 \times 10^4 \times 6{,}000 \approx 1.8 \times 10^8 \)
property-night lookups per second. That only works from memory.

**Live checks.** Suppose 10% of searches are a human looking at a first page of 25 results, and every
result on that page is re-priced against live inventory: \( 3{,}000 \times 25 = 75{,}000 \) property
offer evaluations per second at peak. These go to read replicas and a short-lived rate cache, never to
the primaries.

**Supply updates (ARI).** Assume 300K connected hotels, each pushing 300 availability, rate or
restriction messages per day (revenue management systems reprice often), each touching ~30 date
rows:

$$
3 \times 10^5 \times 300 = 9 \times 10^7 \text{ messages/day} \approx 900/\text{s} \Rightarrow \approx 2.7 \times 10^4 \text{ row writes/s}
$$

with bursts of 10× when revenue systems run their nightly batch. That is **about a hundred times the
booking write rate**.

**Search index size.** Per sellable unit per night: an available count, a minimum price for 1 to 4
guests, and restriction flags, about 20 bytes:

$$
3.5 \times 10^6 \times 365 \times 20 \text{ B} \approx 26 \text{ GB}
$$

It fits in the memory of one large server, so each search node can hold its region's slice (or all of
it) and replicas scale reads.

**Contention.** 2.5 × 10⁶ room-nights sold per day over 3.5 × 10⁶ sellable units is under one sale per
unit per day. A busy 300-room hotel on New Year's Eve might take tens of bookings per minute for that
night. A row lock held for ~5 ms allows ~200 serialized updates per second on one row.

!!! info "What the numbers tell you"
    Bookings are tiny: 30 per second would run on one database. The load is elsewhere. (1) **Search**
    is three orders of magnitude larger and must come from memory, so it will always be somewhat
    stale, and the booking path must re-check. (2) **Supply updates** are the largest write stream,
    and they arrive from systems we do not control, out of order and in bursts. (3) **Contention per
    row is low**, so a plain conditional update in a relational database is the right concurrency
    control; the hot-row tricks from [ticket booking](ticket-booking.md#71-preventing-double-booking)
    and the [distributed counter](distributed-counter.md#73-sharded-counters) are needed only for
    special cases. The real correctness risk is not two threads racing on one row; it is **two
    companies** selling the same room from different copies of its availability.

## 4. API design

Guest-facing (see [API design](../foundations/api-design.md)):

```http
GET /v1/search?dest=city:paris&checkin=2027-06-12&checkout=2027-06-15&adults=2&rooms=1&currency=USD
-> 200 { "results": [ { "property_id": "p_81", "from_total": { "amount": 61200, "currency": "USD" },
                        "indicative": true }, ... ],
         "next_cursor": "..." }

GET /v1/properties/p_81/offers?checkin=2027-06-12&checkout=2027-06-15&adults=2&currency=USD
-> 200 { "offers": [ {
          "offer_id": "of_9Kx...",            // signed quote, see section 7.8
          "room_type": "rt_dbl", "rate_plan": "rp_flex",
          "nights": [ { "date": "2027-06-12", "amount": 18000 }, ... ],   // property currency, minor units
          "property_currency": "EUR", "total_property": 56400,
          "display_total": { "amount": 61200, "currency": "USD", "fx_rate": "1.0851" },
          "cancellation": { "free_until": "2027-06-11T18:00:00+02:00", "then": "first_night" },
          "payment": "pay_later", "expires_at": "2027-05-01T10:20:00Z" } ] }

POST /v1/holds
Idempotency-Key: 5f0c...
{ "offer_id": "of_9Kx...", "quantity": 1 }
-> 201 { "hold_id": "h_301", "expires_at": "2027-05-01T10:20:00Z" }
-> 409 { "reason": "sold_out" | "price_changed" | "restriction_violated", "new_offer": {...} }

POST /v1/bookings
Idempotency-Key: 8d21...
{ "hold_id": "h_301", "guest": {...}, "payment_method": "pm_4", "accepted_total": 61200 }
-> 202 { "booking_id": "b_7731", "state": "PENDING" }

GET  /v1/bookings/b_7731                 -> { "state": "CONFIRMED", "confirmation_code": "X7Q2LM" }
POST /v1/bookings/b_7731/cancel          -> { "state": "CANCELLED", "refund": { "amount": 61200 } }
POST /v1/bookings/b_7731/modify { "checkout": "2027-06-16" }   -> new booking version, price delta
```

Supply-facing, for channel managers and PMSs:

```http
POST /v1/supply/properties/p_81/ari
{ "source_seq": 918273, "updates": [
    { "room_type": "rt_dbl", "start": "2027-06-01", "end": "2027-06-30",       // end inclusive
      "rooms_to_sell": 7 },
    { "room_type": "rt_dbl", "rate_plan": "rp_flex", "start": "2027-06-12", "end": "2027-06-14",
      "price": { "amount": 18000, "currency": "EUR", "occupancy": 2 }, "min_los": 2, "closed_to_arrival": false } ] }
-> 202 { "accepted_seq": 918273 }

GET  /v1/supply/reservations?since=cursor     (pull, for partners that cannot receive webhooks)
POST /v1/supply/reservations/ack { "ids": ["b_7731:v1"] }
```

Three design choices matter. `accepted_total` on the booking request makes the guest's consent to a
price explicit: if the server would charge anything else, it returns `409 price_changed` instead.
Supply updates carry a **source sequence number** so out-of-order delivery can be detected (section
7.6). And reservations to suppliers are delivered **at least once with acknowledgement**, because a
reservation the hotel never received is a guest standing at a front desk with no room. The industry
uses both push and pull: Booking.com's connectivity API, for example, has providers pull new
reservations with `GET OTA_HotelResNotif` and acknowledge them with a `POST`, and asks them to poll
about every 20 seconds
([Booking.com, retrieving reservations](https://developers.booking.com/connectivity/docs/reservations-api/retrieving-new-reservations-ota)).

## 5. Data model

```mermaid
erDiagram
    PROPERTY ||--o{ ROOM_TYPE : "has"
    PROPERTY ||--o{ RATE_PLAN : "offers"
    ROOM_TYPE ||--o{ ROOM_NIGHT : "inventory per date"
    RATE_PLAN ||--o{ RATE_NIGHT : "price per date"
    ROOM_TYPE ||--o{ RATE_NIGHT : "priced for"
    HOLD }o--|| ROOM_TYPE : "reserves"
    BOOKING ||--o| HOLD : "created from"
    BOOKING ||--o{ BOOKING_VERSION : "history"
    PROPERTY {
        bigint property_id
        int shard_id
        string time_zone
        string currency
        string supply_mode
    }
    ROOM_NIGHT {
        bigint property_id
        int room_type_id
        date stay_date
        int capacity
        int overbook_limit
        int sold
        int held
        bool stop_sell
        bigint version
    }
    RATE_NIGHT {
        bigint property_id
        int rate_plan_id
        int room_type_id
        date stay_date
        int occupancy
        bigint amount_minor
        int min_los
        bool closed_to_arrival
    }
    HOLD {
        string hold_id
        date checkin
        date checkout
        int quantity
        timestamp expires_at
        string state
    }
    BOOKING {
        string booking_id
        bigint property_id
        bigint guest_id
        string state
        string idempotency_key
        json price_snapshot
        json policy_snapshot
    }
```

- **`room_night`** is the inventory: one row per (property, room type, local date). `capacity` is what
  we may sell (physical rooms for native properties; derived from the supplier's "rooms to sell" for
  connected ones, see section 7.6), `overbook_limit` is the policy allowance, `sold` and `held` are counters. `stay_date` is a
  **local calendar date in the property's time zone**, not a timestamp; "the night of 12 June" does
  not move when the guest's device is in another zone.
- **`rate_night`** holds prices and restrictions per rate plan, room type, date and occupancy.
  Restrictions (minimum and maximum length of stay, closed to arrival, closed to departure) are
  attributes of the *rate*, because hotels set them per rate plan.
- **`hold`** and **`booking`** record intent and outcome. A booking stores a **snapshot** of every
  nightly price, tax, fee, FX rate and the cancellation policy text and rules as they were when the
  guest agreed. Later rate changes must never change what a booked guest owes.
- **`booking_version`**: modifications create a new version rather than editing in place, so support,
  finance and the hotel can always see what was agreed and when.
- **Store choice**: a relational database sharded by `property_id`. Every row a booking needs (the
  nights, the rates, the hold, the booking) lives on the property's shard, so a multi-night hold is a
  single-shard transaction. See [relational databases](../building-blocks/databases-relational.md) and
  section 7.10.

## 6. High-level design

```mermaid
flowchart LR
    G["Guests: web and apps"] --> GW["API gateway<br/>auth, rate limits"]
    MS["Metasearch and<br/>partner APIs"] --> GW
    GW --> SR["Search service<br/>geo + dates + filters"]
    SR --> IDX[("In-memory availability<br/>and price index")]
    GW --> OF["Offer service<br/>live price + rules"]
    OF --> RC["Rate cache<br/>seconds TTL"]
    OF --> RR[("Inventory read replicas")]
    GW --> BK["Booking service<br/>holds, saga orchestrator"]
    BK --> INV[("Inventory and booking DB<br/>sharded by property_id")]
    BK --> PAY["Payment service"]
    PAY --> PSP["Payment processors"]
    CM["Channel managers<br/>and PMSs"] --> SUP["Supply gateway<br/>ARI in, reservations out"]
    SUP --> INV
    BK -->|"reservation events"| OB[["Outbox and event log"]]
    INV -->|"CDC"| OB
    OB --> IU["Index updaters"]
    IU --> IDX
    OB --> SUP
    OB --> NOTIF["Notifications<br/>email, push"]
    SWEEP["Hold sweeper"] --> INV
    RECON["Reconciliation jobs<br/>channel, payment"] --> INV
```

**Search path.** The search service resolves the destination to a geographic area (see
[proximity service](proximity-service.md)), takes candidate properties from the in-memory index,
keeps those available on *every* night of the stay whose restrictions allow this arrival date and
length of stay, computes an indicative total, ranks, and returns a page. Nothing on this path touches
a database. The results are marked indicative.

**Offer path.** When a guest opens a property, or when the first page of results is re-priced, the
offer service computes live offers from read replicas and the rate cache: availability per night,
nightly prices for the occupancy, restrictions, taxes and fees, FX conversion, and the cancellation
policy. It returns **signed offers** that expire in minutes.

**Booking path.** The booking service verifies the offer signature, places a hold with a single-shard
transaction on the property's primary, runs the payment step for the offer's payment model, converts
the hold into a booking, and publishes a reservation event through a transactional
[outbox](../distributed/distributed-transactions.md#the-dual-write-problem-and-the-transactional-outbox).
The supply gateway delivers it to the connected hotel; notifications go to the guest.

**Supply path.** Channel managers push ARI deltas. The supply gateway validates, orders and applies
them to the property's shard; change data capture carries every inventory and rate change to the
index updaters, which refresh the search index within seconds.

```mermaid
sequenceDiagram
    participant G as Guest
    participant B as Booking service
    participant D as Property shard (primary)
    participant P as Payment service
    participant O as Outbox / event log
    participant S as Supply gateway
    participant H as Hotel PMS or channel manager
    G->>B: POST /holds offer_id (Idempotency-Key)
    B->>D: txn: lock nights, held += 1 if within limit, insert hold
    D-->>B: hold h_301, expires in 15 min
    G->>B: POST /bookings hold h_301, accepted_total (Idempotency-Key)
    B->>D: insert booking PENDING (unique idempotency key)
    B->>P: authorize or tokenize, key = booking_id
    P-->>B: authorized
    B->>D: txn: hold ACTIVE to CONFIRMED, held -= 1, sold += 1, booking CONFIRMED, outbox row
    D-->>B: committed
    B-->>G: CONFIRMED, confirmation code
    O->>S: reservation.created b_7731 v1
    S->>H: deliver reservation
    H-->>S: acknowledged
    Note over S,H: no ack within minutes: retry, then alert the property by another channel
```

## 7. Deep dives

### 7.1 The inventory model: counters per room type per night

There are two ways to model hotel inventory:

| Model | Row | Booking a 3-night stay | Fits |
|---|---|---|---|
| **Per-night counters** | (room type, date) → capacity, sold, held | Check and increment 3 counters atomically | Hotels, where guests book a room type |
| **Individual rooms** | (room id, date) → free or booked | Find one room free on all 3 nights, mark 3 rows | Rentals (the unit *is* the room), hotels selling specific rooms |

Hotels sell room types, not room numbers, and the front desk assigns a room at check-in. That makes
counters the natural model, and it is also the one channel protocols speak: availability
notifications carry a count of rooms to sell per room type and date range
([Booking.com, `OTA_HotelAvailNotif`](https://developers.booking.com/connectivity/docs/ota-hotelavailnotif)).
A single-unit rental is the same model with `capacity = 1`.

**Why per-night counts are enough.** A stay needs the *same* physical room every night, while the
counters check each night independently. Is it possible that every night has a free count but no
single room is free for the whole stay? Not if the rooms are interchangeable and assigned well. Stays
are intervals on a line, and for intervals the minimum number of rooms that lets every guest keep
**one room for the whole stay** equals the maximum number of stays that overlap on any one night (the
classic interval-partitioning result; interval graphs are perfect). The assignment that achieves it
goes in order of arrival date, each guest taking any room that is free on their first night. That
room is free for the whole stay, because every stay placed before it started on or before that night.
The rule needs no knowledge of later bookings, so assigning rooms at check-in (or the day before), as
hotels do, is enough.

The guarantee has conditions, and each one can fail:

- **Assignment out of arrival order.** Pinning a room at booking time breaks it. With two rooms, stays
  on nights 1–2 and 3–4 placed in different rooms leave no single room for a stay on nights 2–3,
  although no night has more than two guests.
- **Rooms that are not interchangeable.** A guaranteed accessible room, a connecting pair or a
  promised bed type turns assignment into a matching problem, and per-type counts no longer prove it
  can be solved. Sell such rooms as their own room type (or a sub-count) if the promise is firm.
- **Rooms out of service for part of a range.** The available rooms then differ per night, and a
  count per night does not say which room is free on all of them.

When one of these bites, the hotel moves a guest between rooms mid-stay or upgrades them. Treat that
as an operational exception, not a reason to model individual rooms.

**Rows per stay.** A stay from check-in date \( a \) to check-out date \( b \) occupies nights
\( a, a+1, \ldots, b-1 \): the check-out date itself is not reserved. Every off-by-one bug in this
domain comes from forgetting that.

**Past dates** are moved to an archive table nightly; the working set is the next 365 nights.

### 7.2 Concurrency control for multi-night stays

All nights of a stay must be reserved **all or nothing**. Because every night of a property lives on
one shard, this is a local transaction. Three ways to write it:

=== "Conditional update (recommended)"

    ```sql
    BEGIN;
    -- lock the nights in date order, so overlapping stays cannot deadlock
    SELECT stay_date FROM room_night
     WHERE property_id = :p AND room_type_id = :rt
       AND stay_date >= :checkin AND stay_date < :checkout
     ORDER BY stay_date
       FOR UPDATE;

    UPDATE room_night
       SET held = held + :qty, version = version + 1
     WHERE property_id = :p AND room_type_id = :rt
       AND stay_date >= :checkin AND stay_date < :checkout
       AND NOT stop_sell
       AND sold + held + :qty <= capacity + overbook_limit;
    -- rows updated must equal the number of nights; otherwise ROLLBACK and report the failing nights

    INSERT INTO hold (hold_id, property_id, room_type_id, checkin, checkout, quantity, expires_at, state)
    VALUES (:hold, :p, :rt, :checkin, :checkout, :qty, now() + interval '15 minutes', 'ACTIVE');
    COMMIT;
    ```

    The `WHERE` clause is the availability check and the write in one statement, so there is no
    window between reading and writing. The explicit `SELECT ... FOR UPDATE ORDER BY stay_date`
    matters: a multi-row `UPDATE` locks rows in whatever order the plan scans them, and two
    overlapping stays locking in different orders can deadlock. Every other path that touches several
    nights (confirmation, the hold sweeper, cancellation, modification, supply updates) must take the
    night locks in the same date order. PostgreSQL detects a deadlock and aborts one of the
    transactions, so a path that forgets shows up as retries and latency, not as corrupt counts. A
    table constraint is the safety net:

    ```sql
    ALTER TABLE room_night ADD CONSTRAINT counts_non_negative CHECK (sold >= 0 AND held >= 0);
    ALTER TABLE room_night ADD CONSTRAINT within_limit CHECK (sold + held <= capacity + overbook_limit);
    ```

    With the constraint, a buggy code path that forgets the `WHERE` condition fails loudly instead of
    overselling.

=== "Optimistic versioning"

    Read the nights with their `version`, do any amount of logic (choose among room types, apply
    package rules), then write with `WHERE version = :read_version` for each night, all in one
    transaction. Zero rows on any night means someone else changed it: retry from the read. This fits
    when the decision needs application logic between read and write and conflicts are rare, which is
    true for almost every hotel-night. Under contention, retries waste work.

=== "Pessimistic locks only"

    `SELECT ... FOR UPDATE`, check the counts in application code, update, commit. Correct, and simple
    to reason about. The rule is the same as for every lock: hold it for milliseconds inside one
    transaction, never across a payment call or user think time. That is what holds are for.

**The supply-side twist.** The `within_limit` constraint protects the booking path, but it would also
reject a supplier update that leaves fewer rooms than we have already sold (the hotel pushes 0 rooms
to sell because it sold its last room elsewhere, while one of our bookings has not reached it yet).
The supplier's number is the truth for connected inventory, so rejecting it is wrong. The supply path
therefore writes the raw value into a `supplier_count` column, derives `capacity` from it (section
7.6 explains why that is not simply a copy), and clamps the result to at least `sold + held -
overbook_limit` so the row stays valid. When the clamp applies, the row is flagged oversold,
`stop_sell` is set, and a reconciliation event is raised.

**Is the single row per night a hot spot?** Every booking for a room type on a date serializes on one
row. Section 3 puts the worst realistic rate at tens of updates per minute per row, against a capacity
of ~200 per second with short transactions. It is fine, and simpler than any alternative. It stops
being fine in a few cases, and each has a known fix:

| Case | Why it is hot | Fix |
|---|---|---|
| A flash deal: "1,000 rooms at 50% off" across a chain, one shared pool | Thousands of buyers on one counter | Split the pool into sub-allotments (sharded counters) and route buyers randomly; see [e-commerce checkout](ecommerce-checkout.md#72-never-oversell-even-on-a-hot-sku) |
| A city-wide event block (a conference's negotiated allotment) | Every attendee books the same block | Same: sub-allotments, or a per-block single-writer allocator |
| A 3,000-room resort, peak date | Many room types, still modest per row | Nothing; measure |

**Why not a distributed lock or Redis?** The database row already is the lock, and it is transactional
with the counters. A lock service adds a failure mode (a lock holder that pauses past its lease)
without adding safety; see [distributed locks](../building-blocks/distributed-locks.md).

### 7.3 Holds and expiry with counters

A hold reserves rooms for the minutes a guest spends on the payment page (including a possible 3-D
Secure challenge). Fifteen minutes is a reasonable default, extended by a short grace when payment
starts.

The ticket-booking design expires holds **lazily**: a seat row carries its own `hold_expires_at`, and
any writer can treat an expired hold as free. **A counter row cannot do that by itself.** The `held`
column says "2 rooms are held" but not which holds or until when, so the row cannot tell that one of
them expired. Expiry has to go through the hold rows. The options:

| Option | How | Cost |
|---|---|---|
| **Sweeper plus hold ledger (chosen)** | `held` counter on the night row; a `hold` row per hold with `expires_at`; a sweeper releases expired holds every few seconds | Expired holds block inventory until the next sweep (seconds) |
| Targeted sweep on write (add-on) | A hold attempt that fails on a night first expires the overlapping expired holds for that room type (same conditional transition as the sweeper), then retries once | Needs an index on holds by property, room type and dates; worth it only where the last room is contested |
| Compute on read | Availability = capacity − sold − SUM(quantity of active, unexpired holds) | Every check scans holds; the hot path gets slower |
| Per-unit rows | Model each room as a row with its own expiry (the seat model) | Loses the counter model; one row per room instead of per room type, tens of times more rows for hotels |

**Exactly-once release.** The sweeper and the booking confirmation can race for the same hold. The
hold row is the arbiter: each side makes a conditional state transition, and only the winner touches
the counters.

```sql
-- sweeper, one transaction per hold
UPDATE hold SET state = 'EXPIRED'
 WHERE hold_id = :h AND state = 'ACTIVE' AND expires_at < now();
-- if 1 row: UPDATE room_night SET held = held - :qty ... for each night of the hold

-- confirmation, one transaction
UPDATE hold SET state = 'CONFIRMED'
 WHERE hold_id = :h AND state = 'ACTIVE';
-- if 1 row: held -= qty, sold += qty for each night, booking -> CONFIRMED, outbox row
-- if 0 rows: the sweeper released it; try to hold the same nights again, else fail and void the payment
```

The confirmation deliberately does **not** check `expires_at`. A payment that succeeds a few seconds
after the hold's expiry, before the sweeper has run, finds the hold still `ACTIVE` and its rooms still
counted in `held`, so converting it is safe: nobody else could have taken those rooms. Expiry is only
the sweeper's permission to release. If the confirmation also required `expires_at >= now()`, that
late payment would fail and its re-hold would compete with its own unreleased hold. Once the sweeper
has won, the booking must take the nights again through the normal conditional update, and if they
are gone, the saga voids the authorization (section 7.4).

The sweeper uses the database clock (`now()`), not application clocks, so every writer agrees on
expiry (see [time and clocks](../distributed/time-clocks.md)). If the sweeper stops, holds stay
counted as held: inventory looks more sold than it is. That is safe (no oversell) but costs sales, so
alert on the age of the oldest expired-but-active hold.

**Abuse.** Holds are free to create, so cap active holds per account and per payment instrument, or a
bot can hold a hotel's last rooms for every high-demand night.

### 7.4 Idempotent booking: the reservation and payment saga

A booking spans our database, a payment processor and, for connected hotels, the hotel's system. No
transaction covers all three, so it is a [saga](../distributed/distributed-transactions.md#sagas) with
compensations, and every step is idempotent.

1. **Create the booking record** with the client's idempotency key under a unique constraint
   `(client_id, idempotency_key)`. A retry finds the existing booking and returns its current state
   instead of starting again. Store and read these keys on the primary only: a retry that reads a
   lagging replica and finds nothing will book twice, the failure Airbnb's payments team describes in
   its Orpheus write-up (see [Airbnb](../real-world/airbnb.md#orpheus-idempotency-for-payments)).
2. **Payment step** by payment model, with `booking_id` as the processor's idempotency key
   (see [payment system](payment-system.md#72-idempotency-end-to-end)):
    - *Pay now*: authorize the full amount.
    - *Pay later*: save a payment token now and charge at the free-cancellation deadline. Card
      authorizations expire after days (about 7 for a typical online payment; up to about 30 with
      the extended authorization card networks allow lodging merchants), so a hold on funds cannot
      cover a stay months away
      ([Stripe, place a hold on a payment method](https://docs.stripe.com/payments/place-a-hold-on-a-payment-method)).
    - *Pay at property*: validate the card and pass a guarantee to the hotel; no money moves through
      us.
3. **Confirm inventory**: the conditional hold transition from section 7.3, plus `sold += qty`, the
   booking state change and an outbox row, in **one local transaction**.
4. **Capture** (pay now). If capture fails after confirmation, retry from a durable queue; the booking
   stays confirmed and the reconciliation job chases the money.
5. **Deliver the reservation** to the hotel for connected properties, at least once, until
   acknowledged.
6. **Notify** the guest.

Compensations: if step 3 fails (hold expired and the nights are gone), void the authorization and tell
the guest. If step 5 ends in a rejection from the hotel ("no rooms"), the booking enters the oversell
path of section 7.5. The ordering **authorize → confirm inventory → capture** means the worst steady
state is "authorized then voided", never "charged without a room".

```mermaid
stateDiagram-v2
    [*] --> Held: hold placed
    Held --> Pending: booking requested
    Held --> Expired: sweeper, no booking
    Pending --> Confirmed: payment ok and hold converted
    Pending --> Failed: payment declined or nights lost
    Confirmed --> Delivered: hotel acknowledged
    Confirmed --> Relocating: hotel rejects, oversold
    Delivered --> Modified: date or guest change
    Modified --> Delivered: hotel acknowledged new version
    Delivered --> Cancelled: guest or hotel cancels
    Delivered --> NoShow: guest did not arrive
    Delivered --> Completed: checked out
    Relocating --> Cancelled: guest moved to another hotel
    Expired --> [*]
    Failed --> [*]
    Cancelled --> [*]
    NoShow --> [*]
    Completed --> [*]
```

**Ambiguous timeouts.** If the authorization call times out, do not retry with a new key and do not
assume failure. Query the processor by the same key, or retry with the same key, which is safe by
construction.

### 7.5 Overbooking as a deliberate policy

Concert seats are specific objects, so ticketing forbids overselling absolutely. Hotel rooms are
interchangeable within a type, and a predictable share of guests cancel late or never arrive. An empty
room tonight is revenue lost forever, so hotels **overbook on purpose** and handle the rare excess by
"walking" a guest: paying for a comparable room at a nearby hotel, transport and often a gesture.

**Choosing the limit is a marginal calculation.** Let \( C_w \) be the cost of walking a guest and
\( C_e \) the margin lost on an empty room, and let \( N \) be tonight's no-shows. Overbooking by one
more room gains \( C_e \) when \( N \ge k \) and costs \( C_w \) when \( N < k \). Keep adding rooms
while

$$
P(N \ge k) \ge \frac{C_w}{C_w + C_e}
$$

Sheryl Kimes works through this for a hotel with a walk cost of \$300 and an empty-room cost of
\$100: the ratio is 0.75, the hotel sees two or more no-shows 75% of the time, so it overbooks by two
rooms; at a walk cost of \$500 the answer drops to one
([Kimes, eCornell](https://ecornell-impact.cornell.edu/the-cheapest-and-best-approach-to-overbooking/)).
She notes the simple method ignores multi-night stays and the number of arrivals; real revenue systems
forecast per date from cancellation and no-show history.

**What the platform does with it.**

- `overbook_limit` is stored per property, room type and date, set by the property (or its revenue
  system), capped by platform policy (for example no more than 5% of physical rooms), and it is part
  of the conditional update in section 7.2. The check becomes `sold + held + qty <= capacity +
  overbook_limit`.
- Native rentals get `overbook_limit = 0`, always. One unit cannot be walked around.
- **Oversold is a first-class state** with a workflow: detect (a supply update that leaves fewer rooms
  than we have sold, the clamp in section 7.2; a hotel rejecting a delivered reservation; or, on the
  day, more guests arriving than rooms), choose whom to move (by policy, not by the database's
  luck: loyalty status, stay length, rate paid), offer relocation at equal or better quality,
  compensate, and record the cost against the property. Measure the **walk rate** per 10,000 room
  nights; a rising number means a forecast or a channel sync is broken.

### 7.6 One room, many sellers: channel managers and OTAs

A typical independent hotel sells the same rooms through its own website, two or three large OTAs,
a few wholesalers and sometimes a global distribution system. It cannot update each one by hand, so a
**channel manager** sits between the PMS and the channels: the PMS holds the truth, the channel
manager pushes availability, rates and restrictions (ARI) to every channel and pulls reservations back.
The message shapes are largely standardized by the [OpenTravel Alliance](https://opentravel.org/)
(`OTA_HotelAvailNotifRQ` for availability and restrictions, `OTA_HotelRateAmountNotifRQ` for prices,
`OTA_HotelResNotifRQ` for reservations), each channel implementing its own dialect.

```mermaid
sequenceDiagram
    participant PMS as Hotel PMS
    participant CM as Channel manager
    participant A as OTA A
    participant B as OTA B
    Note over PMS,B: 1 double room left for 12 June, all channels show 1
    A->>A: guest 1 books (A's count 1 to 0)
    B->>B: guest 2 books (B's count still 1)
    A-->>CM: reservation (pulled within ~20 s)
    CM->>PMS: reservation 1, PMS count 0
    CM->>B: rooms to sell = 0
    B-->>CM: reservation 2
    CM->>PMS: reservation 2, PMS count -1, oversold
    Note over PMS: walk or relocate one guest
```

**The window.** Two sales of the last room conflict whenever the second happens before the first
channel's reservation has reached the hotel and the resulting closure has reached the other
channels. Booking.com's troubleshooting guide shows the timing from the channel's side: a
reservation made at 09:20:00 waits in a queue to be pulled, the provider, not yet aware of it, closes
the room at 09:20:25, and pulls the reservation at 09:20:45, which now counts as an overbooking of a
closed room. The guide says this cannot be ruled out entirely and recommends pulling reservations
every 30 seconds or less to narrow it
([Booking.com, troubleshooting overbookings](https://developers.booking.com/connectivity/docs/con-faq-reservations-troubleshooting-overbookings)).
Call that window \( W \). If the other channels sell this room type and night at rate
\( \lambda \), the chance of a conflicting sale during the window is roughly

$$
P(\text{oversell}) \approx 1 - e^{-\lambda W}
$$

For a popular hotel selling that night at one booking per 10 minutes across other channels
(\( \lambda = 1/600 \text{ s}^{-1} \)) and \( W = 60 \) s, \( \lambda W = 0.1 \) and the risk is about
10% **per last-room event**. Calendar sync through iCal feeds, common for rentals, has a far longer
window: Airbnb's help pages say imported calendars update automatically every 3 hours
([Airbnb Help, calendar sync](https://www.airbnb.com/help/article/99)), which at the same booking rate
gives \( \lambda W = 18 \), near-certain conflict on a busy unit. This is why serious multi-channel
sellers use API connectivity, not calendar feeds.

**Distribution models**, from most efficient to safest:

| Model | How it works | Oversell risk | Utilization |
|---|---|---|---|
| **Free sell / shared pool** | Every channel sells against the last pushed "rooms to sell" | The window above, on every last room | Highest |
| **Buffered free sell** | Close a channel when remaining ≤ k (for example k = 1 on low-priority channels) | Lower, concentrated on high-priority channels | Slightly lower |
| **Allotments** | Each channel gets a fixed block, released back to the pool at a cut-off (for example 7 days before arrival) | None within the block | Lower; unsold blocks sit idle until release |
| **Live availability check** | The channel calls the hotel's system to confirm before accepting | Nearly none | High, but the hotel system is now on every booking's critical path |

**Applying inbound ARI correctly** is where a platform earns or loses trust:

- **Deltas, idempotently.** Channel APIs expect changes, not full refreshes. Booking.com's
  documentation says to "send only changes" and to group updates by hotel and month
  ([Booking.com, `OTA_HotelAvailNotif`](https://developers.booking.com/connectivity/docs/ota-hotelavailnotif)),
  and Google's hotel API treats each `OTA_HotelAvailNotifRQ` as a delta
  ([Google Hotel Center, ARI availability](https://developers.google.com/hotels/hotel-prices/xml-reference/ari-avail)).
  "Delta" means only the changed dates and fields are sent; the values themselves are **absolute**
  ("rooms to sell = 7", not "−1"). That is what makes a re-sent message idempotent, and also what
  makes the next race possible. Store the last applied source sequence per (property, room type, rate
  plan) and per field; drop an update older than what is stored.
- **Remaining counts and the lost-decrement race.** A supplier's "rooms to sell" is a *remaining*
  count: it already excludes the reservations the supplier has processed, ours included. So it cannot
  be copied into `capacity` with all of our `sold` subtracted again; that would count our bookings
  twice. Nor can it be taken at face value. The hotel says 1 room left; we sell it locally; before the
  hotel's system has processed our reservation it re-sends "1 room to sell" (for example because a
  rate changed and it re-pushed the whole month). The absolute value overwrites our decrement, the room
  reopens, and we can sell it again. The fix is to interpret the supplier's count **as of the
  reservations it has seen**: effective availability = supplier count − our bookings the supplier has
  not yet reflected. Storing `capacity = supplier_count + (our sold that the supplier has reflected)`
  gives exactly that, and leaves the check in section 7.2 unchanged. Treat a booking as reflected once
  the supplier has acknowledged it **plus a short grace period**: a channel manager can acknowledge a
  reservation before the PMS has applied it and recomputed its count. Subtracting a little too long
  undersells for seconds; stopping too early reopens the room.
- **Periodic full reconciliation.** Deltas drift. A nightly job compares our view with the supplier's
  (where the API allows reading it back) and with the list of reservations the supplier acknowledged,
  and alerts on mismatches.
- **Reservation delivery is a queue, not a call.** Retry with backoff, deduplicate on the supplier
  side by booking ID and version, and escalate unacknowledged reservations to a human channel (phone,
  email to the property) before the guest's arrival.

### 7.7 Search versus booking consistency

Search reads a **derived, eventually consistent index**; booking writes the **source of truth**. The
system is correct because the booking path never trusts the index.

**The index.** For each sellable unit and night: available count, minimum price per occupancy in the
property currency, and restriction flags. Built from change data capture on the inventory and rate
tables through the outbox, applied by index updaters, and periodically rebuilt from a snapshot to
repair drift (the usual pattern in [keeping search in sync with the source of
truth](../building-blocks/search.md#keeping-search-in-sync-with-the-source-of-truth)). A query:

1. Geo lookup: candidate properties in the area (geohash or S2 cells; see
   [geospatial indexing](../building-blocks/geospatial.md)).
2. Date filter: for each candidate, AND the availability of every night in \( [a, b) \). With bitsets
   per unit (1 bit per night), a 3-night check is a mask and compare.
3. Restriction filter: minimum stay, maximum stay, closed to arrival on \( a \), closed to departure on
   \( b \). These depend on the arrival date, so they cannot be pre-aggregated per night alone.
4. Indicative price: sum of nightly minimum prices for the occupancy; converted for display.
5. Rank, page, and live re-check of the page.

**Staleness budget.** CDC lag of a few seconds plus index update batching gives a p99 under 60 s. During
that window a search can show a sold-out property or a stale price. The offer service re-checks
against read replicas (lag of a second or two) and the hold re-checks against the primary. Airbnb
describes the same layering in its search system: the first retrieval phase uses the previous day's
price and availability features, and accurate pricing and availability checks are refreshed before
results are returned
([Abdool et al., 2026](https://arxiv.org/abs/2601.06873)).

**Measure the gap.** Track the share of displayed results that fail the live check, and the share of
holds that fail with `sold_out` or `price_changed`. Both are SLIs. A jump means the CDC pipeline is
lagging or an index updater is stuck, long before guests complain.

**Caching.** The search index *is* the cache, so there is no separate result cache with TTLs to
invalidate. The rate cache in front of the offer service is keyed by (property, rate plan, date
range) with a TTL of seconds and is invalidated by the same CDC stream (see
[caching](../building-blocks/caching.md#invalidation-the-hard-part)). Do not cache live offers
per guest: they depend on occupancy, currency, loyalty and the guest's market.

### 7.8 Rates, pricing and currency

**Rate plans.** A property sells each room type under several rate plans: a flexible rate, a
non-refundable rate, breakfast included, member rates, mobile rates, packages. Many are **derived**
from a base rate ("non-refundable = flexible − 10%"), so the platform stores the rule and computes the
price, rather than forcing the hotel to push every plan. Pricing models vary by occupancy and length
of stay; Booking.com's connectivity API distinguishes standard pricing (one price for up to the
maximum occupancy), derived pricing (offsets from a base occupancy's price), occupancy-based and
length-of-stay pricing
([Booking.com, rates and availability](https://developers.booking.com/connectivity/docs/ari)).
Length-of-stay pricing is the expensive one: a price per arrival date **per stay length** multiplies
the rate table by the number of lengths offered.

**Total price.**

$$
\text{total} = \sum_{d=a}^{b-1} \text{rate}(d, \text{occupancy}) + \text{taxes} + \text{fees}
$$

Taxes are per jurisdiction and come in several shapes: a percentage of the room price, a fixed amount
per person per night (city taxes), or a fixed amount per stay. Show the full total up front. Regulators
increasingly require it: the US FTC's Rule on Unfair or Deceptive Fees, published in January 2025 and in
force since 12 May 2025, makes it unlawful to advertise or show a price for short-term lodging without
clearly and conspicuously disclosing the total price, which must include mandatory fees such as
resort or cleaning fees; government taxes and optional extras may be shown separately
([Federal Register, 2025](https://www.federalregister.gov/documents/2025/01/10/2024-30293/trade-regulation-rule-on-unfair-or-deceptive-fees);
[16 CFR Part 464](https://www.ecfr.gov/current/title-16/chapter-I/subchapter-D/part-464)).
A total that grows at checkout also loses bookings.

**Dynamic pricing.** Prices change constantly: hotel revenue management systems reprice daily or more
often, and rental platforms suggest prices to hosts. Airbnb's Smart Pricing, for example, uses a
booking-probability model per listing-night, a regression model with a custom loss to suggest a price,
and personalization on top
([Ye et al., KDD 2018](https://www.kdd.org/kdd2018/accepted-papers/view/customized-regression-model-for-airbnb-dynamic-pricing)).
For the system, dynamic pricing means **rate updates are the dominant write stream** (section 3) and
prices can change between search and booking.

**Signed offers.** The offer ID encodes (or references) everything the price depended on: property,
room type, rate plan, nights, occupancy, nightly amounts, taxes, FX rate, policy ID and expiry, signed
with a server key. At hold time the booking service verifies the signature and re-checks availability
but **honors the quoted price until the offer expires**, even if the hotel changed the rate a minute
ago. That is a business decision (the platform or the hotel absorbs small differences) that removes a
whole class of "price changed" failures. After expiry, the guest is asked again.

**Currency.** Prices are stored in the property's currency as integers in minor units. Not every
currency has two decimals (the yen has none; several dinars have three), so the number of minor units
comes from [ISO 4217](https://www.iso.org/iso-4217-currency-codes.html), never from a hard-coded 100.
The guest sees a converted amount using an FX rate snapshot; the booking stores which rate was used.
If the guest pays in their own currency, the FX rate is **locked at booking** and recorded; refunds use
the original rate and amount, not today's.

### 7.9 Cancellations, modifications and refunds

**The policy is a contract.** A typical flexible policy reads "free cancellation until 18:00 on the day
before arrival, then the first night is charged". Three details make or break it:

- **Snapshot it** on the booking. The hotel may change the rate plan's policy tomorrow; this guest's
  terms do not change.
- **Evaluate deadlines in the property's time zone.** "18:00 the day before" means 18:00 in Lisbon, not
  on the server and not on the guest's phone. Store deadlines as instants computed at booking time
  from the property's zone rules, so a later time-zone database update cannot shift them silently.
- **Compute the refund from the snapshot and the cancellation instant**, with the server clock as the
  authority.

**Cancelling** is a state transition plus an inventory release in one transaction on the property's
shard:

```sql
UPDATE booking SET state = 'CANCELLED', cancelled_at = now()
 WHERE booking_id = :b AND state IN ('CONFIRMED', 'DELIVERED');
-- if 1 row: sold -= qty for each night from today (in the property's zone), in date order, plus outbox row
```

The conditional transition guarantees the nights are released once, however many times the request
is retried. The refund is a separate idempotent request to the payment service with a deterministic
key such as `b_7731-cancel-v1`, so a retry can never refund twice (entity-level idempotency; see
[distributed transactions](../distributed/distributed-transactions.md#idempotency-keys)). Refunds go
through the [payment system](payment-system.md#76-refunds-chargebacks-payouts-and-fraud-hooks), not a
direct processor call from the booking service.

**Modifications.** Extending a stay or changing dates at the same property is one transaction on one
shard: hold the new nights, release the nights no longer needed, write a new booking version with a
price delta. Changing room type is the same. Moving to a different property is a cancel plus a new
booking, orchestrated as a saga, where the new booking is confirmed **before** the old one is
cancelled, so the guest never ends up with neither.

**No-shows and early departures.** A no-show is charged per policy and its nights are in the past, so
nothing is released. An early departure releases the remaining future nights; the hotel decides
whether to charge them.

### 7.10 Sharding by property and going multi-region

**Shard key: `property_id`.** Everything the booking path needs for a property (its nights, rates,
holds, bookings) is on one shard, so holds, confirmations, cancellations and modifications are all
single-shard transactions. No query on the booking path needs two properties at once.

- **Mapping.** Use many logical shards (for example 4,096) mapped to physical database clusters
  through a directory, so a large chain or a hot property can be moved without rehashing everything;
  see [directory-based partitioning](../building-blocks/partitioning.md#directory-based-lookup-partitioning).
- **Other access paths** are secondary copies: "my bookings" is a `bookings_by_guest` table sharded by
  `guest_id`, fed from the outbox, eventually consistent within seconds. The confirmation page reads
  the booking by ID from the property's shard, so the guest sees their own booking immediately.
- **Size.** From section 3, ~250 GB of inventory plus ~0.7 TB of bookings per year. A handful of
  primaries would hold it; sharding is for write isolation (the ARI stream) and blast radius, not
  capacity.

**Multi-region.** Search is read-only and replicated to every region. The inventory for a property
has **one home region** that takes all its writes (see [home region and user
pinning](../patterns/multi-region-cells.md#home-region-and-user-pinning)):

- A guest in Tokyo booking a hotel homed in Frankfurt pays one cross-region round trip on the hold and
  one on the confirmation, a few hundred milliseconds, once per booking. That is acceptable; a double
  booking is not.
- Choose the home region near the property and its channel manager, because the ARI stream (100× the
  booking writes) comes from there.
- Replicate synchronously across zones within the home region and asynchronously to a standby region.
  On regional failover, the standby may miss the last seconds of bookings. Reconcile after failover
  from the payment processor's records and the outbox of the old region, and expect a small number of
  oversells to handle through the section 7.5 workflow. Fence the old primary (epoch numbers on
  writes) so a partitioned old region cannot keep selling.
- The alternative is a multi-region consensus database for inventory. It removes the failover gap but
  puts a cross-region quorum on every ARI write; at 2.7 × 10⁴ row writes per second that cost is paid
  on the largest stream for the benefit of the smallest.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks next |
|---|---|---|---|
| v1 | One chain, ~100 hotels | Monolith, one PostgreSQL, counters per room type per night, conditional updates, holds with a cron sweeper, search by SQL over the same tables | Search queries compete with bookings for the primary |
| v2 | 50K properties, a few OTAs connected | Read replicas for offers; a search index fed by CDC; outbox for reservation delivery; signed offers; idempotency keys; payment saga; ARI ingestion with sequence numbers | ARI bursts from revenue systems; index freshness; one primary |
| v3 | Millions of properties, global | Sharded by `property_id` with a directory; in-memory availability index replicated per region; home region per property; oversell detection and walk workflow; reconciliation jobs (channel, payment); per-channel distribution models | Channel sync quality becomes the dominant source of incidents; length-of-stay pricing multiplies rate storage |

The migration from v1 to v2 is mostly about moving search off the primary: build the index from CDC,
shadow-compare its results with SQL for a week, then switch. v2 to v3 is a sharding migration keyed
by property: dual-write per property, backfill, verify counters match, then flip the directory entry
one shard at a time.

## 9. Failure modes and mitigations

| Failure | Symptom | Detection | Mitigation |
|---|---|---|---|
| Two channels sell the last room | Hotel rejects a delivered reservation; a supply update leaves fewer rooms than sold | Rejections, oversold-row count | Buffered free sell on low-priority channels; lost-decrement fix; walk workflow; per-property walk-rate SLO |
| CDC or index updater lag | Search shows sold-out properties; many live-check failures | Index freshness lag; live-check failure rate | Alert on lag; offers re-check replicas; holds re-check primary; rebuild from snapshot |
| Hold sweeper stopped | Inventory looks sold out; conversion drops | Age of oldest expired active hold | Safe by construction (no oversell); restart; multiple sweepers with leases per shard |
| Payment timeout after authorization | Booking stuck in PENDING | PENDING age | Query processor by idempotency key; confirm or void; never retry with a new key |
| Reservation not delivered to hotel | Guest arrives, no record | Unacknowledged reservation age | Durable retries; escalate by phone or email to the property before arrival |
| ARI message out of order | Old count overwrites newer | Sequence regression counter | Per-field source sequence; drop stale updates |
| Supplier's count leaves fewer rooms than we sold | Constraint violation or silent oversell | Oversold flag | Separate `supplier_count`; capacity derived as of the reservations it has seen; clamp, stop sell, reconciliation event |
| Rate change between search and book | `price_changed` at hold | Rate of 409s | Signed offers honored until expiry |
| Cancellation deadline computed in UTC | Wrong refunds near midnight | Support tickets, refund audits | Deadlines computed in the property zone at booking and stored as instants |
| Home region outage | Bookings for its properties fail | Regional health | Fail over to standby; fence the old primary; reconcile the last seconds from payments and outbox |
| Revenue system floods ARI | Shard write latency up; index lag | ARI queue depth per property | Per-property rate limits and coalescing (last value wins per field within a short window) |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why |
|---|---|---|---|
| Inventory unit | Counters per room type per night | Individual room rows | Hotels sell room types; counters are what channels exchange; arrival-order assignment makes counts sound for interchangeable rooms |
| Concurrency control | Conditional update with ordered locks and CHECK constraints | Distributed lock; optimistic retries | Contention is low; the database row is already a transactional lock |
| Hold expiry | Hold ledger plus sweeper | Lazy expiry on rows | A counter row cannot expire lazily by itself; the sweeper is safe if it stops |
| Search data | In-memory index from CDC, live re-check of the page | Query the inventory database | 10⁴ searches/s × thousands of property-nights cannot hit a database |
| Price integrity | Signed offers honored until expiry | Re-price at booking and fail on change | Fewer failed bookings; the business absorbs small differences |
| Overbooking | Explicit per-date limit in the same check | Forbid it | Hotels do it anyway; making it explicit makes it measurable |
| Channel distribution | Free sell with buffers, allotments where needed | Live availability check on every sale | Live checks put the hotel's system on our critical path |
| Shard key | `property_id` | `guest_id` or region | Every booking transaction is then local |
| Multi-region | Home region per property, async standby | Multi-region consensus for inventory | Consensus taxes the ARI stream, which is 100× the booking writes |

!!! tip "Principal's lens"
    - **Name the real source of truth per property.** For native listings it is your database; for
      connected hotels it is the hotel's PMS, and your inventory is a cache with a write-back path.
      Most production incidents in this domain come from teams forgetting which one they are in.
    - **Oversell is a rate, so give it an SLO.** Walks per 10,000 room nights, per channel and per
      property, reviewed weekly. It tells you more about channel-sync health than any lag graph.
    - **Search and booking have different consistency contracts on purpose.** Write them down: search
      may be 60 s stale and must be fast; offers may be a few seconds stale; holds are exact. Then
      measure the gap between them.
    - **Money and time zones are where the subtle bugs live.** Integer minor units from ISO 4217,
      FX snapshots, refunds at the original rate, deadlines in the property's zone. None of them are
      hard; all of them are expensive to fix after a year of bookings.
    - **Don't build the flash-sale machinery by default.** Per-row contention is low. Put the effort
      into ARI ingestion, reconciliation and supplier tooling, where the load and the risk actually are.

## 11. Interview follow-ups

??? question "How does a 3-night booking avoid taking 2 nights and failing on the third?"
    All nights of a property live on one shard, so the hold is one local transaction: lock the night
    rows in date order, run one conditional `UPDATE` that increments `held` only where `sold + held +
    qty <= capacity + overbook_limit`, and commit only if the number of updated rows equals the number
    of nights. Otherwise roll back, and nothing was taken.

??? question "Why can't you expire holds lazily like seat holds?"
    A seat row records which hold owns it and when that hold expires, so any writer can treat an
    expired hold as free. A counter only records how many rooms are held, not by whom or until when.
    Expiry therefore goes through a hold ledger: a sweeper (optionally helped by a targeted sweep when a
    hold attempt fails) expires hold rows with a conditional state transition, so the sweeper and the
    confirmation cannot both act on the same hold. The confirmation does not check the expiry time: an
    expired hold that has not been swept still has its rooms counted, so converting it is safe.

??? question "The hotel says 1 room left, you sold it, and the hotel pushes '1 room left' again. What do you do?"
    The pushed count is an absolute *remaining* count, so it overwrites our local decrement. Treat it
    as of the reservations the supplier has seen: effective availability is the pushed count minus our
    bookings the supplier has not yet reflected. Stop subtracting a booking a short grace period after
    the supplier acknowledges it, because a channel manager can acknowledge before the PMS has applied
    the reservation. Without this, a routine rate re-push reopens a sold room.

??? question "How fresh does the search index need to be?"
    Fresh enough that live-check failures stay rare, not perfectly fresh. A p99 under 60 s keeps the
    share of stale results small because most property-nights change far less often than that. The
    booking path never trusts the index: the offer service re-checks replicas and the hold re-checks
    the primary.

??? question "How would you choose the overbooking limit for a date?"
    Forecast the distribution of no-shows and late cancellations for that date, then add rooms while
    the probability of at least \( k \) no-shows is at least \( C_w / (C_w + C_e) \), the walk cost over
    the walk cost plus the empty-room cost. Cap it by platform policy, set it to zero for single-unit
    rentals, and monitor the walk rate.

??? question "A guest changes dates from 12–15 June to 13–16 June. Walk through it."
    Same property, so one transaction on one shard: lock nights 12 to 15 in date order, release
    night 12, take night 15 with the same conditional update (checking the limit), write booking version 2 with the price delta and the
    original policy unless the new rate plan differs, and add an outbox row for the hotel. If night 15
    is not available, the transaction rolls back and version 1 stands unchanged.

??? question "Why not make inventory multi-region active-active?"
    Two regions accepting holds on the same night would need cross-region consensus on every write
    to avoid double selling, and the largest write stream is supplier updates, not bookings. A home
    region per property keeps every write local to one region at the cost of one cross-region round
    trip per booking for distant guests, which is cheap because bookings are rare.

??? question "What changes for a vacation-rental-only platform?"
    Capacity is always 1 and overbooking is off, so the counter model degenerates to a per-night
    boolean, and any oversell is a failure rather than a policy. Channel sync is the bigger risk,
    because hosts often connect calendars through iCal feeds with windows of hours; push API
    connectivity (or short-polling with immediate closures) and a cleaning-gap rule (block a night
    between stays) matter more than database concurrency.

## References

- Booking.com Connectivity, [Rates and availability overview](https://developers.booking.com/connectivity/docs/ari),
  [`OTA_HotelAvailNotif`: create or update inventory and restrictions](https://developers.booking.com/connectivity/docs/ota-hotelavailnotif),
  [Retrieving new reservations](https://developers.booking.com/connectivity/docs/reservations-api/retrieving-new-reservations-ota),
  and [Troubleshooting overbookings](https://developers.booking.com/connectivity/docs/con-faq-reservations-troubleshooting-overbookings).
- Google Hotel Center, [`OTA_HotelAvailNotifRQ` reference](https://developers.google.com/hotels/hotel-prices/xml-reference/ari-avail) —
  delta semantics for availability and restrictions.
- [OpenTravel Alliance](https://opentravel.org/) — the message specifications most channel APIs build on.
- Airbnb Help, [Connect your Airbnb calendar to other websites](https://www.airbnb.com/help/article/99) — iCal sync
  every 3 hours.
- Abdool et al., [Applying Embedding-Based Retrieval to Airbnb Search](https://arxiv.org/abs/2601.06873) (2026) —
  stale price and availability in retrieval, refreshed before results are returned.
- Ye et al., [Customized Regression Model for Airbnb Dynamic Pricing](https://www.kdd.org/kdd2018/accepted-papers/view/customized-regression-model-for-airbnb-dynamic-pricing), KDD 2018.
- Chew and Khisti, [Avoiding Double Payments in a Distributed Payments System](https://medium.com/airbnb-engineering/avoiding-double-payments-in-a-distributed-payments-system-2981f6b070bb), Airbnb Engineering, 2019.
- Sheryl Kimes, [The cheapest and best approach to overbooking](https://ecornell-impact.cornell.edu/the-cheapest-and-best-approach-to-overbooking/), eCornell.
- Stripe, [Designing robust and predictable APIs with idempotency](https://stripe.com/blog/idempotency).
- ISO, [ISO 4217 currency codes](https://www.iso.org/iso-4217-currency-codes.html).
- US Federal Trade Commission, [Trade Regulation Rule on Unfair or Deceptive Fees](https://www.federalregister.gov/documents/2025/01/10/2024-30293/trade-regulation-rule-on-unfair-or-deceptive-fees),
  Federal Register, 10 January 2025, effective 12 May 2025 — total-price disclosure for short-term lodging;
  the [rule text, 16 CFR Part 464](https://www.ecfr.gov/current/title-16/chapter-I/subchapter-D/part-464)
  and the [FTC's FAQ on the rule](https://www.ftc.gov/business-guidance/resources/rule-unfair-or-deceptive-fees-frequently-asked-questions).
- Stripe, [Place a hold on a payment method](https://docs.stripe.com/payments/place-a-hold-on-a-payment-method) —
  authorization validity windows, including extended authorization for lodging.
- PostgreSQL, [SELECT ... FOR UPDATE](https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE)
  and [CHECK constraints](https://www.postgresql.org/docs/current/ddl-constraints.html).
- Related on this site: [Ticket booking](ticket-booking.md), [Payment system](payment-system.md),
  [E-commerce checkout](ecommerce-checkout.md), [Distributed transactions](../distributed/distributed-transactions.md),
  [Search and inverted indexes](../building-blocks/search.md), [Caching](../building-blocks/caching.md),
  [Partitioning](../building-blocks/partitioning.md), [Multi-region and cells](../patterns/multi-region-cells.md),
  [Airbnb](../real-world/airbnb.md).
