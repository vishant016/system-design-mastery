# Design a Ride-Hailing Platform (Uber / Lyft)

!!! abstract "The problem in one minute"
    Riders request trips; the platform finds a nearby available driver within seconds, guarantees that a
    driver is never assigned two trips at once, tracks the trip in real time, prices it (including surge) and
    hands off to payments. Underneath are three distinct workloads: a **high-rate, ephemeral location stream**
    (every online driver reports position every few seconds) served from an in-memory **geospatial index**;
    a **low-rate, strongly consistent dispatch transaction** (offer, accept, assign); and **streaming analytics**
    for ETAs and surge. The architecture is regional by nature — a trip in São Paulo never needs data from
    Tokyo — so the system is sharded by city or region, which bounds blast radius and latency.

## 1. Clarify the problem

| Question | Why it matters | Assumed answer |
|---|---|---|
| Scale: drivers online, trips per day? | Location write QPS, dispatch rate | 1M drivers online at global peak; 20M trips/day |
| Location update frequency? | The dominant write load | Every 4 s from driver apps while online |
| Ride types (pool/shared, premium, delivery)? | Matching complexity | Single-rider trips; mention pooling as an extension |
| Matching strategy: nearest driver or optimized? | Algorithm and latency | Nearest by ETA, with batch optimization in dense areas |
| How fast must matching be? | Timeouts, offer flow | Rider sees an assigned driver within ~10 s typically |
| Pricing? | Surge pipeline | Upfront price with dynamic multiplier |
| Payments in scope? | Boundary | Hand off to a payment service; see [payment system](payment-system.md) |
| Global? | Regional architecture | Hundreds of cities on every continent |

## 2. Requirements

**Functional**

- Drivers go online/offline and stream their location.
- Riders see nearby cars and an ETA, get an upfront price, and request a trip.
- The system matches a request to a driver, who accepts or declines.
- Both parties see each other's live location during pickup and trip.
- Trip lifecycle: arrival, start, completion, cancellations, ratings.
- Fare computed at completion and charged through payments.

**Non-functional**

- **No double assignment**: a driver is on at most one active trip; a request maps to at most one driver.
- **Dispatch latency**: candidate search + offer in < 1 s; end-to-end match typically < 10 s.
- **Location freshness**: driver positions at most a few seconds old in the index.
- **Availability**: 99.99% for request/dispatch in each region; a region's failure must not affect others.
- **Durability**: trips and fares are financial records — never lost.

**Out of scope**: driver onboarding, background checks, support tooling, fraud ML internals, maps rendering.

## 3. Back-of-the-envelope estimates

**Location ingestion — the write-heavy part**

$$
\frac{10^{6}\ \text{drivers}}{4\ \text{s}} = 250{,}000\ \text{location updates/s at peak}
$$

- Payload ~100 bytes (driver_id, lat, lng, heading, speed, accuracy, timestamp, status) → 25 MB/s ingest.
- History for ETAs, fraud, receipts and disputes: 25 MB/s is the peak; averaged over the day (peak ≈ 2.5×
  average) it is ~10 MB/s × 10⁵ s ≈ **1 TB/day**, appended to a log and then cold storage.
- The **live index is tiny**: 1M drivers × ~200 bytes ≈ **200 MB**. It fits on one machine. You shard it
  for write throughput, availability and locality — not for memory.

**Trips — the transactional part**

- 20M trips/day → \( 2 \times 10^7 / 10^5 = 200 \) trip requests/s average; ~600/s at daily peak; New Year's Eve
  in big cities can be several times more.
- Each request triggers a candidate search, ETA calls for ~10–20 candidates, and one or more offers:
  ~600 searches/s and ~10K ETA computations/s at peak. Small numbers — but every one is latency-critical.
- Trip state transitions: ~10 per trip → 2,000–6,000 writes/s to the trip store. Easily handled by a sharded
  relational or NewSQL store.

