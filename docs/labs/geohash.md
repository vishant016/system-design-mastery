# Geohash Explorer

!!! abstract "In one minute"
    A geohash turns a latitude/longitude pair into a short string by repeatedly halving the world: one bit
    for "east or west half", one for "north or south half", alternating, five bits per base-32 character.
    Points that share a prefix lie in the same cell, so a plain B-tree or key-value range scan becomes a
    spatial index. The catches are at the edges: two points a few meters apart can share **no prefix at all**
    when a cell boundary runs between them, so proximity search must look at the point's cell **and its
    eight neighbors**, and then filter out the false positives. This lab lets you place points, change the
    precision, and see cells, neighbors, bits and a radius query on an abstract latitude/longitude grid.

## How a geohash is built

Start with the whole world, longitude \( [-180, 180) \) and latitude \( [-90, 90) \). For each bit, bisect
one range and record which half the point falls in (1 for the upper half). Bits alternate, **longitude
first**, and every 5 bits become one character of the alphabet `0123456789bcdefghjkmnpqrstuvwxyz` (no `a`,
`i`, `l`, `o`). A hash of \( p \) characters has \( 5p \) bits, of which

$$
b_{\text{lon}} = \left\lceil \tfrac{5p}{2} \right\rceil, \qquad b_{\text{lat}} = \left\lfloor \tfrac{5p}{2} \right\rfloor
$$

so a cell spans \( 360 / 2^{b_{\text{lon}}} \) degrees of longitude and \( 180 / 2^{b_{\text{lat}}} \) degrees
of latitude. With roughly 111.2 km per degree, at latitude \( \varphi \) the cell is

$$
w \approx \frac{360}{2^{b_{\text{lon}}}} \cdot 111.2 \cdot \cos\varphi \ \text{km}, \qquad
h \approx \frac{180}{2^{b_{\text{lat}}}} \cdot 111.2 \ \text{km}
$$

Odd precisions give square-ish cells (in degrees); even precisions give cells twice as wide as they are tall.
Cells also get narrower toward the poles because meridians converge.

| Precision | Cell at the equator | Typical use |
|---|---|---|
| 1 | 5,004 km × 5,004 km | continent-scale partitioning |
| 2 | 1,251 km × 625 km | |
| 3 | 156 km × 156 km | region |
| 4 | 39.1 km × 19.5 km | metro area |
| 5 | 4.89 km × 4.89 km | neighborhood search |
| 6 | 1.22 km × 610 m | nearby places, ride-hailing supply |
| 7 | 153 m × 153 m | street block |
| 8 | 38.2 m × 19.1 m | building |
| 9 | 4.8 m × 4.8 m | |

### Radius queries: center plus eight neighbors

To find everything within \( r \) of a point, pick the finest precision whose cells are at least \( r \) wide
and tall. A circle of radius \( r \) around any point inside a cell then cannot reach beyond the adjacent
cells, so the 3 × 3 block (the cell plus its eight neighbors) is guaranteed to contain it. You fetch those
nine prefixes and filter by exact distance. The price is false positives: even in the best case, with square
cells of side exactly \( r \), the scanned area is \( 9r^2 \) and the circle is \( \pi r^2 \), so

$$
\text{false-positive share} \ \ge\ 1 - \frac{\pi r^2}{9 r^2} \approx 65\%
$$

and in practice it is usually 80–99% because precisions come in coarse steps of 32×.

## The lab

The left view shows the 32 first-level cells laid out as they actually are: 8 columns by 4 rows, in a
Z-order (Morton) pattern. The right view zooms into the cell containing point A at the chosen precision,
draws its eight neighbors (labeled with their hashes), its 32 child cells at the next precision, and the
search circle. Dots are random candidate points (seeded) inside the 3 × 3 block: green ones fall inside the
circle; red ones are false positives the query must discard. Click either view to move a point, or type
coordinates.

<div class="sd-lab" id="lab-geohash"></div>

## Experiments to try

1. **Check the classic test vector.** The default point is 57.64911, 10.40744 (Aalborg, Denmark), the
   example widely used to document geohashes. Its 9-character hash is `u4pruydqq`, the start of the
   well-known `u4pruydqqvj`. Read the bit row: the first character `u` is `11010`, meaning east, north,
   west-of-the-middle-of-that-half, north, west. Each further character adds five more halvings.
