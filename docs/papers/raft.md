# Raft

!!! abstract "Why read this"
    Raft ("In Search of an Understandable Consensus Algorithm", Diego Ongaro and John Ousterhout,
    USENIX ATC 2014, Best Paper) is the rare systems paper whose main design goal is that people
    can understand it. It does the same job as Multi-Paxos, keeping a replicated log identical on a
    majority of servers. It gets there by **decomposing** the problem (leader election, log
    replication, safety) and **shrinking the state space** (no log holes, entries flow only from
    leader to followers, randomized timeouts instead of ranking schemes). The result runs inside
    etcd, Consul, CockroachDB, TiKV and Kafka's KRaft mode. Read it for the design method as much
    as the algorithm: almost every subtle rule in Raft exists because of one specific failure
    scenario, and the paper shows you each one.

This page is about the paper: what it argued, the decisions it made and why. For consensus in
general (FLP, quorums, Paxos, leases, ZAB), read [Consensus](../distributed/consensus.md). To watch
elections happen, use the [Raft Leader Election lab](../labs/raft.md).

## Context — the problem they faced

By 2012 Paxos was the default answer to "how do replicas agree", and also the default cause of
confusion. Ongaro and Ousterhout, building a coordinator for the RAMCloud storage system at
Stanford, made two complaints:

1. **Paxos is hard to understand.** Lamport's single-decree protocol has two phases with no simple
   intuition, and the multi-decree version used in practice is only sketched. The authors report
   that it took them almost a year, reading several simplified explanations, before they understood
   the complete protocol. An informal poll at NSDI 2012 found few attendees comfortable with it.
