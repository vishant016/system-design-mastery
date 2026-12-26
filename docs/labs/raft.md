# Raft Leader Election and Log Replication

!!! abstract "In one minute"
    Raft keeps a replicated log consistent across servers by electing one **leader per term**; the leader accepts
    client commands, appends them to its log, replicates them with `AppendEntries`, and marks an entry committed
    once a **majority** stores it. Elections use randomized timeouts so that usually one server times out first,
    asks for votes with `RequestVote`, and wins. Safety rests on a few small rules: vote at most once per term, only
    vote for candidates whose log is at least as up to date as yours, step down on seeing a higher term, and only
    commit entries from the current term by counting replicas. This lab runs those rules on five servers you can
    crash and partition.

## The rules this simulation implements

Each server is a **follower**, **candidate** or **leader** and stores a `currentTerm`, `votedFor` and a log of
`(term, command)` entries. Terms act as a logical clock: every message carries the sender's term.

| Rule | What it prevents |
|---|---|
| A follower that hears nothing for a random 150–300 ms becomes a candidate, increments its term, votes for itself and sends `RequestVote` to all | Split votes repeating forever (randomization makes one server usually time out first) |
| A server grants at most **one vote per term**, and only if the candidate's log is at least as up to date: higher last term, or equal last term and at least as long | Two leaders in one term; a leader that lacks committed entries |
| A candidate becomes leader with votes from a **majority** (3 of 5) | Two leaders in one term, since two majorities always overlap |
| Any server that sees a higher term adopts it and becomes a follower | Stale leaders continuing to act after a new election |
| `AppendEntries` carries `prevLogIndex`/`prevLogTerm`; a follower rejects it unless its log matches there, and the leader backs up and retries | Divergent logs: if two logs agree at an index and term, they agree on everything before it |
| The leader advances `commitIndex` to \( N \) only if a majority has \( N \) **and** entry \( N \) is from the current term | The "Figure 8" anomaly, where an old-term entry replicated to a majority can still be overwritten |

The leader's commit condition, with \( \text{match}_i \) the highest index known to be replicated on server \( i \):

$$
\text{commit } N \iff \left|\{\, i : \text{match}_i \ge N \,\}\right| \ge \left\lfloor \tfrac{n}{2} \right\rfloor + 1 \;\wedge\; \text{log}[N].\text{term} = \text{currentTerm}
$$

The network is simplified: each message takes a random 10–30 ms, messages across a partition are lost, crashed
servers lose volatile state (commit index, votes, leader bookkeeping) but keep `currentTerm`, `votedFor` and their
log, as Raft requires of stable storage. Leaders send heartbeats every 50 ms. The simulation is deterministic for a
given seed and sequence of actions. Membership changes, snapshots and client sessions are out of scope.

## The lab

Click (or focus and press ++enter++) a server to crash or restore it. The ring around each server is its election
timer filling up. Dots are messages in flight.

<div class="sd-lab" id="lab-raft"></div>

## Experiments to try

1. **Watch the first election.** Press *Reset* and watch the rings. The server whose randomized timer fills first
   becomes a candidate (orange) for term 1, sends `RequestVote` dots, and becomes leader (thick ring) once it has three
   votes. The others reset their timers each time a heartbeat arrives, so their rings never fill while the leader is
   healthy.
2. **Replicate and commit.** Click *Client request* a few times. Each request appends an entry on the leader
   (outlined cell), then turns solid on the leader once a majority has it, and on followers when the next
   `AppendEntries` carries the new commit index. Commit happens after one round trip to the fastest majority, not
   all servers.
3. **Crash the leader.** Click *Crash leader*. Within one election timeout (150–300 ms simulated) a follower starts
   an election for a higher term and wins. Note in the log that the new leader's term is higher. Restore the old leader:
   it comes back as a follower, sees the higher term and catches up.
4. **Tolerating failures.** Crash two followers and send requests: they still commit (3 of 5 is a majority). Crash a
   third: requests are appended on the leader but never commit. Raft chooses consistency over availability when a
   majority is unavailable.
5. **Minority leader.** Wait for a leader, then choose *Partition → isolate the current leader*. Send a request
   targeted at the old leader (pick it in the *to* selector): it accepts the entry but can never commit it. Meanwhile
   the majority elects a new leader with a higher term. Send requests there (target *newest leader*). Heal the
   partition: the old leader steps down on seeing the higher term and its uncommitted entry is **overwritten**. This is
   why clients must not treat "accepted by a leader" as "committed".
6. **No majority anywhere.** Choose *{S1,S2} | {S3,S4} | {S5}*. Servers keep timing out and incrementing terms, but no
   side can collect three votes, so there is no leader and no progress. Heal and watch a leader emerge; the inflated
   terms are harmless. (Production Raft implementations add a *pre-vote* phase so a partitioned server does not
   disrupt the cluster with a high term when it returns.)
7. **Up-to-date check.** Crash two followers, send several requests so they commit on the remaining three, then
   restore the two and immediately crash the leader. The two restored servers have shorter logs; if one of them times
   out first, the others refuse to vote for it because its log is not up to date. The new leader always has every
   committed entry: Raft's *leader completeness* property.
8. **No-op on election.** Tick *leader appends no-op on election* and repeat experiment 5. A new leader cannot
   commit entries from earlier terms by counting replicas; appending a no-op in its own term lets it commit
   everything before it right away. Real systems do exactly this so a new leader can serve reads promptly.

The *Safety invariants* panel checks, live, that there is never more than one leader per term, that logs satisfy
the log matching property and that no two servers ever commit different entries at the same index. Offline, the same
code was run through hundreds of randomized crash and partition schedules and the paper's Figure 8 scenario; removing
the current-term commit rule makes that scenario commit an entry and then overwrite it.

## What this teaches about real systems

- **Majorities are the whole trick.** Five servers tolerate two failures; three tolerate one. Adding a sixth server
  tolerates no more failures than five and makes every commit wait for one more acknowledgment. Use odd sizes.
- **Election timeouts are a tuning knob with a trade-off.** Shorter timeouts mean faster failover but more spurious
  elections during GC pauses or network blips. The paper's guidance is
  \( \text{broadcastTime} \ll \text{electionTimeout} \ll \text{MTBF} \). etcd defaults to a 100 ms heartbeat and a
  1,000 ms election timeout for this reason.
- **Leader-based means leader-bottlenecked.** Every write goes through one server and every commit costs at least a
  majority round trip. Systems like CockroachDB and TiKV run thousands of independent Raft groups (one per range) so
  load spreads across leaders.
- **Reads need care too.** A leader that has been partitioned away may not know it is deposed. Linearizable reads
  need a quorum check (ReadIndex) or a time-based lease with bounded clock drift.
- **Commit is not apply.** Entries are applied to the state machine after they commit; the client gets a reply after
  apply. Retries after a timeout need idempotency (client IDs and sequence numbers) to avoid applying a command twice.

## Related pages

- [Consensus (Paxos, Raft)](../distributed/consensus.md): the concept page with the full algorithm and its variants.
- [Failure modes and detection](../distributed/failure-modes.md): timeouts, partitions and why failure detection is hard.
- [Time, clocks and ordering](../distributed/time-clocks.md): terms as logical clocks; leases and clock drift.
- [Chubby and ZooKeeper](../papers/chubby-zookeeper.md): consensus as a coordination service.
- [Spanner](../papers/spanner.md): Paxos groups per shard at global scale.
- [Design a distributed job scheduler](../case-studies/job-scheduler.md): leader election in practice.
- [Quorum lab](quorum.md): the leaderless alternative.
