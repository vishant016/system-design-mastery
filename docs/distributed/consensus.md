# Consensus (Paxos, Raft)

!!! abstract "In one minute"
    Consensus lets a group of machines agree on a value, and by repeating it, on an ordered log of
    commands, even when some machines crash and messages are delayed. Every strongly consistent
    system you use (etcd, ZooKeeper, Consul, Spanner, CockroachDB, Kafka's KRaft controller) is a
    replicated state machine on top of a consensus log. The core trick is the **majority quorum**:
    any two majorities overlap, so a decision cannot be forgotten. The cost is a round trip to a
    majority on every write, a leader that bounds throughput, and unavailability on the minority side
    of a partition. Use consensus for small, critical metadata (leadership, locks, config,
    membership), not as your bulk data path.

## Why it matters

Consensus is the foundation under the phrases "leader election", "strongly consistent", "distributed
lock" and "exactly one primary". If you do not understand it, you cannot reason about split brain,
failover time, the latency of a strongly consistent write across regions, or why a three-node cluster
survives one failure but not two. At senior levels, interviewers expect you to explain Raft's election
and commit rules, why the cluster size is odd, and when a design should *not* put something behind
consensus.

## Core ideas

### The problem

A set of processes each propose a value; they must decide on one. A correct protocol guarantees:

- **Agreement:** no two correct processes decide different values.
- **Validity (integrity):** the decided value was proposed by some process (no inventing values), and
  each process decides at most once.
- **Termination:** every correct process eventually decides.

Agreement and validity are **safety** properties (nothing bad ever happens). Termination is
**liveness** (something good eventually happens). Practical protocols guarantee safety always and
liveness only when the network behaves well enough for long enough.

Running consensus once per log slot gives **state machine replication**: every replica applies the
same commands in the same order, so deterministic replicas end in the same state. That is how a
key-value store, a lock service or a database range is made fault tolerant.

### FLP impossibility in plain words

Fischer, Lynch and Paterson proved in 1985 that in a fully **asynchronous** system (no bound on message
delay or processing speed), no deterministic protocol can guarantee consensus terminates if even one
process may crash. The intuition: a process that has not replied might be dead or merely slow, and
there is always some schedule of delays in which the protocol waits for, or gives up on, the wrong
process at exactly the wrong moment and never decides.

FLP does not mean consensus is impossible in practice. It means you must give up something:

- **Partial synchrony:** assume the network is *eventually* timely. Paxos and Raft are always safe and
  make progress once delays settle. This is what everyone does.
- **Randomization:** protocols like Ben-Or terminate with probability 1.
- **Unreliable failure detectors** (Chandra and Toueg): oracles that may wrongly suspect live
  processes but are eventually accurate enough; consensus with a majority of correct processes needs
  only that crashed processes are eventually suspected and some correct process is eventually never
  suspected.

The practical lesson: a consensus system can stall (no leader, no progress) during network turbulence,
and tuning timeouts is how you trade false failovers against slow recovery.

### Why majority quorums: n = 2f + 1

To tolerate \( f \) crashed nodes, the protocol must make progress with \( n - f \) responses. To
stay safe, any two groups that can each make a decision must share at least one node, so the second
decision learns about the first. Both conditions together require \( n - f > n/2 \), i.e.
\( n \ge 2f + 1 \).

| Cluster size n | Majority | Failures tolerated f | Note |
|---|---|---|---|
| 1 | 1 | 0 | No fault tolerance |
| 2 | 2 | 0 | Worse than 1: two machines to fail, still zero tolerance |
| 3 | 2 | 1 | Common default |
| 4 | 3 | 1 | Same tolerance as 3, slower quorum |
| 5 | 3 | 2 | Common for critical control planes and multi-AZ |
| 7 | 4 | 3 | Rare: more replication traffic, slower writes |

Even sizes add cost without adding tolerance. Bigger clusters tolerate more failures but every write
must reach more nodes, and the leader sends more copies, so throughput and tail latency get worse.

Flexible Paxos (Howard, Malkhi and Spiegelman, 2016) showed that only the *leader-election* quorum
and the *replication* quorum need to intersect each other, not every pair of quorums. That opens
designs like small replication quorums with large election quorums, but most production systems
still use simple majorities.

### Paxos (single-decree)

Lamport's Paxos decides one value. Roles: **proposers** propose, **acceptors** vote (and are the
durable memory), **learners** find out the result. One machine usually plays all three roles.

