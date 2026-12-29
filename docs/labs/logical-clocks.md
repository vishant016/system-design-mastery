# Logical Clocks: Lamport & Vector

!!! abstract "In one minute"
    In a distributed system you cannot order events by wall-clock time, because every machine's clock is
    slightly wrong. Logical clocks order events by **causality** instead: an event can only influence
    another if a chain of local steps and messages connects them. **Lamport timestamps** are a single
    counter that never runs backwards along such a chain, which gives you a total order consistent with
    causality, but they cannot tell you whether two events were **concurrent**. **Vector clocks** keep one
    counter per process and can: they capture happens-before exactly. This lab lets you build a space-time
    diagram for three processes, see both clocks on every event, compare any two events, and watch
    last-writer-wins on skewed wall clocks lose an update that logical clocks would have kept.

## Happens-before

Event \( a \) *happens before* \( b \), written \( a \rightarrow b \), if \( a \) comes before \( b \) on the
same process, or \( a \) is the sending of a message and \( b \) its receipt, or there is an event \( c \)
with \( a \rightarrow c \) and \( c \rightarrow b \). If neither \( a \rightarrow b \) nor \( b \rightarrow a \),
the events are **concurrent**, \( a \parallel b \): neither could have affected the other, no matter what
the wall clocks said.

### Lamport timestamps

Each process keeps a counter \( L \). Before a local or send event it increments \( L \); a message carries
the sender's \( L \); on receipt the process sets

$$
L \leftarrow \max(L, L_{\text{msg}}) + 1
$$

This guarantees the **clock condition** \( a \rightarrow b \Rightarrow L(a) < L(b) \). The converse is false:
\( L(a) < L(b) \) does not mean \( a \rightarrow b \). Ordering by \( (L, \text{process id}) \) gives a total
order that respects causality, which is enough for mutual exclusion or a replicated log, but it silently
orders concurrent events too. The only concurrency Lamport timestamps reveal is equal timestamps on
different processes.

### Vector clocks

Each process \( i \) keeps a vector \( V \) with one entry per process. Before a local or send event it
increments \( V[i] \); a message carries the whole vector; on receipt the process takes the element-wise
maximum and then increments its own entry:

$$
V \leftarrow \max(V, V_{\text{msg}}), \qquad V[i] \leftarrow V[i] + 1
$$

Comparing vectors characterizes causality exactly:

$$
a \rightarrow b \iff V(a) \le V(b) \text{ element-wise and } V(a) \ne V(b)
$$

and \( a \parallel b \) when each vector has some entry larger than the other's. The cost is size: one entry
per process (or per replica), which is why production systems use **version vectors** per key, with one entry
per replica rather than per client.

## The lab

Processes are horizontal lines; time runs to the right. Every button press advances real time by one tick.
Local events are white circles, sends are light gray and receives darker gray; arrows are messages, and dashed
arrows are messages still in flight. Above each event is its Lamport timestamp, below it its vector clock.
Click two events (or use the pickers) to compare them; the causal past of event B is outlined in the accent
color.

<div class="sd-lab" id="lab-logical-clocks"></div>

## Experiments to try

1. **Lamport orders what it cannot know.** The preset selects `a4` (Lamport 4, vector `[4,0,0]`) and `c3`
   (Lamport 6, vector `[2,2,3]`). Lamport's total order puts `a4` first, but the vectors say the events are
   concurrent: `a4` has the larger P0 entry, `c3` the larger P1 and P2 entries. `c3` knows about `a2` (through
   P1's message) but nothing that happened on P0 afterwards. Any system that treats Lamport order as "what
   happened first" would invent a dependency here.
2. **The one case Lamport does catch.** Select `a4` and `b2`. Both have Lamport timestamp 4, and equal
   timestamps on different processes are always concurrent. Now select `c1` and `a3` (Lamport 1 and 3):
   also concurrent, but nothing in the Lamport numbers tells you so.
3. **Follow the causal past.** Select any event as B and look at the outlined events: exactly the ones
   whose vectors are element-wise less than or equal to B's. Every one of them is connected to B by a path
   of process lines and arrows. That cone is what a causally consistent store must make visible before it
   shows you B.
4. **Build concurrency yourself.** Press *Reset*. Add an event on P0 and an event on P2. They are concurrent
   (`[1,0,0]` vs `[0,0,1]`). Now send P0 → P2 (click *P0*, then *P2*), press *Deliver in-flight
   messages*, and add another event on P2: its vector dominates both earlier events. Concurrency is the default; only messages create order.
5. **A message overtaken by its own consequences.** Press *Reset*, set the delay to 5 ticks and send
   P0 → P1. Set the delay to 1 and send P0 → P2, then P2 → P1, and press *Deliver in-flight messages*. P1
   first receives P2's message, whose vector `[2,0,2]` already includes both of P0's sends, and only later
   receives P0's first message. The vector at P1's first receive says "I depend on two events from P0" while
   P1 has received nothing from P0: exactly the check a causal-delivery layer uses to hold a message back
   until its dependencies have arrived.
6. **Random histories.** Press *Random history* and *Reseed* a few times and compare random pairs. In
   typical histories, most concurrent pairs get *different* Lamport timestamps, so Lamport order hides
   most of the concurrency that exists.
7. **Lose an update with wall clocks.** In the last-writer-wins panel, A's clock runs 80 ms fast and B
   writes 50 ms after reading A's value. Wall-clock LWW keeps A's *older* value because its timestamp is
   larger: B's update is lost, silently. Drag *Replica A clock error* below 50 ms and the problem goes
   away. The rule: any clock skew larger than the gap between causally related writes loses data.
8. **What fixes it, and what does not.** With the loss visible, read the other rows: Lamport timestamps and
   hybrid logical clocks keep B's write because B's receive bumped its clock past A's. Now uncheck
   *B read A's value before writing*: the writes become concurrent. Every LWW variant keeps one value and
   drops the other without telling anyone; only version vectors report a conflict so the application (or a
   CRDT) can merge.

## What this teaches about real systems

- **Wall clocks are for humans, not for ordering.** NTP keeps well-run fleets within milliseconds, but a
  misconfigured or paused host can be off by seconds. Any design where correctness depends on comparing
  timestamps from different machines needs a bound on skew (as Spanner's TrueTime provides) or a logical
  clock.
- **Lamport timestamps are cheap and enough for total order.** One integer per message gives a
  causality-respecting order for logs, locks and snapshots. They are not a conflict detector.
- **Vector clocks detect concurrency, at a size cost.** Dynamo-style stores use version vectors per key to
  keep concurrent writes as siblings. The vector grows with the number of writers, so systems bound it by
  using replica (not client) ids and pruning old entries.
- **Hybrid logical clocks are the practical middle ground.** HLC timestamps stay close to physical time
  (useful for snapshots "as of 10:03") while never going backwards along a causal chain. Several
  distributed SQL databases use HLC for MVCC timestamps.
- **Last-writer-wins is a policy decision.** It is acceptable when losing a concurrent write is fine (a
  "last seen" timestamp, a cache entry). For data users care about, detect conflicts (vectors) or make
  updates commutative (CRDTs).

## Related pages

- [Time, clocks and ordering](../distributed/time-clocks.md): physical clocks, Lamport, vector clocks, HLC and TrueTime.
- [Consistency models](../distributed/consistency-models.md): causal consistency and what it guarantees.
- [CRDTs](../distributed/crdts.md): merging concurrent updates without coordination.
- [Quorum explorer](quorum.md): replication where concurrent writes and LWW show up in practice.
- [Dynamo](../papers/dynamo.md): version vectors and siblings in a production store.
