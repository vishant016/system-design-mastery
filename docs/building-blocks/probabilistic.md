# Probabilistic Data Structures

!!! abstract "In one minute"
    Probabilistic data structures answer questions about huge datasets ("have I seen this URL?",
    "how many distinct users?", "how often did this IP appear?", "what is the p99 latency?") in a
    tiny, fixed amount of memory, in exchange for a small, **mathematically bounded** error. Bloom
    and cuckoo filters answer membership with false positives but no false negatives; HyperLogLog
    counts distinct items with about 1% error in kilobytes; Count-Min Sketch estimates frequencies;
    Space-Saving finds top-k items; t-digest estimates quantiles; MinHash and LSH find similar
    items. Their superpower in distributed systems is **mergeability**: sketches from a thousand
    machines combine into one answer without moving raw data.

## Why it matters

Exact answers at scale are expensive. Counting distinct daily users exactly for 1 billion events
means storing every user ID you have seen (gigabytes per counter, per day, per dimension). Checking
whether a key exists in an LSM-tree without a filter means a disk read per SSTable. A web crawler
remembering every visited URL needs a hash set of tens of billions of strings. In each case, a
sketch that is 99% right in 0.1% of the memory is the better engineering answer, as long as you know
**which direction** the error goes and design around it.

## Core ideas

### Bloom filters

A Bloom filter is an array of \( m \) bits and \( k \) independent hash functions.

- **Insert(x)**: set bits \( h_1(x), \dots, h_k(x) \) to 1.
- **Query(x)**: if any of those bits is 0, x is **definitely not** present. If all are 1, x is
  **probably** present.

```mermaid
flowchart LR
    X["insert apple"] -->|"h1"| B2["bit 2 set"]
    X -->|"h2"| B5["bit 5 set"]
    X -->|"h3"| B9["bit 9 set"]
    Y["query grape"] -->|"h1"| B5
    Y -->|"h2"| B9
    Y -->|"h3"| B12["bit 12 is 0"]
    B12 --> R["definitely absent"]
```

There are **no false negatives** (an inserted item's bits are never cleared) and a tunable
**false-positive rate (FPR)**: bits set by other items can collide. After inserting \( n \) items,

$$
\text{FPR} \approx \left(1 - e^{-kn/m}\right)^k
$$

which is minimized at

$$
k_{\text{opt}} = \frac{m}{n}\ln 2 \qquad\text{giving}\qquad m = -\frac{n \ln p}{(\ln 2)^2}
$$

so memory per item depends only on the target FPR \( p \): about **9.6 bits per item for 1%**, and
each 10x reduction in FPR costs about 4.8 more bits per item.

**Sizing example: 1 billion items at 1% FPR.**

$$
m = -\frac{10^9 \times \ln 0.01}{(\ln 2)^2} = \frac{10^9 \times 4.605}{0.4805} \approx 9.6 \times 10^9 \text{ bits} \approx 1.2 \text{ GB}
$$

with \( k = 9.6 \times 0.693 \approx 7 \) hash functions. Storing the same billion 40-byte URLs in a
hash set would take over 40 GB before overhead.

Practical notes:

- Use two good hashes and derive the rest as \( h_i = h_1 + i \cdot h_2 \) (Kirsch-Mitzenmacher);
  computing seven independent cryptographic hashes is unnecessary.
- **Blocked Bloom filters** keep all \( k \) bits of an item in one CPU cache line, trading a slightly
  higher FPR for one memory access per lookup.
- A Bloom filter **cannot delete** (clearing a bit may remove other items) and **cannot grow**:
  once \( n \) exceeds the design size, the FPR climbs quickly. Scalable Bloom filters chain new,
  larger filters.
- The FPR is about *queries for absent items*. If most queries are for present items, the filter
  saves little.

### Counting Bloom filters, cuckoo filters and friends

| Structure | Deletes | Bits per item at 1% FPR (approx.) | Lookup cost | Notes |
|---|---|---|---|---|
| Bloom filter | No | 9.6 | k random bit reads | Simplest; universally supported |
| Counting Bloom filter | Yes | About 4x Bloom (4-bit counters) | k counter reads | Counters can overflow; memory heavy |
| Cuckoo filter | Yes | Comparable to or less than Bloom at low FPR | 2 buckets | Stores short fingerprints in buckets; inserts can fail when nearly full |
| Quotient filter | Yes | Comparable | Mostly sequential | Cache-friendly, resizable and mergeable |
| Xor / Ribbon filters | No (static) | Lower than Bloom | Few reads | Built once from a known set; good for immutable SSTables |

The **cuckoo filter** stores a small fingerprint of each item in one of two candidate buckets
(computed by partial-key cuckoo hashing). Deletion removes the fingerprint. Its authors showed it
uses less space than a Bloom filter when the target FPR is below about 3%, and needs only two bucket
reads per lookup. The cost is that inserts can fail when the table is about 95% full, so you size it
with headroom.

### HyperLogLog: counting distinct items

Intuition: hash each item to a uniform bit string. Seeing a hash that starts with \( r \) leading
zeros is a \( 1/2^{r+1} \) event, so the longest run of leading zeros you have observed hints at
\( \log_2 \) of the number of distinct items. One estimate is very noisy; HyperLogLog averages many.

1. Use the first \( p \) bits of the hash to pick one of \( m = 2^p \) registers.
2. In the remaining bits, compute the position of the first 1 bit, \( \rho \).
3. Each register keeps the **maximum** \( \rho \) it has seen.
4. Estimate with a bias-corrected harmonic mean:

$$
E = \alpha_m \, m^2 \left( \sum_{j=1}^{m} 2^{-M[j]} \right)^{-1}
\qquad
\text{standard error} \approx \frac{1.04}{\sqrt{m}}
$$

Duplicates do not change anything (same hash, same register, same \( \rho \)), which is the whole
point.

**Redis** uses \( m = 2^{14} = 16{,}384 \) registers of 6 bits each: \( 16{,}384 \times 6 / 8 = 12{,}288 \)
bytes, so **12 KB per counter** for a standard error of \( 1.04 / 128 \approx 0.81\% \), regardless
of whether you count a thousand or a billion items. Sparse encoding makes small counters much
smaller. `PFADD`, `PFCOUNT` and `PFMERGE` are the commands.

Google's **HyperLogLog++** added a 64-bit hash (no saturation for huge cardinalities), empirical bias
correction for small and mid-range counts, and a sparse representation; BigQuery's approximate
distinct count functions are based on it.

**Mergeability**: the union of two HLLs is the register-wise maximum. Daily unique visitors per page
can be stored as one 12 KB sketch per page per day, and "unique visitors this month across these 50
pages" is a merge of 1,500 sketches, with no raw data scanned. (Intersections are not directly
supported; inclusion-exclusion on unions works but the error grows badly for small overlaps.)

