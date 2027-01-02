# CRDT Playground

!!! abstract "In one minute"
    A **CRDT** (conflict-free replicated data type) lets every replica accept writes on its own, even during a
    network partition, and still guarantees that replicas which have seen the same updates hold the same state.
    The trick is in the merge function. If merging is **commutative**, **associative** and **idempotent** (a
    mathematical *join*), the order, grouping and duplication of syncs cannot matter, so anti-entropy can be as
    sloppy as gossip. The price is that you must design the data type so that concurrent updates have a
    meaningful join: counters keep one entry per replica, sets keep unique tags. This lab gives you three replicas,
    partition switches and a *Sync now* button, five data types, and a naive last-writer-wins counter next to them
    that shows what happens without a proper join.

## How it works

The lab uses **state-based** CRDTs: each replica keeps a full state, and *sync* sends states over every link
that is up and merges them, repeating until nothing changes.

| Type | State per replica | Local update | Merge (join) | Value |
|---|---|---|---|---|
| G-Counter | vector P, one entry per replica | own entry +1 | element-wise max | sum of P |
| PN-Counter | two vectors P and N | +1 on own P, or +1 on own N | element-wise max of each | sum(P) − sum(N) |
| LWW-Register | value + timestamp + writer id | write with the local clock | keep the larger (timestamp, writer id) | the value |
| OR-Set | element → set of unique tags, plus tombstoned tags | add creates a fresh tag; remove tombstones the tags it has *seen* | union of both | elements with a live tag |
| 2P-Set | added set A, removed set R | add to A; remove (if seen) to R | union of both | A minus R |
| Naive counter | integer + timestamp + writer id | value +1, stamped with the local clock | keep the larger (timestamp, writer id) | the integer |

Element-wise max and set union never lose information, so every update that reached any replica survives
every merge. The naive counter's merge is also a join, so it converges too, but it converges to *one replica's*
number and throws the others' increments away. Convergence alone is not correctness.

Timestamps come from each replica's clock: true time advances by one second per operation, plus the skew you set
for that replica.

## How to use

Pick a data type. Each replica card has its own operation buttons, its internal state (vectors, tags, timestamps)
and its current value. The network panel cuts or restores each link; *Sync now* merges over the links that are up,
including multi-hop paths (A and C converge through B if A–C is cut). The box under the cards says whether the
replicas have converged and explains surprising outcomes. *Scenario* loads a prepared setup for the selected
type; after it loads, follow the steps in the experiments below. *Random burst* applies 12 random operations,
partition changes and syncs.

## The lab

<div class="sd-lab" id="lab-crdt"></div>

## Experiments

1. **Lost increments.** Select *G-Counter* and press *Scenario: Partitioned increments*. All three links are cut;
   A counted 3, B 2 and C 1, and both the G-Counter and the naive counter show 3, 2 and 1. Press *Heal all
   partitions*, then *Sync now*. The G-Counter merges `[A:3, B:2, C:1]` and shows 6 everywhere. The naive counter
   also converges, but to 1: C's increment carried the latest timestamp, so its value overwrote the other two
   replicas' counts and 5 increments vanished.
2. **Sync is safe to repeat.** Keep going: press *Sync now* several times, and nothing changes (idempotence). Cut
   only A–B, press *+1* on A and *Sync now*: B still receives the increment through C. With a join, it does not
   matter which path, order or how many times states travel, which is exactly what makes gossip-based
   anti-entropy safe.
3. **Decrements need a second vector.** Select *PN-Counter* and run its scenario (A +3, B −1, C +2 during a full
   partition). Heal and sync: the PN-Counter shows 4, the true count; the naive counter shows 2. A single vector
   cannot represent decrements under max-merge, because a decrement would look like an older state and be
   overwritten. Two grow-only vectors, one for increments and one for decrements, can.
4. **A fast clock wins.** Select *LWW-Register* and run its scenario. A's clock is 5 s fast. A writes `A1` at
   true time 1 (timestamp 6). After a sync, B sees `A1` and then writes `B1` at true time 3 (timestamp 3). Press
   *Sync now*: every replica ends with `A1`, although B's write came later and was made with full knowledge of A's.
   Now press *Reset*, set A's clock to +1 s, *Write* on A, *Sync now*, *Write* on B, *Sync now*: the timestamps
   tie at 2 and the tie-break by replica id keeps `B1`. Set A's clock to +2 s and repeat: `A1` wins again. Any
   skew larger than the gap between two causally ordered writes reverses them.
