# Sharding & Hot Keys

!!! abstract "In one minute"
    Partitioning spreads keys across nodes, but real traffic is not spread evenly across keys. Popularity
    usually follows a power law: a few keys (a celebrity's profile, today's date, a viral product) take a
    large share of requests. This lab places a Zipf-distributed workload on N nodes with four partitioning
    schemes, shows the per-node load, and lets you try the standard fixes: caching hot keys, salting a hot
    key into sub-keys, and splitting hot ranges. It also measures what each scheme moves when a node is
    added or removed. The main lesson: good partitioning balances *keys*; only hot-key techniques balance
    *traffic*, and no scheme can split a single key that is hotter than one node.

## The model

There are K keys. The key ranked \( i \) by popularity receives a share of traffic proportional to
\( 1/i^s \) (a Zipf distribution). At \( s = 0 \) every key is equally popular; at \( s = 1 \) the top key
of 100,000 takes about 8% of all requests; at \( s = 1.5 \) it takes about 38%. Total traffic is 100,000
requests/s, split into reads and writes by the *Reads* slider.

The four schemes place the same keys on N nodes:

| Scheme | Placement | Adding a node moves | Main weakness |
|---|---|---|---|
| `hash(key) mod N` | node = hash mod N | about \( N/(N+1) \) of keys: almost everything | resizing reshuffles the whole dataset |
| Consistent hashing | each node owns V points (virtual nodes) on a hash ring; a key goes to the next point clockwise | about \( 1/(N+1) \) of keys | uneven arcs when V is small |
| Range partitioning | keys sorted; N contiguous ranges with equal key counts | the new node takes part of one range | a hot *range* when popular keys sort next to each other |
| Fixed partitions | hash mod P (P = 256 by default), and a table maps partitions to nodes | whole partitions, about \( 1/(N+1) \) of them | P caps the number of nodes, and partitions are the unit of balance |

How hot can one node get? If the hottest key carries a share \( w_1 \) of traffic, the node that owns it
carries at least \( w_1 \), while the average node carries \( 1/N \). So

$$
\frac{\text{max load}}{\text{mean load}} \;\ge\; w_1 \cdot N
$$

When \( w_1 \cdot N > 1 \), one key needs more than a whole node and no placement scheme can fix it: you
need to cache it, replicate it or split it.

The mitigations act on the hottest keys before placement:

- **Cache the hottest C keys.** Their reads are served from a cache in front of the shards; their
  writes still reach the shard.
- **Salt the hottest key into k sub-keys** (`key#0` … `key#k-1`, with the salt as a prefix so the
  sub-keys land on different shards). Each write goes to one sub-key, so writes spread k ways, but each
  read must fetch and merge all k sub-keys. The read fan-out cost is shown as extra shard operations.
- **Load-based range splits.** Repeatedly split the hottest range at its load midpoint and move one half
  to the least-loaded node, as range-partitioned databases do. A range holding a single key cannot be
  split.

## The lab

<div class="sd-lab" id="lab-sharding"></div>

## How to use

- The bar chart shows requests/s per node for the scheme picked in the *Chart* menu. The red part of each
  bar is the single hottest key (or sub-key) on that node, and the dashed line is the mean.
- The table compares all four schemes on the same keys: load imbalance (max/mean), the busiest node's
  request rate, storage imbalance (max/mean keys per node), and what moves when one node is added or
  removed, as a share of keys and as a share of traffic, next to the textbook expectation.
- *+ Add a node* and *− Remove a node* change N and print what each scheme just moved.
- *Reseed hashes* changes the hash functions (and the key order for range partitioning). The numbers
  below are for the default seed (7) and 100,000 keys.

## Experiments

1. **Skew decides the imbalance, not the scheme.** Start from the defaults and move *Zipf skew s*. At
   \( s = 0 \) `mod N`, range and fixed partitions are within 3% of perfect, and consistent hashing is at
   1.46× (that is arc-size variance, see experiment 2). At \( s = 0.5 \) little changes. At \( s = 1 \) the
   top key takes 8.3% of traffic and every scheme is between 1.57× and 2.37×. Press
   *Preset: celebrity key (s = 1.3)*: the top key takes 26% of traffic, 2.6× one node's fair share, and
   every scheme is at 3× or worse. At \( s = 1.5 \) every scheme is above 4×. No hash function fixes a key
   that is hotter than a node.
2. **Virtual nodes fix storage skew, not hot keys.** Set s to 0 and *Virtual nodes per node* to 1: the
   unluckiest node owns 2.73× its share of keys. At 16 vnodes it is 1.46×, at 256 it is 1.08×. Now set
   s back to 1 with 256 vnodes: consistent hashing is still at about 1.72× load, because the imbalance now
   comes from the hot key, not the arcs.
3. **What moves when you resize.** At the defaults, read the rebalancing columns (or press
   *+ Add a node*). `mod N` moves 90.9% of keys going from 10 to 11 nodes, exactly \( N/(N+1) \);
   consistent hashing moves 9.1% (\( 1/(N+1) \)); fixed partitions move 8.9% of keys as 23 whole
   partitions; range partitioning moves part of one range (7.9%). Removing a node costs `mod N` 90%,
   everyone else about 10%. Now set vnodes to 1: consistent hashing moves 13% on add and 27% on remove,
   because the removed node happened to own a large arc. Keys moved is not the same as traffic moved:
   fixed partitions move 8.9% of keys here but 17% of traffic, because one of the moved partitions holds
   a hot key.
