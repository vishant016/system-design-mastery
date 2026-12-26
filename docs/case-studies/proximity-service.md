# Design a Proximity Service (Yelp / "Places Near Me")

!!! abstract "The problem in one minute"
    Given a user's location and a radius (or "near me"), return relevant businesses — restaurants, gas
    stations, hotels — ranked by a mix of distance, quality and relevance, in about 100 ms. Unlike ride-hailing,
    the points barely move: businesses are created and edited a few times a day in aggregate, while searches
    arrive thousands of times per second. That makes this a **read-heavy, cache-friendly** problem whose core
    is a **spatial index** (geohash, quadtree, S2 or H3) small enough to replicate in memory everywhere, plus a
    conventional business database, a ranking layer and caching keyed by geographic cell. The interesting
    decisions are cell precision, radius expansion, keeping the index fresh, and multi-region replication.

## 1. Clarify the problem

| Question | Why it matters | Assumed answer |
|---|---|---|
| How many businesses? | Index size | 200M worldwide |
| Search traffic? | Replica count, caching | 100M DAU × 5 searches/day |
| Input: radius, "near me", or a map viewport? | Query shape | Point + radius (0.5–20 km), plus optional map-bounds search |
| Filters? | Index design | Category, open now, price level, rating; free-text keyword via a search index |
| Ranking? | Second-stage ranking | Blend of distance, rating, popularity, personalization; sponsored listings separate |
| How quickly must a new or edited business appear? | Index update pipeline | Within minutes is nice; next day acceptable |
| Business owners update data? | Write path | Yes, through an owner portal; low volume |
| Global? | Multi-region | Yes; users mostly search near where they are |

## 2. Requirements

**Functional**

- Search businesses near a location within a radius, with filters, returning a ranked page of results.
- View business details (hours, photos, reviews summary).
- Business owners add/update/remove businesses; changes appear in search.
- Map view: return businesses within the visible bounding box.

**Non-functional**

- **Latency**: p99 < 200 ms server-side for search; details pages < 100 ms (cached).
- **Availability**: 99.99% for search — read path must survive DB and region failures.
- **Scalability**: tens of thousands of QPS, spiky around meal times and events.
- **Freshness**: business edits searchable within minutes; eventual consistency acceptable.

**Out of scope**: reviews system internals, photo storage pipeline, ads auction, the keyword search engine
itself (see [search & inverted indexes](../building-blocks/search.md)).

## 3. Back-of-the-envelope estimates

- **Search QPS**: 100M × 5 = 5 × 10^8/day → \( 5 \times 10^{8} / 10^{5} = 5{,}000 \) QPS average, **~15K QPS peak**.
  Each results page triggers several detail/photo fetches (served mostly by cache/CDN).
- **Writes**: business updates of 1–5 million per day → ~10–50 writes/s. Searches alone are ~100–500:1
  read:write; counting detail-page and photo reads it is ~1,000:1 or more.
- **Business records**: 200M × ~2 KB (name, address, hours, categories, attributes, coordinates) = **400 GB**
  — a sharded or large single primary relational DB with replicas.
- **Spatial index**: per business, (business_id 8 B, geohash/cell id 8 B, lat/lng 16 B, a few filter bits) ≈
  40 B → 200M × 40 B = **8 GB**. With overhead for the index structure, ~10–20 GB. **It fits in RAM on one
  server**, so every search server (or a small index tier) can hold a full copy.
- **Index servers needed**: an in-memory cell lookup plus filtering and distance computation might handle
  ~5K QPS per server; 15K QPS peak → 3–4 servers per region, deploy ~6–10 for headroom and zones.

!!! info "The defining fact"
    The entire spatial index is ~10 GB and changes slowly. You do not need to shard it — **replicate** it.
    Sharding becomes relevant only when you add heavy per-business data (full-text, embeddings) to the same
    index.

## 4. API design

```http
GET /v1/search?lat=37.7749&lng=-122.4194&radius_m=2000&category=ramen&open_now=true&page_token=...

200 OK
{
  "results": [
    { "business_id": "b_19f", "name": "Ramen Nagi", "distance_m": 420, "rating": 4.5,
      "review_count": 1834, "price": 2, "open_now": true, "lat": 37.776, "lng": -122.423 }
  ],
  "next_page_token": "eyJjZWxsIjoiOXE4eXl...",
  "radius_used_m": 2000
}

GET /v1/search/map?ne=37.80,-122.39&sw=37.76,-122.45&zoom=15&category=coffee
GET /v1/businesses/b_19f
POST /v1/businesses            (owner portal)   { "name": ..., "lat": ..., "lng": ..., "hours": ... }
PATCH /v1/businesses/b_19f     (owner portal)   { "hours": ... }
```

