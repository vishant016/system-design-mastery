# Design Maps & Navigation (Google Maps-like)

!!! abstract "The problem in one minute"
    A maps product is four systems that share one road network. **Map rendering** serves hundreds of
    thousands of tile requests per second, almost all from a CDN, out of a tile pyramid that is rebuilt as the
    map changes. **Routing** answers "fastest way from A to B" over a graph of hundreds of millions of
    intersections in milliseconds, which textbook Dijkstra cannot do. Routing needs speed-up techniques
    (contraction hierarchies, customizable route planning) that do heavy preprocessing once so each query only
    touches a few thousand nodes. **Live traffic** turns a firehose of anonymous GPS probes into per-road-segment
    speeds every minute or so, and routing must absorb those speeds without re-preprocessing the world.
    **Navigation** keeps millions of concurrent sessions on course, rerouting when drivers deviate or traffic
    changes. The hard parts are the routing algorithm under changing weights, the probe-to-speed pipeline, and
    keeping tiles, graph and traffic versions consistent enough that the blue line stays on the road.

## 1. Clarify the problem

| Question | Why it matters | Assumed answer |
|---|---|---|
| Which features: map display, search, directions, turn-by-turn? | Scope of subsystems | All four; transit and street-level imagery out of scope |
| Users and usage? | Tile and routing load | 300M daily users, 2 map sessions/day each; 50M turn-by-turn sessions/day |
| Travel modes? | Graph variants | Driving first; walking and cycling use the same pipeline with other profiles |
| Live traffic? | Probe ingestion, metric updates | Yes, from opted-in devices; speeds fresh within ~2 minutes |
| Coverage? | Graph size, partitioning | Worldwide |
| Offline use? | Device packages | Yes: downloadable regions with on-device search and routing |
| Map data source? | Build pipeline | Given (licensed + own + community edits); we design the pipeline that consumes it, not the surveying |
| Third-party API (ETAs for ride-hailing, logistics)? | Extra routing load | Yes; counts toward routing QPS |

## 2. Requirements

**Functional**

- Display a pannable, zoomable map on mobile and web at any zoom level, in several styles (default, dark, terrain).
- Search places and addresses (geocoding) and convert a coordinate to an address (reverse geocoding).
- Compute driving routes with alternatives, distance and traffic-aware ETA.
- Turn-by-turn navigation: progress along the route, rerouting on deviation, proactive "faster route" offers.
- Collect anonymous location probes from navigating devices to produce live traffic.
- Download regions for offline display, search and routing.

**Non-functional**

- **Tile latency**: p99 < 100 ms for a tile at the edge; the map must feel instant while panning.
- **Routing latency**: p99 < 300 ms server-side for a route with alternatives, anywhere on a continent.
- **Traffic freshness**: a jam forming on a highway shows up in speeds and ETAs within ~2–3 minutes.
- **ETA accuracy**: the product metric that users notice; tracked as the error distribution versus actual arrival.
- **Availability**: 99.99% for tiles and routing. Navigation must keep working through server outages
  (the device already has the route and tiles).
- **Privacy**: probes are anonymized and aggregated; no individual trip is reconstructable from published traffic.

**Out of scope**: imagery processing, place reviews, transit schedules, the map-editing tools themselves.

## 3. Back-of-the-envelope estimates