**Phase 1 (prepare/promise).** A proposer picks a unique proposal number *n* higher than any it has
used and sends `Prepare(n)` to acceptors. An acceptor that has not promised anything higher replies
`Promise(n)`, including the highest-numbered proposal it has already accepted, if any, and promises to
ignore proposals numbered below *n*.

**Phase 2 (accept/accepted).** Once a majority has promised, the proposer sends `Accept(n, v)`, where
*v* is the value of the highest-numbered accepted proposal reported in the promises, or its own value
if none was reported. An acceptor accepts unless it has since promised a higher number. A value is
**chosen** once a majority accepts the same proposal.

```mermaid
sequenceDiagram
    participant P as Proposer
    participant A1 as Acceptor 1
    participant A2 as Acceptor 2
    participant A3 as Acceptor 3
    P->>A1: Prepare(n=5)
    P->>A2: Prepare(n=5)
    P->>A3: Prepare(n=5)
    A1-->>P: Promise(5, none accepted)
    A2-->>P: Promise(5, accepted n=3 v=X)
    Note over P: Majority promised. Must propose X, the highest accepted value.
    P->>A1: Accept(5, X)
    P->>A2: Accept(5, X)
    A1-->>P: Accepted(5, X)
    A2-->>P: Accepted(5, X)
    Note over P,A3: X is chosen (2 of 3). A3 can learn it later.
```

**Why it is safe:** if a value *v* was chosen with number *m*, a majority accepted it. Any later
proposer's Phase 1 majority overlaps that majority in at least one acceptor, which reports *v*, so
the later proposer is forced to propose *v* again. Chosen values can never change.

**Why it can livelock:** two proposers can keep preempting each other with ever-higher numbers, each
invalidating the other's Phase 2. That is FLP in action. The fix is to elect a single distinguished
proposer (a leader) and use randomized backoff.

### Multi-Paxos

Running both phases for every log slot costs two round trips per command. **Multi-Paxos** elects a
stable leader that runs Phase 1 once for all future slots; afterwards each command needs only Phase 2,
one round trip to a majority. When the leader fails, a new one runs Phase 1, learning any values
possibly chosen in unfinished slots and re-proposing them. The original papers leave many practical
details unspecified (log gaps, leader election, membership change, snapshots), which is why Google's
*Paxos Made Live* paper describes the engineering effort as much larger than the algorithm suggests,
and why Raft was designed.

### Raft in depth

Raft (Ongaro and Ousterhout, 2014) provides the same guarantees as Multi-Paxos but is decomposed for
understandability: leader election, log replication and safety, plus membership changes and log
compaction. Try the [Raft Leader Election lab](../labs/raft.md) alongside this section.

#### Roles and terms

Each server is a **follower**, **candidate** or **leader**. Time is divided into **terms**, numbered
consecutively; each term begins with an election and has at most one leader. Terms act as a logical
clock: every RPC carries the sender's term, a server that sees a higher term updates its own and
becomes a follower, and requests with stale terms are rejected.

```mermaid
stateDiagram-v2
    [*] --> Follower
    Follower --> Candidate: election timeout, no heartbeat
    Candidate --> Candidate: split vote, timeout, new term
    Candidate --> Leader: votes from a majority
    Candidate --> Follower: sees current leader or higher term
    Leader --> Follower: sees higher term
```

#### Leader election with randomized timeouts