**Rider-side reads**

- Riders with the app open see nearby cars refreshing every ~5 s. If 5M riders have the app open at peak,
  that is **1M "nearby cars" reads/s** — larger than the write rate. These are approximate and cacheable per
  map cell for a second or two.
- During trips, each party receives the other's location. Active trips: 20M trips × ~20 min (pickup + ride)
  / 1,440 min ≈ 280K on average, ~700K at peak (consistent with most, not all, of the 1M online drivers
  being busy). 2 × 700K every 4 s ≈ **350K pushes/s** over persistent connections.

!!! info "Two workloads, two consistency levels"
    Location: 250K writes/s, lossy is fine, last-write-wins, in memory. Dispatch: hundreds of transactions/s,
    must be exactly right, durable. Design them separately and never let the location path sit inside the
    dispatch transaction.

## 4. API design

```http
POST /v1/drivers/me/location           (or a message on the driver's persistent connection)
{ "lat": 37.7793, "lng": -122.4193, "heading": 90, "speed_mps": 8.2, "ts": 1766745600123,
  "status": "AVAILABLE", "seq": 98123 }

GET /v1/nearby?lat=37.78&lng=-122.42&product=standard
-> { "drivers": [ {"id_hash": "...", "lat": ..., "lng": ..., "heading": ...} ], "eta_s": 240 }

POST /v1/quotes      { "pickup": {...}, "dropoff": {...}, "product": "standard" }
-> { "quote_id": "q_91", "fare": {"amount": 1850, "currency": "USD"}, "surge": 1.4, "expires_at": "..." }

POST /v1/trips
Idempotency-Key: 5d1c0f2e-...
{ "quote_id": "q_91", "payment_method_id": "pm_3" }
-> 202 { "trip_id": "t_552", "state": "MATCHING" }

POST /v1/offers/o_77/accept     (driver)     -> 200 { "trip_id": "t_552" } | 409 { "reason": "offer_expired" }
POST /v1/trips/t_552/events     (driver)     { "type": "ARRIVED" | "STARTED" | "COMPLETED", "ts": ... }
POST /v1/trips/t_552/cancel     (either)
WS   /v1/stream                 -> trip state changes, counterpart location, offers
```

The `Idempotency-Key` on trip creation matters: riders on flaky networks tap twice, and the client retries.
Without it, you create two trips and dispatch two drivers. See [API design](../foundations/api-design.md).

## 5. Data model

| Data | Key | Store | Consistency | Notes |
|---|---|---|---|---|
| Live driver state | driver_id → (lat, lng, cell, status, ts, trip_id) | In-memory index, sharded by region/cell, replicated | Last-write-wins, seconds-fresh | Rebuilt from the stream on restart |
| Cell → drivers | H3 cell → set of driver_ids by status | Same in-memory index | Derived | Updated when a driver crosses a cell boundary |
| Driver dispatch state | driver_id → (status, current_offer, trip_id, version) | Strongly consistent store per region | Linearizable CAS | The double-assignment guard |
| Trip | trip_id → rider, driver, state, quote, timestamps, route | Sharded relational/NewSQL per region | Strong per trip | Financial record; event history kept |
| Location history | (driver_id, time) → points | Log (Kafka) → columnar/object store | Append-only | ETA training, fare disputes |
| Quotes | quote_id → price, surge, expiry | KV with TTL | Strong enough (single writer) | Locks price for the rider |
| Surge multipliers | (city, cell, product) → multiplier, ts | In-memory, broadcast | Eventual | Recomputed every minute or so |

## 6. High-level design

