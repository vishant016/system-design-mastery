# Dynamo

!!! abstract "Why read this"
    Amazon's Dynamo paper (SOSP 2007) is the founding document of the **leaderless, eventually
    consistent key-value store**. It combines consistent hashing, sloppy quorums, hinted handoff,
    vector clocks, Merkle-tree anti-entropy and gossip membership into one system, and justifies
    each choice from a business requirement: customers must always be able to add items to their
    shopping cart. Cassandra, Riak and Voldemort all descend from it, and every "design a key-value
    store" interview answer reuses its vocabulary. Read it to learn how to trade consistency for
    availability **on purpose**, how to push conflict resolution to the application, and why
    Amazon's own managed DynamoDB later went back to leaders and Paxos.

## Context — the problem they faced

In the mid-2000s Amazon's e-commerce platform was a large service-oriented architecture of hundreds
of services running across multiple data centers. Many of those services (shopping carts, session
state, best-seller lists, customer preferences, product catalog) only needed **primary-key access
to small objects** (usually under 1 MB). Running them on a relational database bought features they
did not use (joins, complex queries, multi-row transactions) at a cost they could not afford:
replication schemes that favored consistency over availability, and scale-out that required
operator effort.

The authors (Giuseppe DeCandia, Deniz Hastorun, Madan Jampani, Gunavardhan Kakulapati, Avinash
Lakshman, Alex Pilchin, Swaminathan Sivasubramanian, Peter Vosshall and Werner Vogels) set out the
requirements explicitly:

- **Always writable.** A rejected "add to cart" is lost revenue and a bad customer experience. Writes
  must succeed during disk failures, server failures, network partitions and even data-center loss.
- **Latency at the tail.** Amazon wrote SLAs at the 99.9th percentile, not the mean. The paper's
  example: a service must respond within 300 ms for 99.9% of requests at a peak of 500 requests per
  second. Every design choice was judged on its p999 effect.
- **Incremental scalability and symmetry.** Add one node at a time; no node with special
  responsibilities; decentralized control.
- **Heterogeneity.** Give bigger machines more load.
- **Trusted environment.** Dynamo ran inside Amazon's network, so it ignored Byzantine failures and
  authentication between nodes.

Each service ran its own Dynamo instance, configured for its own trade-offs. That "a library of
techniques, tuned per application" stance is easy to miss and is central to the paper.

## Key ideas / architecture

| Problem | Technique | Advantage |
|---|---|---|
| Partitioning | Consistent hashing with virtual nodes | Incremental scaling, even load |
| High availability for writes | Vector clocks with reconciliation on read | Version size decoupled from update rate |
| Temporary failures | Sloppy quorum and hinted handoff | Availability and durability when replicas are down |
| Permanent failures | Anti-entropy with Merkle trees | Replicas sync in the background, minimal data transfer |
| Membership and failure detection | Gossip protocol | Symmetry, no central registry |

### Consistent hashing with virtual nodes

Dynamo hashes each key with MD5 into a 128-bit ring. Each physical node owns many **virtual
nodes** (tokens) scattered around the ring. A key belongs to the first virtual node clockwise from
its hash, and is replicated to the next **N − 1 distinct physical nodes** clockwise; together they
form the key's **preference list**.

```mermaid
flowchart LR
    K["Key 'cart:42'<br/>MD5 to ring position"]
    subgraph RING["Ring positions, clockwise"]
        V1["vnode A-3<br/>coordinator"]
        V2["vnode A-7<br/>skipped, same host"]
        V3["vnode B-1<br/>replica 2"]
        V4["vnode C-5<br/>replica 3"]
        V5["vnode D-2<br/>first fallback"]
    end
    K --> V1
    V1 --> V2
    V2 --> V3
    V3 --> V4
    V4 --> V5
```

Virtual nodes solve three problems of naive consistent hashing: random token placement gives
uneven ranges; when a node fails its whole load lands on its single successor; and the scheme
ignores machine capacity. With many tokens per node, a failed node's load spreads across many
survivors, a new node takes small slices from many peers, and a bigger machine simply gets more
tokens.