Followers expect periodic heartbeats (empty `AppendEntries`) from the leader. If a follower hears
nothing for its **election timeout**, it increments its term, becomes a candidate, votes for itself
and sends `RequestVote` to all servers. A server grants at most one vote per term, first come first
served, and only if the candidate's log is **at least as up to date** as its own: the candidate's
last entry has a higher term, or the same term and an index at least as large. A candidate that
collects a majority becomes leader and immediately sends heartbeats.

Split votes are resolved by **randomized timeouts**: each server picks its timeout uniformly from a
range (the paper suggests 150–300 ms), so usually one server times out first and wins before others
start. The timing requirement is:

$$
\text{broadcast time} \ll \text{election timeout} \ll \text{mean time between failures}
$$

With ~1 ms intra-datacenter broadcasts, a few hundred ms of timeout is safe. Across regions, with
70 ms RTTs and fsync, timeouts must be seconds, which makes failover slower. etcd's defaults are a
100 ms heartbeat and a 1,000 ms election timeout.

#### Log replication

The leader appends each client command to its log and sends `AppendEntries` to followers carrying
the new entries plus the index and term of the entry immediately preceding them
(`prevLogIndex`, `prevLogTerm`). A follower rejects the request if it does not have an entry at
`prevLogIndex` with that term. On rejection the leader decrements its `nextIndex` for that follower and
retries, walking back until the logs match, then the follower deletes any conflicting suffix and
appends the leader's entries. This **consistency check** guarantees the **Log Matching Property**: if
two logs contain an entry with the same index and term, the logs are identical in all entries up to
that index.

```mermaid
sequenceDiagram
    participant C as Client
    participant L as Leader (term 4)
    participant F1 as Follower 1
    participant F2 as Follower 2
    C->>L: SET x = 7
    Note over L: append at index 12, term 4, fsync
    par replicate
        L->>F1: AppendEntries(prev 11/4, entry 12)
        L->>F2: AppendEntries(prev 11/4, entry 12)
    end
    F1-->>L: success (after fsync)
    Note over L: index 12 stored on 2 of 3, commit index = 12, apply to state machine
    L-->>C: ok
    F2-->>L: success (late, harmless)
    Note over L,F2: Next heartbeat carries commit index 12, followers apply it
```

#### The commit rule and why it has a twist

An entry is **committed** once the leader that created it has replicated it to a majority; committed
entries are durable and will be applied by every server. The twist: a leader may only count replicas
to commit entries **from its own current term**. Entries from earlier terms become committed
indirectly, when a current-term entry after them commits.

Why: an entry from an old term can sit on a majority and still be overwritten if a server that never
saw it, but has a log with a higher last term, wins an election. (This is the scenario in Figure 8 of
the Raft paper.) Counting replicas only for current-term entries closes that hole. In practice, a new
leader appends a **no-op entry** at the start of its term and commits it, which commits everything
before it and tells the leader its own commit index.

#### Safety

The election restriction plus the commit rule give the **Leader Completeness Property**: if an entry
is committed in some term, it is present in the logs of all leaders of higher terms. The argument:
the entry is on a majority; the new leader needed votes from a majority; the two majorities overlap
in a voter that holds the entry, and that voter only votes for candidates whose logs are at least as
up to date, which therefore includes the entry. From this follows **State Machine Safety**: no two
servers apply different commands at the same log index.

#### Membership changes

Switching directly from configuration C_old to C_new is unsafe, because during the transition a
majority of C_old and a separate majority of C_new could both elect leaders. Raft's original answer is
**joint consensus**: the leader first commits a transitional configuration C_old,new in which every
decision needs separate majorities of *both* C_old and C_new, then commits C_new. Ongaro's
dissertation later recommends a simpler scheme: change **one server at a time**, because majorities
of configurations that differ by a single server always overlap. (A subtle safety bug in the original
single-server scheme, reported by Ongaro in 2015, is fixed by forbidding a new leader from proposing a
configuration change until it has committed an entry from its own term.) Production systems also add new
servers as non-voting **learners** first, so a fresh node catches up on the log before it counts
toward quorum. Adding a voter before it has caught up can stall commits.