```mermaid
flowchart LR
    DA["Driver app"]
    RA["Rider app"]
    EDGE["Edge gateways<br/>persistent connections"]
    LOC["Location service"]
    GEO["Geo index<br/>in-memory, by H3 cell"]
    BUS["Location stream<br/>partitioned log"]
    DISP["Dispatch service<br/>matching + offers"]
    DSTATE[("Driver dispatch state<br/>CAS store")]
    TRIP["Trip service<br/>state machine"]
    TDB[("Trip DB")]
    ETA["ETA / routing service<br/>road graph + traffic"]
    PRICE["Pricing + surge"]
    PAY["Payment service"]
    AN["Stream analytics<br/>traffic, supply, demand"]

    DA --> EDGE
    RA --> EDGE
    EDGE --> LOC
    LOC --> GEO
    LOC --> BUS
    BUS --> AN
    AN --> PRICE
    AN --> ETA
    EDGE --> TRIP
    TRIP --> DISP
    DISP --> GEO
    DISP --> ETA
    DISP --> DSTATE
    TRIP --> TDB
    TRIP --> PRICE
    TRIP -->|"completed"| PAY
    TRIP -->|"push updates"| EDGE
```

**Location path.** Driver apps send updates every 4 s over a persistent connection to the nearest edge
gateway. The location service validates (sanity-check speed jumps, drop out-of-order `seq`), updates the
in-memory geo index for the driver's region and appends to a partitioned log. Consumers of the log compute
live traffic speeds, supply per cell, and store history.

**Request path.** The rider gets a quote (route, ETA, price with surge) and requests a trip with the quote and
an idempotency key. The trip service creates the trip in `MATCHING` and asks dispatch for a driver. Dispatch
queries the geo index for available drivers in nearby cells, computes road-network ETAs for the closest
candidates, picks the best, and **atomically reserves** that driver with a conditional write before sending an
offer. On accept, the trip moves to `DRIVER_ASSIGNED`; on decline or timeout, the reservation is released and
the next candidate is tried.

```mermaid
sequenceDiagram
    participant R as Rider app
    participant T as Trip service
    participant D as Dispatch
    participant G as Geo index
    participant E as ETA service
    participant S as Dispatch state store
    participant V as Driver app
    R->>T: POST trips with quote and idempotency key
    T->>T: create trip in MATCHING
    T->>D: find driver for trip t552
    D->>G: available drivers in k-ring of pickup cell
    G-->>D: 40 candidates
    D->>E: road ETA for nearest 15
    E-->>D: ETAs
    D->>S: CAS driver d9 from AVAILABLE v41 to OFFERED trip t552
    S-->>D: ok v42
    D->>V: offer t552, expires in 15 s
    alt driver accepts in time
        V->>D: accept offer
        D->>S: CAS d9 from OFFERED v42 to ON_TRIP t552
        S-->>D: ok v43
        D->>T: assigned d9
        T-->>R: driver assigned, ETA 4 min
    else decline or timeout
        D->>S: CAS d9 from OFFERED v42 to AVAILABLE
        D->>D: try next candidate
    end
```

## 7. Deep dives

### 7.1 Geospatial indexing

The query is "available drivers near point P, closest first", on data that changes every 4 seconds. A B-tree
on latitude alone cannot answer it efficiently; you need a spatial index that maps 2D proximity to
something you can look up.

| Index | Idea | Strengths | Weaknesses | Fit for ride-hailing |
|---|---|---|---|---|
| Geohash | Interleave lat/lng bits, base32 string; prefix = enclosing rectangle | Simple; works as a string key in any DB or Redis | Cells distort with latitude; neighbors across cell boundaries have unrelated prefixes; fixed grid | Fine for v1 and proximity search |
| Quadtree | Recursively split a square into 4 until each leaf has ≤ N points | Adapts to density (Manhattan vs desert) | Rebalancing as points move every 4 s is costly; in-memory tree structure | Better for static points |
| S2 (Google) | Project sphere onto cube faces, Hilbert curve; 64-bit cell ids in 31 levels | Good locality on the sphere; cell covering of arbitrary regions; ids are integers | Square cells of varying shape; neighbors less uniform than hexagons | Excellent general-purpose choice |
| H3 (Uber) | Hierarchical hexagonal grid, 16 resolutions | Every neighbor is equidistant; k-ring neighborhoods are natural; great for aggregation (surge, supply) | Hexagons don't perfectly nest (children approximate parents) | Built for this domain |