4. **Read-hot key: cache it, do not salt it.** Press *Preset: celebrity key* (90% reads) and keep the
   chart on consistent hashing: the busiest node serves about 39,700 requests/s. Set *Cache the hottest*
   to 1 key: the cache absorbs 23.5% of all traffic and the busiest node drops to about 16,200 requests/s.
   With 10 keys cached it is about 11,000 requests/s. Now turn the cache off and salt the hot key into 8
   sub-keys instead: every read now touches 8 shards, shard operations grow by 165%, and the busiest node
   gets *worse* (about 83,000 requests/s). Do not judge by the max/mean ratio: caching 10 keys
   instead of 1 makes it slightly *worse* (2.38× against 2.12×) although the busiest node is less loaded,
   because the mean drops too. Watch the busiest node's absolute rate.
5. **Write-hot key: salt it.** Keep the celebrity preset and set *Reads* to 0% (a counter or a "likes"
   key that is only ever incremented). Salting into 8 sub-keys drops the busiest node from about 39,700 to
   about 21,300 requests/s with no extra operations, and 32 sub-keys to about 19,000. The red slice on
   the busiest node is now the second most popular key: the hot spot moves down the Zipf curve, and the
   next fix is for that key.
6. **Hot ranges and their limits.** Press *Preset: timestamp keys*, where the newest keys are the hottest
   and sort next to each other. Hash schemes do not care, but range partitioning puts all hot keys on the
   last node: 8.1× the mean, about 81,000 requests/s on one node. Set *Load-based range splits* to 16: the
   lab makes 11 splits and then stops, at 1.14×. (Before splitting, removing a node in this setup moves
   10% of keys but 81% of traffic.) Then press *Preset: celebrity key*, pick range partitioning in the chart and
   allow 64 splits: after 2 splits the hottest range is a single key and splitting stops at 2.61×. Range
   splitting cures hot *ranges*; a hot *key* needs caching or salting.

## What this teaches

- **Choose the partition key for the access pattern, then plan for the hot key anyway.** Hashing removes
  hot ranges; it cannot remove hot keys. See [Partitioning & Sharding](../building-blocks/partitioning.md)
  for the schemes and the [Consistent Hashing lab](consistent-hashing.md) for ring mechanics.
- **Never use `mod N` for anything you will resize.** Almost every key moves, which is a cache wipe or a
  full data migration. Consistent hashing or a fixed partition table moves about \( 1/(N+1) \).
- **Fixed partitions are how most databases actually rebalance.** A partition table (Kafka partitions,
  Elasticsearch shards, Cassandra-style token ranges, many key-value stores) makes moves explicit and
  schedulable, at the cost of picking P up front. P bounds the cluster size and is the unit of balance.
- **Monotonic keys plus range partitioning make a hot tail.** Timestamps and auto-increment IDs send all
  new writes to the last range. Use hashed or reversed prefixes, or rely on load-based splitting, which
  stops working at single keys.
- **Read-hot and write-hot keys need different fixes.** Cache or replicate read-hot keys
  ([Caching](../building-blocks/caching.md), [Cache Eviction lab](cache-eviction.md)); salt write-hot keys
  and pay for it at read time ([Distributed Cache case study](../case-studies/distributed-cache.md),
  [News Feed case study](../case-studies/news-feed.md) for the celebrity problem).
- **Count traffic, not just keys.** A rebalance that moves 10% of keys can move 80% of the traffic, and
  that is what overloads the receiving node and warms its cache. Rate-limit migrations and move the hot
  partitions deliberately ([Key-Value Store case study](../case-studies/key-value-store.md)).

## Check yourself

??? question "With 10 nodes, the hottest key carries 15% of traffic. What is the best max/mean load ratio any partitioning scheme can reach?"
    At least 1.5×: the node holding that key carries at least 15% of traffic, and the mean is 10%. Only
    caching, replicating or salting that key can go below it.

??? question "Why does hash(key) mod N move about N/(N+1) of keys when you add a node?"
    A key stays put only if hash mod N equals hash mod (N+1). For a uniformly random hash, that happens for
    roughly 1 in N+1 keys, so about N/(N+1) move. Consistent hashing moves only the keys on the arcs the new
    node takes over, about 1/(N+1).

??? question "Your counter key receives 50,000 increments per second and one shard can take 10,000. What do you do, and what does it cost readers?"
    Salt it into at least 5 sub-keys, better 8–16 for headroom, each holding a partial count; every
    increment goes to one random sub-key. A read must fetch all sub-keys and sum them, so reads cost k shard
    operations. Often you also cache the summed value for a second or two.

??? question "Why does salting a read-hot key make things worse?"
    Salting spreads writes, but every read must now touch all k sub-keys, so each sub-key still receives
    the full read rate and the total read work grows k times. For read-hot keys, cache or replicate the
    value instead.

??? question "Why do range-partitioned databases still get hot spots after load-based splitting?"
    Splitting can divide a range only between keys. When the hottest range shrinks to a single key, there
    is nothing left to split, and that key's whole load stays on one node.

??? question "You use 256 fixed partitions on 10 nodes. What limits you later, and what is the trade-off in choosing P?"
    You can never use more than 256 nodes for that dataset, and balance is coarse when nodes approach P
    (each node owns few partitions, so one hot partition dominates). Large P gives finer balance and room to
    grow but costs more metadata, more open files or replicas per node, and more per-partition overhead.