#### Snapshots and log compaction

Logs cannot grow forever. Each server periodically writes a **snapshot** of its state machine at a
committed index, with the index and term of the last included entry, and discards the log before it.
A follower that has fallen behind the leader's oldest retained entry receives the snapshot via an
`InstallSnapshot` RPC. Snapshot frequency trades disk and recovery time (replaying a long log) against
the I/O cost of writing snapshots.

#### Practical extensions

- **Pre-vote:** before incrementing its term, a candidate asks whether it *could* win. This stops a
  server that was partitioned away, and keeps timing out and bumping its term, from forcing a healthy
  leader to step down when it reconnects.
- **Check-quorum:** a leader that has not heard from a majority within an election timeout steps
  down, so a leader isolated in a minority stops accepting requests promptly.
- **Batching and pipelining:** the leader batches many commands into one `AppendEntries` and does not
  wait for one batch to be acknowledged before sending the next. This is how Raft groups reach tens of
  thousands of writes per second despite per-write fsync.

### Leader leases and read paths

Writes are linearizable because they go through the log. Reads are subtler: a leader that has been
partitioned away may not know it has been deposed, and could serve stale data.

| Read path | How it works | Cost | Safe? |
|---|---|---|---|
| Log read | Put the read through the log like a write | Full quorum write latency, log growth | Linearizable |
| ReadIndex | Leader (once it has committed an entry in its current term, e.g. its no-op) records its commit index, confirms it is still leader with one heartbeat round to a majority, waits until it has applied up to that index, then serves locally | One quorum round trip, no disk write | Linearizable |
| Lease read | Leader assumes no other leader can exist until its lease (shorter than the election timeout) expires, and serves locally without a round trip | Zero extra round trips | Linearizable only if clock drift is bounded and processes do not pause unexpectedly |
| Follower read with ReadIndex | Follower asks the leader for the current commit index, waits until applied, serves | One RTT to leader, offloads read CPU | Linearizable |
| Stale follower read | Follower serves whatever it has | Local | Not linearizable; often bounded-staleness |