2. **Watch cells shrink.** Drag *Precision* from 1 to 9 and read the table: each step divides the cell area
   by 32, alternating between cutting it into 8 columns × 4 rows and 4 columns × 8 rows (look at the child
   grid in the zoom view). Precision 5 is about 4.9 km square at the equator, precision 6 about 1.2 km × 0.6 km.
3. **Two neighbors, no common prefix.** Click *Preset: Greenwich meridian*. A and B are about 210 m apart on
   either side of longitude 0, yet their hashes (`gcpuz…` and `u10hb…`) share **zero** characters, because
   the very first bit (east or west) differs. *Preset: equator × prime meridian* is the extreme: points
   160 m apart hash to `s0000…` and `7zzzz…`. A prefix scan alone would never put them together; the
   neighbor lookup does.
4. **A shared prefix bounds distance; a different prefix does not.** In the Aalborg preset, B is 390 m from
   A and they share 6 characters (`u4pruy`), which guarantees they lie in the same precision-6 cell (about
   650 m × 610 m at this latitude). Raise the precision to 7: they land in `u4pruyd` and `u4pruyz`, and B
   falls outside A's 3 × 3 block, which is now only about 250 m wide. Compare with experiment 3, where points
   much closer together share nothing. A long common prefix means "close"; a short one means nothing.
5. **Coverage versus false positives.** Set the radius to 1 km and turn on *Auto-pick precision*: the lab
   picks precision 5 and the 3 × 3 block covers 100% of the circle, but the false-positive share of the
   scanned area is above 90%. Turn auto off and choose precision 6: the scan is 32× smaller, but now only
   about 85% of the circle is covered, so a naive "center + neighbors" query silently misses results. Real
   systems either accept the coarser precision or cover the circle with more cells at the finer one.
6. **Neighbors at the edges of the world.** Click *Preset: near the North Pole* (precision 2). The north
   row of neighbors does not exist: there is nothing beyond 90°. Then put A near longitude 180 (for example
   0, 179.99) and look at the east neighbor: it wraps around to the far west side of the hash space
   (cell `x` has `8` as its east neighbor at precision 1). Neighbor code that does string arithmetic must handle both cases.
7. **Cells are not squares on the ground.** Move A from the equator to latitude 60 (type 60 in *A lat*). At
   the same precision the cell height stays the same but its width halves, because \( \cos 60° = 0.5 \). A
   fixed precision gives you very different search areas in Singapore and in Oslo; choose precision per
   query, not globally.
8. **Reseed the sample points.** Press *Reseed sample points* a few times. The share of red dots tracks the
   false-positive figure in the stats: it is a property of the geometry, not of the data.

## What this teaches about real systems

- **Geohash turns 2-D search into 1-D range scans.** Store `geohash#id` as a sorted key (in a relational
  index, Redis sorted set, DynamoDB sort key or Bigtable row key) and a prefix scan returns a cell. That is
  why geohash is popular: it needs no special spatial index, only ordered keys.
- **Always query the neighbors and always post-filter.** Boundary effects are not rare corner cases; for any
  small radius, a meaningful share of true matches lies in neighbor cells. After the 9 prefix scans, compute
  the real distance (haversine) and drop the false positives, which are typically the majority.
- **Precision is a cost knob.** Coarse cells mean fewer, larger scans and more filtering; fine cells mean
  more cells per query. Many systems index at one fine precision and query at a coarser prefix of it, or
  store several precisions.
- **Density varies by orders of magnitude.** A precision-6 cell in Manhattan can hold thousands of
  businesses while one in rural areas holds none. Quadtrees and S2 or H3 cells adapt better; geohash keeps
  things simple at the cost of uneven cells and pole distortion.
- **Use it for sharding with care.** Partitioning by geohash prefix keeps nearby data together (good for
  locality) and also concentrates hot cities on a few partitions (bad for balance). Hash the prefix or split
  hot cells further.

## Related pages

- [Geospatial indexing](../building-blocks/geospatial.md): geohash, quadtrees, S2 and H3 compared.
- [Design a proximity service](../case-studies/proximity-service.md): radius search at scale.
- [Partitioning](../building-blocks/partitioning.md): range partitioning and hot spots.
- [Bloom filter lab](bloom-filter.md): another structure that trades false positives for space and speed.
