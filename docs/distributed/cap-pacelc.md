# CAP & PACELC

!!! abstract "In one minute"
    CAP is a narrow impossibility result: in a system where the network can lose messages, a
    read/write register cannot be both *linearizable* and *available at every non-failing node*. When a
    network partition happens, each operation must either wait (or fail) to stay consistent, or answer
    with possibly stale data to stay available. That is all CAP says. PACELC adds the part that matters
    on the other 99.9% of days: even without a partition, stronger consistency costs latency because
    replicas must coordinate. Use CAP to reason about partition behavior per operation, use PACELC to
    reason about everyday latency, and never describe a whole database with two letters without caveats.

## Why it matters

"Is it CP or AP?" is one of the most common interview prompts and one of the most commonly botched.
Weak answers recite "pick two of three". Strong answers state what the system does *for a specific
operation* when a node cannot reach a quorum, what a client sees, and how the system reconciles
afterwards. In production the same reasoning decides whether a regional network blip turns into a
checkout outage (consistency chosen) or into oversold inventory that has to be apologized for
(availability chosen). Both are legitimate; choosing by accident is not.

## Core ideas

### CAP stated precisely

Eric Brewer presented the conjecture in 2000. Seth Gilbert and Nancy Lynch proved it in 2002, and their
definitions are the only ones under which the "theorem" is actually a theorem:

- **Consistency (C)** means *atomic* or **linearizable** consistency: every operation appears to take
  effect instantaneously at some point between its invocation and its response, so every read returns
  the value of the most recent completed write (see [Consistency Models](consistency-models.md)).
- **Availability (A)** means *every request received by a non-failing node must result in a response*.
  No time bound is given, but the response must eventually come, and it must not be an error.
- **Partition tolerance (P)** means the network is allowed to lose arbitrarily many messages sent from
  one node to another. A network partition is the extreme case where no message crosses a cut.

The theorem: in an asynchronous network, it is impossible to implement a read/write data object that
guarantees both availability and atomic consistency in all executions, including those in which
messages are lost.

The proof fits in one diagram. Split the nodes into two groups that cannot talk. A client writes to
one side; availability forces that side to acknowledge. Another client reads from the other side;
availability forces it to answer; it has not heard about the write, so it returns the old value, which
violates linearizability.

```mermaid
sequenceDiagram
    participant C1 as Client 1
    participant G1 as Node G1
    participant G2 as Node G2
    participant C2 as Client 2
    Note over G1,G2: Network partition - all messages between G1 and G2 are lost
    C1->>G1: write x = 1
    G1-->>C1: ok (required by availability)
    G1--xG2: replicate x = 1 (lost)
    C2->>G2: read x
    G2-->>C2: x = 0 (required by availability)
    Note over C1,C2: The write completed before the read began, yet the read missed it. Not linearizable.
```

To stay linearizable, G2 would have to refuse or block the read, giving up availability. That is the
whole choice.

### What C and A mean in CAP versus ACID

The letters collide with ACID and confuse many engineers. They are unrelated properties.

| Letter | In CAP | In ACID |
|---|---|---|
| C | Linearizability of a single register across replicas: reads see the latest completed write | Application invariants hold after each transaction (foreign keys, balance ≥ 0); largely the application's job |
| A | Every request to a non-failing node gets a non-error response | **Atomicity**: all of a transaction's writes happen or none do. Nothing to do with uptime |
| Scope | One object, replicated | Multi-object transactions, possibly on one node |
| Isolation | Not addressed | The "I" (serializable, snapshot, read committed) is what concurrency anomalies are about |

A single-node PostgreSQL is fully ACID and says nothing about CAP because it has no replicas. A
replicated key-value store can be "CP" while offering no multi-key transactions at all.

### Common misreadings

**"Pick two of three."** You do not get to drop P. Partitions are not a design choice; they are
something the network does to you. A "CA" system is simply one that has not decided what to do when a
partition happens, which means it will do something undefined. The real statement is: *when a
partition occurs*, choose C or A for each operation. When there is no partition you can have both.

**"CP systems are unavailable."** CAP-availability is extremely strict: *every* non-failing node must
answer. A Raft cluster of five nodes split 3/2 keeps serving on the majority side; clients that can
reach the majority see no outage at all. It is "not available" in the CAP sense only because the two
nodes in the minority refuse to serve. In SLO terms that system may be highly available.

