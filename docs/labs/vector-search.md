# Vector Search (HNSW)

!!! abstract "In one minute"
    Exact nearest-neighbour search compares the query with every vector: \( N \) distance computations.
    HNSW (Hierarchical Navigable Small World) builds a layered graph instead. Sparse upper layers act as
    express lanes, and the dense bottom layer holds every point. A query walks greedily from a fixed
    entry point at the top, drops a layer each time it cannot get closer, and finishes with a
    best-first search of width `efSearch` at layer 0. This lab builds that graph in your browser on
    300 to 1,500 clustered 2D points. Click to place a query, watch the search, and compare it with
    brute force: recall@k, distance computations, and the true neighbours it missed. A colour filter
    shows why a selective post-filter quietly returns too few results.

## The model

Points are drawn from nine Gaussian clusters plus 12% uniform background noise in the unit square.
Each point also gets a colour, independent of its position: blue 50%, green 30%, orange 15% and purple
5%. The colour is the metadata attribute used by the filter. Distance is Euclidean (the lab compares
squared distances, which rank points identically).

### Building the graph

This follows the HNSW paper ([Malkov and Yashunin](https://arxiv.org/abs/1603.09320)) with a few
simplifications (no deletes, no concurrent inserts, a single thread).

1. **Pick a level.** Each new point gets a top layer
   \( \ell = \lfloor -\ln(U) \cdot m_L \rfloor \) with \( U \) uniform in (0, 1] and
   \( m_L = 1/\ln M \). So a point reaches layer 1 with probability \( 1/M \), layer 2 with
   \( 1/M^2 \), and so on: with \( M = 6 \) and 1,000 points, about 167 points on layer 1, 28 on
   layer 2 and 5 on layer 3. The expected number of layers grows as \( \log_M N \).
2. **Find where it belongs.** From the current entry point, search greedily (candidate list of 1)
   down to layer \( \ell + 1 \). From layer \( \ell \) down to 0, run a best-first search with a
   candidate list of size `efConstruction`.
3. **Pick neighbours with the heuristic.** From those candidates, nearest first, keep a candidate only
   if it is closer to the new point than to every neighbour already kept, up to \( M \) links. This
   discards links that point the same way as a closer one, which keeps links to other clusters alive.
4. **Link both ways, and prune.** Add the reverse links. If a node now has more than \( M \) links
   (or \( 2M \) at layer 0, the paper's recommended \( M_{\max 0} \)), re-run the heuristic on its
   links to cut it back.

### Searching

Start at the entry point on the top layer. On each upper layer, move to whichever neighbour is closer
to the query until none is, then drop a layer. At layer 0, run a best-first search that keeps two
lists: a candidate queue ordered by distance, and the best `ef` results found so far. Stop when the
closest unexpanded candidate is farther than the worst of the `ef` results. Return the best \( k \).
The effective width is \( \max(\text{efSearch}, k) \), because a list shorter than \( k \) cannot hold
\( k \) answers.

$$
\text{recall@}k = \frac{|\,\text{returned} \cap \text{true top-}k\,|}{k}
$$

Every distance the search computes is counted, including on the upper layers. Brute force computes
exactly \( N \) and is always exact, so it is the ground truth.

### Filters

With a filter ("only purple"), the lab offers the two simplest strategies:

- **Post-filter**: run the normal search, then drop the results that do not match. If a fraction
  \( s \) of points match, about \( s \cdot \text{ef} \) of the ef candidates survive, so you need
  \( \text{ef} \approx k/s \) to expect \( k \) results: 200 for \( k = 10 \) and \( s = 5\% \).
- **Filter during traversal**: traverse through every node, but admit only matching nodes into the
  result list, and do not stop until it holds ef matches. This is how hnswlib's search loop applies
  its filter function: non-matching nodes are still expanded, but only allowed ones enter the result
  list ([hnswlib source](https://github.com/nmslib/hnswlib/blob/master/hnswlib/hnswalg.h)). It returns \( k \) results
  when they are reachable, but it pays for every non-matching node it walks through.

## The lab

Click anywhere to place a query (or focus the plot and press ++enter++ for a random one). Larger dots
live on higher layers. Dots with a thick coloured outline are nodes the search expanded, and dots with
a thin outline are nodes whose distance it computed. Thin lines are distance computations; thick lines
lead to each expanded node, dashed on the upper layers. After the search, a green ring marks
a returned point that is a true neighbour, and a red dashed ring marks a true neighbour the search
missed (or a returned point that is not one). *Layer view* draws the links of one layer.

<div class="sd-lab" id="lab-vector-search"></div>

## Things to try

1. **Far fewer distances than brute force.** With the defaults (1,000 points, \( M = 6 \),
   `efConstruction` = 24, `efSearch` = 10, \( k = 10 \)) a typical query computes 40 to 60 distances,
   about 5% of brute force, and finds all ten true neighbours. Set *Points* to 300 and then 1,500 and
   press *Measure*: the mean cost goes from about 36 to about 50 distances while \( N \) grows five
   times. That slow growth is the point of the hierarchy.
2. **Watch the express lanes.** Set *Layer view* to the top layer, then step down. The top layer has a
   handful of nodes with long links; layer 0 has every node with short ones. Press *Random query* and
   *Step*: the first hops cross the plane in big jumps, and almost all the work happens in the
   neighbourhood of the answer at layer 0.
3. **efSearch buys recall.** Set \( k = 1 \) and `efSearch` = 1 and press *Measure*. Recall@1 is about
   90%: a greedy walk sometimes stops at a local minimum, often a point at the edge of a neighbouring
   cluster. Raising `efSearch` to 4 brings it to 100% for a few more distance computations. The table
   is the recall-versus-cost curve you tune in production.
4. **A poor graph makes every query pay.** Set \( M = 4 \) and `efConstruction` = 8 (the index
   rebuilds), keep \( k = 10 \), and measure: recall@10 is about 98.6% at `efSearch` = 10 and still
   short of 100% at 64. Only at 128, with about 170 distance computations per query, does it match
   what the default graph gets at `efSearch` = 10 for about 46. A wider search can only work around
   paths the build did not create, and it pays for that on every query. Changing \( M \) or
   `efConstruction` means rebuilding the index; `efSearch` is the only knob that is free at query time.
5. **Post-filter starves.** Reset \( M = 6 \), `efConstruction` = 24, set *Filter* to *only purple*
   (5%) and *Filter mode* to *post-filter*. A top-10 query returns 0 or 1 result with no error. Press
   *Measure*: it takes `efSearch` = 200 to return about 9 of 10, in line with \( k/s = 200 \). With
   *only blue* (50%), `efSearch` = 32 already fills all ten.
6. **Filtering during traversal has a cost cliff.** Switch *Filter mode* to *filter during traversal*.
   Every query now returns ten purple points with 100% recall, at about 245 distance computations
   instead of 46. Raise `efSearch` to 64 and measure again: there are only about 50 purple points, so
   the result list never fills, and the search becomes exhaustive: more than 1,000 distance
   computations, worse than brute force. Compare the *Exact search on the filtered set* stat: scanning
   just the 50 purple points is cheaper still. That is why engines switch to pre-filtering plus brute
   force when a filter is very selective.
7. **Queries between clusters.** Click in the empty space between two clusters with \( M = 4 \) and
   `efConstruction` = 8. Misses are more common there: the true neighbours sit in two different
   clusters, and the graph links between clusters are few.

## What to notice

- **Recall is a dial, not a property.** The same index gives 90% or 100% depending on `efSearch`,
  \( k \) and where the query lands. Measure it against brute force on a sample of real queries, as
  the *Measure* button does, and track it over time.
- **Cost grows slowly with N.** The hierarchy makes the number of hops roughly logarithmic in \( N \),
  so HNSW's advantage over brute force widens as the corpus grows. The HNSW paper reports
  logarithmic complexity scaling.
- **Build parameters are fixed at build time.** \( M \) and `efConstruction` decide which paths exist.
  They trade memory and build time for a graph in which a small `efSearch` is enough.
- **Filters break the graph's assumptions.** The graph connects *all* points. A filter that removes
  most of them leaves results scattered across a graph built for different neighbours. Post-filtering
  silently under-fills, and filtering during traversal can degrade into a full scan. Real engines
  estimate selectivity first and choose a strategy per query.
- **2D flatters every ANN index.** In two dimensions, neighbourhoods are well separated and greedy
  routing rarely gets stuck, so recall here is close to 100% with tiny lists. Real embeddings have
  hundreds of dimensions, where distances concentrate and the same `efSearch` gives lower recall.
  Benchmarks on real datasets, such as [ANN-Benchmarks](https://ann-benchmarks.com/), are the place
  to look for realistic recall-versus-throughput curves.

## Check yourself

??? question "Why does HNSW assign levels with an exponentially decaying distribution instead of putting every k-th point on the next layer?"
    The random assignment needs no global coordination: each insert picks its level independently, so
    the index can grow one point at a time and still keep, in expectation, a fraction \( 1/M \) of each
    layer on the layer above. That gives about \( \log_M N \) layers and a roughly constant number of
    hops per layer, without ever rebalancing.

??? question "A top-10 query with a filter that matches 2% of vectors returns 3 results. What happened, and what are your options?"
    The engine post-filtered a list of about ef candidates, and only \( 0.02 \times \text{ef} \) of
    them matched: ef was about 150. To expect 10 matches you need ef ≈ 10 / 0.02 = 500, which is slow.
    Options: filter during traversal (returns 10, but cost grows as the filter gets more selective),
    pre-filter with a metadata index and brute-force the matching set (cheap when it is small), or
    partition the index by the filtered field if most queries use equality on it. Either way, the API
    should report when it returns fewer than k.

??? question "Raising efSearch from 64 to 128 did not improve recall at all. Why not, and what would?"
    The search is already finding everything reachable along the graph's paths from the entry point;
    the misses are points the graph does not connect well (often across clusters or in sparse regions).
    Only a better graph helps: a larger \( M \), a larger `efConstruction`, or the neighbour-selection
    heuristic that keeps long links. All of these require a rebuild.

??? question "Why can filtering during traversal compute more distances than brute force?"
    Non-matching nodes are still expanded as stepping stones, and the search only stops once its result
    list holds ef matches and no candidate is closer than the worst of them. If fewer than ef points
    match the filter, the list never fills and the search visits every reachable node. On top of the
    \( N \) distances, it pays for the upper layers and the queue management. Scanning only the matching
    points would have been cheaper and exact.

??? question "A node's layer-0 neighbour list can hold 2M links, but upper layers only M. Why the difference?"
    Layer 0 holds every point and is where the final, precise search happens; more links there improve
    recall at a modest memory cost. Upper layers exist only to move quickly across the space, so a few
    long links per node are enough. The HNSW paper recommends \( M_{\max 0} = 2M \).

## Related

- [Search & Inverted Indexes: vector search](../building-blocks/search.md#vector-search) and
  [hybrid search and reciprocal rank fusion](../building-blocks/search.md#hybrid-search-and-reciprocal-rank-fusion).
- [Design a Vector Database](../case-studies/vector-database.md): HNSW parameters and memory
  ([7.2](../case-studies/vector-database.md#72-hnsw-the-graph-its-parameters-and-its-memory)),
  filtered search ([7.6](../case-studies/vector-database.md#76-filtered-search)) and recall
  monitoring ([7.10](../case-studies/vector-database.md#710-evaluation-and-recall-monitoring-in-production)).
- [Design a RAG Platform: vector index choices](../case-studies/rag-platform.md#72-vector-index-hnsw-vs-ivf-pq-vs-disk-based-sharding-and-tenants)
  and [permission-aware retrieval](../case-studies/rag-platform.md#74-permission-aware-retrieval-freshness-and-deletes),
  where the filter is an access-control list.
- [Recommendation System case study](../case-studies/recommendation-system.md): candidate retrieval with
  nearest-neighbour search.
- [Geohash Explorer lab](geohash.md): a different way to index points in two dimensions.
- References: [HNSW paper (arXiv 1603.09320)](https://arxiv.org/abs/1603.09320),
  [hnswlib](https://github.com/nmslib/hnswlib), [ANN-Benchmarks](https://ann-benchmarks.com/).
