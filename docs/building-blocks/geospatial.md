# Geospatial Indexing

!!! abstract "In one minute"
    A geospatial index answers "what is near this point?" and "what is inside this region?" without
    scanning every row. Ordinary B-trees index one dimension, so every practical scheme either maps
    two-dimensional space onto a one-dimensional key (geohash, Google S2, Uber H3) or builds a tree
    of nested regions (quadtrees, R-trees). Cell-based schemes turn spatial queries into a few key
    lookups or range scans, which makes them easy to cache, shard and replicate. Trees adapt to
    uneven density and handle shapes, not just points. The main trade-off is fixed cells (simple,
    shardable, but over-fetch in dense areas and under-fill in sparse ones) versus adaptive
    structures (balanced per query, but harder to distribute and update at high write rates).

## Why it matters

"Find restaurants within 2 km", "find the nearest available drivers", "which delivery zone is this
address in" and "what map tiles cover this viewport" all show up in interviews and in production.
The naive query is a filter on latitude and longitude:

```sql
SELECT id FROM places
WHERE lat BETWEEN :lat - 0.018 AND :lat + 0.018
  AND lng BETWEEN :lng - 0.023 AND :lng + 0.023;
```

With an index on `lat`, the database reads every row in a 4 km band that circles the planet, then
filters by longitude: tens of thousands of rows to return a few dozen. A composite `(lat, lng)` index
barely helps, because a B-tree narrows the scan only by the range on its first column. A B-tree
orders keys on a line, and nearness in two dimensions is not nearness on a line.

Every technique below recovers locality: points close in space become close in the index. They
differ in shapes supported, behavior near edges and poles, and how they distribute. The wrong choice
shows up as a hot shard over Manhattan, a missed restaurant 50 m across a cell border, or an index
that cannot absorb 250,000 driver updates per second.

## Core ideas

### Geohash: interleave bits, then base32

A geohash encodes a point by bisecting the world repeatedly. Start with longitude range
\([-180, 180]\): if the point is in the upper half, emit 1, otherwise 0, and keep the half that
contains it. Then do the same for latitude \([-90, 90]\). Alternate longitude and latitude bits,
starting with longitude. Group the bits five at a time and write each group with the base32 alphabet
`0123456789bcdefghjkmnpqrstuvwxyz` (no `a`, `i`, `l` or `o`).

The interleaving traces a **Z-order (Morton) curve**. Its useful property is that **a shared prefix
means a shared parent cell**: every point whose geohash starts with `9q8yy` lies in the same
rectangle. Cells at length n+1 are the 32 children of a cell at length n. That makes the geohash a
plain string or integer you can index with a B-tree, and "everything in this cell" becomes a prefix
or range scan:

```sql
-- all points in cell 9q8yy: a contiguous key range
SELECT id FROM places WHERE geohash >= '9q8yy' AND geohash < '9q8yz';
```

Each extra character adds 5 bits, alternately giving longitude 3 bits and latitude 2, or the
reverse. Cell size at the equator follows directly. At length 6 there are 30 bits, 15 for each axis,
so a cell spans \(360° / 2^{15} \approx 0.011°\) of longitude and \(180° / 2^{15} \approx 0.0055°\)
of latitude. One degree is about 111 km, so the cell is roughly 1.22 km wide and 0.61 km tall.

| Length | Bits (lng/lat) | Cell width × height at the equator | Typical use |
|---|---|---|---|
| 1 | 3 / 2 | 5,000 km × 5,000 km | Continent-scale partitioning |
| 2 | 5 / 5 | 1,250 km × 625 km | Country or region routing |
| 3 | 8 / 7 | 156 km × 156 km | Metro area |
| 4 | 10 / 10 | 39 km × 19.5 km | Rural radius search, coarse shards |
| 5 | 13 / 12 | 4.9 km × 4.9 km | City-district search radius |
| 6 | 15 / 15 | 1.2 km × 0.61 km | Dense-city search radius |
| 7 | 18 / 17 | 153 m × 153 m | Block level, high-zoom maps |
| 8 | 20 / 20 | 38 m × 19 m | Building, dedup, snapping |
| 9 | 23 / 22 | 4.8 m × 4.8 m | GPS precision |
| 12 | 30 / 30 | 3.7 cm × 1.9 cm | Effectively exact |

Two properties of this table cause most real-world surprises:

- **Width shrinks with latitude.** A cell's east-west width is the equatorial width times
  \(\cos(\text{latitude})\). At 60° north (Oslo, Helsinki, Anchorage), \(\cos 60° = 0.5\), so a
  length-6 cell is about 0.61 km × 0.61 km. At 80° it is about 0.21 km wide. A precision chosen for
  Singapore is wrong for Stockholm.