etcd uses ReadIndex for its default linearizable reads and offers `serializable` reads that a single
member serves locally. Spanner uses time-based leader leases (10 seconds by default in the 2012
paper) so leaders can serve strong reads locally. CockroachDB gets the same effect with
[leader leases](https://www.cockroachlabs.com/docs/stable/architecture/replication-layer), which tie
the read lease to Raft leadership so the two cannot drift apart in a partial partition.

### ZAB and ZooKeeper

ZooKeeper uses **ZAB** (ZooKeeper Atomic Broadcast), a primary-backup protocol close in spirit to
Raft. Each transaction gets a 64-bit **zxid** made of an epoch (incremented on every leader change,
like a Raft term) and a counter. A new leader goes through discovery and synchronization phases to
bring followers to the most up-to-date history before broadcasting new proposals; each proposal
commits when a majority acknowledges it.

ZooKeeper's guarantees are worth memorizing because they are often misunderstood:

- Writes are linearizable (they go through the leader and ZAB).
- Each client's operations are applied in FIFO order.
- **Reads are served locally** by the server the client is connected to, so they can be stale. Call
  `sync` before a read to get an up-to-date view. **Observers** are non-voting members that scale reads
  without slowing writes.

See [Chubby & ZooKeeper](../papers/chubby-zookeeper.md) for the design and the recipes (locks, leader
election, group membership) built on these primitives.

## How it works under the hood

### Where consensus runs in practice

```mermaid
flowchart LR
    subgraph CP["Control planes"]
        ETCD["etcd<br/>Kubernetes state"]
        ZK["ZooKeeper<br/>HBase, older Kafka"]
        CON["Consul<br/>service catalog, KV"]
        KR["Kafka KRaft<br/>cluster metadata"]
    end
    subgraph DP["Data planes, many groups"]
        SP["Spanner<br/>one Paxos group per split"]
        CR["CockroachDB, TiKV<br/>one Raft group per range"]
    end
```

- **etcd** stores all Kubernetes objects; the API server is its only client. It is sized for
  gigabytes, not terabytes (its default storage quota is 2 GB, with 8 GB the suggested maximum).
- **ZooKeeper** coordinates HBase, Solr, older Kafka clusters and many in-house systems.
- **Consul** runs Raft among 3 or 5 server agents; client agents use gossip for membership.
- **Kafka** replaced ZooKeeper with **KRaft**, a Raft-based controller quorum (KIP-500); Kafka 4.0
  removed ZooKeeper mode entirely.
- **Spanner, CockroachDB, TiKV, YugabyteDB** shard data into ranges of tens to hundreds of megabytes
  and run one consensus group per range ("multi-Raft"). Thousands of small groups spread leadership
  and load across the cluster; transactions that span ranges add a commit protocol on top (see
  [Distributed Transactions](distributed-transactions.md)).

### Performance characteristics

- **Latency per write** ≈ client→leader RTT + leader→(majority−1)-th fastest follower RTT + fsync.
  In one AZ: ~1–5 ms. Across AZs in one region: a few ms. Across regions: one cross-region RTT, so
  60–150 ms.
- **Throughput** is bounded by the leader: it receives every write, sends n−1 copies, and fsyncs. One
  group typically sustains thousands to tens of thousands of small writes per second with batching.
  Scale beyond that by sharding into many groups, not by adding replicas.
- **Disk latency matters as much as network.** etcd's documentation warns that slow fsync causes
  missed heartbeats and leader churn; put the WAL on fast SSDs.
- **Placement for 5 replicas across 3 regions** (2-2-1) survives a full region loss. Majority
  writes need 3 acks, so at least one cross-region round trip. Putting the leader in a region with
  two replicas makes only one remote ack necessary.

Worked example: a 5-node etcd cluster in one region, three AZs, inter-AZ RTT ~1 ms, fsync p99 ~2 ms.
Write p99 ≈ 1 ms (client) + 1 ms (replication) + 2 ms (leader and follower fsync in parallel) ≈ 4–5 ms.
The same cluster stretched across us-east/us-west/eu-west would see ~70–150 ms writes and need
election timeouts of seconds.

## Trade-offs

| | Paxos / Multi-Paxos | Raft | ZAB | Leaderless quorums (Dynamo-style) |
|---|---|---|---|---|
| Specification | Minimal; many variants and gaps filled by implementers | Complete: election, log, membership, snapshots | Complete, tied to ZooKeeper | Not consensus |
| Leader | Optional in theory, stable leader in practice | Required, strong leader | Required | None |
| Log holes | Allowed (slots decided independently) | Not allowed (contiguous log) | Not allowed | N/A |
| Write latency | 1 RTT to majority (steady state) | 1 RTT to majority | 1 RTT to majority | 1 RTT to W replicas |
| Linearizable? | Yes | Yes | Writes yes, reads need `sync` | No |
| Used by | Chubby, Spanner, Megastore | etcd, Consul, CockroachDB, TiKV, KRaft | ZooKeeper | Cassandra, Riak, ScyllaDB (not Amazon DynamoDB, which despite the name replicates each partition with a Multi-Paxos leader) |

The deeper research view (Howard and Mortier, *Paxos vs Raft: Have we reached consensus on
distributed consensus?*) is that Raft and Multi-Paxos differ mostly in how leader election is
presented; Raft's advantage is its completeness and understandability.

### What not to use consensus for

- **Bulk data or high-throughput streams** through a single group. Shard into many groups, or use a
  log like Kafka whose partitions each have a leader.
- **Large values.** etcd caps request size around 1.5 MiB by default; ZooKeeper's znode limit is about
  1 MB. Store blobs elsewhere and keep pointers in consensus.
- **Every request on the hot path across regions.** A 100 ms cross-region quorum on each user click
  is a latency budget disaster; keep consensus to control decisions and local writes.
- **Things that tolerate staleness or merges.** Counters, likes, presence, caches: use CRDTs or
  eventual consistency.
- **As a general-purpose database** for application data. Control-plane stores are tuned for small
  hot sets and lose performance when filled.
- **Building your own.** Use a proven implementation (etcd/raft, Hashicorp Raft, ZooKeeper); bugs in
  hand-rolled consensus show up years later under partitions.

## Numbers to remember

- n = 2f + 1: 3 nodes tolerate 1 failure, 5 tolerate 2. Even sizes waste a node.
- Raft paper election timeout: 150–300 ms; etcd defaults: 100 ms heartbeat, 1,000 ms election timeout.
- Failover time ≈ election timeout + one election round + new leader's no-op commit: hundreds of ms
  to a few seconds.
- One consensus group: thousands to tens of thousands of small writes/s; write latency ≈ quorum RTT +
  fsync.
- etcd: ~1.5 MiB max request by default, 2 GB default storage quota.
- Spanner leader lease: 10 s default (2012 paper).

## Failure modes and gotchas

- **Slow disks cause elections.** A follower or leader stuck on fsync misses heartbeats; the cluster
  churns leaders and throughput collapses. Monitor fsync latency and leader changes.
- **Disruptive rejoining servers** without pre-vote force term increases and leader step-downs.
- **Asymmetric partitions.** A leader that can send but not receive, or a follower that can reach
  some peers but not the leader, can trigger repeated elections; check-quorum and pre-vote help.
- **Lease reads under clock problems.** A VM pause or clock jump can let an old leader serve stale
  reads after a new leader exists.
- **Losing quorum permanently.** If a majority of disks is lost, the cluster cannot recover safely by
  itself; the "force new cluster" escape hatch may lose committed data. Back up snapshots and practice
  disaster recovery.
- **Overloading the control plane.** Kubernetes clusters fail when controllers write too many objects
  or watch too broadly; the consensus store becomes the bottleneck for the whole platform.
- **Treating ZooKeeper reads as linearizable.** They are not unless preceded by `sync`.

## In the real world

- **Raft** has a reference site with the paper, visualization and implementations:
  [raft.github.io](https://raft.github.io/). The extensions (pre-vote, single-server membership
  change, ReadIndex, lease reads) are in [Ongaro's dissertation](https://github.com/ongardie/dissertation).
- **Google** described the engineering behind its Paxos-based Chubby replacement in
  [Paxos Made Live](https://research.google/pubs/paxos-made-live-an-engineering-perspective-2006-invited-talk/), and the lock service itself in
  [The Chubby lock service](https://research.google/pubs/the-chubby-lock-service-for-loosely-coupled-distributed-systems/).
- **ZooKeeper's** design is in the [USENIX ATC 2010 paper](https://www.usenix.org/conference/usenix-atc-10/zookeeper-wait-free-coordination-internet-scale-systems).
- **Kafka** documents the move to a Raft-based metadata quorum in
  [KIP-500](https://cwiki.apache.org/confluence/display/KAFKA/KIP-500%3A+Replace+ZooKeeper+with+a+Self-Managed+Metadata+Quorum).
- **Consul** documents its Raft usage and deployment sizing in
  [Consensus protocol](https://developer.hashicorp.com/consul/docs/concept/consensus).
- **Jepsen** tested etcd's guarantees in [etcd 3.4.3](https://jepsen.io/analyses/etcd-3.4.3).

!!! tip "Principal's lens"
    Consensus is a scarce resource. Each group is a leader-bottlenecked, latency-bound, operationally
    sensitive component, and the systems most likely to cause a total outage are the ones every
    other system depends on: the control plane. So keep the consensus footprint small and the data in
    it tiny; shard it when it must grow; isolate tenants so one noisy controller cannot starve
    others; and design dependents to keep running on cached state when the control plane is
    unavailable (static stability). The question to ask of every design is not "is it strongly
    consistent" but "what stops working, and for how long, if this consensus group loses quorum?"

## Interview angle

You will be asked to explain leader election, to justify cluster sizes, and to reason about
split brain. Strong answers draw the majority-overlap argument, state Raft's election restriction
and commit rule, and quantify failover and write latency for the proposed topology.

1. Walk through what happens in Raft when the leader crashes mid-replication.
2. Why does a Raft leader not commit an entry from a previous term just because a majority has it?
3. How do you serve linearizable reads without writing to the log?
4. You need leader election for a fleet of 200 workers. Do you run Raft among them? (No: use a lease
   in an existing etcd/ZooKeeper cluster, plus fencing tokens.)
5. How would you place a 5-node consensus group across 3 regions, and what is the write latency?

## Check yourself

??? question "Why can a 4-node cluster tolerate no more failures than a 3-node cluster?"
    A majority of 4 is 3, so it can lose 1 node, the same as a 3-node cluster whose majority is 2.
    The fourth node adds replication cost and another failure point without increasing tolerance.

??? question "In Paxos Phase 2, why must the proposer use the highest-numbered accepted value from the promises?"
    Because that value might already be chosen by a majority. The proposer's promise majority
    intersects any majority that accepted it, so at least one promise reports it, and re-proposing it
    preserves agreement. Proposing a new value could overwrite a chosen one.

??? question "What prevents two Raft leaders in the same term?"
    Each server votes at most once per term, and a leader needs votes from a majority. Two majorities
    of the same cluster always share a server, which could not have voted twice. Leaders from
    different terms may briefly coexist, but the old one's requests are rejected because of its
    stale term.

??? question "A candidate has the most recent term in its log but a shorter log than a follower. Does the follower vote for it?"
    Yes, if the candidate's last entry has a higher term than the follower's last entry. "Up to date"
    compares the last entry's term first and only uses length (index) to break ties within the same
    term.

??? question "What is ReadIndex and why is it cheaper than a log read?"
    The leader notes its commit index, confirms it is still leader by getting heartbeat acks from a
    majority, waits until it has applied up to that index, then serves the read from local state. It
    costs one round of heartbeats but no log append or fsync, and multiple reads can share one round.

??? question "Why add a new node as a learner before making it a voter?"
    A fresh voter with an empty log counts toward the quorum but cannot acknowledge new entries until
    it catches up, so in a 3-node cluster going to 4 the effective fault tolerance can temporarily
    drop to zero and commits can stall. As a learner it replicates without affecting quorum.

## Further reading

- [Paxos Made Simple (Lamport)](https://lamport.azurewebsites.net/pubs/paxos-simple.pdf)
- [In Search of an Understandable Consensus Algorithm (Raft paper)](https://raft.github.io/raft.pdf) and [raft.github.io](https://raft.github.io/)
- [Consensus: Bridging Theory and Practice (Ongaro's dissertation)](https://github.com/ongardie/dissertation)
- [Impossibility of Distributed Consensus with One Faulty Process (FLP, 1985)](https://dl.acm.org/doi/10.1145/3149.214121)
- [Paxos Made Live: An Engineering Perspective (Google)](https://research.google/pubs/paxos-made-live-an-engineering-perspective-2006-invited-talk/)
- [Flexible Paxos: Quorum intersection revisited](https://arxiv.org/abs/1608.06696)
- [Paxos vs Raft: Have we reached consensus on distributed consensus?](https://arxiv.org/abs/2004.05074)
- [Leader election in distributed systems (Amazon Builders' Library)](https://aws.amazon.com/builders-library/leader-election-in-distributed-systems/)