**"AP systems give up consistency."** They give up *linearizability*. They can still offer
read-your-writes, monotonic reads, causal consistency and convergence, which is enough for many
products. Causal consistency is close to the strongest model that can remain available during a
partition (for clients that stay attached to one side).

**"A database is CP or AP."** Real systems make different choices per operation and per configuration.
Cassandra with `ONE` is one system; Cassandra with lightweight transactions is another. MongoDB with
`readConcern: "linearizable"` and with reads from secondaries behave differently in a partition.
Martin Kleppmann's essay *Please stop calling databases CP or AP* makes this argument in detail.

**"CAP is about latency."** It is not. Gilbert and Lynch's availability has no deadline. A system that
answers after ten minutes is "available". The latency trade-off is what PACELC adds.

### Brewer's later view: partitions are rare, so manage them

In *CAP Twelve Years Later* (2012), Brewer argued that the "two of three" framing was misleading.
Because partitions are rare, a system should run with full C and A most of the time and, when a
partition is detected, enter an explicit **partition mode**:

1. **Detect** the partition (in practice, a timeout on a peer or quorum).
2. **Enter partition mode**: limit some operations (for example, disallow deleting an account) and
   allow others with recorded intent (for example, accept orders but log them for later
   reconciliation).
3. **Recover**: when connectivity returns, merge state and run *compensations* for invariants that
   were violated (refund a double-sold seat, email an apology).

This is the frame principals use. The question is not "CP or AP" but "which operations are allowed
during a partition, what invariants can they break, and how do we repair them afterwards".

### PACELC: the trade-off you pay every day

Daniel Abadi proposed PACELC (2010 blog post, 2012 IEEE Computer paper): **if** there is a
**P**artition, choose **A** or **C**; **E**lse, choose **L**atency or **C**onsistency.

The "else" branch is the important one. A linearizable write must be acknowledged by a quorum before
returning, and a linearizable read must either contact a quorum or be served by a leader that is
certain it is still the leader. That coordination costs round trips on *every* request, partition or
not.

Worked example: a three-region deployment (us-east, us-west, eu-west) with a Raft leader in us-east.

- Round-trip us-east to us-west is roughly 60–70 ms; us-east to eu-west roughly 75–90 ms.
- A majority is 2 of 3, so a write commits when the leader plus the *closer* follower have it:
  roughly 65 ms plus fsync.
- A client in eu-west pays its own round trip to the leader as well: about 80 ms + 65 ms ≈ 145 ms per
  write.
- An asynchronously replicated "EL" design acknowledges after the local region's write: roughly
  1–5 ms. That is a ~30–100× difference, and it is paid on every write, not just during partitions.

$$
\text{write latency}_{\text{quorum}} \approx \text{RTT}_{\text{client}\to\text{leader}} + \text{RTT}_{\text{leader}\to k\text{-th nearest follower}} + t_{\text{fsync}}
$$

where \( k = \lfloor n/2 \rfloor \) is the number of followers needed for a majority of \( n \) replicas.

### Harvest and yield

Fox and Brewer (1999) offered a more useful lens for many read-heavy services:

- **Yield** is the fraction of requests that complete successfully (close to availability as users
  experience it).
- **Harvest** is the fraction of the data reflected in a response.

A search engine with 100 index partitions, one of which is unreachable, can either fail the query
(yield drops) or answer from 99 partitions (harvest = 99%, yield unaffected). For search, feeds,
recommendations and analytics dashboards, degrading harvest is usually the right call. For a bank
balance it is not. This is one of the cleanest ways to show an interviewer you understand graceful
degradation.

## How it works under the hood

What a system *does* when it cannot reach its peers is determined by how it replicates.

**Majority-quorum consensus (Raft/Paxos):** writes go to a leader, which needs a majority to commit.
The minority side cannot elect a leader and cannot commit, so its nodes reject writes (and, for
linearizable reads, reject reads). Clients on the minority side see errors or timeouts. When the
partition heals, minority nodes catch up from the leader's log; nothing needs merging because nothing
diverged. See [Consensus](consensus.md).