**Tile pyramid math.** In the Web Mercator scheme used by most web maps, zoom level \( z \) divides the world
into \( 2^z \times 2^z = 4^z \) square tiles. See the
[OpenStreetMap slippy map tile names](https://wiki.openstreetmap.org/wiki/Slippy_map_tilenames) and the
[Bing Maps tile system](https://learn.microsoft.com/en-us/bingmaps/articles/bing-maps-tile-system) write-ups
(the Bing Maps service itself is being retired, but the tile math is still a good explanation).

$$
\text{tiles}(z) = 4^{z}, \qquad \sum_{k=0}^{Z} 4^{k} \approx \tfrac{4}{3}\, 4^{Z}
$$

| Zoom | Tiles at this level | Tile edge at the equator | Typical content |
|---|---|---|---|
| 0 | 1 | 40,075 km | Whole world |
| 10 | 4¹⁰ ≈ 1.0 × 10⁶ | ~39 km | Metro area, major roads |
| 14 | 4¹⁴ ≈ 2.7 × 10⁸ | ~2.4 km | Neighborhood, all streets |
| 18 | 4¹⁸ ≈ 6.9 × 10¹⁰ | ~153 m | Building footprints, house numbers |

The tile edge is \( 40{,}075\ \text{km} / 2^z \): at z14 that is 40,075 / 16,384 ≈ 2.4 km, at z18 it is
40,075 / 262,144 ≈ 153 m. Every level down quadruples the tile count — that one fact drives the raster vs
vector decision.

**Raster storage if you pre-render everything.** z18 alone is 6.9 × 10¹⁰ tiles. Suppose 90% of them are
ocean or empty land that deduplicates to a handful of shared images, leaving 6.9 × 10⁹ unique tiles at
~15 KB each: ≈ **100 TB for one style, one label language, one pixel density at one zoom level**. Multiply by
5 styles × 10 label-language variants × 2 densities (1x and 2x screens) and you are at ~10 PB, rebuilt every
time the map changes. That is why nobody pre-renders raster at high zooms anymore.

**Vector storage.** Vector tiles carry geometry and attributes, not pixels; the client styles them, and it
"over-zooms" z14 tiles to show z15–z20 detail. Pre-render z0–z14: 4/3 × 2.7 × 10⁸ ≈ 3.6 × 10⁸ tiles. If
~25% are non-empty and average ~20 KB compressed (rural tiles are tiny, dense downtown tiles can be hundreds of
KB): 9 × 10⁷ × 20 KB ≈ **1.8 TB**, one copy for every style, language and screen density. Labels for all
languages ride along as attributes.

**Tile traffic.**

- 300M users × 2 sessions × ~50 tile fetches that miss the on-device cache = 3 × 10¹⁰ tile requests/day.
- \( 3 \times 10^{10} / 10^{5} = 300{,}000 \) RPS average, **~900K RPS at peak** (3×).
- At ~25 KB average: 300K × 25 KB = 7.5 GB/s ≈ 60 Gbps average, ~180 Gbps at peak. This is CDN traffic.
- Tiles are shared by everyone looking at the same city, so a 98% CDN hit ratio is realistic: origin sees
  2% × 900K ≈ **18K RPS at peak**.

**Road graph.** Assume the routable world graph, after collapsing degree-2 shape points into edges, has
~5 × 10⁸ nodes (intersections) and ~1.2 × 10⁹ directed edges (an assumption for sizing, not a measured
figure).

- Nodes: lat/lng as two int32 (8 B) + first-edge offset (4 B) = 12 B → 5 × 10⁸ × 12 B = 6 GB.
- Edges: target (4 B) + length (4 B) + road class, access and turn flags (4 B) + geometry pointer (4 B) =
  16 B → 1.2 × 10⁹ × 16 B ≈ 19 GB.
- Speed-up overlay (shortcuts or cell cliques) of comparable size: ~20–30 GB. Geometry for drawing routes,
  turn restrictions and names: tens of GB, kept separately and loaded lazily.
- Total **~100 GB per full replica**. Fits in RAM on one large server; the natural partition is by continent,
  because almost no road crosses an ocean (ferries are special edges).

**Routing load.**

- Fresh route requests including API callers: ~5 × 10⁸/day → 5,000 QPS average, **~15K QPS peak**.
- Navigation sessions: 50M/day × 25 min average. Concurrent = 50M × 25 / 1,440 ≈ **0.87M average**,
  ~2.6M at commute peak.
- Each session's route is re-evaluated against live traffic every ~60 s: 2.6M / 60 ≈ **43K QPS at peak**.
  The refresh traffic is **3× the fresh-route traffic**, which surprises most candidates.
- CPU: refreshes are single-route queries (~3 ms of CPU) and fresh requests compute 3 alternatives (~20 ms):
  43K × 3 ms + 15K × 20 ms ≈ 130 + 300 = **~430 cores at peak**. Routing is memory-bound (every replica holds a
  continent's graph, tens of GB, in RAM), not CPU-bound.

**Probe ingestion.**

- Navigating devices sample at 1 Hz and upload a batch every 10 s.
- Peak: 2.6M points/s in 260K uploads/s. Average: 0.87M points/s × 10⁵ s ≈ 8.7 × 10¹⁰ points/day.
- At ~32 B per point (time, lat, lng, speed, heading, accuracy), that is ≈ **2.8 TB/day** raw. Map-matched
  output is far smaller: per-edge traversal times.

**Traffic metric.** One travel time per directed edge at 4 B = 1.2 × 10⁹ × 4 B ≈ 4.8 GB for a full metric.
Each minute perhaps 5 × 10⁷ edges have fresh observations: a delta of 5 × 10⁷ × 8 B (edge id + time) =
400 MB/min ≈ 6.7 MB/s to every routing replica.

!!! info "The defining numbers"
    Tiles: ~1M RPS of bytes that are identical for everyone → a CDN problem. Routing: tens of thousands of QPS
    over a 100 GB in-memory graph whose weights change every minute → an algorithms problem. Probes: millions
    of points per second → a streaming problem. Three different shapes; three different designs.

## 4. API design

```http
GET /v1/tiles/{z}/{x}/{y}.mvt?v=20261220          (vector tile, Mapbox Vector Tile encoding)
-> 200, Content-Encoding: gzip, Cache-Control: public, max-age=31536000, immutable

GET /v1/styles/default.json                        (style: colors, fonts, which layers at which zoom)

GET /v1/geocode?q=1600+Amphitheatre&near=37.4,-122.1
-> { "results": [ { "place_id": "p_88", "lat": 37.422, "lng": -122.084, "label": "...", "score": 0.97 } ] }

GET /v1/reverse-geocode?lat=37.422&lng=-122.084

POST /v1/directions
{ "origin": {"lat": 37.78, "lng": -122.41}, "destination": {"place_id": "p_88"},
  "mode": "drive", "depart_at": "now", "avoid": ["tolls"], "alternatives": 3,
  "heading": 90 }
-> { "routes": [ { "route_token": "rt_7c..", "distance_m": 52340, "duration_s": 2880,
                   "duration_in_traffic_s": 3310, "polyline": "...", "steps": [...],
                   "graph_version": "g-20261220", "traffic_version": "m-1766745600" } ] }

POST /v1/nav/sessions                { "route_token": "rt_7c.." }        -> { "session_id": "ns_31" }
POST /v1/nav/sessions/ns_31/probes   { "points": [ {"t": ..., "lat": ..., "lng": ..., "spd": ..., "hdg": ...} ] }
-> { "better_route": null | { "route_token": "...", "saves_s": 420 } }

GET /v1/offline/regions/{region_id}/manifest
-> { "version": "20261220", "packages": [ {"kind": "tiles", "url": "...", "bytes": ...},
                                          {"kind": "graph", ...}, {"kind": "search", ...} ] }
```

Design notes:

- **Tile URLs carry the tileset version.** A versioned URL is immutable, so the CDN and the device can cache it
  for a year; publishing a new map build is "change the version in the style document", not "purge millions
  of CDN objects". See [CDN & edge](../building-blocks/cdn.md).
- **`route_token`** encodes the route (edge ids), the graph version and the request options, so the navigation
  session and any reroute can be computed against the same graph the route came from.
- **Probe upload piggybacks the reroute check**, so most sessions need no extra connection; `heading` avoids
  routes that start with a U-turn when the driver is already moving.

## 5. Data model

| Data | Key | Store | Access pattern | Notes |
|---|---|---|---|---|
| Map features (roads, buildings, POIs, boundaries) | feature_id, versioned | Versioned feature store (sharded relational or Bigtable-like by S2 cell) | Batch builds; edits | Source of truth for all derived artifacts |
| Vector tiles | (tileset_version, z, x, y) | Object storage + CDN | Read by key, ~1M RPS at edge | Immutable per version; see [object storage](../building-blocks/object-storage.md) |
| Road graph | (graph_version, continent) → node/edge arrays | Flat files on object storage, loaded into RAM | Random access during search | Compact arrays, not a database |
| Overlay (CH shortcuts or CRP cell cliques) | (graph_version, metric_version, cell) | In RAM, rebuilt per metric | Query time | Derived |
| Live traffic metric | (metric_version) → edge_id → travel time | Stream processor state; published snapshots + deltas | Bulk load per minute | ~5 GB full, deltas ~400 MB/min |
| Historical speed profiles | edge_id → 7 × 96 slots (15-minute buckets of a week) | Columnar store, loaded with the graph | Predict future ETAs | Learned offline |
| Raw probes | (day, region, anonymous trip key) | Log → object storage, short retention | Stream processing, model training | Privacy-sensitive: TTL and access controls |
| Geocoding index | tokens → places; S2 cell → addresses | Search index sharded by region | Text and spatial queries | See [search & inverted indexes](../building-blocks/search.md) |
| Navigation sessions | session_id | In-memory with TTL, regional | Probe updates, reroute checks | Disposable; device holds the route |
| Offline packages | (region_id, version, kind) | Object storage + CDN | Download, diff | Built from the same versions as online |

The road graph is the interesting one: it is **not stored in a database at query time**. A routing server
memory-maps compact arrays (a CSR — compressed sparse row — layout: an offset array per node into a flat edge
array) because a shortest-path search does millions of random memory accesses, and even a 0.5 ms network hop
per access would be absurd. The database is the build input; the arrays are the build output.

## 6. High-level design

```mermaid
flowchart LR
    APP["Mobile / web client<br/>renderer, tile cache, nav engine"]
    CDN["CDN<br/>tiles, styles, fonts, offline packs"]
    GW["API gateway"]
    GEO["Geocoding service"]
    DIR["Directions service<br/>route planning per continent"]
    NAV["Navigation session service"]
    ING["Probe ingestion"]
    LOG["Probe log<br/>partitioned by region"]
    MM["Map matching + traffic aggregation"]
    MET["Traffic metric publisher"]
    ETA["ETA model service"]
    MAPDB[("Map feature store<br/>versioned")]
    BUILD["Build pipeline<br/>tiles, graph, search index"]
    OBJ[("Object storage<br/>tiles, graphs, packages")]

    APP -->|"tiles"| CDN
    CDN -->|"miss"| OBJ
    APP --> GW
    GW --> GEO
    GW --> DIR
    GW --> NAV
    NAV --> DIR
    NAV --> ING
    ING --> LOG
    LOG --> MM
    MM --> MET
    MET -->|"metric deltas"| DIR
    DIR --> ETA
    MAPDB --> BUILD
    BUILD --> OBJ
    OBJ -->|"graph load"| DIR
```

**Map display path.** The client downloads a style document, then fetches vector tiles for the viewport
from the CDN by `(version, z, x, y)` and renders them on the GPU. Panning reuses cached tiles; zooming past
z14 over-zooms the z14 tile. Nothing on this path touches application servers.

**Directions path.** The gateway resolves text endpoints through geocoding, then routes to the directions
shard for the continent containing both endpoints. The planner runs a speed-up query (section 7.2) with the
current traffic metric, unpacks the path to edges and geometry, asks the ETA model for a correction, and
returns routes with tokens.

**Navigation path.** The device runs the navigation engine locally: it map-matches its own GPS, advances along
the route, speaks instructions and detects deviation without the server. It uploads probe batches, which feed
traffic and give the server a moment to say "faster route available".

**Data build path.** Map edits land in the versioned feature store. A build pipeline periodically produces a
consistent set of artifacts from one snapshot — tileset, routing graph, geocoding index, offline packages — all
stamped with the same version and published to object storage. Directions servers load the new graph
side-by-side and switch atomically.

```mermaid
sequenceDiagram
    participant C as Client
    participant G as Gateway
    participant Q as Geocoder
    participant D as Directions shard
    participant M as Traffic metric
    participant E as ETA model
    C->>G: POST directions origin, destination text
    G->>Q: geocode destination
    Q-->>G: place p88 at lat, lng
    G->>D: route request, continent NA
    D->>D: snap endpoints to nearest edges
    D->>M: current metric version
    M-->>D: m-1766745600 already loaded
    D->>D: CRP query, 3 alternatives, unpack paths
    D->>E: features for each route
    E-->>D: corrected ETAs
    D-->>G: routes with polyline, steps, route tokens
    G-->>C: 200 routes
    Note over C: device navigates locally, uploads probes every 10 s
```

## 7. Deep dives

### 7.1 Tiles: raster vs vector, pre-render vs on the fly

| Option | How | Strengths | Weaknesses |
|---|---|---|---|
| Pre-rendered raster (PNG/WebP) | Render every tile for every style offline | Dumb clients; works on anything | Storage explodes with zoom × styles × languages × DPI; restyling means re-rendering; blurry rotation |
| Raster rendered on demand + cache | Render on a CDN miss, cache the result | Storage proportional to what users actually view | Render farm sized for misses; cold areas are slow; a new style empties every cache |
| Pre-built vector tiles (MVT) | Ship geometry and attributes; client styles and renders | One tileset serves every style, language and density; smooth rotation and tilt; tiny over-zoomed detail | Client GPU and battery cost; label placement on device; old devices struggle |
| Vector built on demand from the feature store | Cut and simplify features per request | Always fresh | Expensive per request; impossible to hit 1M RPS without a cache in front anyway |

**Decision: pre-built vector tiles for z0–z14, over-zoomed on the client, with on-demand raster as a fallback
for legacy clients and static-map image APIs.** The [Mapbox Vector Tile
specification](https://github.com/mapbox/vector-tile-spec) is the de facto encoding: protobuf, geometry in
tile-local integer coordinates (typically a 4096 grid), features grouped into layers. Integer coordinates and
zoom-dependent simplification are what keep tiles small: at z5 you do not need every bend of every road.
A column-oriented successor, [MapLibre Tile](https://maplibre.org/news/2026-01-23-mlt-release/), was announced in
January 2026 and is [supported](https://maplibre.org/maplibre-tile-spec/implementation-status/) by the MapLibre
renderers and the Planetiler and Martin tile tools. MVT stays the safe default while other clients catch up;
put the encoding in the tile URL or content type so you can switch later.

**Generalization per zoom** is the real work in the tile builder: keep only features that matter at that scale
(motorways at z5, residential streets at z13), simplify geometry to sub-pixel tolerance, and thin tiles over a
size budget by priority. It is an embarrassingly parallel batch job over tens of millions of tiles
([data pipelines](../patterns/data-pipelines.md)).

**Freshness without purging.** Map edits are constant, but most tiles are unchanged between builds. Two
mechanisms:

1. **Full builds** produce a new tileset version every day or week. Unchanged tiles are byte-identical, so
   storage deduplicates by content hash and popular tiles re-warm in the CDN within minutes of the flip.
2. **Hot patches** for urgent changes (a closure, a new road): rebuild only tiles intersecting the changed
   features at every zoom (~15 tiles for a short road across z0–z14) and publish them under a patch version that
   the style document references. Never purge-and-overwrite a URL: parts of the CDN would serve old bytes for hours.

**Why the CDN works so well here.** Tile popularity is extremely skewed (city centers at mid-zooms) and a tile
URL is a perfect cache key with no personalization. Live or personal overlays — traffic colors (traffic tiles
with a 60 s max-age), saved places — are **separate layers** from services, never baked into base tiles, so the
base map stays cacheable for a year.

### 7.2 Routing at continent scale

**Why Dijkstra is too slow.** Dijkstra settles nodes in order of distance from the source until it reaches the
target, so its work grows with the area of the circle around the source. For a cross-country trip it settles a
large fraction of a continental graph — millions of nodes, each with random memory accesses — and takes on the
order of seconds. At the 58K QPS peak (15K fresh + 43K refresh), ~1–2 s each is 60K–120K cores, versus ~430 with
preprocessing. Two easy improvements help but do not
fix it:

- **Bidirectional Dijkstra** searches from both ends and stops when the frontiers meet: roughly half the work.
- **A\*** ([Hart, Nilsson and Raphael, 1968](https://ieeexplore.ieee.org/document/4082128)) adds a lower bound
  on remaining distance (straight-line distance divided by the top speed) to steer the search. On road networks
  with travel-time weights that bound is weak, because the top speed is a motorway speed and most of the trip is
  not on a motorway, so the speed-up is a modest constant factor.

The production answer is **preprocessing**: spend minutes to hours once, so each query explores only a tiny
part of the graph. The survey [Route Planning in Transportation Networks](https://arxiv.org/abs/1504.05140)
(Bast et al.) compares the families; two matter most.

**Contraction hierarchies (CH)**, introduced in
[Geisberger, Sanders, Schultes and Delling (WEA 2008)](https://doi.org/10.1007/978-3-540-68552-4_24):

1. Order all nodes by "importance" (heuristics: how many shortcuts removing it would add, how many neighbors are
   already contracted). Motorway junctions end up at the top, cul-de-sacs at the bottom.
2. Contract nodes from least to most important. Removing node \( v \): for each pair of neighbors \( u, w \),
   if \( u \to v \to w \) is the only shortest path between them (checked with a small local "witness search"),
   add a **shortcut** edge \( u \to w \) with the summed weight.
3. **Query**: a bidirectional Dijkstra in which both searches only relax edges that go *up* the ordering. Every
   shortest path can be represented as "up, then down" in the augmented graph, so the searches meet at the most
   important node on the path. Each search touches only a few hundred nodes; queries take well under a
   millisecond on continental graphs.
4. **Unpack** shortcuts recursively into original edges to produce the turn list and polyline.

CH's weakness is the metric: the node ordering and shortcuts depend on the edge weights. When traffic changes
weights, shortcuts can become wrong, and re-contracting a continent takes minutes or more — too slow for a
metric that changes every minute.

**Customizable route planning (CRP)**, from
[Delling, Goldberg, Pajor and Werneck (SEA 2011)](https://www.microsoft.com/en-us/research/publication/customizable-route-planning/),
splits preprocessing into a slow, metric-independent part and a fast, metric-dependent part:

1. **Partition** (metric-independent, hours, rare): recursively cut the graph into nested cells (several levels,
   e.g. cells of ~2⁸, ~2¹², ~2¹⁶ nodes) so that few edges cross cell borders. Road networks partition well
   because of natural cuts: rivers, mountains, motorways. This depends only on topology, so it is redone only
   when the map build changes.
2. **Customize** (metric-dependent, fast, every traffic update): for each cell, bottom-up by level, compute the
   shortest travel time between every pair of its boundary nodes — a small clique per cell. Cells are
   independent, so this parallelizes across cores, and a traffic delta only dirties the cells containing changed
   edges (and their ancestors). It is designed to run in seconds rather than hours, which is exactly what live
   traffic requires.
3. **Query**: bidirectional Dijkstra that uses original edges inside the source and target cells and, everywhere
   else, jumps across the highest-level cells that contain neither endpoint using their clique edges. Queries
   take milliseconds — slower than CH but far faster than Dijkstra.

| Technique | Preprocessing | Metric update | Query | Fit |
|---|---|---|---|---|
| Dijkstra / bidirectional | None | Free | Seconds at continent scale | Small graphs, tests, local searches |
| A\* with straight-line bound | None | Free | Modest speed-up over Dijkstra | Walking, small areas |
| Contraction hierarchies | Minutes–hours | Re-contract (slow) | Sub-millisecond | Fixed metrics: historical-profile routing, distance matrices, offline |
| CRP / multi-level overlay | Partition: hours, once per map build | Customize: seconds | Milliseconds | Live traffic, per-user profiles (avoid tolls, truck limits) |

**Decision: CRP-style multi-level overlay for the live-traffic online path; CH for workloads with fixed weights
(large distance matrices for logistics, offline on-device routing over historical speeds).** The open-source
[OSRM](https://github.com/Project-OSRM/osrm-backend) engine ships both: a CH pipeline and a multi-level Dijkstra
(MLD) pipeline with separate partition and customize steps — the same split described above — and it
recommends MLD by default.

**Turn costs and restrictions.** Real routing models turns: no left turn here, a U-turn costs 60 s, a left across
traffic costs more than a right. The clean way is an **edge-based graph** (nodes are directed road segments,
edges are allowed turns with turn costs), which roughly doubles to triples graph size. CRP handles turn costs
naturally in its cells.

**Alternatives.** Users expect 2–3 meaningfully different routes. "Via-node" alternatives pick via points where
the forward and backward searches overlap, keeping only routes that share less than ~70–80% with the best one and
are at most ~25% longer — which is why fresh requests cost several times a single-route refresh.

**Departure in the future.** For "leave at 8 am tomorrow", or the second hour of a long drive, blend live speeds
for the first ~30 minutes with **historical profiles** (speed per edge per 15-minute slot of the week) evaluated at
the predicted time of reaching each edge. Full time-dependent shortest paths cost more; the blend gets most of the
benefit.

**Sharding the planner.** Partition by continent (North America, Europe, …): tens of GB each (the continents
together make up the ~100 GB world graph from section 3), replicated N times per serving region for throughput and
availability. Inside a continent, do not shard the graph across machines —
a single query would need cross-machine hops. Replication, not partitioning, is the scaling lever, as in the
[proximity service](proximity-service.md) where the index is small enough to copy everywhere.

### 7.3 Live traffic: from probes to edge speeds to ETAs

```mermaid
flowchart LR
    P["Probe batches<br/>1 Hz points"]
    A["Anonymize<br/>trim trip ends, rotate ids"]
    M["Map matching<br/>HMM over candidate edges"]
    T["Edge traversal samples<br/>edge, entry time, travel time"]
    W["Windowed aggregation<br/>per edge, 2-min windows"]
    F["Fuse with historical profile<br/>weight by sample count"]
    I["Incident detection<br/>closures, sudden drops"]
    PUB["Publish metric version<br/>snapshot + delta"]
    CUS["CRP customization<br/>dirty cells only"]
    P --> A
    A --> M
    M --> T
    T --> W
    W --> F
    F --> I
    I --> PUB
    PUB --> CUS
```

**Map matching.** A raw GPS point is 5–20 m off and sometimes 100 m off in urban canyons; snapping each point to
the nearest road puts cars on the parallel frontage road or the overpass. The standard approach is the
hidden Markov model of [Newson and Krumm (ACM SIGSPATIAL 2009)](https://www.microsoft.com/en-us/research/publication/hidden-markov-map-matching-noise-sparseness/):

- Hidden states are candidate road positions near each GPS point; the emission probability falls off with the
  distance from the point to the candidate (Gaussian GPS noise).
- Transition probability between candidates at consecutive points prefers pairs whose **route distance** along
  the graph is close to the straight-line distance between the points — a car does not leave the motorway and come
  back between two samples 1 s apart.
- The Viterbi algorithm finds the most likely sequence of positions, and the path between them gives the edges
  traversed and the times at which they were entered and left.

Map matching is CPU-heavy (a local shortest-path search per transition), so it runs in a stream processor
partitioned by region with a small local copy of the regional graph; partitioning the probe log by region keeps
each worker's graph in cache. See [data pipelines](../patterns/data-pipelines.md) and
[queues, pub/sub & logs](../building-blocks/messaging.md).

**Aggregation.** For each directed edge, collect traversal times in short windows (e.g. 2 minutes), drop outliers
(a delivery van stopping for 5 minutes is not traffic), take a robust statistic (median), and require a minimum
number of distinct contributors before publishing — this is both a quality rule and a **privacy** rule (k-anonymity
of published speeds). Where an edge has too few samples, fall back to the historical profile for that time slot;
where it has many, trust live data. A simple fusion:

$$
\hat{t}_{e} = \frac{n_e\,\bar{t}_{\text{live}} + k\,t_{\text{hist}}}{n_e + k}
$$

with \( n_e \) live samples and a prior weight \( k \). **Closures** are detected when a usually busy edge
suddenly has zero traversals while its neighbors are fine, corroborated by user reports.

**Publishing.** Every minute the aggregator emits a metric version: a full snapshot every ~15 minutes (4.8 GB)
and deltas in between (~400 MB/min). Directions servers apply the delta to a **shadow copy** of the metric, run
customization on dirty cells, and swap pointers atomically. A query pins one metric version from start to finish,
so a swap in the middle cannot produce a path computed with mixed weights.

**ETA.** The planner's ETA is the sum of edge travel times plus turn costs along the chosen path. It is
systematically wrong in predictable ways (traffic lights, school zones, the last 500 m to find parking, a jam
that is about to clear), so production systems add a learned correction:

- Google and DeepMind described a graph neural network over "supersegments" (sequences of adjacent road
  segments) that improved ETA accuracy in Google Maps — see the
  [DeepMind post](https://deepmind.google/blog/traffic-prediction-with-advanced-graph-neural-networks/)
  and the [CIKM 2021 paper](https://arxiv.org/abs/2108.11482).
- Uber's [DeepETA](https://www.uber.com/blog/deepeta-how-uber-predicts-arrival-times/) keeps the routing engine's
  ETA as the base and has a neural network predict the **residual** between the routing ETA and observed
  arrival — a clean separation: routing finds the path, ML fixes the time.

The residual pattern is the decision here: it keeps routing deterministic and debuggable, lets the ML model be
retrained and rolled back independently, and degrades gracefully — if the ETA model is down, you serve the
uncorrected ETA.

### 7.4 Navigation sessions, rerouting, geocoding and offline maps

**The device is the navigation engine.** Instruction timing ("turn left in 200 m") needs sub-second reaction and
must survive tunnels and dead zones, so the device holds the route geometry, the steps and the tiles for the
corridor, map-matches its own GPS, and computes progress. The server is advisory.

```mermaid
stateDiagram-v2
    [*] --> Planned
    Planned --> Navigating: user starts
    Navigating --> OffRoute: matched position off route for N seconds
    OffRoute --> Rerouting: request route from current position and heading
    Rerouting --> Navigating: new route received
    Rerouting --> OfflineReroute: no network, route on device
    OfflineReroute --> Navigating: on-device route ready
    Navigating --> OfferPending: server reports faster route
    OfferPending --> Navigating: accepted or timed out
    Navigating --> Arrived: within arrival radius
    Navigating --> Ended: user stops
    Arrived --> [*]
    Ended --> [*]
```

**Two kinds of reroute.**

1. **Deviation reroute** (driver missed the turn): detected on the device when the matched position is off the
   route for a few seconds or tens of meters. The device requests a new route with its current heading so the
   result does not begin with a U-turn. Latency matters (the driver is moving at 30 m/s), so the request goes to the
   nearest directions replica, and the device can fall back to on-device routing over the downloaded corridor.
2. **Traffic reroute** (a faster route appeared): the server re-evaluates the remaining route every ~60 s using the
   newest metric (the 43K QPS from section 3). It offers a switch only if it saves more than a threshold (both
   absolute, e.g. ≥ 3–5 minutes, and relative), and applies **hysteresis** so a driver is not bounced between two
   near-equal routes.

```mermaid
sequenceDiagram
    participant V as Device nav engine
    participant N as Nav session service
    participant I as Probe ingestion
    participant D as Directions shard
    loop every 10 s
        V->>N: probe batch for session ns31
        N->>I: forward points, anonymized key
        N->>N: due for refresh, last check over 60 s ago
        N->>D: remaining route ETA and best route from current position
        D-->>N: best saves 7 min
        alt saving above threshold and outside hysteresis window
            N-->>V: better_route with token
            V->>V: show prompt, switch if accepted
        else not worth it
            N-->>V: ack only
        end
    end
```

**The herding problem.** If every driver near a jam gets the same "faster" side street, the side street jams and
everyone gets rerouted back: an oscillation the routing system caused. Mitigations include damping (only offer a
switch to a fraction of eligible sessions at a time), letting the traffic model account for predicted demand from
issued routes, and penalizing small residential roads in the cost function. This is an open problem, not a solved
one; say so in an interview.

**Geocoding at a high level.** Forward geocoding is search: parse the query into components (number, street,
city, postcode), match tokens against an inverted index with fuzzy matching and abbreviations, and rank by text
score, importance and **distance from the viewport**; interpolate house numbers along a segment when individual
addresses are missing. Reverse geocoding is a spatial lookup (nearest address or segment via a cell index, then
enclosing administrative polygons). Shard by region; autocomplete multiplies QPS by ~5 keystrokes. See
[Nominatim](https://github.com/osm-search/Nominatim), [Pelias](https://github.com/pelias/pelias),
[search autocomplete](typeahead.md) and the [web search engine](search-engine.md).

**Offline maps.** A downloadable region is a package built from the **same snapshot** as the online artifacts:

| Component | Contents | Rough size for a large metro region |
|---|---|---|
| Tiles | Vector tiles z0–z14 for the region polygon | 100–300 MB |
| Routing | Graph slice for cells inside the region, plus a boundary strip, with CH over historical speeds | 50–150 MB |
| Search | Address and place index for the region | 20–80 MB |

(The sizes are planning assumptions.) Packages are versioned; updates ship as **binary diffs** against the version
the device has, and old packages expire after a few months because roads change. Offline routing uses historical
profiles, not live traffic; when the device regains connectivity it asks the server to re-check the route.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks first |
|---|---|---|---|
| v1 | One country, 100K users | Raster tiles rendered on demand behind a CDN; graph in Postgres + pgRouting; Dijkstra/A\*; no live traffic | Route queries take seconds for long trips; renderer saturates on cold areas |
| v2 | One continent, 10M users | Pre-built vector tiles; CH in-memory routing servers; historical speed profiles; probe collection begins | Traffic cannot be applied without re-contracting; long rebuilds; ETAs wrong at rush hour |
| v3 | Worldwide, 300M users | Continent-sharded CRP planners with per-minute customization; streaming map matching; ML ETA residuals; navigation on device; offline packages; daily versioned builds with hot patches | Rerouting herds, build pipeline cost, cross-artifact version skew, privacy and regulatory constraints per country |

What changes at each step is the **ratio of preprocessing to query work**. v1 does all work at query time. v2 moves
nearly all of it into preprocessing and gives up live weights. v3 splits preprocessing into a rare topology phase
and a frequent weight phase, which is the only arrangement that serves both low latency and fresh traffic.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Bad tileset build (missing layer, broken styling) | Map renders wrong for everyone | Automated visual diffs on sample tiles; error rate in client renderer | Version flip is a pointer change: roll back the style to the previous version in seconds; canary new versions to 1% of clients |
| CDN regional outage | Slow or blank maps in a region | Edge health, client tile-error telemetry | Multi-CDN with DNS or client-side failover; device tile cache covers familiar areas |
| Traffic pipeline stalls | Speeds go stale, ETAs drift | Metric version age | Planners keep the last metric and decay toward historical profiles after ~10 minutes |
| Corrupt traffic metric (all edges 0 km/h) | Absurd routes and ETAs | Sanity checks: distribution of speeds vs yesterday, share of closed edges | Reject the version at publish time; planners validate before swap and keep the previous metric |
| Map-matching lag under load | Traffic freshness degrades | Consumer lag on the probe log | Autoscale workers; shed probes by sampling (traffic needs a sample, not every point) |
| Directions replica loses its graph (OOM, bad deploy) | Capacity loss | Health checks, load time | Many replicas per continent; new graph versions load side by side and are probed before taking traffic |
| Graph and tiles out of sync | Route line drawn off the road | Route-on-tile validation in canary | Build both from one snapshot with a shared version; route polylines come from the graph, so skew is cosmetic |
| ETA model returns garbage | Wrong ETAs everywhere | Distribution checks vs routing ETA | Clamp corrections to a band around the routing ETA; fall back to routing ETA |
| Reroute oscillation | Drivers flip routes, side streets jam | Reroute rate per area | Hysteresis, damping, demand-aware costs |
| Device loses network mid-trip | No traffic updates | Missing probes | Navigation continues on device; offline reroute on the downloaded corridor |
| GPS spoofing or fake probes ("traffic jam" pranks) | False congestion | Implausible probe density, device attestation, contributor diversity | Minimum distinct contributors per edge, anomaly detection, trust scoring per device |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why / when to switch |
|---|---|---|---|
| Tile format | Vector, z0–z14, over-zoomed | Pre-rendered raster | Raster storage grows 4× per zoom and per style; keep raster only for static-image APIs and very old clients |
| Tile freshness | Versioned immutable URLs + hot patches | Purge-in-place | Purges are slow and partial across a CDN; versioned keys make rollback a pointer flip |
| Routing algorithm | CRP-style overlay with fast customization | Contraction hierarchies | CH is faster per query but fixed-metric; use CH for distance matrices and offline |
| Graph placement | Full replica per continent in RAM | Graph database / partitioned across nodes | A search makes millions of random accesses; network hops per access are fatal |
| ETA | Routing ETA + ML residual | End-to-end ML ETA | Residual keeps routing debuggable and gives a fallback when ML fails |
| Navigation logic | On device, server advisory | Server-driven turn-by-turn | Dead zones and sub-second timing make server-driven navigation brittle; degrade toward the device |

!!! tip "Principal's lens"
    - **Version everything derived from the map, together.** Tiles, graph, search index and offline packages from
      one snapshot, with one version string, makes rollback trivial and debugging sane. Most painful maps bugs are
      skew between artifacts built at different times.
    - **Preprocessing is a product decision.** The split between topology preprocessing and metric customization
      decides how fresh traffic can be, how fast new road closures take effect and how much compute you burn. It is
      the single most consequential architectural choice in routing.
    - **The refresh loop, not the first query, dominates cost.** Millions of navigating sessions re-checking their
      routes outnumber fresh requests several to one. Tune the refresh interval and thresholds; they move both the
      bill and the herding risk.
    - **Probe data is both your best asset and your largest liability.** It makes traffic, ETA and map updates
      possible, and it is location history of real people. Trimming trip ends, minimum contributor counts, short raw
      retention and tight access control are architecture, not legal afterthoughts. See
      [security architecture](../operations/security.md).

## 11. Interview follow-ups

??? question "Why not just run A* on the full graph with a good heuristic?"
    With travel-time weights, the admissible heuristic is straight-line distance divided by the maximum speed,
    which badly underestimates most remaining trips, so A\* still explores a large region for long routes. Landmark
    heuristics (ALT) improve this noticeably, but hierarchy-based methods like CH and CRP are orders of magnitude
    faster on road networks because they skip unimportant roads entirely in the middle of the trip.

??? question "How do you apply live traffic with contraction hierarchies?"
    You either re-contract (too slow for per-minute updates on a continent), use a customizable variant that fixes
    the node ordering and recomputes only shortcut weights, or switch to a partition-based overlay like CRP whose
    customization step is designed for this. A pragmatic hybrid also works: CH over historical profiles to find
    candidate routes, then re-score candidates with live speeds — but that can miss a route that only becomes best
    because of live conditions.

??? question "A new bridge opens tomorrow. What has to happen?"
    The edit lands in the feature store; a hot-patch build regenerates the affected tiles at all zooms and publishes
    them under a patch version; the routing graph needs the new edges, which changes topology, so the next graph
    build (partition + customize) picks it up — or, for urgent cases, the build pipeline supports incremental
    topology patches for a few cells. Until then the bridge appears on the map but routing will not use it, which is
    why topology changes get their own fast path.

??? question "How do you keep the blue route line aligned with the drawn roads?"
    The route polyline comes from the routing graph's geometry, and the tiles come from the same map snapshot, so
    both share a version. During a transition, clients may render version N tiles with a version N+1 route; the
    mismatch is a few meters on edited roads and is cosmetic. Canary checks sample routes and verify they lie on
    rendered road geometry.

??? question "How would you compute a 10,000 x 10,000 travel-time matrix for a logistics customer?"
    Not with 10⁸ point-to-point queries. CH supports efficient many-to-many computation by running one upward search
    per source and per target and combining them through buckets at meeting nodes. That is why logistics APIs often
    use CH over a recent metric even when the interactive planner uses CRP.

??? question "How do you protect user privacy in the probe pipeline?"
    Drop the first and last stretch of every trip (home and work), rotate anonymous session keys so trips cannot be
    linked over days, aggregate per edge with a minimum number of distinct contributors before publishing, keep raw
    probes only briefly, and restrict access to raw data. Published speeds then reveal nothing about an individual.

??? question "What changes for walking and cycling?"
    Different profiles: different allowed edges (footpaths, stairs, bike lanes), different speeds and penalties
    (hills for cyclists), no live traffic in most places. With CRP the partition is shared and you run one
    customization per profile; with CH you need one full hierarchy per profile.

## References

- R. Geisberger, P. Sanders, D. Schultes, D. Delling, [Contraction Hierarchies: Faster and Simpler Hierarchical Routing in Road Networks](https://doi.org/10.1007/978-3-540-68552-4_24), WEA 2008.
- D. Delling, A. V. Goldberg, T. Pajor, R. F. Werneck, [Customizable Route Planning](https://www.microsoft.com/en-us/research/publication/customizable-route-planning/), SEA 2011.
- H. Bast et al., [Route Planning in Transportation Networks](https://arxiv.org/abs/1504.05140) — the standard survey of speed-up techniques.
- P. E. Hart, N. J. Nilsson, B. Raphael, [A Formal Basis for the Heuristic Determination of Minimum Cost Paths](https://ieeexplore.ieee.org/document/4082128), 1968 (A\*).
- P. Newson, J. Krumm, [Hidden Markov Map Matching Through Noise and Sparseness](https://www.microsoft.com/en-us/research/publication/hidden-markov-map-matching-noise-sparseness/), ACM SIGSPATIAL 2009.
- A. Derrow-Pinion et al., [ETA Prediction with Graph Neural Networks in Google Maps](https://arxiv.org/abs/2108.11482), CIKM 2021, and DeepMind's [Traffic prediction with advanced Graph Neural Networks](https://deepmind.google/blog/traffic-prediction-with-advanced-graph-neural-networks/).
- Uber Engineering, [DeepETA: How Uber Predicts Arrival Times Using Deep Learning](https://www.uber.com/blog/deepeta-how-uber-predicts-arrival-times/).
- [Mapbox Vector Tile specification](https://github.com/mapbox/vector-tile-spec); OpenStreetMap wiki, [Slippy map tilenames](https://wiki.openstreetmap.org/wiki/Slippy_map_tilenames); Microsoft, [Bing Maps tile system](https://learn.microsoft.com/en-us/bingmaps/articles/bing-maps-tile-system).
- Open-source engines: [OSRM](https://github.com/Project-OSRM/osrm-backend) (CH and MLD pipelines), [Valhalla](https://github.com/valhalla/valhalla), [Nominatim](https://github.com/osm-search/Nominatim), [Pelias](https://github.com/pelias/pelias).
- Related on this site: [Ride hailing](ride-hailing.md), [Proximity service](proximity-service.md), [CDN & edge](../building-blocks/cdn.md), [Caching](../building-blocks/caching.md), [Data pipelines](../patterns/data-pipelines.md), [Partitioning](../building-blocks/partitioning.md).