The paper is candid that its first scheme (random tokens, with data partitioned by token) caused
operational pain: bootstrapping a node required scanning other nodes' stores, and Merkle trees had
to be recomputed whenever ranges changed. Amazon moved to **fixed, equal-sized partitions** (the
ring divided into Q equal ranges, with each of S nodes owning Q/S of them). Partition boundaries
never move; nodes just gain or lose whole partitions, which made bootstrapping, recovery and
archiving simple. That evolution, from "elegant" to "operable", is worth remembering. Try both in
the [consistent hashing lab](../labs/consistent-hashing.md).

### Quorums: N, R and W

Each instance picks three numbers:

- **N** — replicas per key.
- **W** — replicas that must acknowledge a write before it succeeds.
- **R** — replicas that must respond to a read.

If \( R + W > N \), every read quorum overlaps every write quorum in a classic strict quorum. The
common configuration was **(N, R, W) = (3, 2, 2)**. Instances tuned these knobs: W = 1 gives
maximum write availability and low latency at the risk of losing data if that one node dies before
replicating; R = 1 with W = N gives a fast read-mostly store. Experiment with the trade-offs in the
[quorum lab](../labs/quorum.md).

Any node can receive a request. The **coordinator** for a key is normally the first healthy node in
its preference list; it sends the request to the top N healthy nodes and waits for R or W replies.
Because the latency of a quorum operation is set by the slowest of the R or W replies it waits for,
these knobs also tune tail latency, which is why Amazon cared about them so much.

### Sloppy quorum and hinted handoff

A strict quorum would refuse writes when too many of a key's "home" replicas are unreachable.
Dynamo instead uses a **sloppy quorum**: it writes to the first N **healthy** nodes in the
preference list, walking past failed nodes.

```mermaid
sequenceDiagram
    participant C as Coordinator (A)
    participant B as Node B (home)
    participant N3 as Node C (home, down)
    participant D as Node D (fallback)
    C->>B: put cart 42, version vA
    C->>N3: put cart 42 (times out)
    C->>D: put cart 42 with hint for C
    B-->>C: ack
    D-->>C: ack, stored in hinted store
    Note over C,D: W=2 met (A and B, or B and D) so the write succeeds
    Note over N3,D: Later, C recovers
    D->>N3: deliver hinted replica
    N3-->>D: ack
    D->>D: delete hinted copy
```

The fallback node stores the write in a separate local store with a **hint** naming the intended
owner and hands it back when the owner recovers. Preference lists also span data centers, so a key
survives the loss of an entire site.

The cost is subtle and important: with a sloppy quorum, \( R + W > N \) **no longer guarantees**
that a read sees the latest write, because the W nodes that acknowledged and the R nodes that
answered may be disjoint sets during failures. Dynamo deliberately buys availability with this.

### Vector clocks and reconciliation

Because any node can accept a write during a network partition, two clients can update the same
key concurrently on different replicas. Dynamo does not pick a winner by wall-clock time. Each
version carries a **vector clock**, a list of (node, counter) pairs. If one version's clock is
greater than or equal to another's in every entry, it supersedes it. Otherwise the versions are
**concurrent siblings**, and Dynamo returns all of them to the client.

```mermaid
flowchart TB
    V1["v1: add book<br/>clock [Sx:1]"]
    V2["v2: add pen<br/>clock [Sx:2]"]
    V3["v3: add lamp (via Sy)<br/>clock [Sx:2, Sy:1]"]
    V4["v4: remove pen (via Sz)<br/>clock [Sx:2, Sz:1]"]
    V5["v5: client merges, writes via Sx<br/>clock [Sx:3, Sy:1, Sz:1]"]
    V1 --> V2
    V2 --> V3
    V2 --> V4
    V3 --> V5
    V4 --> V5
```

The API makes this explicit: `get(key)` returns one object, or a list of conflicting objects, plus
an opaque **context** (the clock). `put(key, context, object)` passes the context back so the system
knows which versions the write supersedes. The **application** reconciles. The shopping cart merges
siblings by taking the union of items, which guarantees an "add to cart" is never lost, at the
price that a **deleted item can reappear** when a delete and an add happen on different sides of a
partition. Amazon judged that an acceptable trade for its business.