### Count-Min Sketch: approximate frequencies

A Count-Min Sketch (CMS) is a \( d \times w \) array of counters with one hash function per row.

- **Update(x, c)**: for each row \( i \), add \( c \) to `count[i][h_i(x)]`.
- **Query(x)**: return the **minimum** over rows of `count[i][h_i(x)]`.

Collisions only add, so the estimate never underestimates (for non-negative updates), and taking the
minimum picks the least-polluted row. With \( w = \lceil e/\varepsilon \rceil \) and
\( d = \lceil \ln(1/\delta) \rceil \):

$$
\hat{f}(x) \le f(x) + \varepsilon N \quad \text{with probability at least } 1 - \delta
$$

where \( N \) is the total count of all items.

Example: \( \varepsilon = 0.001 \), \( \delta = 0.001 \) gives \( w = 2{,}719 \), \( d = 7 \): about
19,000 counters, **76 KB** at 4 bytes each. Over a stream of 1 billion events, any item's estimate is
within \( 0.001 \times 10^9 = 10^6 \) of the truth with 99.9% probability. That is great for heavy
hitters (an IP with 5M requests) and useless for rare items (an IP with 3 requests may read as
800,000). The **conservative update** variant (only increment counters that equal the current
minimum) reduces overestimation significantly in practice.

Uses: per-key request counting for abuse detection, approximate frequency features for ML, network
traffic monitoring, and cache admission policies (W-TinyLFU in Caffeine uses a compact frequency
sketch to decide whether a new item deserves to evict an old one).

### Heavy hitters and top-k

"Top 100 search queries in the last hour" over a stream of millions of distinct queries:

- **Misra-Gries**: keep \( k - 1 \) counters. For a new item, increment its counter if present, else
  take a free counter, else **decrement all** counters by one. Any item with frequency greater than
  \( N/k \) is guaranteed to survive, and each count is underestimated by at most \( N/k \).
- **Space-Saving**: keep \( k \) counters. If the item is new and all counters are taken, **replace the
  item with the minimum count** and set its count to min + 1 (remembering the min as its maximum
  overestimation). Simple, very accurate in practice on skewed data, and widely used.
- **CMS + min-heap**: count everything in a CMS and maintain a heap of the top-k estimates. Easy to
  shard: each node keeps a CMS, and the sketches merge by element-wise addition.