5. **Add wins.** Select *OR-Set* and run its scenario. A added `apple` (tag `A1`) and every replica synced. Then
   A was partitioned from B and C, A removed `apple` and B added it again (new tag `B1`). A's card shows `A1` struck
   through and an empty set; B shows `apple: {A1, B1}`. Heal and sync: `apple` survives, because A's remove only
   tombstoned the tag it had observed. Now press *Remove* for `apple` on any replica and sync: it disappears
   everywhere, because that remove has seen both tags.
6. **The same race in a 2P-Set.** Select *2P-Set* and run its scenario: A adds `apple`, B removes it, C adds it
   again, and `apple` stays gone forever. Then replay experiment 5 by hand on the 2P-Set (add on A, sync, cut A–B
   and A–C, remove on A, add on B, heal, sync): the result is an empty set. Remove wins, and an element can never
   come back: acceptable for "revoked tokens", wrong for a shopping cart.
7. **Random histories always converge.** Pick any type, press *Random burst* a few times, then *Heal all
   partitions* and *Sync now*. The box always reports *Converged*. For the counters, the CRDT value always equals
   the true count, and the naive counter is usually lower.

## What this teaches

- **Design the merge first.** A replicated type is safe under partitions when its merge is a join: commutative,
  associative and idempotent. Then delivery can be duplicated, reordered and delayed, and replicas still converge.
- **Convergence is not the same as keeping every update.** Last-writer-wins converges too, by discarding
  concurrent writes. For counters, carts, likes and sets that users edit concurrently, use a type whose join keeps
  everyone's contribution.
- **Semantics are a product decision.** Add-wins (OR-Set), remove-wins (2P-Set) and last-writer-wins are all valid
  CRDTs with different user-visible behavior. Pick the one whose surprises your product can live with.
- **CRDT metadata grows.** Vectors grow with the number of replicas, and OR-Set tombstones grow with every remove.
  Production systems use delta-state CRDTs (send only what changed), causal contexts instead of explicit
  tombstones, and garbage collection once all replicas have seen a remove.
- **Wall clocks make LWW fragile.** If you must use last-writer-wins, use hybrid logical clocks or version
  vectors so that a causally later write cannot lose to an earlier one, and keep clocks tightly synchronized.

Related pages:

- [CRDTs](../distributed/crdts.md): the theory, delta and operation-based CRDTs, and sequence CRDTs for text.
- [Consistency models](../distributed/consistency-models.md): strong eventual consistency and where it sits.
- [Logical clocks lab](logical-clocks.md): why wall-clock last-writer-wins loses causally later writes.
- [Dynamo](../papers/dynamo.md): siblings, version vectors and the shopping cart that motivated add-wins semantics.
- [Design a collaborative editor](../case-studies/collaborative-editor.md): CRDTs vs operational transformation in practice.
- [Gossip lab](gossip.md): the anti-entropy layer that ships CRDT state between replicas.

## Check yourself

??? question "Why must a state-based CRDT merge be idempotent, commutative and associative?"
    Because the network can duplicate, reorder and regroup syncs. Idempotence makes re-delivering the same state
    harmless; commutativity makes the order of two merges irrelevant; associativity makes it irrelevant whether A
    merges B's state directly or receives it through C. Together they mean any two replicas that have seen the same
    set of updates compute the same state, regardless of how the states traveled.

??? question "Why does a G-Counter keep one entry per replica instead of a single integer?"
    A single integer has no join that preserves concurrent increments: max(3, 2) = 3 loses B's two, and 3 + 2 double
    counts when the same state is merged twice. Per-replica entries let each replica own its count. Max per entry is
    idempotent, and the sum of entries counts every increment exactly once.

??? question "In an OR-Set, a remove on one replica and a concurrent add on another both happen during a partition. Why does the element survive?"
    The remove can only tombstone the tags its replica has observed. The concurrent add created a fresh, unique tag
    that the remover never saw, so after merging the element still has a live tag. That is add-wins semantics: an
    add that the remover did not know about is not cancelled.

??? question "Your LWW-Register lost a write that happened after another write. No partition was involved. How?"
    LWW orders writes by timestamp, not by real time or causality. If the earlier writer's clock was ahead by more
    than the gap between the writes, its timestamp is larger and it wins on every merge. Fixes: hybrid logical
    clocks (timestamps never go backwards along a causal chain), version vectors to detect concurrency, or a
    different CRDT whose merge does not depend on clocks.

??? question "What grows without bound in these CRDTs, and how do real systems control it?"
    Counter vectors grow with the number of replicas that ever wrote; OR-Set and 2P-Set tombstones grow with every
    remove. Systems bound replica ids (server-side replicas, not clients), use causal contexts (a version vector
    that summarizes which tags were seen) instead of storing each tombstone, and garbage-collect metadata once every
    replica has acknowledged it, which requires knowing the membership.