**Single-leader with async replication (classic MySQL/PostgreSQL replicas):** the leader keeps
accepting writes; replicas serve stale reads. If the leader is isolated and a failover promotes a
replica, the old leader's unreplicated writes are lost or must be reconciled manually. This is neither
cleanly CP nor AP; it is "C if you read from the leader and never fail over, data loss if you do".
See [Replication](../building-blocks/replication.md).

**Leaderless quorums (Dynamo-style):** with \( N \) replicas, a write waits for \( W \) acks and a
read for \( R \) responses. \( R + W > N \) makes read and write sets overlap, which is often described
as "strong consistency", but it is **not** linearizable in practice: concurrent writes are resolved by
timestamps (last-writer-wins), a failed write may still be visible on the replicas it reached, read
repair races with new writes, and *sloppy quorums* with hinted handoff let writes land on nodes outside
the preference list during a partition, so the overlap guarantee disappears exactly when you need it.
Try the [Quorum Explorer](../labs/quorum.md) to see overlap and staleness.

```mermaid
flowchart TB
    subgraph MAJ["Majority side: 3 of 5"]
        L["Leader"]
        F1["Follower"]
        F2["Follower"]
    end
    subgraph MIN["Minority side: 2 of 5"]
        F3["Follower"]
        F4["Follower"]
    end
    CA["Clients near majority"] -->|"reads and writes succeed"| L
    CB["Clients near minority"] -->|"rejected or time out"| F3
    L --- F1
    L --- F2
    F3 --- F4
```

## Trade-offs

### Classifying real systems (with caveats)

Treat this table as "default behavior plus the knobs that change it". Every row is per operation and
per configuration; versions change behavior, so check current docs before relying on it.

| System | If partitioned | Else | Caveats |
|---|---|---|---|
| Google Spanner | C | C | Paxos per split plus TrueTime; minority replicas cannot serve strong reads. Google argues it is "effectively CA" because its private network makes partitions very rare, not because CAP is beaten. Stale (bounded-staleness) reads trade C for L on purpose. |
| Amazon Dynamo (2007 paper) | A | L | Sloppy quorums, hinted handoff, vector clocks with client-side merge (the shopping cart). The design that defined "AP". |
| Apache Cassandra | A (with `ONE`, `LOCAL_QUORUM`) | L | Tunable per query. `QUORUM` on both sides narrows staleness but is still not linearizable (LWW timestamps). Lightweight transactions use Paxos and are C at much higher latency. Multi-partition ACID transactions (Accord) are planned for Cassandra 6, which was still pre-release in 2026. |
| MongoDB (replica set) | C for majority writes and linearizable reads | C from primary, L from secondaries | Single primary per replica set. Default write concern is `majority` since 5.0; with `w: 1`, acknowledged writes can be rolled back on failover. The default `local` read concern, even on the primary, can return data that is later rolled back; use `majority`/`linearizable` read concern for C. Reads from secondaries are stale. Jepsen has found anomalies in past versions. |
| etcd | C | C by default | Raft. Reads are linearizable by default (ReadIndex round); `serializable` reads are served locally and may be stale (EL). |
| ZooKeeper | C for writes | L for reads | Writes go through ZAB with majority. Reads are served by whichever server the client is connected to and can be stale; call `sync` before a read to get an up-to-date view. |
| Amazon DynamoDB | A for default reads | L for default reads | Eventually consistent reads by default; strongly consistent reads (served by the leader replica) cost 2× read capacity and can fail during outages. Global tables default to asynchronous replication with last-writer-wins (MREC). Since 2025 they also offer [multi-Region strong consistency](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/global-tables-mrsc.html) (MRSC): exactly three regions (one may be a witness), RPO 0, and a cross-region round trip on every write and strong read, without TTL, local secondary indexes or transactions. An isolated MRSC replica serves only eventually consistent reads, which is the C choice. |
| Amazon Aurora DSQL | C | C | Active-active SQL in one region or [across several](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/what-is-aurora-dsql.html) (two peers plus a witness is the basic multi-region form), with strongly consistent reads. Uses optimistic concurrency with snapshot isolation, so conflicts surface as retryable errors at commit, and write skew is possible. |
| CockroachDB | C | C | Raft per range, serializable transactions, hybrid logical clocks with a maximum clock offset. Follower reads trade freshness for latency. |