These matter in the [leaderboard and top-k case study](../case-studies/leaderboard-top-k.md) and for
detecting hot keys in caches and partitions.

### Quantile sketches: t-digest and friends

Latency SLOs are about p99 and p999, and **percentiles do not average**: the mean of 100 hosts' p99s is
not the fleet's p99. You need a summary that can be merged and then queried.

- **t-digest** clusters values into centroids (mean, count) whose allowed size shrinks toward the
  tails, so it is very accurate at extreme quantiles (p99.9) and coarse in the middle where accuracy
  matters less. A few KB per digest; merges are approximate but good.
- **DDSketch** guarantees **relative** error (for example, every quantile within 1% of its true value)
  using logarithmic buckets, and merges exactly.
- **HDR Histogram** and fixed exponential buckets (as in Prometheus histograms) are simple and exactly
  mergeable; their accuracy depends on bucket layout chosen in advance. Prometheus
  [native histograms](https://prometheus.io/docs/specs/native_histograms/) (stable since v3.8) use
  exponential buckets that adjust their own resolution, so you no longer pick boundaries by hand.

The pattern for metrics pipelines: each host emits a sketch per interval, aggregators merge sketches,
and dashboards query quantiles from merged sketches. See [Observability](../operations/observability.md)
and the [metrics and monitoring case study](../case-studies/metrics-monitoring.md).

### MinHash and locality-sensitive hashing

To find near-duplicate documents among billions, represent each document as a set (for example its
word 5-grams, or "shingles") and estimate **Jaccard similarity** \( J(A,B) = |A \cap B| / |A \cup B| \).

**MinHash**: apply a random hash to every element and keep the minimum. For one random hash,

$$
P[\min h(A) = \min h(B)] = J(A, B)
$$

so with \( k \) hash functions, the fraction of matching minimums estimates \( J \) with standard
error \( \sqrt{J(1-J)/k} \), at most \( 0.5/\sqrt{k} \). With 128 hashes that is at most about 0.044.
Each document shrinks to a 128-number signature.

**LSH banding** avoids comparing all pairs: split the signature into \( b \) bands of \( r \) rows and
hash each band to a bucket; documents sharing any bucket become candidates. The probability that a pair
with similarity \( s \) becomes a candidate is

$$
1 - (1 - s^r)^b
$$

an S-curve with threshold around \( (1/b)^{1/r} \). With \( b = 20, r = 5 \) (100 hashes), the threshold
is about 0.55: pairs with \( s = 0.8 \) become candidates 99.96% of the time, pairs with \( s = 0.3 \)
only about 4.7% of the time. Tuning \( b \) and \( r \) trades false positives (more comparisons) against
false negatives (missed duplicates). Crawlers use this kind of technique for near-duplicate pages; the
same idea underlies some ANN indexes in [search](search.md).

## How it works under the hood

### Where they live in real systems

```mermaid
flowchart TB
    Q["Read key k"] --> MEM["Memtable lookup"]
    MEM -->|"miss"| BF1["SSTable 1 Bloom filter"]
    BF1 -->|"definitely absent"| BF2["SSTable 2 Bloom filter"]
    BF1 -->|"maybe present"| D1["Read SSTable 1 index and block"]
    BF2 -->|"definitely absent"| BF3["SSTable 3 Bloom filter"]
    BF2 -->|"maybe present"| D2["Read SSTable 2 block"]
    BF3 -->|"definitely absent"| NF["Return not found<br/>zero disk reads"]
```

- **LSM-tree storage engines** (Bigtable, HBase, Cassandra, RocksDB, LevelDB) keep a Bloom filter per
  SSTable so that point reads skip files that cannot contain the key. A read for a missing key across
  10 SSTables goes from 10 disk reads to almost none. Cassandra exposes the trade-off directly as
  `bloom_filter_fp_chance` per table: lower FPR, more memory.
- **Redis** has always shipped HyperLogLog. Redis 8 also bundles Bloom, cuckoo, Count-Min, top-k and
  t-digest, which earlier versions needed the separate RedisBloom module for.
- **CDNs and caches** use Bloom filters to avoid caching **one-hit wonders**: only cache an object the
  second time it is requested, which keeps the large fraction of objects requested once from evicting
  useful ones.
- **Web crawlers** use Bloom filters for the "URL seen?" test, accepting that a false positive means
  occasionally skipping a never-crawled URL (see the [web crawler case study](../case-studies/web-crawler.md)).
- **Analytics engines** use HLL for `COUNT(DISTINCT)` approximations and store HLL sketches in rollup
  tables so distinct counts can be re-aggregated across any time range.
- **Databases and joins**: distributed query engines build Bloom filters on the small side of a join and
  ship them to the large side to drop non-matching rows before the shuffle.

### Mergeability is the distributed-systems superpower

| Sketch | Merge operation | Exact merge? |
|---|---|---|
| Bloom filter (same m, k, hashes) | Bitwise OR | Yes (equals filter of the union) |
| HyperLogLog (same p) | Register-wise max | Yes |
| Count-Min Sketch (same d, w, hashes) | Element-wise add | Yes |
| Space-Saving / Misra-Gries | Combine counters, keep top k | No: the result differs from a summary of the union, but its error stays bounded |
| t-digest | Re-cluster centroids | Approximate |
| DDSketch | Add bucket counts | Yes |
| MinHash signatures | Element-wise min | Yes (signature of the union) |

Because merges are associative and commutative, you can compute sketches per shard, per minute and per
host, store them, and roll them up in any order: per hour, per region, per customer. This is what makes
approximate analytics cheap at scale, and it only works if every producer uses **the same parameters and
hash functions**. Version your sketch configurations.

## Trade-offs

| Question | Structure | Memory | Error type |
|---|---|---|---|
| Is x in the set? | Bloom / cuckoo filter | About 10 bits per item at 1% | False positives only |
| How many distinct items? | HyperLogLog | 12 KB for 0.81% error | Relative error, either direction |
| How often did x occur? | Count-Min Sketch | \( O(\frac{1}{\varepsilon}\log\frac{1}{\delta}) \) counters | Overestimates only |
| What are the most frequent items? | Space-Saving, Misra-Gries | \( O(k) \) counters | Bounded count error |
| What is the p99? | t-digest, DDSketch | A few KB | Rank or relative error |
| Which items are similar? | MinHash + LSH | \( O(\text{hashes}) \) per item | Both false positives and negatives |

When **not** to use them: when the dataset is small enough for an exact answer (a hash set of a million
IDs is only tens of MB), when errors have legal or financial consequences (billing, balances, quota
enforcement that customers pay for), or when you need to enumerate the items afterwards (a Bloom filter
cannot list its contents).

## Numbers to remember

- Bloom filter: **about 9.6 bits/item at 1% FPR**, about 14.4 at 0.1%; **1B items at 1% is about
  1.2 GB** with 7 hashes.
- HyperLogLog standard error: **\( 1.04/\sqrt{m} \)**; Redis: **12 KB, 0.81%**.
- Count-Min: \( w = e/\varepsilon \), \( d = \ln(1/\delta) \); \( \varepsilon = \delta = 0.001 \) is
  about **76 KB**.
- MinHash with \( k \) hashes: standard error **\( \sqrt{J(1-J)/k} \le 0.5/\sqrt{k} \)**.
- LSH threshold: about **\( (1/b)^{1/r} \)**.

## Failure modes and gotchas

- **Overfilled Bloom filters**: inserting 3x the design capacity turns a 1% FPR into roughly 45%;
  monitor fill ratio (fraction of bits set) and rebuild or chain filters.
- **Weak or inconsistent hashing**: different services using different hash functions or seeds produce
  unmergeable sketches; poor hashes (like Java's `String.hashCode` for HLL) break the math.
- **Treating estimates as exact**: a CMS count of 900 for a rare key may be almost entirely collision
  noise. Always reason about \( \varepsilon N \), not just the estimate.
- **Adversarial inputs**: if an attacker knows your hash functions, they can craft inputs that saturate a
  Bloom filter or inflate a CMS counter. Use keyed hashes for security-relevant uses.
- **HLL intersections**: estimating overlap via inclusion-exclusion can have errors larger than the
  overlap itself.
- **Averaging percentiles**: never average p99s across hosts or time windows; merge sketches instead.

## In the real world

- **Bloom's original paper** (1970): [Space/time trade-offs in hash coding with allowable errors](https://dl.acm.org/doi/10.1145/362686.362692).
- **Cassandra** documents per-table [Bloom filter tuning](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/bloom_filters.html).
- **Redis** explains its HLL implementation in [antirez's announcement](http://antirez.com/news/75).
- **Google** published HyperLogLog++ in [HyperLogLog in Practice (EDBT 2013)](https://research.google/pubs/hyperloglog-in-practice-algorithmic-engineering-of-a-state-of-the-art-cardinality-estimation-algorithm/).
- **Cuckoo filters**: [Cuckoo Filter: Practically Better Than Bloom (CoNEXT 2014)](https://www.cs.cmu.edu/~dga/papers/cuckoo-conext2014.pdf).
- **t-digest**: [Computing Extremely Accurate Quantiles Using t-Digests](https://arxiv.org/abs/1902.04023).

!!! tip "Principal's lens"
    The interesting decision is not which sketch but **where approximation is acceptable in the
    product**. A dashboard showing "1.23M unique viewers" can be 1% off; an invoice cannot. Make the
    boundary explicit in the design and in the API (name fields `approx_unique_users`). Second, sketches
    change your **data architecture**: storing mergeable sketches in rollups lets you answer distinct-count
    and percentile questions over arbitrary ranges without keeping raw events hot, which can cut storage
    and query cost by orders of magnitude, but only if parameters are fixed and versioned from day one.
    Third, a Bloom filter in front of a datastore is a cheap way to absorb negative-lookup storms (cache
    penetration attacks with random keys), turning a potential outage into a non-event.

## Interview angle

Probabilistic structures are the "senior bonus" in many designs: a Bloom filter in a crawler or
key-value store, HLL for unique visitors, CMS plus heap for trending topics, sketches for percentile
metrics. Strong answers state the error direction, size the structure with the formula, and mention
mergeability for distributed aggregation.

Sample questions:

1. How would you count unique visitors per page per day for 10 million pages?
2. Design the "URL seen" check for a crawler visiting 10 billion pages.
3. How do you find the top 100 trending hashtags in the last 5 minutes across 50 servers?
4. Why can't you average p99 latencies across servers, and what do you do instead?
5. How would you detect near-duplicate web pages at scale?

Try the [Bloom filter lab](../labs/bloom-filter.md) to see the FPR curve move as you change \( m \) and \( k \).

## Check yourself

??? question "A Bloom filter says an item is present. What do you know?"
    Only that it is probably present: all its bits are set, but they might have been set by other items.
    If it says absent, that is certain. So use it as a filter in front of an authoritative check, never as
    the final answer for presence.

??? question "Size a Bloom filter for 100 million items at 0.1% FPR."
    \( m = -n \ln p / (\ln 2)^2 = 10^8 \times 6.908 / 0.4805 \approx 1.44 \times 10^9 \) bits, about 180 MB,
    with \( k = (m/n)\ln 2 \approx 14.4 \times 0.693 \approx 10 \) hashes.

??? question "Why does HyperLogLog's memory not grow with the number of items?"
    It keeps a fixed number of registers, each storing the maximum leading-zero run seen. More items only
    change register values, not their number, and 6 bits per register suffice for 64-bit hashes. Accuracy
    is set by the number of registers: \( 1.04/\sqrt{m} \).

??? question "Your Count-Min Sketch says a rare IP made 40,000 requests. Should you block it?"
    Not on that evidence alone. CMS only overestimates, by up to \( \varepsilon N \) with high probability.
    If \( N = 10^8 \) and \( \varepsilon = 0.001 \), the error bound is 100,000, so 40,000 could be pure
    collision noise. Confirm with an exact counter for candidate keys (a two-stage design) before acting.

??? question "How do you compute daily unique users across 200 servers without shipping raw user IDs?"
    Each server maintains an HLL sketch with the same precision and hash function, ships it (12 KB) to an
    aggregator, and the aggregator takes the register-wise maximum. The merged sketch estimates the union's
    cardinality exactly as if one server had seen all events.

??? question "With LSH using 25 bands of 4 rows, roughly what similarity is the threshold?"
    \( (1/25)^{1/4} \approx 0.45 \). Pairs well above 0.45 similarity are very likely to share a bucket;
    pairs well below rarely do.

## Further reading

- [Bloom (1970): Space/time trade-offs in hash coding with allowable errors](https://dl.acm.org/doi/10.1145/362686.362692)
- [Flajolet et al. (2007): HyperLogLog](https://algo.inria.fr/flajolet/Publications/FlFuGaMe07.pdf)
- [HyperLogLog in Practice (Google, EDBT 2013)](https://research.google/pubs/hyperloglog-in-practice-algorithmic-engineering-of-a-state-of-the-art-cardinality-estimation-algorithm/)
- [Cormode and Muthukrishnan: The Count-Min Sketch and its Applications](https://doi.org/10.1016/j.jalgor.2003.12.001)
- [Cuckoo Filter: Practically Better Than Bloom](https://www.cs.cmu.edu/~dga/papers/cuckoo-conext2014.pdf)
- [Computing Extremely Accurate Quantiles Using t-Digests](https://arxiv.org/abs/1902.04023)
- [Mining of Massive Datasets (free book; MinHash and LSH in chapter 3)](http://www.mmds.org/)
- Related: [Bloom Filter lab](../labs/bloom-filter.md), [Caching](caching.md),
  [NoSQL Databases](databases-nosql.md)