Pagination uses an **opaque token** that encodes the query and the position in the ranked list, so a page-2
request is consistent with page 1 even if the client pans slightly. Coordinates in responses let the client
draw pins without a second call.

## 5. Data model

| Data | Key | Store | Notes |
|---|---|---|---|
| Business | business_id | Relational DB (primary + read replicas; shard by business_id if needed) | Source of truth; owner edits are transactional |
| Geo index | cell_id → [business_id, lat, lng, filter bits] | In-memory on search servers, built from DB snapshot + change stream | Rebuildable; never the source of truth |
| Business summary cache | business_id → rendered summary | Distributed cache | Feeds result cards |
| Search result cache | (cell, filters, ranking version) → ordered ids | Distributed cache | Short TTL |
| Ranking features | business_id → rating, popularity, CTR | Feature store / KV | Updated in batch and streaming |

A plain relational table with an index on `geohash` already works for v1:

```sql
CREATE TABLE business (
  business_id BIGINT PRIMARY KEY,
  name        TEXT NOT NULL,
  lat         DOUBLE PRECISION NOT NULL,
  lng         DOUBLE PRECISION NOT NULL,
  geohash6    CHAR(6) NOT NULL,   -- ~1.2 km x 0.6 km cell
  category    TEXT,
  rating      REAL,
  updated_at  TIMESTAMPTZ NOT NULL
);
CREATE INDEX business_geohash6 ON business (geohash6, category);
-- candidates: WHERE geohash6 IN (:center, :8 neighbors) AND category = 'ramen'
```

## 6. High-level design

```mermaid
flowchart LR
    U["Mobile / web client"]
    CDN["CDN<br/>photos, static"]
    LB["Load balancer"]
    SS["Search service<br/>stateless, holds geo index"]
    RC["Result cache<br/>by cell + filters"]
    RANK["Ranker"]
    BS["Business service"]
    BC["Business cache"]
    PRI[("Business DB primary")]
    REP[("Read replicas")]
    CDC["Change stream<br/>CDC from primary"]
    IB["Index builder<br/>snapshot + deltas"]
    OWN["Owner portal"]

    U --> CDN
    U --> LB
    LB --> SS
    SS --> RC
    SS --> RANK
    SS --> BC
    BC --> REP
    LB --> BS
    BS --> BC
    OWN --> BS
    BS --> PRI
    PRI --> REP
    PRI --> CDC
    CDC --> IB
    IB -->|"index snapshot + deltas"| SS
    CDC -->|"invalidate"| BC
```

**Search (read) path.** The search service converts (lat, lng, radius) into a set of cells, reads candidate
business ids from its in-memory index (or the result cache), filters by exact distance and attributes,
fetches ranking features, ranks, and hydrates the top results with summaries from the business cache
(falling back to read replicas).

**Update (write) path.** Owners edit through the business service, which writes to the primary DB. Change
data capture streams the change to the index builder, which publishes deltas to search servers (applied within
seconds to minutes) and periodically a full snapshot. The same stream invalidates the business cache.

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Search service
    participant X as Result cache
    participant I as In-memory geo index
    participant R as Ranker
    participant B as Business cache
    C->>S: search lat lng radius 2 km category ramen
    S->>S: choose geohash precision 5, compute center + 8 neighbors
    S->>X: get cells + filters + ranking version
    alt cache hit
        X-->>S: ordered candidate ids
    else cache miss
        S->>I: candidates in 9 cells, category ramen
        I-->>S: 180 candidates with coordinates
        S->>S: exact haversine filter, keep 120 within 2 km
        S->>R: rank 120 by distance, rating, popularity
        R-->>S: ordered ids
        S->>X: put with 60 s TTL
    end
    S->>B: multi-get summaries for top 20
    B-->>S: summaries
    S-->>C: 20 results + page token