### Choosing per operation

| Operation | Prefer | Why | What you do during a partition |
|---|---|---|---|
| Debit an account, reserve last seat, claim a username | C | Violating the invariant is expensive or irreversible | Reject or queue; show "try again" |
| Add to cart, like a post, post a comment | A | Merges are easy, staleness is invisible | Accept locally, merge later |
| Read a product page, feed, search results | A with reduced harvest | Slightly stale or partial is fine | Serve cached or partial results |
| Read your own profile after editing it | Session guarantee (read-your-writes) | Users notice their own stale writes | Pin the session to the replica that took the write |
| Configuration, leader election, locks | C | Split brain is catastrophic | Minority side stops acting |

## Numbers to remember

- Partitions are not hypothetical. Bailis and Kingsbury's survey collected many production partition
  incidents across cloud providers, datacenters and LANs; treat them as an ordinary failure.
- Cross-region round trips: ~60–90 ms within North America or across the Atlantic, 150–250 ms
  between far continents. A synchronous cross-region quorum write costs at least one such RTT.
- Same-AZ quorum write in a Raft group: ~1–5 ms, dominated by fsync and one ~0.5 ms RTT.
- Majority quorum of \( n = 2f + 1 \) nodes tolerates \( f \) failures: 3 nodes tolerate 1, 5 tolerate 2.
- DynamoDB strongly consistent reads consume twice the read capacity of eventually consistent reads.

## Failure modes and gotchas

- **The "CA" design review.** Someone claims the system is CA because "we're in one datacenter".
  Ask what happens when the top-of-rack switch between the app tier and one database replica fails.
  There is always an answer; make it explicit.
- **Timeouts decide C versus A in practice.** A partition is indistinguishable from a slow node. A
  system "chooses" by how its timeouts fire. Aggressive timeouts lead to spurious failovers and lost
  availability even when nothing is partitioned.
- **R + W > N is not linearizable.** Sloppy quorums, LWW clock skew and partial writes all break it.
  Do not promise "strong consistency" from tunable quorums without qualifiers.
- **Failover silently changes the guarantee.** An async replica promoted after a leader isolation
  loses acknowledged writes. Your system was "AP with data loss" without anyone deciding it.
- **Asymmetric partitions.** A can reach B, B cannot reach A. Leader election protocols can flap
  under this; see [Failure Modes & Detection](failure-modes.md).
- **Client-side partitions.** The database is healthy but the client cannot reach a quorum. From the
  client's point of view that is identical to a database partition.

## In the real world

- **Amazon Dynamo** chose availability for the shopping cart: an add-to-cart must never fail, and
  divergent carts are merged on read. See the [Dynamo paper](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)
  and [our summary](../papers/dynamo.md).
- **Google Spanner** chose consistency and then invested in the network so the unavailable case is
  rare; Brewer's paper [Spanner, TrueTime and the CAP Theorem](https://research.google/pubs/spanner-truetime-and-the-cap-theorem/)
  explains the reasoning. See also [our Spanner page](../papers/spanner.md).
- **Cassandra** exposes the choice per query through consistency levels; its
  [Dynamo architecture docs](https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html)
  describe tunable consistency. See [our Cassandra page](../papers/cassandra.md).
- **DynamoDB** documents both read modes in
  [Read consistency](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/HowItWorks.ReadConsistency.html).