- **Each step changes area by 32×.** Going from length 6 to length 5 makes a cell 32 times larger.
  There is nothing in between, so the size of the candidate set jumps in big steps when you widen a
  search.

### The neighbor rule and the edge problem

Shared prefix implies closeness, but **closeness does not imply shared prefix**. Two points 1 m apart
on either side of a cell boundary can differ in the first character. The four cells that touch the
point (0°, 0°) at length 5 are `s0000` (north-east), `ebpbp` (north-west), `kpbpb` (south-east)
and `7zzzz` (south-west). They share no prefix at all, even though they meet at a single point.

The fix is to **always query the target cell and its eight neighbors**. To find neighbors, decode the
geohash into its latitude and longitude integers, add or subtract one on each axis, and re-encode.
Libraries do this with bit tricks or lookup tables. Two cases need care:

- **The antimeridian** (longitude ±180°). The east neighbor of a cell at longitude 179.99° is at
  −179.99°. Neighbor arithmetic must wrap longitude modulo 360°. Naive code returns nothing, and
  users in Fiji or the Chukotka region see empty results.
- **The poles.** A cell touching the North Pole has no northern neighbor, and near the poles cells
  become thin slivers whose "eight neighbors" cover a tiny area. Few consumer products care, but
  flight tracking, shipping and satellite systems do.

A 3×3 block of cells covers any circle whose radius is at most the cell's **shorter** side, because
the query point can be anywhere in the center cell. So the rule of thumb is: pick the finest
precision whose shorter side is at least the radius.

The rule is safe but wasteful. For a 1 km radius at the equator, the length-6 cell's shorter side is
0.61 km, which is too small, so you drop to length 5. Nine length-5 cells cover
\(9 \times 4.9^2 \approx 215\ \text{km}^2\), while the circle is \(\pi \times 1^2 \approx 3.14\ \text{km}^2\).
You fetch about **68 times more area than you need**. A better approach is a **covering**: take every
length-6 cell that intersects the circle's 2 km × 2 km bounding box. That is about
\((\lceil 2/1.22 \rceil + 1) \times (\lceil 2/0.61 \rceil + 1) = 3 \times 5 = 15\) cells, or
\(15 \times 0.74 \approx 11\ \text{km}^2\), which is only about 3.6 times the circle. Fifteen key
lookups in place of nine is a good trade when each lookup is cheap. This is exactly what S2's region
coverer automates.

Build intuition for encoding, neighbors and coverings in the [Geohash lab](../labs/geohash.md).

### Quadtrees: adapt the cell to the data

A geohash grid has the same cell size everywhere. Central Tokyo has thousands of restaurants per
square kilometer and the Australian outback has almost none. A fixed grid either overloads dense
cells or wastes lookups on empty ones.

A **point quadtree** (strictly, a region quadtree with a bucket capacity) starts with one node
covering the whole area. When a node holds more than a threshold K of points (say 100), it splits into
four quadrants and pushes its points down. The tree is deep where data is dense and shallow where it
is sparse, so **every leaf holds roughly the same number of points**.

```mermaid
flowchart TB
    ROOT["World<br/>split: over 100 points"] --> NW["NW quadrant"]
    ROOT --> NE["NE quadrant<br/>split again"]
    ROOT --> SW["SW quadrant<br/>leaf, 12 points"]
    ROOT --> SE["SE quadrant<br/>leaf, 40 points"]
    NE --> NE1["NE-NW<br/>leaf, 95 points"]
    NE --> NE2["NE-NE<br/>dense city, split again"]
    NE --> NE3["NE-SW<br/>leaf, 70 points"]
    NE --> NE4["NE-SE<br/>leaf, 8 points"]
    NE2 --> D1["4 smaller leaves<br/>about 100 points each"]
    NW --> NW1["leaf, 3 points"]
```

**Sizing.** With 200M businesses and a leaf capacity of 100, you get about 2M leaves. A 4-ary tree
has about one-third as many internal nodes as leaves, so roughly 0.67M internal nodes and 2.7M nodes
in total. Leaves hold 200M ids at 8 bytes each, about 1.6 GB, plus perhaps 100 bytes of bounding box
and bookkeeping per node, about 0.27 GB. Around 2 GB in total fits comfortably in RAM on every
search server. Building it from a snapshot takes minutes. The
[Proximity Service](../case-studies/proximity-service.md) case study uses exactly these numbers.

