# Quorum Explorer

!!! abstract "In one minute"
    Leaderless (Dynamo-style) stores replicate each key to \( N \) replicas, wait for \( W \) acknowledgments on
    writes and \( R \) responses on reads. If \( R + W > N \), every read set overlaps every write set, so a read
    sees the latest successful write. That guarantee is narrower than it sounds: failed writes are not rolled back,
    sloppy quorums move copies outside the replica set, and concurrent writes still need conflict resolution. This
    lab lets you partition replicas, pick exactly who acknowledges, and watch reads go stale, get repaired, and
    recover through hinted handoff.

## The quorum condition

A write succeeds once \( W \) of the \( N \) replicas acknowledge it; a read collects \( R \) responses and returns the
value with the highest version. The two sets must share at least one replica whenever

$$
R + W > N
$$

because two subsets of sizes \( R \) and \( W \) drawn from \( N \) elements overlap in at least \( R + W - N \)
elements. Two other inequalities matter:

- \( W > N/2 \): two **write** quorums always overlap, so two conflicting writes cannot both succeed on disjoint
  replica sets. Without it you must resolve conflicts (last-writer-wins, vector clocks, CRDTs).
- Availability: writes survive \( N - W \) unreachable replicas and reads survive \( N - R \). Latency is the
  \( W \)-th (or \( R \)-th) fastest response, so larger quorums pay the tail latency of slower replicas.

!!! warning "What R + W > N does not give you"
    It is not linearizability. A read concurrent with a write can see the new value while a later read sees the old
    one (unless readers repair synchronously), a write that **failed** at the client may still be visible, and with
    sloppy quorums the overlap argument breaks entirely. Versions in this lab are a single global counter assigned
    by the coordinator; real systems use timestamps (Cassandra) or vector clocks (Dynamo), which is where
    clock skew and sibling values come in.

## The lab

Each box is a replica holding (value, version). *Partition* makes a replica unreachable from the coordinator.
In the default participant mode, every write reaches **exactly W** randomly chosen reachable replicas and every read
asks **exactly R** of them: the worst case allowed by the quorum rules. Switch to *hand-picked* to choose the
participants yourself. With sloppy quorum enabled, two fallback nodes outside the replica set accept writes on behalf
of unreachable replicas and hold them as *hints*; *Deliver hints* runs the asynchronous handoff to targets that are
reachable again.

<div class="sd-lab" id="lab-quorum"></div>

## Experiments to try

1. **The overlap guarantee.** Keep \( N=3, R=2, W=2 \). Write, then read several times. Every read returns the
   latest version, even though each write reached only two replicas, because any two of three replicas share at
   least one. The green/orange borders show which replicas are stale.
2. **Break it with small quorums.** Apply preset \( (3,1,1) \). Write once, then read a few times. Roughly two reads
   in three return a stale or empty value: \( R + W = 2 \le 3 \). Turn on read repair and read again: each stale
   responder is fixed, and the system converges as a side effect of reads.
3. **Hand-pick the disjoint sets.** With \( (3,1,1) \) and *hand-picked*, tick only R1 and write; then tick only R3
   and read. You have constructed the exact interleaving that makes eventual consistency visible to users.
4. **Failed writes are not rolled back.** Back to \( (3,2,2) \), *all reachable*. Partition R2 and R3, then write.
   The write fails (1 of 2 acks), but R1 kept the value (purple border). Reconnect R2 and read with *hand-picked*
   R1 and R2: the read returns the "failed" write. Clients must treat a failed write as "unknown outcome", not
   "did not happen", and retry idempotently.
5. **Availability versus consistency.** Apply \( (3,1,3) \) and partition one replica: reads keep working, every write
   fails. Apply \( (3,3,1) \): writes keep working, every read fails. The quorum sizes decide which operation you
   sacrifice during a failure.
6. **Sloppy quorum and hinted handoff.** Apply \( (3,2,2) \), enable sloppy quorum and choose *all reachable*.
   Partition R2 and R3 and write: the write succeeds with R1 plus fallback F1 holding a hint for R2. Click
   *Heal all*, switch to *hand-picked*, tick R2 and R3, and read. The read is stale even though \( R+W>N \),
   because one of the two acknowledgments lives outside the replica set. Now click *Deliver hints* and read again:
   the hint has reached R2 and the read is correct. Handoff is asynchronous in real systems too, so this window
   exists in production.
7. **Anti-entropy as the backstop.** With \( (3,1,1) \) and read repair off, do a few writes, then click
   *Anti-entropy sync*. Replicas that no read ever touched are brought up to date. Real systems run Merkle-tree
   comparisons in the background for exactly this reason: read repair only fixes keys that are read.
8. **Bigger clusters.** Set \( N=5 \) and compare \( (5,3,3) \) and \( (5,2,2) \). Partition two replicas under each.
   The majority configuration keeps both reads and writes available and correct; the low quorum stays available but
   serves stale data.

## What this teaches about real systems

- **Tunable consistency is per request.** Cassandra exposes `ONE`, `QUORUM`, `ALL` and `LOCAL_QUORUM` per query, so the
  same table can serve a fast, slightly stale feed and a careful read-before-write path.
- **Quorums trade tail latency for safety.** Waiting for the 2nd of 3 responses hides one slow replica; waiting for
  all 3 makes every request as slow as the slowest node. This is why `ALL` is rare in production.
- **Sloppy quorums favor availability.** Dynamo accepted writes during failures by borrowing healthy nodes, which is
  why the shopping cart was always writable, at the price of temporary inconsistency and conflict resolution.
- **Repair is three mechanisms, not one.** Hinted handoff covers short outages, read repair fixes hot keys, and
  anti-entropy (Merkle trees) fixes everything else. Operating a leaderless store means scheduling and monitoring all
  three; skipping repairs for longer than the tombstone grace period can resurrect deleted data.
- **If you need linearizable reads or compare-and-set**, quorums alone are not enough: use a consensus-based store
  (Raft or Paxos per key range), or the store's own consensus path: Cassandra runs Paxos per partition for
  lightweight transactions, and its Accord protocol for multi-partition transactions is planned for 6.0
  (5.0 was the latest stable release at the start of 2027).

## Related pages

- [Replication](../building-blocks/replication.md): single-leader, multi-leader and leaderless replication.
- [Consistency models](../distributed/consistency-models.md): why quorum reads are not linearizable.
- [CAP and PACELC](../distributed/cap-pacelc.md): the latency and availability side of the trade-off.
- [Dynamo](../papers/dynamo.md) and [Cassandra](../papers/cassandra.md): where these ideas come from.
- [Design a key-value store](../case-studies/key-value-store.md): quorums in a full design.
- [Raft lab](raft.md): the consensus alternative.
