# Bloom Filter

!!! abstract "In one minute"
    A Bloom filter answers "have I seen this key?" with **no false negatives** and a tunable rate of false
    positives, using about 10 bits per key regardless of key size. Inserting sets \( k \) bits chosen by hash
    functions; a query checks those \( k \) bits and answers "definitely not" if any is zero. You trade a small,
    predictable error rate for a large memory saving, which is why databases, caches and CDNs put Bloom filters in
    front of expensive lookups. This lab shows the bit array filling up, measures the false-positive rate against the
    formula, and shows why deletion needs a counting variant.

## How it works

The filter is an array of \( m \) bits, initially zero. To **insert** a key, compute \( k \) positions and set those
bits. To **query**, compute the same positions: if any bit is 0, the key was never inserted; if all are 1, it
*probably* was (other keys may have set those bits). The lab derives the \( k \) positions by double hashing, a
standard technique that needs only two hash values per key:

$$
g_i(x) = \big(h_1(x) + i \cdot h_2(x)\big) \bmod m, \qquad i = 0, 1, \dots, k-1
$$

where \( h_1 \) and \( h_2 \) are the lab's 32-bit hash applied with two different seeds (and \( h_2 \) is forced to be
non-zero modulo \( m \)). After inserting \( n \) keys, the probability that a given bit is still zero is about
\( e^{-kn/m} \), so the false-positive rate is approximately

$$
p \approx \left(1 - e^{-kn/m}\right)^k
$$

which is minimized at

$$
k^{*} = \frac{m}{n} \ln 2 \qquad\Rightarrow\qquad m = -\frac{n \ln p}{(\ln 2)^2} \approx 9.6\, n \text{ bits for } p = 1\%
$$

At the optimum, about half the bits are set. Every 4.8 extra bits per key cut the false-positive rate by roughly
10×. A **counting Bloom filter** replaces each bit with a small counter (4 bits is customary), so deletion can
decrement; the cost is 4× the memory and a tiny risk of counter overflow.

## The lab

The filter starts with \( n \) random keys (`user:...`). The measured false-positive rate comes from querying 10,000
strings that were never inserted.

<div class="sd-lab" id="lab-bloom-filter"></div>

## Experiments to try

1. **Find a false positive by hand.** With the defaults, query words you never inserted (`bob`, `carol`, `dave`, ...).
   Most come back "definitely not" with at least one red outline (a zero bit). Keep going: roughly 1 in 60 should
   come back "probably present" with every probe landing on a set bit.
2. **Theory matches measurement.** Compare *FPR theory* and *FPR measured* while you move \( n \). They agree within
   noise. Averaged over many runs, the measured value sits slightly above the formula: the classic approximation is a little
   optimistic for small \( m \), and double hashing adds a small amount of correlation between probes.
3. **The U-shaped curve.** Set \( m = 1024 \), \( n = 100 \) and move \( k \) from 1 to 16 while watching the chart.
   Too few hashes waste the bits; too many fill the array. The minimum is near \( k^* = 7.1 \). Click *Use optimal k*.
4. **Half full is optimal.** At the optimal \( k \), look at the fill ratio: about 50%. If your production filter is
   much fuller than half, it is under-provisioned for its key count.
5. **Sizing by bits per key.** Keep \( k \) optimal and change \( m \) and \( n \) together so \( m/n \) stays at
   10. The false-positive rate stays near 1% whether you store 50 keys or 400. Bloom filters are sized by bits per
   key, not by key count or key length.
6. **Overfilling degrades gracefully.** With \( m = 512 \) and \( k = 7 \), slide \( n \) up to 300. Nothing breaks;
   the error rate just climbs toward 100%. Systems that cannot predict \( n \) use scalable Bloom filters (a series
   of filters with tightening error rates).
7. **Why you cannot delete.** With the plain filter, \( m = 256 \), \( n = 100 \), insert `alice`, then *Naive
   delete* it. Other keys that shared any of its bits now test negative: false negatives, which break the one
   guarantee a Bloom filter makes. Turn on the counting filter and delete again: counters decrement and every other
   key still tests positive. Note the memory statistic: counting costs 4×.
8. **Reseed.** Different random keys give slightly different measurements around the same theoretical value.

## What this teaches about real systems

- **Use a Bloom filter where a negative answer saves real work.** LSM-tree stores (RocksDB, Cassandra, HBase, Bigtable)
  keep a filter per SSTable so a point lookup skips files that cannot contain the key; a 1% false-positive rate
  turns most unnecessary disk reads into a few hundred nanoseconds of hashing.
- **The error is one-sided by design.** A false positive costs one wasted lookup; a false negative would mean wrong
  answers. Never build a system where a false positive causes incorrect behavior rather than extra work.
- **Size it explicitly.** Pick a target \( p \), estimate \( n \), compute \( m \approx 1.44\, n \log_2(1/p) \) bits
  and \( k \approx \log_2(1/p) \). For 100 million keys at 1%, that is about 120 MB and 7 hash functions.
- **Deletion and growth need different structures.** Counting Bloom filters support deletion at 4× memory; cuckoo
  filters support deletion with similar or better space efficiency at low error rates; scalable Bloom filters
  handle unknown \( n \).
- **Related sketches answer related questions.** Count-Min Sketch estimates frequencies (used by the TinyLFU policy in
  the cache eviction lab) and HyperLogLog estimates cardinality; all trade exactness for fixed, small memory.

## Related pages

- [Probabilistic data structures](../building-blocks/probabilistic.md): Bloom filters, Count-Min Sketch, HyperLogLog.
- [Relational databases and storage engines](../building-blocks/databases-relational.md): LSM trees and per-SSTable filters.
- [Bigtable](../papers/bigtable.md) and [Cassandra](../papers/cassandra.md): Bloom filters on the read path.
- [Design a web crawler](../case-studies/web-crawler.md): "have we seen this URL?" at billions of URLs.
- [Cache eviction lab](cache-eviction.md): a frequency sketch used for admission.
