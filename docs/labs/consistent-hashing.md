# Lab: Consistent Hashing

!!! abstract "In one minute"
    Consistent hashing places servers and keys on the same circular hash space and assigns each key
    to the first server clockwise from it. When a server joins or leaves, only the keys in the arcs it
    gains or loses move: about \( 1/N \) of them, compared with \( N/(N+1) \) for naive `hash(key) mod N`.
    A single position per server gives very uneven arcs, so real systems give each server many
    **virtual nodes**. In this lab you add and remove servers and watch both effects: how many keys move,
    and how even the load is.

## The idea

With naive modulo placement, `owner = servers[hash(key) mod N]`, the divisor is the cluster size.
Change \( N \) and the remainder changes for almost every key. A key keeps its owner only when
\( h \bmod N = h \bmod (N+1) \), which happens for a fraction \( 1/(N+1) \) of hashes, so the
fraction that moves is

$$
f_{\text{mod}} = 1 - \frac{1}{N+1} = \frac{N}{N+1}
$$

Going from 10 to 11 cache servers with modulo placement invalidates about 91% of the cache, which in
practice means a stampede against the database right when you were trying to add capacity.

Consistent hashing removes the divisor. Hash every server (or virtual node) to a point on a ring
\( [0, 2^{32}) \). A key with hash \( h \) is owned by the first virtual node at or after \( h \),
wrapping around. Adding server \( N+1 \) only takes over the arcs just before its own points, so the
expected fraction of keys that move is

$$
f_{\text{ring}} = \frac{1}{N+1}
$$

and every key that moves goes to the new server. Removing a server moves only that server's keys
(about \( 1/N \)) to its clockwise neighbors.

### Why virtual nodes

With one point per server, the arc lengths are very unequal: the largest arc among \( N \) random
points is around \( \ln N / N \) of the ring, so one server can easily own two or three times its fair
share. Giving each server \( V \) virtual nodes averages \( V \) independent arcs, and the spread of
load shrinks roughly as

$$
\frac{\sigma_{\text{load}}}{\text{ideal load}} \approx \frac{1}{\sqrt{V}}
$$

So going from 1 to 100 virtual nodes cuts the standard deviation by about 10×. Virtual nodes have a
second benefit: when a server dies, its many small arcs are spread across many neighbors instead of
dumping its whole load on one successor. They also let you weight servers (a box with twice the RAM
gets twice the virtual nodes). The cost is ring metadata (\( N \times V \) entries) and lookup time
(\( O(\log NV) \) binary search), both negligible for hundreds of servers.

## The lab

<div class="sd-lab" id="lab-consistent-hashing"></div>

Keys are named `key:<salt>:<i>` and hashed with 32-bit FNV-1a plus a murmur3 finalizer. Virtual node
`v` of server `S3` is placed at `hash("S3#vn<v>")`. The "hash mod N" comparison uses the same key hashes
and the current list of servers in order, so both schemes see exactly the same keys.

## Experiments to try

1. **One point per server.** Set virtual nodes to 1 with 5 servers. Look at the max load: one server
   owns more than twice its fair share (about 270% with the default keys) while another gets under
   20%. That is why the original
   ring without virtual nodes is never used in production as-is.
2. **Turn up virtual nodes.** Slide virtual nodes from 1 to 10, 50, then 200. Watch the
   std dev fall roughly as \( 1/\sqrt{V} \): about 90% at \( V=1 \), around 20–30% at
   \( V=10 \), under about 10% near \( V=200 \). The bars converge on the dashed ideal line.
3. **Add a server.** With 10 servers, press *Add server*. Consistent hashing moves about 10% of keys
   (the minimum possible is \( 1/11 \), about 9%); hash mod N moves about 91%. Repeat a few times and note
   that the ring number always tracks \( 1/N \) while modulo stays near 100%.
4. **Remove a random server.** Press *Remove random server*. The ring moves only the victim's keys,
   about \( 1/N \). With few virtual nodes, the victim's whole load lands on one or two neighbors
   (watch their bars jump); with 200 virtual nodes it is spread almost evenly across all survivors.
5. **Small clusters hurt most.** Drop to 2–3 servers and add one. Modulo moves 67–75%; the ring
   still moves only the new server's share. Also notice that even with many virtual nodes, a
   2-server cluster can be noticeably uneven when \( V \) is small.
6. **Sampling noise vs. structural skew.** Set 100 keys and 200 virtual nodes. The imbalance you see
   now is mostly because you only have a few keys per server, not because of the ring. Raise keys to
   5,000 and it shrinks. Distinguish the two when you read real shard-size dashboards.
7. **Reshuffle keys.** Press *Reshuffle keys* to change the key set. The ring is unchanged, so the
   balance profile stays similar: skew from few virtual nodes is a property of the ring, not of
   unlucky keys.

## What this teaches about real systems

- **Elastic caches and stores need stable placement.** Memcached client libraries (ketama), Dynamo,
  Cassandra and many sharded caches use ring-style placement so scaling out does not flush the cache
  or force a full data reshuffle. Modulo placement is acceptable only when \( N \) never changes,
  or when you are willing to migrate everything.
- **"Only \( 1/N \) moves" is still a lot of data.** With 100 TB across 10 nodes, adding a node streams
  roughly 9 TB. Plan rebalancing bandwidth, throttle it, and avoid membership churn during peaks.
- **Virtual nodes trade metadata for balance.** Cassandra used 256 tokens per node until
  version 4.0, which
  [lowered the default to 16](https://github.com/apache/cassandra/blob/trunk/NEWS.txt) and turned on a
  smarter token allocator, because many vnodes make repair and streaming more expensive. Pick \( V \) for the balance you need, not the maximum.
- **Balanced keys are not balanced load.** The lab counts keys; real traffic is skewed. A single hot
  key overloads its owner no matter how the ring looks. That needs replication of hot keys, request
  coalescing, or key splitting, not more virtual nodes.
- **Alternatives exist.** Rendezvous (highest-random-weight) hashing gives the same minimal-movement
  property with no ring; jump consistent hash gives near-perfect balance with no memory but only
  supports adding or removing the last bucket; range partitioning with a directory (Bigtable,
  Spanner) gives ordered scans and lets you split hot ranges on demand.

## Related reading on this site

- [Partitioning & Consistent Hashing](../building-blocks/partitioning.md) for the full concept page.
- [Caching](../building-blocks/caching.md) and [Replication](../building-blocks/replication.md).
- Papers: [Dynamo](../papers/dynamo.md) and [Cassandra](../papers/cassandra.md).
- Case studies: [Key-Value Store](../case-studies/key-value-store.md),
  [Distributed Cache](../case-studies/distributed-cache.md),
  [Distributed Message Queue](../case-studies/distributed-message-queue.md).
- Next lab: [Quorum Explorer](quorum.md) shows how replicas placed on this ring agree on reads and writes.

## Further reading

- Karger et al., *Consistent Hashing and Random Trees* (STOC 1997):
  <https://dl.acm.org/doi/10.1145/258533.258660>
- Lamping and Veach, *A Fast, Minimal Memory, Consistent Hash Algorithm* (jump consistent hash):
  <https://arxiv.org/abs/1406.2294>