2. **Paxos is a poor foundation for building systems.** There is no single agreed Multi-Paxos;
   implementations (Chubby's is the famous example) each fill the gaps differently and end up with
   unproven protocols that only resemble the proven one. Choosing log slots independently and then
   stitching them into a sequence, and treating the leader as an optional optimization, both add
   complexity real systems do not want.

Their goal: an algorithm that is **complete enough to implement directly**, safe under all
non-Byzantine failures (delays, loss, reordering, partitions, crash-restart), available whenever a
majority can communicate, efficient in the common case (one round trip to a majority per entry), and
above all **easy to explain**. Whenever they had a design choice, they picked the option that was
easier to explain and reason about.

## Key ideas / architecture

Raft manages a **replicated log** for a deterministic state machine. If every server applies the
same commands in the same order, every server computes the same state. A typical cluster has five
servers and tolerates two failures.

### Strong leader, terms, two RPCs

Each server is a **follower**, **candidate** or **leader**. Time is divided into **terms**,
numbered with consecutive integers; each term starts with an election and has at most one leader.
Terms act as a logical clock: every message carries the sender's term, a server that sees a higher
term adopts it and steps down to follower, and messages with stale terms are rejected.

```mermaid
stateDiagram-v2
    [*] --> Follower
    Follower --> Candidate: election timeout, no heartbeat
    Candidate --> Candidate: timeout, split vote, new term
    Candidate --> Leader: votes from a majority
    Candidate --> Follower: sees current leader or higher term
    Leader --> Follower: sees higher term
```

The whole protocol needs two RPCs: **RequestVote** (candidates collect votes) and
**AppendEntries** (the leader replicates entries; an empty one is a heartbeat). The paper notes that
Viewstamped Replication and ZooKeeper each define about ten message types, while Raft has four (two
requests, two responses). Log compaction adds a third RPC, InstallSnapshot, in the extended version.

### Decomposition: three sub-problems

| Sub-problem | Mechanism | Property it guarantees |
|---|---|---|
| **Leader election** | Randomized election timeouts, one vote per server per term, majority wins | Election Safety: at most one leader per term |
| **Log replication** | Leader appends, sends AppendEntries with the previous entry's index and term; followers reject mismatches; leader backs up and overwrites | Leader Append-Only and Log Matching: same index and term means identical prefix |
| **Safety** | Election restriction plus "commit only current-term entries by counting" | Leader Completeness, and therefore State Machine Safety |

**Randomized timeouts.** Each follower waits a random election timeout (the paper suggests 150–300
ms) before starting an election. Usually one server times out first, wins, and starts sending
heartbeats before anyone else wakes up. Split votes resolve the same way: each candidate picks a new
random timeout. The authors first tried a ranking scheme (higher-ranked candidates win ties) and
abandoned it after each fix revealed new availability corner cases. Randomization was simpler to
reason about because every choice is handled identically.

**The consistency check.** AppendEntries carries `prevLogIndex` and `prevLogTerm`. A follower
accepts new entries only if it already has a matching entry at that position. That check is an
induction step: logs start empty and identical, and every successful append preserves "same index
and term implies same history". When a new leader finds a follower's log diverged, it decrements
`nextIndex` for that follower and retries until they match, then the follower deletes everything
after the match point and takes the leader's entries. The leader never repairs its own log; it does
nothing special after election.

### The election restriction

A naive leader-based protocol could elect a follower that missed some committed entries, then let it
overwrite them. Raft prevents this at **vote time**: a voter refuses a candidate whose log is less
up to date than its own. "Up to date" compares the **term of the last entry** first, then the
**length**. Since a committed entry lives on a majority, and a winning candidate needs votes from a
majority, at least one voter holds the entry and would refuse a candidate that lacks it. The payoff
is that every new leader already has every committed entry, so entries only ever flow leader to
follower. Viewstamped Replication, by contrast, may elect a leader missing entries and then has to
transfer them to it, which needs extra mechanism.

### Committing entries from previous terms (the Figure 8 scenario)

The most-quoted subtlety in the paper is that **"stored on a majority" is not the same as
"committed"** for entries from earlier terms. The paper's Figure 8 walks through it with five
servers:

```mermaid
flowchart TB
    A["(a) S1 leads term 2<br/>index 2 (term 2) reaches S1, S2 only"]
    B["(b) S1 crashes. S5 wins term 3<br/>with votes from S3, S4, S5<br/>and writes a different index 2 (term 3)"]
    C["(c) S5 crashes. S1 wins term 4<br/>copies index 2 (term 2) to S3<br/>now on S1, S2, S3: a majority"]
    D["(d) If S1 crashes now, S5 can win<br/>(last term 3 beats last term 2)<br/>and overwrite index 2 everywhere"]
    E["(e) If S1 first replicates a term-4 entry<br/>to a majority, S5 can never win<br/>and index 2 is safely committed"]
    A --> B --> C
    C -->|"commit by counting old entry"| D
    C -->|"commit a current-term entry"| E
```

In (c) the term-2 entry sits on three of five servers, yet S5, whose last entry has the higher term
3, can still collect votes from S2, S3 and S4. If S1 had told clients "committed" in (c), (d) would
lose that write. Raft's rule: **a leader only commits entries from its own term by counting
replicas.** Once a current-term entry is on a majority, everything before it is committed indirectly
through the Log Matching property. In practice this is why a new leader immediately appends a
**no-op entry** in its own term (described in the extended version): it commits that no-op, which
commits all inherited entries and tells the leader where the commit point is.

Raft pays for this rule because entries keep their **original term number** forever. Other
protocols re-stamp old entries with the new leader's term, which avoids the special rule but makes
entries harder to track across logs.

### Timing: safety never depends on it

Raft is safe regardless of timing; only availability depends on it. The paper states the
requirement as:

$$
\text{broadcastTime} \ll \text{electionTimeout} \ll \text{MTBF}
$$

Broadcast time (one parallel round of RPCs including a disk write) is roughly 0.5–20 ms depending on
storage, so election timeouts land between about 10 ms and 500 ms, while server MTBF is months.
During a leader failure the cluster is unavailable for about one election timeout.

### Membership changes: joint consensus

Switching every server from configuration C_old to C_new at once is unsafe: servers switch at
different moments, so a majority of C_old and a disjoint majority of C_new could elect two leaders in
the same term. The paper's answer is a two-step transition through a **joint configuration**
C_old,new, stored as ordinary log entries:

```mermaid
flowchart LR
    O["C_old<br/>majority of old decides"] -->|"leader appends C_old,new"| J["C_old,new<br/>needs majority of old<br/>AND majority of new"]
    J -->|"C_old,new committed<br/>leader appends C_new"| N["C_new<br/>majority of new decides"]
    N -->|"C_new committed"| S["Removed servers shut down<br/>leader steps down if not in C_new"]
```

Each server uses the latest configuration in its log as soon as it appends it, committed or not.
Three practical issues get their own rules: new servers first join as **non-voting members** until
their logs catch up (otherwise commits stall); a leader not in C_new keeps managing the cluster
until C_new commits and then steps down; and removed servers, which stop receiving heartbeats and
start elections with higher terms, are ignored by servers that heard from a leader within the
minimum election timeout.

**What changed later.** Ongaro's 2014 PhD dissertation ("Consensus: Bridging Theory and Practice")
recommends a simpler approach: **add or remove one server at a time**. Any majority of the old
cluster and any majority of a cluster one server larger or smaller must overlap, so no joint
configuration is needed; bigger changes become a sequence of single-server steps. Joint consensus is
kept in the dissertation only for completeness. In 2015 Ongaro reported on the raft-dev mailing list a
bug in the single-server approach that appears when leadership changes during concurrent membership
changes; the fix is that a new leader must commit an entry in its own term before it starts a
configuration change. That sequence is a good reminder that "understandable" does not mean "obviously
correct": the membership logic was the least formally verified part of Raft.

### Log compaction and clients (extended version)

The conference paper dropped two topics for space; the extended version on raft.github.io covers
them.

- **Snapshots.** Each server independently snapshots its state machine, records the
  **last included index and term** (so the consistency check still works for the next entry) plus
  the latest configuration, and discards the log prefix. A leader sends **InstallSnapshot** in chunks
  to followers that are so far behind that the needed entries are already discarded. Followers
  snapshotting without the leader slightly bends the strong-leader principle, but consensus on those
  entries has already happened, so nothing can conflict. Snapshots use copy-on-write (their
  implementation forks the process) so writes continue during the snapshot.
- **Exactly-once commands.** If a leader crashes after committing but before replying, the client
  retries and the command could run twice. Clients tag commands with unique serial numbers, and the
  state machine remembers the latest result per client.
- **Linearizable reads without the log.** A leader must commit its no-op first (to know the commit
  point), then confirm it is still leader by exchanging heartbeats with a majority before answering.
  The alternative, a leader lease, avoids that round trip but makes correctness depend on bounded
  clock drift.

## What was clever

- **Making understandability a measurable goal.** The authors ran a **user study** with 43
  students in courses at Stanford and Berkeley. Each watched a Raft lecture and a Paxos lecture (in
  random order) and took a quiz on each. 33 of 43 scored higher on Raft; the mean was 25.7 versus 20.8
  out of 60. The study tried to favor Paxos: 15 participants had prior Paxos experience and the Paxos
  video was 14% longer. In a follow-up survey, 33 of 41 said Raft would be easier to implement and to
  explain. You rarely see a systems paper treat human comprehension as an experiment.
- **Using the leader to cut mechanism.** Leader election is the first phase of consensus, not an
  optimization layered on top, and data flows one way. Less to specify, less to get wrong.
- **Picking randomization where it simplifies.** Most nondeterminism is removed, but randomized
  timeouts are added on purpose, because "any choice works" is easier to reason about than a ranking
  protocol.
- **Putting the safety rule in the vote.** The election restriction means a new leader needs no
  catch-up phase.
- **Shipping the details.** Figure 2 of the paper is a one-page reference card of state, RPC
  arguments and rules; it is detailed enough to implement from, which is why dozens of
  implementations appeared from drafts. A roughly 400-line TLA+ specification and an informal
  proof of about 3,500 words came with it.

## What they got wrong or what changed later

- **Elections are fragile in real networks.** A server partitioned away keeps incrementing its term;
  when it rejoins, its higher term forces a healthy leader to step down. The dissertation adds
  **Pre-Vote**: a candidate first checks it could win before incrementing its term. Production
  implementations (etcd, for example) also add **CheckQuorum**, where a leader steps down if it has
  not heard from a majority recently. Neither is in the 2014 paper.
- **Membership changes were simplified, then patched.** Joint consensus gave way to single-server
  changes, which then needed the 2015 fix described above.
- **Performance work was left out.** The paper notes Raft can batch and pipeline but evaluates only
  elections. Real systems run **thousands of Raft groups** per cluster (CockroachDB ranges, TiKV
  regions), which brings problems the paper does not discuss: heartbeat cost per group (solved by
  coalescing or quiescing idle groups), leader balancing and snapshot traffic.
- **The single leader is a throughput and latency bottleneck** across regions. Every write goes
  through one server; protocols like EPaxos explore leaderless alternatives, at the cost of the
  understandability Raft was built for.

## Lessons you can reuse

1. **Write down your design criteria and apply them at every fork.** "Pick the simpler-to-explain
   option" settled dozens of Raft decisions. In your own designs, name the tie-breaker criterion
   (operability, cost, latency) up front.
2. **Reduce states, not just lines of code.** Forbidding log holes and two-way data flow removed whole
   classes of cases. Look for invariants (append-only, single writer) that make bugs impossible rather
   than handled.
3. **Use jitter to break symmetry.** Randomized election timeouts are the same idea as jittered
   retries and staggered cron jobs. Any time many actors react to the same event, randomize.
4. **Put the safety check where the decision happens.** Raft enforces "leader has all committed data"
   at vote time. Validate invariants at the moment of the irreversible choice, not later.
5. **Distinguish "replicated" from "committed".** Before telling a client something is durable,
   know exactly which rule makes it unlosable. The Figure 8 scenario is a template for questioning
   any "it is on a majority, so it is safe" argument.
6. **Change membership through an overlapping step.** Whether in consensus groups, database
   migrations or cache rings, never cut over in one instant when actors switch at different times;
   use a dual-read or dual-write phase in which both old and new must agree.
7. **Do not build your own consensus unless you have to.** Use etcd, ZooKeeper or a vetted library.
   The paper's own history shows how long subtle bugs can hide.

## Where it shows up in interviews

- **"How does leader election work in your design?"** A strong answer names a consensus service or
  library (etcd, ZooKeeper) rather than inventing one, and can explain terms, majority votes and why
  split brain is impossible. See [Chubby & ZooKeeper](chubby-zookeeper.md) and
  [Distributed Locks & Leases](../building-blocks/distributed-locks.md).
- **"Design a distributed key-value store."** Raft per partition is the standard strongly consistent
  answer (TiKV, CockroachDB). Be ready to explain why a write needs a majority round trip and how
  reads stay linearizable. See [Key-Value Store](../case-studies/key-value-store.md).
- **"Why 3 or 5 replicas, not 4?"** Majority quorums: 4 tolerates the same single failure as 3 and
  costs more.
- **"What happens during a network partition?"** The minority side cannot elect a leader or commit;
  the old leader can keep serving stale reads unless it confirms leadership or uses leases. See
  [CAP & PACELC](../distributed/cap-pacelc.md).
- Deep-dive interviews sometimes ask the Figure 8 question directly: "why can't a new leader count
  replicas of old-term entries?"

## Check yourself

??? question "Why does Raft use randomized election timeouts instead of letting the server with the highest ID win?"
    With fixed priorities, failure handling gets subtle: a lower-ranked server must wait for a
    higher-ranked one that may be dead, and timing that wait wrongly either delays elections or
    resets progress. The authors tried a ranking design and kept finding corner cases. Random
    timeouts make simultaneous candidacies rare and resolve split votes by simply trying again with
    new random delays, which is easy to reason about. In the paper's measurements, with no
    randomness elections took over 10 seconds because of repeated split votes; adding just 5 ms of
    randomness brought the median downtime after a leader crash down to 287 ms.

??? question "A follower's log ends with an entry from term 5 at index 9. A candidate's log ends with an entry from term 6 at index 7. Does the follower grant its vote?"
    Yes, assuming it has not already voted in this term. Raft compares the last entry's term first;
    the candidate's last term (6) is higher, so its log counts as more up to date even though it is
    shorter. The follower's entries 8 and 9 from term 5 cannot have been committed by a later leader
    without that leader's log also containing them, so they are safe to discard.

??? question "In the Figure 8 scenario, an entry is on a majority of servers but still gets overwritten. Why, and what rule prevents clients from seeing that?"
    The entry is from an old term (2), while another server holds a conflicting entry with a higher
    term (3) at the same index. That server's log is "more up to date" for voting purposes, so it can
    win an election with votes from servers holding the old entry and then overwrite it. Raft never
    declares old-term entries committed by counting replicas; a leader commits an entry from its own
    term on a majority, which makes the higher-term rival unelectable and commits the earlier entries
    indirectly.

??? question "Why is switching directly from a 3-server to a 5-server configuration unsafe, and how does joint consensus fix it?"
    Servers learn the new configuration at different times. During the switch, two old servers could
    elect a leader using the old majority (2 of 3) while three new-configuration servers elect another
    leader using the new majority (3 of 5), giving two leaders in one term. Joint consensus inserts a
    configuration that requires separate majorities of both old and new for elections and commits, so
    neither side can decide alone at any point.

??? question "A Raft leader receives a read request. Why can't it just answer from its state machine?"
    It might have been deposed by a newer leader it has not heard from yet (for example, during a
    network partition), in which case its data could be stale and the read would not be
    linearizable. It must also know the current commit point, which a new leader learns by committing
    a no-op in its own term. So it either confirms leadership with a heartbeat round to a majority
    before answering, or relies on a lease, which assumes bounded clock drift.

??? question "Your team runs 10,000 Raft groups on 50 nodes. What problems does the 2014 paper not prepare you for?"
    Per-group heartbeats multiply into heavy background traffic, so you need heartbeat coalescing or
    quiescing idle groups. Leaders must be balanced across nodes or a few nodes take all writes.
    Snapshot transfers when nodes rejoin can saturate the network. Rebalancing groups requires many
    membership changes. And a rejoining partitioned node can disrupt many groups at once without
    Pre-Vote and CheckQuorum.

## Sources

- Ongaro and Ousterhout. "In Search of an Understandable Consensus Algorithm." USENIX ATC 2014
  (Best Paper).
  [USENIX](https://www.usenix.org/conference/atc14/technical-sessions/presentation/ongaro) ·
  [Extended version (PDF)](https://raft.github.io/raft.pdf)
- The Raft website: visualizations, implementations, talks.
  [raft.github.io](https://raft.github.io/)
- Ongaro. "Consensus: Bridging Theory and Practice." PhD dissertation, Stanford University, 2014
  (single-server membership changes, Pre-Vote, user study details).
  [PDF](https://web.stanford.edu/~ouster/cgi-bin/papers/OngaroPhD.pdf)
- Ongaro. "bug in single-server membership changes." raft-dev mailing list, July 2015.
  [Google Groups](https://groups.google.com/g/raft-dev/c/t4xj6dJTP6E)
- etcd, a widely used production Raft implementation.
  [etcd.io](https://etcd.io/)