```

## 7. Deep dives

### 7.1 Choosing the spatial index

| Option | How it works | Pros | Cons | Verdict |
|---|---|---|---|---|
| 2D B-tree on (lat, lng) | Range on lat, then filter lng | Any DB | Range on one dimension scans a whole band of the globe | Only for tiny datasets |
| Geohash | Interleave lat/lng bits; prefix = rectangle | String key; works in SQL, Redis, any KV; trivial to cache by cell | Fixed grid ignores density; boundary problem (needs neighbors); cells skew with latitude | Great default |
| Quadtree | Split a region into 4 recursively until leaves hold ≤ K businesses | Adapts to density: small cells in Manhattan, huge in Sahara | In-memory structure; rebuild/update logic; not a simple DB key | Good when density varies hugely |
| S2 / H3 | Hierarchical cells on the sphere (squares on cube faces / hexagons) with integer ids | Uniform-ish cells, region covering, no pole/antimeridian quirks | Library dependency; less familiar | Best for global production systems |
| Database geo index (PostGIS GiST, Elasticsearch geo, Redis GEO) | R-tree or BKD/geohash under the hood | Off the shelf | You inherit its scaling model | Great until you outgrow it |

**Geohash precision** (cell sizes at the equator; width shrinks toward the poles):

| Length | Cell size (approx.) | Use |
|---|---|---|
| 4 | 39 km × 19.5 km | Radius up to ~20 km (rural search) |
| 5 | 4.9 km × 4.9 km | Radius up to ~4–5 km (less at high latitudes) |
| 6 | 1.2 km × 0.61 km | Radius up to ~0.6 km (dense cities) |
| 7 | 153 m × 153 m | Radius up to ~150 m; map at high zoom |
| 8 | 38 m × 19 m | Too fine for search; used for dedup/snapping |

Pick the finest precision whose cell's **shorter side** (east–west width shrinks with cos(latitude)) is at
least the radius, query the **center cell plus its eight neighbors** (a point near the edge of a cell has nearby businesses in the adjacent cell, whose geohash prefix
may be completely different — the boundary problem), then filter by exact great-circle distance.

**Quadtree** sizing for comparison: with leaves capped at 100 businesses, 200M businesses → ~2M leaves and
~2.7M nodes total (a 4-ary tree has about one-third as many internal nodes as leaves). At ~100 bytes per node
plus 8 bytes per business id, that is ~2 GB of ids plus a few hundred MB of nodes — also fits in memory. Build
time of minutes from a DB snapshot is acceptable at server startup; updates (insert, split leaf) are rare. The
quadtree's advantage is that every leaf has a similar number of businesses, so "nearest 20" usually needs one
or two leaves regardless of density.

**Decision**: geohash (or S2) cells in memory for the initial design, because they map cleanly onto caching,
DB indexes and sharding keys; adopt variable precision by density (precision 6 in dense cities, 4–5 in rural
areas) to get most of the quadtree's adaptivity. Use [Redis GEOSEARCH](https://redis.io/docs/latest/commands/geosearch/),
[PostGIS](https://postgis.net/) or [Elasticsearch geo queries](https://www.elastic.co/guide/en/elasticsearch/reference/current/geo-queries.html)
in v1 rather than writing your own.

### 7.2 Radius expansion and "nearest K"

Users often want "the best 20 nearby", not "everything within 2 km". A fixed radius returns 2,000 results in
Manhattan and zero in a small town. Algorithm:

1. Start with the precision matching a small default radius (e.g. geohash 6, ~0.6 km).
2. Fetch candidates from center + neighbors; apply filters.
3. If fewer than K candidates (e.g. K = 50, enough for ranking), **drop one precision level** (geohash 5: cells
   ~32× larger in area), or expand ring by ring with S2/H3.
4. Stop at a maximum radius (e.g. 50 km) and return what you have with `radius_used_m`.

With a quadtree, "nearest K" is natural: walk outward from the leaf containing the point using a priority
queue keyed by distance to each node's bounding box.

Over-fetch (K = 50–200) because ranking weighs more than distance: the best result might be 1.8 km away with
a 4.8 rating rather than the closest place at 200 m with a 3.1.

### 7.3 Caching by geographic cell

Exact coordinates make poor cache keys — no two users stand on the same spot. Quantizing to a cell makes
nearby users share entries:

- **Result cache** key: `(geohash6, radius bucket, category, filters, ranking_version)` → ordered candidate ids (not final
  results; distance is re-computed for the exact user point, which is cheap). TTL ~1–5 minutes; "open now"
  needs short TTLs or time-bucketed keys.
- **Business summary cache**: by id, invalidated by CDC events from the primary.
- Expected hit rates are high in dense areas during peaks (thousands of users per cell around lunch).
- Precompute popular cells (top 10K cells × top 50 categories) so cold starts and deploys do not hammer the
  index.

See [caching](../building-blocks/caching.md) for invalidation strategies and the
[cache eviction lab](../labs/cache-eviction.md).

### 7.4 Propagating business updates

The DB is the source of truth; the in-memory index is a derived view. Options to keep it fresh:

| Approach | Freshness | Complexity | Notes |
|---|---|---|---|
| Nightly full rebuild | ~24 h | Low | Fine for many businesses; owners will complain |
| Periodic snapshot + CDC deltas | Seconds–minutes | Medium | The standard approach |
| Synchronous index update on write | Immediate | High | Couples write path to every search server; fragile |

With snapshot + deltas: search servers load the latest snapshot at startup, then subscribe to a change topic
(Debezium-style CDC from the primary into a log; see [messaging](../building-blocks/messaging.md)). Each delta
carries the business id, old and new cell, and attributes; applying it is a remove + insert. A server that
falls too far behind (or detects a gap in sequence numbers) reloads from a snapshot. Because owners expect to
see their edit right away, the **owner portal reads from the primary** (read-your-writes for the writer),
while everyone else sees the change after propagation.

### 7.5 Ranking

A two-stage approach:

1. **Candidate generation**: geo cells + hard filters (category, open now, price) → 50–500 candidates.
2. **Scoring**: a function or model combining distance (decaying with radius), rating (Bayesian-adjusted so a
   single 5-star review does not beat 2,000 reviews at 4.6), review count/popularity, freshness of data,
   personalization (past visits, cuisine preferences), and query relevance for keyword searches.

A Bayesian average for ratings, with prior mean \( m \) and prior weight \( C \):

$$
\text{adjusted rating} = \frac{C \cdot m + \sum \text{ratings}}{C + n}
$$

Sponsored results are merged by a separate ads system with clear labeling. Keyword searches ("vegan ramen")
use a text search engine with geo filters (Elasticsearch supports both), which may become the candidate
generator for those queries.

### 7.6 Read replicas and multi-region

- **Read replicas** of the business DB serve detail pages and cache misses; replication lag of seconds is
  acceptable for everyone except the owner (who reads the primary). See [replication](../building-blocks/replication.md).
- **Multi-region**: because the index is ~10–20 GB, every region holds a **full copy** of the index and a
  read replica of the business DB. Users are routed to the nearest region by GeoDNS or anycast. Writes go to
  the primary region (low volume, latency-tolerant); CDC replicates deltas globally.
- **Optional geographic sharding**: if per-business data grows (full-text, embeddings, rich attributes), shard
  by region (businesses in Europe served from EU) — but keep a global fallback for users searching far from
  where they are (planning a trip).
- **Region failure**: other regions already hold full copies; route traffic away. Writes pause or fail over
  with the primary; reads continue. See [multi-region & cells](../patterns/multi-region-cells.md).

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks first |
|---|---|---|---|
| v1 | One city, 100 QPS | Postgres + PostGIS (or a geohash column), single app | Nothing for a long time |
| v2 | National, 2K QPS | Read replicas, result cache by geohash cell, Elasticsearch for keyword + geo search | Cache invalidation and freshness of the search index |
| v3 | Global, 15K+ QPS | In-memory spatial index replicated on search servers, snapshot + CDC deltas, ranking service with feature store, multi-region with full index copies | Ranking quality and data quality (duplicate/closed businesses), not throughput |

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Primary DB down | Owner edits fail; search unaffected | Health checks | Failover to a replica; search reads in-memory index and replicas |
| CDC pipeline stalls | Edits not reflected in search | Consumer lag, delta age | Alert; servers keep serving last state; snapshot reload when recovered |
| Corrupt index snapshot | Bad or empty results | Validation (counts per cell vs previous) | Keep previous snapshot; canary load; rollback |
| Cache stampede on popular cell | Index servers overloaded | Miss rate spikes | Request coalescing, precomputed hot cells, jittered TTLs |
| Boundary bug (no neighbor cells) | Missing nearby results | Result-quality probes at cell edges | Always query neighbors; test near cell boundaries, poles, antimeridian |
| Region outage | Users in region affected | Global health checks | Route to next-nearest region with full index copy |
| Bad data (wrong coordinates, closed businesses) | Poor user experience | User reports, visit signals | Data quality pipeline, dedup, owner verification |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why / when to switch |
|---|---|---|---|
| Spatial index | Geohash/S2 cells in memory | Quadtree | Quadtree when density varies extremely and K-nearest is the main query |
| Distribution | Replicate full index | Shard by geography | Shard when per-business index data exceeds one machine's RAM |
| Freshness | Snapshot + CDC deltas | Nightly rebuild | Nightly is fine if owners accept next-day updates |
| Cache key | Cell + filters | Exact coordinates | Exact coordinates never hit |
| Keyword search | Search engine with geo filter | Custom index | Custom only when the search engine becomes the bottleneck |
| Consistency | Eventual for searchers, read-your-writes for owners | Strong everywhere | Strong consistency buys nothing for searchers and costs latency |

!!! tip "Principal's lens"
    - **Do the arithmetic before sharding.** A 10 GB index replicated on every server is simpler, faster and
      more available than a sharded one. Many candidates shard prematurely because the problem "sounds big".
    - **Quantize to make caching possible.** Cells turn infinite unique coordinates into a finite, shareable key
      space — the same trick applies to time (bucketed "open now") and price filters.
    - **Data quality is the real product risk.** Duplicate listings, wrong pins and closed businesses hurt users
      more than 50 ms of latency. Invest in dedup, verification and feedback loops.
    - **Separate the derived index from the source of truth** so you can rebuild, change the index type or
      precision, or run two index versions side by side for an A/B test.

## 11. Interview follow-ups

??? question "Why query the eight neighboring cells?"
    Because a user near the edge of a cell can be a few meters from a business in the adjacent cell, and
    geohash prefixes of adjacent cells may share nothing (e.g. across the equator or prime meridian). Querying
    the 3×3 block around the user guarantees coverage of any radius up to the cell's shorter side (for
    geohash 6 that is ~0.6 km, not 1.2 km; and cells narrow toward the poles).

??? question "How do you serve a map viewport query?"
    Cover the bounding box with cells at a precision matching the zoom level (S2 region coverer does this
    well), fetch candidates per cell, and return the top N by ranking — or cluster markers server-side at low
    zoom levels so the client does not receive 10,000 pins.

??? question "How would you support 'open now' efficiently?"
    Precompute a weekly open-hours bitmap per business (e.g. 7 × 96 fifteen-minute slots) in the index; checking
    the current slot is a bit test. Handle the business's local time zone and holidays in the bitmap builder.
    Cache keys include the current 15-minute bucket.

??? question "What changes if businesses move (food trucks)?"
    Then it becomes a moving-object problem like [ride-hailing](ride-hailing.md): ingest location updates to an
    in-memory cell index with last-write-wins and short TTLs, separate from the static business index, and merge
    at query time.

??? question "How do you handle 200M businesses growing to 2B with rich data?"
    Separate the spatial candidate index (still small: ids + coordinates) from heavy per-business features
    (fetched for candidates only). If the candidate index itself outgrows RAM, shard by S2 cell ranges so a
    query touches one or two shards, and replicate hot regions more.

## References

- [Geohash](https://en.wikipedia.org/wiki/Geohash) — encoding and cell dimensions.
- Google, [S2 Geometry](https://s2geometry.io/); Uber, [H3](https://h3geo.org/).
- Redis, [Geospatial indexes](https://redis.io/docs/latest/develop/data-types/geospatial/) and [GEOSEARCH](https://redis.io/docs/latest/commands/geosearch/).
- [PostGIS](https://postgis.net/) — spatial extension for PostgreSQL.
- Elastic, [Geo queries](https://www.elastic.co/guide/en/elasticsearch/reference/current/geo-queries.html).
- Related on this site: [Ride hailing](ride-hailing.md), [Caching](../building-blocks/caching.md), [Replication](../building-blocks/replication.md), [Search & inverted indexes](../building-blocks/search.md), [Relational databases](../building-blocks/databases-relational.md), [Estimation](../foundations/estimation.md).