**Static vs dynamic.** A quadtree over businesses changes slowly (thousands of edits per hour), so
the usual design is **static**: rebuild from a snapshot every few minutes or hours, or apply a small
stream of inserts, and swap the new tree in atomically. A quadtree over moving objects (drivers,
couriers, scooters) is **dynamic**: every position update may move a point between leaves, trigger a
split, or leave an under-full leaf that should merge. At 250K updates per second that means
fine-grained locking or a single-writer-per-shard design, and rebalancing work you have to schedule.
That is why systems tracking moving objects usually prefer fixed cells with a hash map
(cell → set of objects), where an update is "remove from old cell, add to new cell" and only happens
when the object crosses a boundary.

**Nearest-K is natural on a tree.** Use a best-first search: a priority queue ordered by the minimum
distance from the query point to each node's bounding box. Pop the closest node; if it is a leaf, add
its points to a result heap; otherwise push its children. Stop when the K-th best result is closer
than the next node in the queue. The search touches one or two leaves in dense areas and walks
further in sparse ones, automatically.

### Google S2: a Hilbert curve on the faces of a cube

[S2](https://s2geometry.io/) avoids the two big geohash flaws: distortion near the poles and
discontinuities in the curve. It works in four steps:

1. **Project the sphere onto a cube.** Six faces, each covering about 85M km² of the Earth's surface.
   Projecting onto a cube instead of a latitude-longitude rectangle keeps cells far more uniform in
   size and shape everywhere, including the poles.
2. **Subdivide each face as a quadtree**, 30 levels deep. A level-k cell has four children at
   level k+1.
3. **Order cells along a Hilbert curve.** Unlike the Z-order curve, consecutive positions on a Hilbert
   curve are always adjacent in space. There are no long jumps, so a range of ids maps to a more
   compact region.
4. **Encode a cell as a 64-bit integer:** 3 bits for the face, 2 bits per level along the curve
   (60 bits for 30 levels) and a trailing 1 bit marking the level.

The result: **every descendant of a cell occupies a contiguous id range**. "All points in cell C" is
one B-tree range scan on a 64-bit integer column, in any database. Cell sizes per level come from the
[S2 cell statistics](https://s2geometry.io/resources/s2cell_statistics):

| S2 level | Average cell area | Approximate side | Typical use |
|---|---|---|---|
| 0 | 85M km² | One cube face | |
| 8 | 1,300 km² | ~36 km | Regional sharding |
| 10 | 81 km² | ~9 km | City-level shards |
| 12 | 5.1 km² | ~2.3 km | Neighborhood search |
| 13 | 1.3 km² | ~1.1 km | Dense-city search |
| 16 | 19,800 m² | ~140 m | Block level |
| 20 | 77 m² | ~9 m | Building, GPS precision |
| 30 | 0.74 cm² | ~1 cm | Leaf cell, effectively exact |

Within a level, the largest cell is only about 2.1 times the smallest (at level 12, 6.38 km² vs
3.04 km²). For a latitude-longitude grid such as geohash, the equivalent ratio between equator and
60° is 2×, and it grows without bound toward the poles.

**Region coverers** are where S2 shines. Given any region (a circle, a polygon for a delivery zone,
a viewport) and limits such as `min_level`, `max_level` and `max_cells`, the coverer returns a small
set of cells of **mixed levels** whose union contains the region: big cells in the interior, small
cells along the boundary. You trade the number of cells (each is one range scan) against how much
area outside the region you fetch: a circle covered with only a few large cells drags in a lot of
outside area, while a few dozen cells hug the boundary closely. You can also index *shapes* by storing the covering of each
polygon, which is how "which delivery zone contains this address" becomes an integer lookup. See the
[S2 coverings guide](https://s2geometry.io/devguide/examples/coverings).

### Uber H3: hexagons

[H3](https://h3geo.org/) projects the sphere onto an **icosahedron** (20 triangular faces) and tiles
it with hexagons. Resolution 0 has 122 base cells: 110 hexagons plus **12 pentagons**, which are
mathematically unavoidable when tiling a sphere with hexagons. Every resolution keeps exactly 12
pentagons, placed over oceans where possible. There are 16 resolutions (0–15). Each finer
resolution has about **7 times** as many cells (an "aperture 7" grid), so each step cuts area by
about 7×, a gentler step than geohash's 32×.

| H3 resolution | Average hexagon area | Average edge length | Typical use |
|---|---|---|---|
| 5 | 253 km² | 9.9 km | Regional aggregates |
| 7 | 5.2 km² | 1.4 km | City zones, coarse surge areas |
| 8 | 0.74 km² | 530 m | Neighborhood demand and supply |
| 9 | 0.105 km² | 200 m | Driver matching, pickup areas |
| 10 | 0.015 km² | 76 m | Street-level aggregation |
| 15 | 0.9 m² | 0.6 m | Finest resolution |

Figures from the [H3 resolution table](https://h3geo.org/docs/core-library/restable).

**Why hexagons?**

- **One kind of neighbor.** A square has 4 edge neighbors and 4 corner neighbors at two different
  distances (1 and \(\sqrt{2}\) cell widths). A hexagon has 6 neighbors, all sharing an edge and all
  at the same center-to-center distance. Smoothing, gradients, flow between cells and "spread demand
  to adjacent cells" become uniform, which matters for surge pricing and supply-demand models.
- **Rings are natural.** The set of cells within k steps of a cell (a "k-ring" or grid disk) has
  \(1 + 3k(k+1)\) cells: 7 for k = 1, 19 for k = 2, 37 for k = 3. A k-ring approximates a circle much
  better than a square block of squares does, so radius queries fetch less wasted area.
- **Better approximation of distance.** Hexagons are closer to circles than squares, so "cells
  within k rings" is a decent proxy for "within distance d".

**The cost: imperfect nesting.** Seven hexagons cannot exactly tile a larger hexagon. An H3 cell's
children cover *approximately* its area, so aggregating by parent cell is approximate along edges,
and you cannot treat the hierarchy as a strict containment tree the way S2 does. H3 indexes are
also 64-bit integers, but children of a cell are not guaranteed to be one contiguous id range, so
range-scan tricks that work for S2 need care. Uber built H3 for analysis and marketplace dynamics,
which is described in its [H3 announcement](https://www.uber.com/blog/h3/). The
[Ride Hailing](../case-studies/ride-hailing.md) case study uses H3 cells for the live driver index.

### R-trees and database spatial indexes

Cell schemes handle points well. For **shapes** (road segments, building footprints, delivery zone
polygons, country borders), the classic structure is the **R-tree**
([Guttman, SIGMOD 1984](https://dl.acm.org/doi/10.1145/602259.602266)). It is a balanced tree, like a
B-tree, where each entry is a **minimum bounding rectangle** (MBR) and each internal node's rectangle
encloses its children's. A query descends into every child whose rectangle intersects the search
area.

- Rectangles at the same level **may overlap**, so a query can descend multiple branches. Insertion
  heuristics (R*-tree, bulk loading with sort-tile-recursive) exist to minimize overlap and dead
  space.
- It handles points, lines and polygons uniformly, and it is fully dynamic, with logarithmic inserts
  and deletes.
- Results are candidates by bounding box. You still run an exact geometry test, such as "does this
  polygon really contain the point", on each one.

**PostGIS** builds R-tree-style indexes on top of PostgreSQL's generic **GiST** framework. Two things
are worth knowing for interviews and production:

```sql
CREATE INDEX places_geom_gix ON places USING GIST (geom);

-- radius query: index-assisted, exact distance on geography (meters)
SELECT id FROM places
WHERE ST_DWithin(geom::geography, ST_MakePoint(:lng, :lat)::geography, 2000);

-- k nearest: the <-> operator walks the index in distance order
SELECT id FROM places
ORDER BY geom <-> ST_SetSRID(ST_MakePoint(:lng, :lat), 4326)
LIMIT 20;
```

`ST_DWithin` uses the index to find candidates in a bounding box and then filters exactly. The `<->`
operator in an `ORDER BY ... LIMIT` clause gives index-assisted nearest-neighbor search, walking the
tree best-first ([PostGIS docs](https://postgis.net/docs/geometry_distance_knn.html)). One trap:
`geometry` in SRID 4326 measures distance in degrees, and a degree of longitude shrinks with
latitude. Use the `geography` type, or a projected coordinate system, when you need meters.

**Elasticsearch/Lucene** index `geo_point` fields with BKD trees, a disk-friendly k-d tree variant.
**Redis GEO** stores points in a sorted set scored by a 52-bit geohash, so `GEOSEARCH` is a few range
scans plus an exact distance filter
([Redis docs](https://redis.io/docs/latest/develop/data-types/geospatial/)). For many products, one
of these is the right v1 answer.

## How it works under the hood

### The two-phase query: candidates, then exact filter

Every spatial index follows the same shape. The index finds a superset of the answer cheaply, using
cells or bounding boxes. Then an exact computation removes false positives and ranks the rest.

```mermaid
flowchart LR
    Q["Query<br/>point + radius 2 km"] --> COV["Cover the circle<br/>cells or tree nodes"]
    COV --> LOOK["Lookups or range scans<br/>per cell"]
    LOOK --> CAND["Candidates<br/>about 2-4x the answer"]
    CAND --> EXACT["Exact filter<br/>haversine distance, polygon test"]
    EXACT --> RANK["Rank<br/>distance, rating, ETA"]
    RANK --> TOPK["Top K results"]
```

**Distance.** The great-circle (haversine) distance between two points with latitudes
\(\varphi_1, \varphi_2\) and longitudes \(\lambda_1, \lambda_2\), on a sphere of radius
\(R \approx 6{,}371\ \text{km}\):

$$
d = 2R \arcsin\sqrt{\sin^2\!\left(\frac{\varphi_2-\varphi_1}{2}\right) + \cos\varphi_1\cos\varphi_2\sin^2\!\left(\frac{\lambda_2-\lambda_1}{2}\right)}
$$

For distances under a few tens of kilometers, the **equirectangular approximation**
\(x = \Delta\lambda \cos\bar{\varphi},\ y = \Delta\varphi,\ d = R\sqrt{x^2+y^2}\) is accurate to well
under 1% and much cheaper. Hot filtering loops commonly use it, sometimes with the squared distance to
skip the square root. And remember that **straight-line distance is not travel distance**. A
restaurant 300 m away across a river may be a 4 km drive. Ride-hailing and food delivery rank
candidates by road-network ETA, which is far more expensive, so the index's job is to produce a
small candidate set for that step.

### Radius queries vs k-nearest-neighbor

A **radius query** ("everything within 2 km") has a fixed area, so a covering computed once gives
the answer. Its problem is variance in result size: 2,000 results in midtown Manhattan, zero in a
small town.

A **k-nearest query** ("the 20 nearest") has a fixed result size and unknown area. Strategies:

1. **Expanding rings.** Query the center cell's neighborhood. If you have fewer than K candidates,
   expand: the next H3 k-ring, the next S2 level up, or the next shorter geohash. Cap the maximum
   radius. A subtle correctness point: once you have K candidates, the K-th nearest may still be
   outside your current search area if the area's inscribed circle is smaller than the K-th
   distance. Expand once more until the searched area's inner radius exceeds the K-th candidate's
   distance.
2. **Best-first tree search** on a quadtree or R-tree, as above. It is exact and adaptive, and it is
   what PostGIS `<->` does.
3. **Over-fetch, then rank.** Products rarely want pure distance order. Fetch K = 50–200 candidates,
   then rank by a blend of distance, quality and business rules.

### Moving objects: the update path

For drivers or couriers, the write path dominates. With 1M online drivers reporting every 4 seconds,
that is \(10^6 / 4 = 250{,}000\) updates per second. A cell-based in-memory index handles it like
this:

1. Compute the cell for the new position (pure arithmetic, around a microsecond).
2. If the cell is unchanged, update the position in place. This is the common case: at 10 m/s
   (36 km/h), a driver moves 40 m between reports, while an H3 resolution-9 hexagon is about 350–400 m
   across. A 40 m step crosses a boundary only about one time in seven, so most updates change
   nothing structural.
3. If the cell changed, remove the driver from the old cell's set and add it to the new one.
4. Expire drivers whose last update is older than a few intervals, so a dead phone does not stay
   "available" forever.

Updates and queries touch only cell-level structures, so you can shard by cell (or by city) and
scale writes horizontally. Persist the stream to a log for analytics; the live index itself can be
rebuilt from the next 4 seconds of updates after a crash, so it does not need durable storage.

### Sharding geo data and hot cells

When the index or the write rate outgrows a machine, you shard. The partition key choice follows the
same logic as [Partitioning & Consistent Hashing](partitioning.md), with a spatial twist:

```mermaid
flowchart TB
    REQ["Query near point P"] --> ROUTER["Geo router<br/>cell or region to shard map"]
    ROUTER -->|"city = NYC"| S1["Shard: NYC<br/>split by S2 level-10 cells"]
    ROUTER -->|"city = Pune"| S2N["Shard: Pune"]
    ROUTER -->|"rural cells"| S3["Shard: rest of region<br/>many sparse cells"]
    S1 --> HOT["Hot cell: stadium<br/>replicated read copies"]
    ROUTER -.->|"query spans border"| S3
```

| Sharding scheme | Locality | Balance | Cross-shard queries | Fits |
|---|---|---|---|---|
| By city or market | Excellent; most queries hit one shard | Poor; NYC vs a small city | Rare (city borders) | Ride hailing, food delivery, where business rules are per city anyway |
| Range of cell ids (S2/geohash prefix) | Good; neighbors usually co-located | Poor unless ranges split by load | At range boundaries | Large static indexes, map tiles, feature stores |
| Hash of cell id | None between neighboring cells | Good on keys, not on load | Every radius query fans out to several shards | Write-heavy point data where queries are single-cell |
| Directory: cell → shard, load-based | Tunable | Good; split hot cells, merge cold | Bounded by design | Mature systems at large scale |

**Hot cells** are the spatial version of hot keys: an airport, a stadium after a concert, Times
Square on New Year's Eve, a city center at lunch. Hashing balances cells, not load, so one cell can
hold 20% of a city's queries. Mitigations:

- **Use finer cells where density is high.** Index dense areas at a deeper level (S2 level 14 in
  midtown, level 11 in suburbs). This is the quadtree idea applied to a cell grid.
- **Split shards by load, not area.** A directory that maps cell ranges to shards can split a busy
  range in two without touching the rest of the world.
- **Replicate hot read shards** and spread queries across replicas.
- **Cap and sample.** A query that would return 5,000 drivers needs only the closest few dozen.
  Stop scanning early, and keep per-cell lists sorted or bucketed so the scan can stop.
- **Precompute aggregates.** Demand heatmaps and surge pricing work on per-cell counts, not
  individual points, so maintain counts per cell in a stream processor rather than querying points.

Queries near shard borders must fan out to both shards and merge. Keep that rare by putting borders
where few people cross them (rivers, city limits, oceans), which is one reason city-based sharding
is popular in practice.

## Trade-offs

| | Geohash | Quadtree | S2 | H3 | R-tree (PostGIS GiST) |
|---|---|---|---|---|---|
| Shape | Rectangles on a lat/lng grid | Adaptive rectangles | Quadrilaterals on cube faces | Hexagons (12 pentagons) | Overlapping bounding boxes |
| Key | String or integer prefix | Tree node pointer | 64-bit int, Hilbert order | 64-bit int | Tree node pointer |
| Step between levels | 32× area | 4× (adaptive) | 4× | ~7× | Data-driven |
| Uniformity | Poor near poles | Adapts to data | Good (~2× variation) | Very good | Data-driven |
| Neighbors | 8, two distances | Tree walk | 8, two distances | 6, equidistant | Tree walk |
| Exact nesting | Yes | Yes | Yes | No (approximate) | Not applicable |
| Range-scan friendly | Yes, prefix | No | Yes, contiguous descendant ranges | Partly | Inside the DB only |
| Shapes (polygons) | Via covering | Awkward | Via region coverer | Via polyfill | Native |
| Moving objects at high write rates | Good (hash map per cell) | Hard (splits, locking) | Good | Good | Moderate (in a DB) |
| Easiest when | You need a simple key in any store | Density varies wildly, static data | Global system, polygons, coverings | Aggregation, marketplaces, flows | You already run Postgres |

**Decision guide.** Start with the database you already run: PostGIS, Elasticsearch geo or Redis GEO
covers most products to millions of points and thousands of QPS. Move to an in-memory cell index when
you need custom ranking, very high QPS or very high update rates. Choose S2 for general global
indexing and polygon coverage, H3 when analysis and neighbor relationships (surge, supply, ETAs per
zone) are central, and geohash when you want a human-readable key that every store can range-scan.
Choose a quadtree when you need nearest-K with strongly uneven density over data that changes slowly.

## Numbers to remember

- Geohash length 5 ≈ 4.9 km × 4.9 km; length 6 ≈ 1.2 km × 0.61 km; length 7 ≈ 153 m square. Each
  character is 5 bits and changes cell area by 32×.
- East-west cell width scales with cos(latitude): half at 60°.
- 3×3 neighborhood covers a radius up to the cell's shorter side; for a 1 km radius with geohash, that
  over-fetches about 68× by area, while a 15-cell covering over-fetches about 3.6×.
- S2: 6 faces, 30 levels, 64-bit ids; level 12 ≈ 5 km², level 13 ≈ 1.3 km², level 30 ≈ 1 cm².
- H3: 16 resolutions, ~7× per step, 12 pentagons per resolution; res 8 ≈ 0.74 km², res 9 ≈ 0.1 km²
  (200 m edge). A k-ring has \(1 + 3k(k+1)\) cells (7, 19, 37).
- 1° latitude ≈ 111 km; Earth radius ≈ 6,371 km.
- 200M points with 100-point leaves: ~2M leaves, ~2.7M quadtree nodes, ~2 GB in memory.
- 1M drivers at one update per 4 s = 250K writes/s; only about one in seven crosses an H3 res-9 boundary.

## Failure modes and gotchas

- **Missing results at cell edges.** Querying only the cell containing the point misses neighbors
  a meter away. Always query a neighborhood or a covering.
- **Antimeridian and pole bugs.** Bounding boxes that cross ±180° longitude become "inverted"
  (min > max), and naive code returns nothing or the whole world. Test with points in Fiji, near the
  date line and above 80° latitude.
- **Precision tuned for one latitude.** A geohash length chosen in Bangalore silently halves the
  effective east-west coverage in Helsinki. Choose precision from the shorter side at the query
  latitude, or use S2 or H3, which vary less.
- **Degrees treated as meters.** `ST_Distance` on SRID 4326 `geometry` returns degrees. A "500"
  threshold meant as meters becomes 500 degrees, which matches the whole planet.
- **Hot cells under events.** A concert ends and one cell takes 50× its usual load. Without load-based
  splitting or read replicas, that shard's latency affects everyone routed to it.
- **Stale moving objects.** A driver whose app crashed remains in the index as available. Use TTLs on
  positions and require a recent heartbeat to be matchable.
- **Straight-line distance used as travel time.** Ranking by crow-flies distance sends a courier
  across a river with no bridge. Use the index for candidates and a routing engine for ordering. See
  [Maps & Navigation](../case-studies/maps-navigation.md).
- **H3 hierarchy treated as exact.** Summing child-cell counts to get parent counts is approximate at
  hexagon edges. If exact containment matters (billing, legal zones), aggregate on polygons or use
  S2.

## In the real world

- **Google S2**: [S2 cell hierarchy guide](https://s2geometry.io/devguide/s2cell_hierarchy).
- **Uber H3** was open-sourced in 2018 for marketplace analysis and dynamic pricing:
  [Uber engineering blog](https://www.uber.com/blog/h3/) and [h3geo.org](https://h3geo.org/). See
  [Uber](../real-world/uber.md).
- **Redis GEO** commands (`GEOADD`, `GEOSEARCH`) are geohash-scored sorted sets:
  [Redis geospatial docs](https://redis.io/docs/latest/develop/data-types/geospatial/).
- **PostGIS** provides GiST-based R-tree indexes and index-assisted KNN through the `<->` operator:
  [PostGIS KNN docs](https://postgis.net/docs/geometry_distance_knn.html).
- **Geohash** itself was released into the public domain by Gustavo Niemeyer in 2008, and its
  encoding and edge cases are summarized well on
  [Wikipedia](https://en.wikipedia.org/wiki/Geohash).

Case studies that use this page: [Proximity Service](../case-studies/proximity-service.md) (static
index, radius and nearest-K search), [Ride Hailing](../case-studies/ride-hailing.md) (moving objects,
H3 cells), [Food Delivery](../case-studies/food-delivery.md) (delivery zones, courier matching) and
[Maps & Navigation](../case-studies/maps-navigation.md) (tiles and features sharded by S2 cell).

!!! tip "Principal's lens"
    - **The cell id becomes a contract.** Once cell ids appear in cache keys, analytics tables,
      pricing zones and shard maps, changing the scheme or resolution is a multi-team migration.
      Pick the system and the resolutions deliberately, write them down, and version them.
    - **Shard by business geography, not pure math.** Markets, cities and countries have their own
      pricing, regulations and launch schedules. Aligning shards with them makes operations,
      incident blast radius and data residency simple. Use cell math inside each market.
    - **Separate candidate generation from ranking.** The geo index should be dumb, fast and
      replicated. Business logic (ETA, ratings, promotions, fairness) lives in a ranking stage that
      can evolve without touching the index.
    - **Plan for density, not area.** Load follows people and events. Build the ability to split a
      hot cell before you need it, and justify a custom in-memory index by measured QPS, update
      rate or ranking needs, not elegance: PostGIS and Elasticsearch carry products a long way.

## Interview angle

Geospatial indexing comes up in proximity search (Yelp), ride hailing (Uber), food delivery, maps,
and "find friends nearby". Strong answers:

- State **why a B-tree on lat/lng fails** in one sentence, then pick an index and justify it.
- Quantify: index size (it often fits in RAM, so you **replicate rather than shard**), write rate
  for moving objects, and cell size against the query radius.
- Handle **edges** (neighbors or coverings) and **density** (variable precision, expanding search,
  hot cells) without prompting.
- Separate **static** places (rebuild a snapshot) from **moving** objects (in-memory cell map with
  TTLs).
- Distinguish **straight-line candidates** from **road-network ranking**.

Sample questions:

1. Design "find the 20 nearest coffee shops" for 200M places and 15K QPS. Do you shard the index?
2. Geohash or quadtree for a proximity service, and why? What changes if the points move?
3. Why do hexagons help for surge pricing? What do you give up?
4. How would you shard a driver-location index for 1M drivers updating every 4 seconds, and handle a
   stadium letting out?
5. How do you determine which delivery zone (a polygon) an address falls in at 50K QPS?

## Check yourself

??? question "Two points are 2 m apart, but their length-6 geohashes share no characters. How is that possible, and what does your query do about it?"
    Geohash prefixes guarantee "same prefix means same cell", not the reverse. Points on either side
    of a major boundary (the equator or prime meridian, or any high-level cell edge) can differ from
    the first character, for example `s0000` and `7zzzz` around (0°, 0°). Queries must search the
    containing cell plus its neighbors, or a covering of the search area, never the single cell.

??? question "You need a 1 km radius search in Oslo (about 60° N) using geohash with a 3×3 neighborhood. Which precision, and why does latitude matter?"
    The 3×3 rule needs a cell whose shorter side is at least 1 km. Length 6 is 1.22 km × 0.61 km at the
    equator, and at 60° the width halves to about 0.61 km, so both sides are about 0.61 km: too
    small. Length 5 is about 4.9 km tall and 2.45 km wide at 60°, which works but over-fetches
    heavily (9 × 4.9 × 2.45 ≈ 108 km² for a 3.14 km² circle). A better answer is a covering of
    length-6 cells over the circle's 2 km × 2 km bounding box: about 5 × 5 = 25 cells of 0.37 km²,
    roughly 9 km², or S2/H3 coverings that vary less with latitude.

??? question "Why do ride-hailing systems usually prefer a hash map of cells over a dynamic quadtree for live driver locations?"
    With 250K updates per second, the update path dominates. In a cell map, an update is O(1) and
    usually touches nothing structural, because only about one update in seven crosses a cell
    boundary. A dynamic quadtree must move points between leaves, split full leaves, merge empty
    ones, and coordinate concurrent writers. Cells also shard naturally by city or cell range, while
    a tree is awkward to distribute.

??? question "What property of S2 cell ids makes 'all points in this region' efficient in a plain key-value or relational store?"
    S2 orders cells along a Hilbert curve and encodes the hierarchy in the id, so every descendant of a
    cell lies in one contiguous 64-bit id range. A region coverer turns any shape into a handful of
    cells of mixed levels, and each becomes one range scan on an integer index. No spatial extension
    is needed.

??? question "An H3 k-ring of radius 2 around a pickup point: how many cells, and roughly what area at resolution 9?"
    \(1 + 3 \cdot 2 \cdot 3 = 19\) cells. At resolution 9 each hexagon averages about 0.105 km², so the
    ring covers about 2 km², roughly a circle of 800 m radius. That is a good first ring for driver
    matching in a dense city. Expand to k = 3 (37 cells) or more if too few drivers are found.

??? question "A concert ends and one cell's shard spikes to 50× normal query load. What do you do now, and what do you change for next time?"
    Now: shed or cap work per query (return the nearest few dozen, not all), serve stale aggregates,
    and add read replicas for that shard if the system supports it. For next time: index dense areas at
    finer cells, use a directory-based shard map so a hot cell range can be split by load, pre-scale
    for scheduled events, and keep per-cell counts in a stream processor so heatmaps and surge
    pricing do not query individual points.

## Further reading

- [S2 Geometry library and cell hierarchy](https://s2geometry.io/devguide/s2cell_hierarchy)
- [S2 cell statistics by level](https://s2geometry.io/resources/s2cell_statistics)
- [H3: Uber's Hexagonal Hierarchical Spatial Index](https://www.uber.com/blog/h3/)
- [H3 resolution table](https://h3geo.org/docs/core-library/restable)
- [R-trees: A Dynamic Index Structure for Spatial Searching — Guttman, SIGMOD 1984](https://dl.acm.org/doi/10.1145/602259.602266)
- [PostGIS nearest-neighbor operator](https://postgis.net/docs/geometry_distance_knn.html)
- [Redis geospatial indexes](https://redis.io/docs/latest/develop/data-types/geospatial/)
- [Geohash overview](https://en.wikipedia.org/wiki/Geohash)
