# Cache Eviction

!!! abstract "In one minute"
    A cache is only as good as its guess about **which key will be needed next**. LRU bets on recency, LFU on
    frequency, FIFO on nothing at all, and TinyLFU-style admission asks "is the newcomer more popular than the
    key it would replace?" before letting it in. This lab replays the same 20,000-access workload against all of
    them, plus Belady's offline optimum as the ceiling. You will see that the best policy depends on the workload:
    frequency wins on stable skewed traffic, recency wins when popularity shifts, and scans destroy naive LRU.

## The policies

| Policy | Evicts | Strength | Weakness |
|---|---|---|---|
| FIFO | the oldest inserted key, regardless of use | trivial, no work on hits (lock-free reads) | ignores popularity entirely |
| LRU | the least recently used key | adapts instantly to shifting popularity | one large scan flushes the hot set |
| LFU | the key with the lowest access count (ties: least recent) | holds a stable hot set very well | stale counts: yesterday's hits keep dead keys cached |
| W-TinyLFU-lite | a small recency window feeds a main LRU; a candidate enters main only if it is estimated more popular than main's victim | scan resistant and adapts | needs a frequency sketch; tuning matters |
| OPT (Belady) | the key whose next use is farthest in the future | provably optimal | needs to know the future; an upper bound only |

Real workloads are often close to **Zipfian**: the \( i \)-th most popular of \( K \) keys is requested with probability

$$
p_i = \frac{1 / i^{\alpha}}{\sum_{j=1}^{K} 1 / j^{\alpha}}
$$

With \( \alpha \approx 1 \), a cache holding a small percentage of keys can absorb a large share of requests,
which is why caches work at all. With \( \alpha \to 0 \) (uniform), the best any policy can do in steady state is
roughly the cache's share of the key space; OPT beats that only because it knows the future.

!!! info "What \"W-TinyLFU-lite\" simplifies (honestly)"
    Caffeine's W-TinyLFU uses a window LRU (about 1% of capacity) in front of a **segmented** LRU main space
    (probation and protected segments), a Count-Min Sketch with 4-bit counters that is halved periodically, a
    "doorkeeper" Bloom filter to absorb one-hit wonders, adaptive tuning of the window size, and some randomness in
    admission to resist hash flooding. This lab keeps the core idea and drops the rest: a 1% window LRU, a **plain**
    main LRU, a 4-row Count-Min Sketch with 4-bit saturating counters halved every \( 10 \times \) capacity
    accesses, and the admission rule "admit the window's victim only if its estimated frequency is strictly greater
    than the main LRU victim's". Expect the shape of the results to match the real thing, not the exact numbers.

In this lab LFU keeps counts **only while a key is cached** (a re-admitted key restarts at 1) and has no aging. That
is the textbook O(1) LFU; it is deliberately naive so you can see stale-frequency pollution. OPT here is allowed to
skip caching a key that will be needed later than everything already cached, which makes it a true upper bound
even for admission policies like TinyLFU.

## The lab

The key space has 1,000 keys. The **scan-heavy** workload sends 1,500 Zipf accesses to a hot 20% of keys, then a
sequential scan over 300 cold keys, and repeats. The **shifting** workload is Zipf but replaces the identity of the
hot keys entirely three times (four phases).

<div class="sd-lab" id="lab-cache-eviction"></div>

## Experiments to try

1. **Baseline.** Zipf, \( \alpha = 0.9 \), cache 5%. LFU and W-TinyLFU-lite lead (about 46%), LRU trails (about 37%),
   FIFO is last, and OPT sits well above all of them (about 60%). The gap between OPT and the best real policy is
   the most you could ever gain by being smarter.
2. **Skew changes everything.** Slide \( \alpha \) from 0.3 to 1.5. Every policy improves dramatically with skew,
   and the gap between LRU and frequency-based policies is largest at moderate skew. On real systems, measuring
   your key popularity distribution is the first step in sizing a cache.
3. **Uniform is hopeless.** Switch to *Uniform*. All real policies converge to roughly the cache size percentage
   (5% cache, about 5% hits). No eviction policy can fix a workload with no locality; only a bigger cache can.
4. **Scans flush LRU.** Choose *Scan-heavy*, cache 5%. Watch the over-time chart: LRU dips each time a scan passes
   through, because every scanned key becomes "most recently used" and evicts hot keys. W-TinyLFU-lite and LFU
   refuse to let one-time keys displace popular ones. This is why databases use scan-resistant buffer pools (for
   example LRU with a midpoint insertion or a separate scan buffer).
5. **Stale frequency hurts LFU.** Choose *Shifting hot set*, cache 5%. After each dashed line, LFU's hit ratio
   collapses to about 5% and barely recovers before the next shift, because keys that were popular in the
   previous phases still have huge counts. Over the whole run LFU gets about 17%, against 36% for LRU and 45%
   for W-TinyLFU-lite.
   LRU recovers within a few hundred accesses. W-TinyLFU-lite recovers too, because its sketch is halved
   periodically (aging) and its window admits new keys quickly.
6. **Diminishing returns.** On Zipf, move the cache size from 1% to 50% and note the hit ratio at 1, 5, 10, 20 and
   50%. Each extra percentage point of cache buys less than the one before. This curve (the miss ratio curve) is how you justify cache memory spend.
7. **Step through LRU vs LFU.** In the step-by-step section, use the default sequence and capacity 3. Watch key
   `A`: LFU keeps it no matter what because its count keeps growing, while LRU evicts it whenever three other keys
   are touched in between. Try `A A A B C D B C D B C D` and see LFU hold on to `A` long after it stopped being used.
8. **Reseed.** Change the seed a few times. Differences of a percentage point are noise; differences of ten points
   are real.

## What this teaches about real systems

- **Measure before you tune.** Hit ratio depends on the workload far more than on the policy. Capture an access
  trace, replay it offline against candidate policies and sizes (as this lab does), and pick based on data.
- **Hit ratio is not the goal; backend load is.** Going from 90% to 95% hits halves the misses reaching the database.
  At the top of the curve, small hit ratio gains are large capacity savings.
- **Scan resistance matters in shared caches.** Batch jobs, crawlers and analytics queries share caches with
  interactive traffic. Without admission control, one nightly job can evict your hot set and cause a morning
  latency incident.
- **LRU is the safe default; W-TinyLFU is the better one.** Caffeine (Java) uses W-TinyLFU; Redis offers approximate
  LRU and LFU with decay (`allkeys-lru`, `allkeys-lfu`) and, since 8.6, *least recently modified*
  (`allkeys-lrm`), which ignores reads ([Redis docs](https://redis.io/docs/latest/develop/reference/eviction/)); memcached uses a segmented LRU. Plain LFU without aging is
  rarely right.
- **Implementation cost is part of the policy.** True LRU needs a linked list update on every hit, which needs a lock
  in a concurrent cache; that is why Redis samples keys to approximate LRU and why FIFO-like policies such as CLOCK
  remain popular in very high-throughput systems.

## Related pages

- [Caching](../building-blocks/caching.md): cache patterns, invalidation, stampedes and sizing.
- [Probabilistic data structures](../building-blocks/probabilistic.md): Count-Min Sketch and Bloom filters, used by TinyLFU.
- [Design a distributed cache](../case-studies/distributed-cache.md): eviction in a sharded cache cluster.
- [TAO and Memcache at Facebook](../papers/tao-memcache.md): caching at very large scale.
- [CDN and edge](../building-blocks/cdn.md): eviction at the edge, where scans and one-hit wonders are common.
- [Bloom filter lab](bloom-filter.md): the doorkeeper idea in W-TinyLFU.
