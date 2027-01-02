# Replication Lag & Read-Your-Writes

!!! abstract "In one minute"
    With asynchronous replication, the leader acknowledges a write before any follower has it. A follower
    that is 300 ms behind is fine for most reads, but it breaks two promises users notice at once: **read
    your writes** (you save your profile, the page reloads, and your edit is gone) and **monotonic reads**
    (a comment appears, then disappears on the next refresh). This lab runs one leader and 2 to 4 lagging
    followers, a writer session that updates a profile field and reads it back, and three other readers.
    You choose how reads are routed (any follower, leader only, a sticky follower per session, or a
    position token that a follower must have reached) and watch the stale reads, violations and leader
    load change. Then you fail the leader and see that no read policy can bring back a write the new
    leader never received.

## The model

**Replication.** The leader assigns every write the next log sequence number (LSN) and acknowledges it at
once. It ships each record to every follower with a delay

$$
d = m\,(1 - j) + X, \qquad X \sim \text{Exp}(\text{mean } m\,j)
$$

where \( m \) is the *mean lag* and \( j \) the *jitter* (the share of the delay that is an exponential
tail). The mean of \( d \) is \( m \) whatever \( j \) is. Followers apply records **in log order**, as
WAL or binlog replay does, so record \( i \) becomes visible at

$$
a_i = \max\left(a_{i-1},\; t_i + d_i\right)
$$

One slow record therefore holds back every record behind it, and a follower's real lag is often above
\( m \). A follower's lag at time \( t \) is \( t \) minus the commit time of the oldest record it has
not applied yet. Besides your profile writes, other writes arrive as a Poisson stream (20 per second by
default) and advance the LSN.

**Sessions.** *You* write `bio` every 2 s and read it every 200 ms. Three other readers read the same
field every 300 ms. A read is:

- **stale** if it returns an older version than the leader holds at that moment;
- a **read-your-writes violation** if it is your read and returns a version older than your last
  acknowledged write;
- a **monotonic-read violation** if it returns an older version than that session has already seen.

**How often a random follower misses your write.** If you read \( \Delta \) ms after writing and the
follower's delay for that record is \( d \), you miss the write when \( d > \Delta \). For the exponential
part alone that gives

$$
P(\text{miss}) \ge P(d > \Delta) = \exp\!\left(-\frac{\Delta - m(1-j)}{m\,j}\right) \quad \text{for } \Delta \ge m(1-j)
$$

With \( m = 300 \) ms and \( j = 50\% \), a read 200 ms after the write misses it at least 72% of the time,
and a read 400 ms after at least 19% of the time. In-order apply makes it worse, never better. A read in the
same instant as the write misses it whenever the lag is above zero, which is why even 50 ms of lag produces
one violation per write in this lab.