[H3](https://h3geo.org/) was open-sourced by Uber and is described in
[H3: Uber's Hexagonal Hierarchical Spatial Index](https://www.uber.com/blog/h3/); Google's equivalent is
[S2](https://s2geometry.io/). Hexagons matter because a hexagon's six neighbors all share an edge and are
equidistant from its center, so "expand by one ring" grows the search area uniformly — square grids have
diagonal neighbors at √2 the distance.

**Choosing a resolution** (from the [H3 resolution table](https://h3geo.org/docs/core-library/restable/)):

| H3 resolution | Average hexagon area | Average edge length | Use |
|---|---|---|---|
| 7 | ~5.2 km² | ~1.4 km | Surge and demand aggregation in suburbs |
| 8 | ~0.74 km² | ~530 m | Surge in dense cities; supply/demand features |
| 9 | ~0.105 km² | ~200 m | Driver indexing and pickup search |
| 10 | ~0.015 km² | ~76 m | Pickup spot snapping |

**The index.** For each region shard: a hash map `driver_id → state` and a map `cell → set(driver_id)` at
resolution 9. An update that stays in the same cell only overwrites the driver's state; crossing a cell
boundary moves the id between two sets. A search computes the k-ring around the pickup cell (k = 1 gives 7
cells ≈ 0.7 km², k = 2 gives 19 cells), unions the sets, filters by status and product, sorts by straight-line
distance, and widens k until enough candidates are found or a radius cap is hit.

Updating a hash map 250K times per second across a handful of shards is easy for in-memory structures. A
relational database with a spatial index is the wrong tool for the live index at this write rate; it is fine
for history and analytics. Redis GEO commands (sorted sets over geohash scores) are a reasonable v1–v2 choice.

### 7.2 Matching, dispatch and ETA

**Straight-line distance is a poor proxy.** A driver 300 m away across a river or on a highway going the wrong
way may be 10 minutes out. Dispatch therefore uses the geo index only to produce *candidates*, then ranks them
by **road-network ETA** from a routing service: a road graph with live edge speeds (derived from the
location stream of all drivers), a fast shortest-path algorithm (contraction hierarchies or similar
precomputation make continental graphs queryable in milliseconds), and an ML correction for systematic
errors (pickup difficulty, traffic lights, airports).

**Greedy vs batched matching.**

| Strategy | How | Pros | Cons |
|---|---|---|---|
| Greedy nearest | Each request takes the best available driver immediately | Lowest latency, simple | Locally optimal: may steal the only nearby driver from a request that arrives 1 s later |
| Batched (windowed) | Collect requests and drivers for 1–2 s, solve an assignment problem minimizing total ETA | Better global outcomes in dense areas | Adds a short delay; more complex |

Use greedy in sparse areas and short batching windows in dense ones. Either way, dispatch is a regional
service operating on that region's index.

**Offer flow.** Offer to one driver at a time with a 10–15 s timeout (offering to several simultaneously
produces races and bad driver experience). Pre-compute the next candidate while waiting. Track acceptance
rates to avoid repeatedly offering to drivers who decline.

### 7.3 Never assigning a driver twice

Double assignment happens when two dispatchers (two requests, or a retry) both read a driver as `AVAILABLE`
and both offer. The fix is to make the reservation a **single atomic compare-and-set** on the driver's
dispatch state in a linearizable store:

```sql
UPDATE driver_dispatch
   SET status = 'OFFERED', trip_id = :trip, offer_id = :offer, version = version + 1,
       offer_expires_at = now() + interval '15 seconds'
 WHERE driver_id = :driver AND status = 'AVAILABLE' AND version = :read_version;
-- 1 row updated  -> we own the offer
-- 0 rows updated -> someone else got there first; try the next candidate
```

Equivalent mechanisms: DynamoDB conditional writes, etcd/ZooKeeper transactions, or routing all dispatch
decisions for a driver to a single-threaded owner (an actor per driver, partitioned by `driver_id`) — the
single-writer principle. The same pattern guards the trip side: a trip moves `MATCHING → DRIVER_ASSIGNED`
only via a conditional write, and the accept CAS checks `offer_id = :offer AND offer_expires_at > now()`
(not just the status), so a late accept from a timed-out offer fails cleanly (`409 offer_expired`) even if
the sweeper has not yet released it.

Why not use the geo index's status? Because it is eventually consistent and lossy by design. The geo index
says who is *probably* available (for candidate generation); the dispatch state store decides who *is*. This
separation is the key insight: optimistic, cheap reads for search; a strongly consistent write for the
commit. See [consistency models](../distributed/consistency-models.md) and
[distributed transactions](../distributed/distributed-transactions.md).

Expired offers are reclaimed by a sweeper (or lazily on the next CAS that checks `offer_expires_at`), so a
crashed dispatcher cannot strand a driver in `OFFERED`.

### 7.4 The trip state machine

```mermaid
stateDiagram-v2
    [*] --> Requested
    Requested --> Matching: quote valid, payment preauthorized
    Matching --> DriverAssigned: driver accepts offer
    Matching --> NoDriversFound: candidates exhausted or timeout
    Matching --> CancelledByRider: rider cancels
    DriverAssigned --> DriverArrived: driver at pickup
    DriverAssigned --> Matching: driver cancels, re-dispatch
    DriverAssigned --> CancelledByRider: rider cancels, fee may apply
    DriverArrived --> OnTrip: trip started
    DriverArrived --> CancelledByDriver: rider no-show
    OnTrip --> Completed: driver ends trip
    Completed --> Paid: payment captured
    Completed --> PaymentFailed: capture declined
    PaymentFailed --> Paid: retry or new method
    NoDriversFound --> [*]
    CancelledByRider --> [*]
    CancelledByDriver --> [*]
    Paid --> [*]
```

Each transition is a conditional write (`WHERE state = :expected`) plus an appended trip event, so the
machine cannot skip or repeat states under retries, and the event history is the audit trail for disputes.
Transitions emit events that drive notifications, receipts, payouts and analytics ([event-driven
patterns](../patterns/event-driven.md)).

### 7.5 Surge pricing (high level)

Surge balances supply and demand per area in near real time:

1. Stream processors count **demand** (app opens with intent, quotes, requests) and **supply** (available
   drivers, drivers about to finish a trip nearby) per H3 cell at resolution 7–8 over a sliding window of a
   minute or two.
2. A pricing model maps the demand/supply ratio (and forecasts) to a multiplier, **smoothed** across time and
   neighboring cells so prices do not flicker or create sharp borders.
3. Multipliers are published to pricing servers every ~minute. A **quote** captures the price with an expiry,
   so the rider pays what they saw even if surge changes before dispatch.

Surge is eventually consistent and approximate by design; correctness lives in the quote, which is what the
rider agreed to. Guardrails (caps, emergency suppression) are policy, not engineering, but must be
implementable instantly.

### 7.6 Payments handoff

At request time, the trip service asks payments to **pre-authorize** an amount (the quote plus a buffer) so a
card failure is discovered before a driver drives to the pickup. At completion, the final fare is computed
from the quote (or metered distance/time for some products) and payments **captures** with an idempotency
key derived from `trip_id`, so retries never double-charge. Driver payouts are a separate, batched ledger
flow. Payment latency or outages must never block ending a trip: completion is recorded first, capture is
retried asynchronously, and failures move the trip to `PaymentFailed` for recovery. Details in the
[payment system](payment-system.md) case study; idempotency in [Stripe](../real-world/stripe.md).

### 7.7 Regional sharding

Ride-hailing is local: pickups, drivers, surge and traffic all live in one metro area. Shard the entire
real-time stack — geo index, dispatch, dispatch state, trip store for active trips — **by region (city or
group of cities)**. Each region is a cell with its own capacity and failure domain
([multi-region & cell-based architecture](../patterns/multi-region-cells.md)).

- **Routing**: the edge maps a request's pickup coordinates to a region via a static region polygon lookup.
- **Boundaries**: a pickup near a region boundary may need drivers from the neighbor. Either let regions
  overlap by a buffer (drivers indexed in both) or let dispatch query the neighbor's index read-only.
- **Hot regions**: a megacity may need to split into multiple shards by cell ranges within the region.
- **Global services** (accounts, payments, history) are separate and called asynchronously where possible, so
  a global dependency outage degrades features rather than stopping dispatch.

Inside a region, work can be spread across dispatch instances with consistent hashing over a gossip-based
membership list; Uber open-sourced a library for exactly this kind of application-layer sharding,
[Ringpop](https://github.com/uber-node/ringpop-node) (archived in 2020; read it for the idea, not as a dependency). See [Uber](../real-world/uber.md) for more on its
architecture's evolution.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks first |
|---|---|---|---|
| v1 | One city, 1K drivers | Monolith, Postgres + PostGIS, drivers poll for offers, `SELECT ... FOR UPDATE` on driver row | PostGIS update rate; polling latency |
| v2 | 50 cities, 50K drivers | Redis GEO for live index, persistent connections, separate dispatch and trip services, Kafka for location stream, CAS on driver state | Single global deployment is one blast radius; Redis single-thread hot spots in big cities |
| v3 | Global, 1M drivers | Region cells with H3 in-memory indexes, road-network ETA with live traffic and ML, batched matching in dense areas, surge pipeline, multi-region failover per cell | Cross-region features (airport queues, cross-border trips) and operational complexity |

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Geo index shard restarts | No candidates in that region for seconds | Index size drops | Replicas; rebuild from the next 4 s of updates (state self-heals) or replay the log tail |
| Location updates delayed | Stale positions, bad ETAs | Update age histogram | Drop stale drivers from candidates (age > 30 s); client buffers and sends latest only |
| Driver app offline mid-trip | Trip tracking stops | Missing heartbeats | Trip continues; reconcile route from buffered GPS points on reconnect; fare from route |
| Dispatcher crashes after reserving driver | Driver stuck in OFFERED | Offer age | Offer expiry with sweeper; CAS releases |
| Duplicate trip request | Two drivers dispatched | Same idempotency key | Idempotency key at trip creation |
| ETA service slow | Dispatch latency | p99 | Timeouts with fallback to distance-based ranking (worse but working) |
| Region-wide outage | No rides in that region | Health checks | Failover cell in another zone/region with replicated trip state; degrade to basic dispatch |
| GPS spoofing | Fraudulent trips/fares | Impossible speeds, mock-location flags | Sanity checks in ingestion, fraud models on history |
| Surge pipeline stalls | Stale prices | Multiplier age | Fall back to last value with decay to 1.0; quotes remain valid |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why / when to switch |
|---|---|---|---|
| Live index | In-memory H3 cells per region | Redis GEO / PostGIS | Redis/PostGIS are fine up to tens of thousands of updates/s |
| Location consistency | Last-write-wins, lossy | Durable, ordered per driver | Positions are superseded in 4 s; durability is for history only |
| Assignment guard | CAS on driver dispatch state | Distributed lock service | CAS is simpler and has no lock-holder failure mode |
| Matching | Greedy + batching in dense areas | Pure greedy | Batching adds 1–2 s for better global efficiency |
| Sharding | By region (cells) | Global by driver_id hash | Region sharding keeps queries local and contains failures |
| Transport | Persistent connections (WebSocket/HTTP2/QUIC) | Polling | Polling at 1M devices every few seconds wastes capacity and adds latency |

!!! tip "Principal's lens"
    - **Separate "probably true" from "must be true".** The location index can be lossy and stale because
      dispatch re-validates with a single atomic write. Many real-time systems become simple once you identify
      which tiny piece of state needs linearizability.
    - **Region cells are an organizational boundary too.** They give per-city capacity planning, staged rollouts
      (ship to one small city first) and a blast radius that matches how the business thinks about markets.
    - **ETA quality is a business metric.** Better ETAs improve matching efficiency (less dead mileage), rider
      conversion and driver earnings. The location stream is not just telemetry; it is the training data for
      the routing engine.
    - **Plan for New Year's Eve, not Tuesday.** Peak-to-average in specific cities can be extreme for a few
      hours. Load-test per region, pre-scale on known events, and design graceful degradation (simpler matching,
      longer batching windows) rather than failure.

## 11. Interview follow-ups

??? question "Why not put driver locations in a relational database with a spatial index?"
    At 250K updates/s, every update would rewrite a row and update a spatial index — expensive, mostly wasted
    because the value is superseded in 4 s. The live index belongs in memory, rebuilt from the stream; the DB
    is for history.

??? question "How do you find drivers when the nearest ones are all busy?"
    Expand the k-ring progressively up to a maximum radius; include drivers about to complete a nearby trip
    (with their predicted free time added to ETA); and if nothing is found, return `NoDriversFound` quickly
    rather than making the rider wait.

??? question "How would you implement shared rides (pool)?"
    Matching becomes a vehicle routing problem: insert a new rider into an existing trip if the detour for
    current passengers stays within limits. Candidate generation uses the same geo index plus active pool
    trips' routes; the assignment is still committed via CAS on the trip and the vehicle's seat state.

??? question "How do you show the rider the driver's car moving smoothly?"
    Push the driver's location to the rider every few seconds over the persistent connection and interpolate
    on the client along the road (map-matched) path. Accuracy matters less than smoothness; the authoritative
    ETA is recomputed server-side periodically.

??? question "What if the dispatch state store is unavailable?"
    Dispatch cannot safely assign, so it must stop assigning in that region rather than risk double
    assignment — this is a deliberate CP choice for the commit step. Minimize the window with a replicated,
    consensus-backed store with fast failover, and keep it regional so only one region is affected.

??? question "How do you compute surge for a cell with very few data points?"
    Smooth spatially (use a coarser resolution or a weighted k-ring) and temporally (exponential smoothing),
    and blend with forecasts. Small cells with noisy counts would otherwise produce erratic prices.

## References

- Uber Engineering, [H3: Uber's Hexagonal Hierarchical Spatial Index](https://www.uber.com/blog/h3/) and [h3geo.org](https://h3geo.org/) ([resolution table](https://h3geo.org/docs/core-library/restable/)).
- Google, [S2 Geometry](https://s2geometry.io/) and the [S2 cell hierarchy](https://s2geometry.io/devguide/s2cell_hierarchy).
- [Geohash](https://en.wikipedia.org/wiki/Geohash) overview.
- Uber, [Ringpop](https://github.com/uber-node/ringpop-node) (archived) — application-layer sharding with consistent hashing and gossip.
- Redis, [Geospatial indexes](https://redis.io/docs/latest/develop/data-types/geospatial/).
- AWS, [DynamoDB condition expressions](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Expressions.ConditionExpressions.html) — conditional writes for CAS.
- Related on this site: [Uber](../real-world/uber.md), [Proximity service](proximity-service.md), [Payment system](payment-system.md), [Partitioning](../building-blocks/partitioning.md), [Queues, pub/sub & logs](../building-blocks/messaging.md), [Multi-region & cells](../patterns/multi-region-cells.md).