Services that did not want to write merge logic could choose **last-write-wins** based on
timestamps, which is simpler and silently loses concurrent updates.

Vector clocks can grow when many coordinators touch one key. Dynamo stores a timestamp with each
entry and **truncates** the oldest pair when the clock exceeds a threshold (about ten entries), which
could in theory cause a false conflict. The paper reports this was not observed to be a problem in
production, because writes for a key are usually coordinated by the top few nodes in its preference
list. Over one 24-hour measurement on the shopping cart service, about 99.94% of requests saw
exactly one version; divergence was rare, and mostly caused by concurrent writers (often automated
clients) rather than failures.

### Anti-entropy with Merkle trees

Hinted handoff covers short outages. For longer divergence (a fallback node dies before handing
off, a disk is replaced), replicas run background **anti-entropy**: each node keeps a **Merkle
tree** per key range, where leaves hash individual keys and parents hash their children. Two
replicas compare root hashes; if equal, the range is in sync. If not, they descend only into
mismatching children, so the data exchanged is proportional to the differences, not to the data
size. Reads also perform **read repair**, writing the newest version back to stale replicas that
answered the read.

### Gossip membership and failure detection

Every node gossips its view of membership and token ownership with a random peer about once a
second, so changes converge without a central registry. Two details are instructive:

- **Membership changes are explicit.** An administrator adds or removes a node with a command; a
  node being unreachable does **not** change ring ownership. Amazon found that outages are usually
  transient, and rebalancing on every blip would cause expensive data movement.
- **Seed nodes** are known to everyone, preventing the cluster from splitting into two logical
  rings that each believe the other is gone.

Failure detection is purely local: if A cannot reach B, A routes around B and retries periodically.
There is no global agreement on who is down, and none is needed.

### Optimizations from production

- **Client-driven coordination.** Clients can download the membership view and send requests
  straight to a coordinator, skipping a load-balancer hop and improving the tail.
- **Buffered writes.** Some instances could write into an in-memory buffer flushed by a background
  thread, which cut p999 latency substantially during peaks at the cost of a durability window;
  to limit the risk, one of the N replicas still performs a durable write.
- **Read-your-writes help.** The node that answered a client's read fastest is chosen to coordinate
  its subsequent write, raising the chance of reading your own writes.
- **Admission control for background work.** Anti-entropy and handoff yield when foreground
  latency rises.
- **Pluggable storage engines** (Berkeley DB, MySQL, in-memory) chosen per object size and access
  pattern.

## What was clever

- **Requirements drive every mechanism.** "Always writable" leads directly to leaderless writes,
  sloppy quorums and client-side reconciliation. Very few papers draw that line so clearly.
- **Treating the 99.9th percentile as the design target**, years before tail latency was widely
  discussed. Every optimization above was justified by p999.
- **Separating temporary from permanent failure.** Hinted handoff for minutes-long outages; Merkle
  anti-entropy for the long tail; explicit admin action for permanent membership change. Each
  mechanism is cheap because it handles only one class of failure.
- **Making conflict a first-class API concept** instead of hiding it behind last-write-wins.
- **One codebase, many configurations.** N, R, W, the storage engine and the reconciliation policy
  were all per-instance settings.

## What they got wrong or what changed later