**Lost writes on failover.** When the leader dies and a follower is promoted, every record past the
follower's position is gone, although the client was told it succeeded. The loss is roughly
\( \text{write rate} \times \text{lag of the promoted follower} \): the
[replication page](../building-blocks/replication.md#synchronous-asynchronous-and-semi-synchronous) works
the same arithmetic for 5,000 writes/s and 500 ms of lag.

### The six read-routing policies

| Policy | How a read is routed | Guarantees | Cost |
|---|---|---|---|
| Any follower | a random follower | none | stale reads, both anomalies |
| Leader only | always the leader | linearizable reads (while the leader is the leader) | all read load on one node |
| Sticky follower | each session always uses the same follower | monotonic reads, as long as that follower stays up | no read-your-writes; a slow follower hurts all its sessions |
| Read-your-writes token | random follower, but only if it has applied the LSN of your last write; otherwise wait up to *w* ms, then read from the leader | read your writes | some leader reads, some waiting |
| Monotonic-reads token | the same, with the highest position this session has read from | monotonic reads | same, and the token ratchets up (see below) |
| Session token (both) | the token is the maximum of the two positions | read your writes and monotonic reads | the most leader reads of the token policies |

The token policies are the "causal token" fix from the
[replication page](../building-blocks/replication.md#replication-lag-and-its-anomalies): a follower serves
a read only if \( \text{applied}_f \ge \text{token} \). The two anomalies are separate
[session guarantees](../distributed/consistency-models.md#session-guarantees) (Terry et al., 1994), and the
lab shows that fixing one does not fix the other.

The simulation ticks every 10 ms and is deterministic for a given seed: replication delays, background
writes and routing choices come from separate seeded streams, so every policy sees the same replication
timeline. The comparison table at the bottom reruns all six policies for 60 simulated seconds on your
current settings.

## The lab

<div class="sd-lab" id="lab-replication-lag"></div>

## Things to try

1. **The baseline anomaly.** Press *Play* with the defaults (3 followers, 300 ms mean lag, 50% jitter,
   *Any follower*). In the comparison table, about 28% of your reads (85 of 300 in 60 s) miss your own
   write and about 25% of all reads are stale, yet the leader serves no reads at all. Watch the bars: each
   dashed line is one of your writes, and a follower "has" it only once its bar reaches the line.
2. **Leader only.** Switch *Read routing* to *Leader only*. Stale reads and both violation counters drop to
   zero, and *Leader read load* goes to 100%. You have turned a replicated database back into a single
   node for reads, which is exactly what read replicas were meant to avoid.
3. **Sticky sessions fix one anomaly only.** Choose *Sticky follower per session*. Monotonic-read violations
   go to zero, because one follower never goes backwards, but you still miss your own writes as often as
   with *Any follower*. Sticky routing (hash the user to a replica) is a monotonic-reads fix, not a
   read-your-writes fix.
4. **Read-your-writes token.** Choose *Read-your-writes token*. Your violations drop to zero, about 5% of
   reads go to the leader and the average added wait is about 5 ms. Now move *Token wait before leader*: at
   0 ms, about 9.5% of reads fall back to the leader with no waiting; at 500 ms, under 1% go to the leader
   but the average wait more than doubles, to about 12 ms. The knob trades leader load against read latency. Other readers still see
   monotonic violations, because their token is empty.
5. **Each token covers one guarantee.** Compare *Monotonic-reads token* (no monotonic violations, but 47 of
   your reads miss your writes) with *Session token (both)* (no violations of either kind, at about 17%
   leader load). A production session token, such as the one Azure Cosmos DB returns with every response,
   is the combined kind.
6. **The token ratchet.** Set *Mean lag* to 1000 ms. The read-your-writes token now sends about 21% of reads
   to the leader, but the monotonic and session tokens send about 95%. Once a session falls back to the
   leader, the position it has "seen" is the leader's head, which no follower has reached, so every later
   read needs the leader too. Tracking the position of the *data* read (the LSN of the row version), or a
   per-partition position, instead of the serving replica's position, keeps the guarantee and stops the
   ratchet.
7. **A lag spike.** With the default settings and *Sticky follower per session*, play for a few seconds, then
   press *Lag spike on F1* (3 extra seconds on every record shipped to F1 for 5 s). F1's bar falls behind
   and its line climbs to nearly 4 s in the lag chart. With three followers, you and Reader D are pinned to
   F1, so you miss your own writes for seconds at a time: over the next 10 s the *Read-your-writes
   violations* counter rises by about 40, against about 20 if you repeat the run with *Any follower*, which
   sends only a third of your reads to F1. Stickiness concentrates a slow replica's damage on the
   sessions pinned to it. Real routers need a lag threshold that takes a replica out of rotation.
8. **Failover loses acknowledged writes.** Choose *Leader only*, set *Mean lag* to 800 ms, play for about
   10 s and press *Fail leader and promote* just after a dashed line appears. The most up-to-date follower
   is promoted, and the event log reports the acknowledged writes that are gone: typically 15 to 35 at
   20 writes/s. If your latest profile write was among them, your read-your-writes counter climbs even
   under *Leader only*: the new leader never had that write. No read-routing policy can fix this. Only
   waiting for a replica before acknowledging (semi-synchronous, quorum or consensus replication) can.

## What to notice

- **Lag is normal, not a fault.** At 300 ms of mean lag, a random follower misses a write made 200 ms ago
  most of the time. "Eventually consistent" replicas are consistent only for data that is not changing.
- **The anomalies are independent.** Sticky routing gives monotonic reads but not read-your-writes. A
  write token gives read-your-writes but not monotonic reads for other sessions. If users need both, carry
  both positions.
- **Tokens move load, they do not create it.** Every read a follower cannot serve goes to the leader or
  waits. Measure the leader's read share per policy before promising a guarantee.
- **The wait knob is a latency budget.** A short bounded wait on the follower absorbs most of the lag
  without touching the leader. It is the same trade-off as PostgreSQL's
  `synchronous_commit = remote_apply`, which makes the *writer* wait instead.
- **Tokens assume the history they point to still exists.** After an async failover, a token can name an
  LSN that the new leader will reuse for a different write. Real systems put the leader's term or
  timeline in the token (MySQL GTIDs carry the source server's UUID, PostgreSQL has timelines), and MongoDB
  documents that causally consistent sessions keep all four session guarantees through failures and
  partitions only with `majority` read and write concern.

## Check yourself

??? question "Why does sticky routing not give read-your-writes?"
    Writes go to the leader, and the sticky follower receives them asynchronously like any other follower.
    Sticking to one follower guarantees that you never see its state go backwards, not that it already has
    your last write. You need a token (or leader reads) for that.

??? question "A follower is 300 ms behind on average. Why can a read 1 s after a write still miss it?"
    The mean hides the tail, and records apply in log order. One record that takes 2 s holds back every
    record after it, so the follower's lag at that moment is about 2 s, not 300 ms. Page on the p99 lag
    per replica, not the mean, and take lagging replicas out of rotation.

??? question "With a read-your-writes token and a 100 ms wait, what happens when the chosen follower is 3 s behind?"
    The read waits 100 ms, the follower is still behind, and the read goes to the leader. The user gets
    the right answer 100 ms later, and the leader takes that read. If many followers lag at once, a large
    share of reads lands on the leader at once, so capacity-plan the leader for the fallback case.

??? question "Why does a global-position monotonic token end up sending almost every read to the leader at high lag?"
    After one fallback, the session's token is the leader's head LSN. A follower can serve the next read
    only once it has reached that position, which under high lag is rarely true within the wait budget,
    so the read falls back again and the token moves forward again. Tracking the LSN of the data returned,
    or tokens per partition, keeps the token low enough for followers to satisfy.

??? question "Leader-only reads are linearizable. How can they still show a read-your-writes violation?"
    The guarantee holds only while the leader keeps its writes. With asynchronous replication, a failover
    promotes a follower that never received the last acknowledged writes, so the new leader answers
    correctly about a history in which your write never happened. The fix is on the write path:
    acknowledge only after a replica or a quorum has the record.

??? question "Your product shows users their own edits instantly but other users' edits can lag. Which policy, and what does it cost?"
    A read-your-writes token (or "read from the leader for N seconds after your own write") for the
    writer, plus ordinary follower reads for everyone else. The cost is a small share of leader reads and
    a bounded wait, both proportional to how often users read right after writing.

## Related

- [Replication](../building-blocks/replication.md#replication-lag-and-its-anomalies): lag anomalies and their fixes, and [failover](../building-blocks/replication.md#failover) with the GitHub 2018 incident.
- [Consistency models](../distributed/consistency-models.md#session-guarantees): the four session guarantees, and [failure modes](../distributed/consistency-models.md#failure-modes-and-gotchas) such as replica reads behind a load balancer.
- [Quorum explorer lab](quorum.md): leaderless replication, where \( R + W > N \) plays the role of the token.
- [Raft lab](raft.md): replication that commits only on a majority, so a failover cannot lose acknowledged writes.
- References: [Session Guarantees for Weakly Consistent Replicated Data (Terry et al., 1994)](https://www.cs.cornell.edu/courses/cs734/2000FA/cached%20papers/SessionGuaranteesPDIS_1.html),
  [MongoDB: causal consistency and read and write concerns](https://www.mongodb.com/docs/manual/core/causal-consistency-read-write-concerns/),
  [Azure Cosmos DB consistency levels](https://learn.microsoft.com/en-us/azure/cosmos-db/consistency-levels),
  [PostgreSQL replication settings (`synchronous_commit`)](https://www.postgresql.org/docs/current/runtime-config-replication.html),
  [MySQL GTID functions (`WAIT_FOR_EXECUTED_GTID_SET`)](https://dev.mysql.com/doc/refman/8.0/en/gtid-functions.html),
  [Jepsen: read your writes](https://jepsen.io/consistency/models/read-your-writes) and [monotonic reads](https://jepsen.io/consistency/models/monotonic-reads).