- **MongoDB** exposes the trade-off through [write concern](https://www.mongodb.com/docs/manual/reference/write-concern/)
  and [read concern](https://www.mongodb.com/docs/manual/reference/read-concern/); Jepsen's
  [MongoDB 4.2.6 analysis](https://jepsen.io/analyses/mongodb-4.2.6) shows what happens when the
  defaults are weaker than users assume.

!!! tip "Principal's lens"
    The mid-level answer picks a database by its CAP letters. The principal answer decomposes the
    product into operations, assigns each a consistency requirement and a partition behavior, and only
    then picks storage, often more than one. Three second-order points matter most. First, PACELC
    latency is a tax on every request, so a system that is CP "just in case" pays tens of milliseconds
    forever for a guarantee most of its operations do not need. Second, choosing availability is a
    commitment to build and *operate* reconciliation: compensations, apology flows, audit jobs. Teams
    routinely choose A and then never build the recovery half. Third, the blast radius of a
    consistency choice is organizational: whoever owns the reconciliation process must exist, be
    staffed and be paged.

## Interview angle

CAP shows up directly ("Is your design CP or AP?") and indirectly in every replicated store. Strong
answers:

- Restate CAP correctly in one sentence (linearizability vs availability under network partitions)
  and say P is not optional.
- Answer per operation: "Seat reservation is CP via a conditional write on the leader; the seat map
  shown to browsers is AP from a cache that can be 5 seconds stale."
- Mention PACELC and quantify the latency cost of coordination for the deployment topology.
- Describe the reconciliation path for AP operations.

Sample questions:

1. Your service runs in three regions. A region is cut off for 10 minutes. What do users in that
   region experience for writes, and why?
2. Is a single-leader PostgreSQL with async replicas CP or AP?
3. Why is `R + W > N` not enough for linearizability?
4. When would you deliberately serve partial results, and how do you tell the client?
5. Spanner claims to be "effectively CA". Is that a violation of CAP?

## Check yourself

??? question "State CAP precisely in one sentence, using Gilbert and Lynch's definitions."
    In an asynchronous network that can lose messages, no read/write register can guarantee both
    linearizability (every read returns the latest completed write) and availability (every request to
    a non-failing node eventually gets a non-error response) in all executions.

??? question "A 5-node Raft cluster is split 3/2. Is the system available?"
    In the CAP sense, no: the two minority nodes are non-failing but cannot answer linearizable
    requests. In the SLO sense, mostly yes: the 3-node majority elects or keeps a leader and serves all
    clients that can reach it. This gap is why "CP means unavailable" is misleading.

??? question "Why is 'CA' not a meaningful choice for a distributed database?"
    Because you cannot choose whether the network partitions. A system that claims CA has only failed
    to specify its partition behavior. The only real CA system is one that is not distributed, for
    example a single node, where a partition simply means the node is unreachable.

??? question "What does PACELC add that CAP lacks, and why does it matter more day to day?"
    The else-branch: when there is no partition, you still trade latency for consistency, because
    strong consistency requires coordination round trips on every operation. Partitions are rare;
    request latency is paid constantly, so PACELC usually dominates the actual design decision.

??? question "A search service loses 2 of 50 index partitions. What do harvest and yield suggest?"
    Keep yield high by answering from the 48 healthy partitions (harvest 96%) and flag the response as
    partial, rather than failing every query. Users barely notice a 4% recall loss but notice errors
    immediately.

??? question "MongoDB with w:1 loses acknowledged writes after a failover. Which CAP choice was made?"
    Effectively availability (and low latency): the primary acknowledged before a majority had the
    write. When the primary was partitioned and a secondary was elected, the unreplicated writes were
    rolled back. With `w: "majority"` the write would have waited for, or failed without, a majority,
    which is the consistent choice.

## Further reading

- [Brewer's conjecture and the feasibility of consistent, available, partition-tolerant web services (Gilbert and Lynch, 2002)](https://dl.acm.org/doi/10.1145/564585.564601)
- [CAP Twelve Years Later: How the "Rules" Have Changed (Brewer, 2012)](https://www.infoq.com/articles/cap-twelve-years-later-how-the-rules-have-changed/)
- [Consistency Tradeoffs in Modern Distributed Database System Design (Abadi, PACELC)](https://www.cs.umd.edu/~abadi/papers/abadi-pacelc.pdf)
- [Problems with CAP, and Yahoo's little known NoSQL system (Abadi's original PACELC post)](https://dbmsmusings.blogspot.com/2010/04/problems-with-cap-and-yahoos-little.html)
- [Please stop calling databases CP or AP (Kleppmann)](https://martin.kleppmann.com/2015/05/11/please-stop-calling-databases-cp-or-ap.html)
- [A Critique of the CAP Theorem (Kleppmann)](https://arxiv.org/abs/1509.05393)
- [Spanner, TrueTime and the CAP Theorem (Brewer)](https://research.google/pubs/spanner-truetime-and-the-cap-theorem/)
- [The Network is Reliable (Bailis and Kingsbury, ACM Queue)](https://queue.acm.org/detail.cfm?id=2655736)