**Running your own Dynamo was a burden.** In his
[2012 DynamoDB launch post](https://www.allthingsdistributed.com/2012/01/amazon-dynamodb.html),
Werner Vogels wrote that Dynamo met its reliability and scale goals but was still software each team
had to operate itself, so many Amazon engineers chose managed services such as S3 and SimpleDB even
where Dynamo fit better. Writing correct merge logic for siblings is a second, quieter cost. That
feedback shaped **Amazon DynamoDB** (launched 2012): a managed service with simpler semantics and
fewer knobs.

**DynamoDB is not Dynamo.** Its 2022 USENIX ATC paper describes a different architecture:

| Aspect | Dynamo (2007) | DynamoDB (2022 paper) |
|---|---|---|
| Replication | Leaderless, sloppy quorum | **Multi-Paxos** replication group per partition, one leader |
| Conflicts | Vector clocks, siblings returned to client | No siblings; leader orders writes |
| Read consistency | Eventual (R/W tunable) | Eventually consistent or **strongly consistent** reads, per request |
| Partitioning | Consistent hashing ring, vnodes | Partition key is hashed; each partition owns a range of the hashed key space, split by size and by throughput |
| Operating model | Each team ran its own instance | Multi-tenant managed service |
| Overload protection | Per-node admission control | Provisioned or on-demand capacity, global admission control, adaptive capacity |
| Durability | Replicas plus anti-entropy | Write-ahead logs replicated across 3 availability zones, archived to S3, plus "log replicas" for fast healing |

The DynamoDB paper's main themes are **predictable performance in a multi-tenant system**
(partition-level throughput limits, bursting, splitting hot partitions, global admission control)
and **operational safety** (formal verification of the replication protocol, careful deployments,
a metadata cache so request routers do not overwhelm the metadata service). Multi-region
**global tables** use last-writer-wins between regions in their default mode, so some of Dynamo's
eventual-consistency character survives at the cross-region layer. Since June 2025 a table can instead
be created with **multi-Region strong consistency**: exactly three Regions (three replicas, or two
replicas and a witness), a write is acknowledged only once it is durable in more than one Region, and
transactions and TTL are not supported. You choose per table between cross-region write latency and the
chance of losing recent or conflicting writes.

**The dependency that broke was not the database.** On 19–20 October 2025 DynamoDB in `us-east-1`
became unreachable because a race in its DNS automation left the regional endpoint with an empty
record. Replication, quorums and storage were all healthy. See
[Amazon Builders' Library](../real-world/amazon.md) for the full chain.

**The ring with random tokens was replaced** inside Dynamo itself by fixed equal-size partitions,
as described above. Cassandra went through the same lesson later, from single random tokens to
virtual nodes to smarter token allocation.

**Sloppy quorums confuse users.** Many engineers assume \( R + W > N \) means strong consistency.
With sloppy quorums, hinted handoff and LWW in descendants such as Cassandra, it does not; you still
need idempotent and commutative application logic (see [CRDTs](../distributed/crdts.md)) or a
consensus-based store.

## Lessons you can reuse

1. **Derive consistency from the business cost of each failure.** Ask "what does a rejected write
   cost versus a stale or duplicated read?" For a cart, rejection is worse; for a bank balance, the
   reverse. Write that down before choosing a store.
2. **Design for the 99.9th percentile.** Measure and set SLOs on p99 or p999. Quorum sizes, hedged
   reads and background-work throttling are all tail-latency tools.
3. **Use virtual nodes or many fixed partitions, not one token per node.** Fixed, equal-size
   partitions that move as whole units make rebalancing, repair and backup far simpler than
   arbitrary ranges.
4. **Handle temporary and permanent failures with different mechanisms.** Short outages should not
   trigger data movement; only explicit or long-confirmed failures should.
5. **If you allow concurrent writes, carry causality.** Use vector clocks or version vectors to
   detect conflicts, or choose CRDT data types so merges are automatic. Last-write-wins is a
   decision to lose data; make it consciously.
6. **Give conflict resolution a home.** Either the database resolves (LWW, CRDTs) or the
   application does (siblings). Decide per data type, and test merges with fault injection.
7. **Prefer managed, simple semantics for most teams.** Dynamo's own successor shows that
   configurability is a cost for every consumer. Offer a small number of well-tested modes.

## Where it shows up in interviews

- **"Design a key-value store"** is essentially "re-derive Dynamo". Strong answers cover consistent
  hashing with vnodes, replication factor N, tunable R/W, sloppy quorum with hinted handoff, read
  repair, Merkle-tree anti-entropy, gossip membership, and conflict handling. Then they say when
  they would instead choose a leader-based design. See
  [Key-Value Store](../case-studies/key-value-store.md) and
  [Distributed Cache](../case-studies/distributed-cache.md).
- **CAP and PACELC questions**: Dynamo is the classic PA/EL system. See
  [CAP & PACELC](../distributed/cap-pacelc.md) and
  [Consistency Models](../distributed/consistency-models.md).
- **"How do you detect and resolve conflicting writes?"** Vector clocks, siblings, LWW and CRDTs.
  See [Time, Clocks & Ordering](../distributed/time-clocks.md) and
  [CRDTs & Conflict Resolution](../distributed/crdts.md).
- **Building-block depth**: [Partitioning & Consistent Hashing](../building-blocks/partitioning.md),
  [Replication](../building-blocks/replication.md),
  [Failure Modes & Detection](../distributed/failure-modes.md).

## Check yourself

??? question "With N=3, R=2, W=2, can a read in Dynamo miss the latest successful write? How?"
    Yes. Under a sloppy quorum the write may have been acknowledged by one home replica and one
    fallback node holding a hint, while the read reaches the other two home replicas, one of which
    is stale and one of which missed the write. The read and write quorums did not intersect in the
    set of nodes that actually hold the data. Hinted handoff and anti-entropy eventually fix it, but
    the read was stale.

??? question "Why can a deleted shopping-cart item come back?"
    If a delete and an add happen concurrently on different replicas, the two versions have
    concurrent vector clocks. The cart's reconciliation merges siblings by taking the union of items,
    so the deleted item, still present in the other sibling, reappears. Amazon accepted this because
    losing an add costs more than resurrecting a delete. A CRDT such as an observed-remove set avoids
    the problem by tracking adds and removes separately.

??? question "Why didn't Dynamo rebalance the ring automatically when a node stopped responding?"
    Most node outages are short. Moving ownership on every blip causes expensive data transfer, Merkle
    tree recomputation and more load on an already stressed cluster. Dynamo routes around unreachable
    nodes with sloppy quorums and hinted handoff, and only changes membership when an administrator
    explicitly adds or removes a node.

??? question "What problem do Merkle trees solve that hinted handoff does not?"
    Hinted handoff only works if the fallback node survives until the owner recovers. If it dies, or
    a disk is replaced, or a replica missed writes for any other reason, replicas diverge with no hint
    to repair them. Merkle trees let two replicas find the exact differing key ranges by comparing a
    logarithmic number of hashes instead of scanning everything.

??? question "Name three ways DynamoDB's architecture differs from the Dynamo paper, and why."
    DynamoDB uses a leader per partition replicated with Multi-Paxos rather than leaderless sloppy
    quorums; it offers strongly consistent reads and never returns conflicting siblings; and it is a
    multi-tenant managed service with key-range partitions split by size and throughput and admission
    control for predictable performance. The reasons are usability (teams did not want to write merge
    logic or operate clusters) and predictability under multi-tenancy.

??? question "Why does vector clock truncation rarely cause trouble in practice?"
    Writes for a key are almost always coordinated by one of the top N nodes in its preference list,
    so a clock usually has only a few entries. Truncation only kicks in under unusual failure patterns
    that push coordination to many different nodes, and even then it can at worst create a spurious
    conflict for the application to reconcile, not silent data loss.

## Sources

- DeCandia et al. "Dynamo: Amazon's Highly Available Key-value Store." SOSP 2007.
  [All Things Distributed](https://www.allthingsdistributed.com/2007/10/amazons_dynamo.html) ·
  [PDF](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)
- Elhemali et al. "Amazon DynamoDB: A Scalable, Predictably Performant, and Fully Managed NoSQL
  Database Service." USENIX ATC 2022.
  [USENIX](https://www.usenix.org/conference/atc22/presentation/elhemali)
- Vogels. "Amazon DynamoDB — a Fast and Scalable NoSQL Database Service Designed for Internet
  Scale Applications." All Things Distributed, January 2012.
  [allthingsdistributed.com](https://www.allthingsdistributed.com/2012/01/amazon-dynamodb.html)
- AWS. "DynamoDB global tables with multi-Region strong consistency is now generally available." June 2025.
  [aws.amazon.com](https://aws.amazon.com/about-aws/whats-new/2025/06/amazon-dynamo-db-global-tables-multi-region-strong-consistency-generally-available)
- Apache Cassandra documentation, "Dynamo" architecture page (how Cassandra adapts these ideas).
  [cassandra.apache.org](https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html)
- Lakshman, Malik. "Cassandra — A Decentralized Structured Storage System." LADIS 2009.
  [PDF](https://www.cs.cornell.edu/projects/ladis2009/papers/lakshman-ladis2009.pdf)
