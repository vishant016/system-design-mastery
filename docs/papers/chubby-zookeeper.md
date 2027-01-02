# Chubby and ZooKeeper: Coordination Services

!!! abstract "Why read this"
    Almost every large distributed system has a small, critical core of facts that all nodes must
    agree on: who the leader is, which servers are alive, which shard lives where, what the current
    configuration is. Google's **Chubby** (2006) and Yahoo!'s **ZooKeeper** (2010) are the two
    papers that defined how to provide that agreement *as a service*, so every team does not have to
    implement Paxos. They made opposite API bets: Chubby offered familiar **locks**, ZooKeeper
    offered **wait-free primitives** from which clients build their own recipes. Today's default,
    **etcd**, sits between them. Read these papers to understand leader election, leases, fencing
    tokens and watches well enough to use them correctly, which most engineers do not.

**Papers:** Mike Burrows (Google). *The Chubby lock service for loosely-coupled distributed systems.*
OSDI 2006. Patrick Hunt, Mahadev Konar, Flavio P. Junqueira, Benjamin Reed (Yahoo!). *ZooKeeper:
Wait-free coordination for Internet-scale systems.* USENIX ATC 2010.

## Context — the problem they faced

By the mid-2000s Google was running systems like [GFS and MapReduce](gfs-mapreduce.md) and
[Bigtable](bigtable.md), each of which needed a single primary (a GFS master, a Bigtable master) and a
way for clients to find it. Before Chubby, teams either elected primaries with ad hoc methods (fine
when duplicate work was harmless) or required an operator to intervene (when correctness mattered).
Consensus algorithms such as Paxos were known to be correct, but implementing them inside every
service was error-prone, and most services did not start life structured as replicated state
machines.

Burrows' paper explains why Google built a centralized **lock service** rather than a Paxos library:

1. Services start as prototypes and add high availability later. Taking a lock to become primary and
   passing a lock generation number on writes is a small retrofit; rewriting a server to participate
   in consensus is not.
2. An elected primary must be **advertised**. Storing small files in the lock service gives election
   and discovery with one dependency and one consistency model.
3. Locks are familiar (even if, as the paper dryly notes, programmers usually misuse them in
   distributed settings).
4. A consensus library needs a majority of the *client's* replicas up; with a lock service even a
   single client process can decide safely, because the service supplies the quorum.

Yahoo! faced the same problems a few years later and built ZooKeeper as an open-source equivalent,
but made a different call: instead of blocking primitives like locks, expose non-blocking operations
on a replicated tree and let clients compose them.

## Key ideas / architecture

### Chubby: a lock service shaped like a file system

A **Chubby cell** is typically five replicas placed in different failure domains, of which three must
be running for the cell to be up. The replicas use Paxos to elect a **master**, which receives a
**master lease** of a few seconds during which the other replicas promise not to elect anyone else.
All reads and writes go to the master; writes are replicated to a majority via consensus. Clients
find the master by asking any replica listed in DNS.

The interface is a simple file system: names like `/ls/foo/wombat/pouch`, where `foo` is the cell.
Each node (file or directory) can hold a small amount of data and can act as a **reader-writer
advisory lock**. Nodes can be permanent or ephemeral (deleted when no client has them open).

```mermaid
flowchart LR
    subgraph APP["Client application"]
        LIB["Chubby client library<br/>consistent cache"]
    end
    subgraph CELL["Chubby cell (5 replicas)"]
        M["Master<br/>holds master lease"]
        R1["Replica"]
        R2["Replica"]
        R3["Replica"]
        R4["Replica"]
    end
    LIB -->|"RPCs and KeepAlives"| M
    M -->|"Paxos"| R1
    M -->|"Paxos"| R2
    M -->|"Paxos"| R3
    M -->|"Paxos"| R4
    FS["File server<br/>checks sequencer"]
    LIB -->|"write + sequencer"| FS
```

**Coarse-grained by design.** Chubby expects locks held for hours or days (for example, "I am the
Bigtable master"), not for milliseconds around a single transaction. Coarse locks put little load on
the service, and a brief Chubby outage barely delays clients that rarely acquire locks. The paper
suggests that teams needing fine-grained locks should use Chubby to assign lock *groups* to their own
application-specific lock servers.

**Sessions and KeepAlives.** A client's **session** is kept alive by KeepAlive RPCs and carries a
lease that the master may extend but never shorten (12 seconds by default; an overloaded master may
stretch it toward 60). The master holds each KeepAlive until the lease is nearly due, then replies
with the renewal plus any pending **events and cache invalidations**, so a client cannot stay alive
without receiving invalidations. If the client's conservative local lease timer runs out, the session
is in **jeopardy**: the cache is disabled, the application is told, and the library waits a **grace
period** (45 seconds by default) for a master before declaring the session expired. A new master
rejects requests carrying an old **master epoch number**, so packets aimed at its predecessor are
never honored.

**Consistent client caching.** Clients cache file data and metadata, including the *absence* of a
file. A write is blocked until every client that might cache the file has acknowledged an
invalidation or let its lease expire. Chubby invalidates rather than pushes updates, because pushing
to clients that never read the file again is unbounded waste.

**Sequencers (fencing).** A lock in a distributed system cannot by itself stop a paused or partitioned
ex-holder from sending a late write. Chubby's answer is the **sequencer**: an opaque string containing
the lock name, its mode, and a **generation number** that increases each time the lock is acquired.
The lock holder attaches it to requests, and the downstream server (a file server, say) rejects any
request whose sequencer is stale. For servers that cannot be changed, Chubby offers the weaker
**lock-delay**: if a holder fails without releasing a lock, no one else may take it for a configurable
period of up to one minute, giving in-flight requests time to drain.

### ZooKeeper: a wait-free coordination kernel

ZooKeeper stores a tree of **znodes**, each holding a small blob of data plus a version number. The
API is deliberately tiny: `create`, `delete`, `exists`, `getData`, `setData`, `getChildren`, and
`sync`, with conditional updates by version. None of these operations block on other clients, which
is what the paper means by **wait-free**. A slow or crashed client can never hold up a fast one,
which is a real problem with Chubby-style locks and blocking cache invalidations.

Three features turn these primitives into coordination tools:

- **Ephemeral znodes** disappear when the session that created them ends, so liveness is encoded in
  the data.
- **Sequential znodes** get a monotonically increasing counter appended to their name by the server,
  which gives a total order of arrivals.
- **Watches** are one-time notifications that a znode or its children changed. The client re-reads
  and re-registers. If three changes happen between notification and re-read, the client gets one
  notification and reads the latest state, which is all it needs. (Since 3.6, ZooKeeper also offers
  persistent and recursive watches that stay registered after they fire.)

**Ordering guarantees** are the heart of the paper:

1. **Linearizable writes.** All updates are totally ordered through the leader. The paper calls its
   variant A-linearizability because a client may have many operations outstanding.
2. **FIFO client order.** Each client's operations execute in the order it sent them.

Reads are *not* linearizable. Any server answers reads from its local in-memory replica, which is why
ZooKeeper scales reads by adding servers. A read can therefore be stale. When a client needs the
latest value it issues **`sync`** followed by the read: the server it is connected to waits until it
has applied every write the leader had ordered before the sync. Watch notifications are ordered too:
a client watching a znode sees the notification before it can see any state from after the change.

```mermaid
sequenceDiagram
    participant C as Client
    participant F as Follower
    participant L as Leader
    participant F2 as Other follower
    C->>F: setData /config v7
    F->>L: forward write
    L->>F: Zab proposal (zxid 0x501)
    L->>F2: Zab proposal (zxid 0x501)
    F-->>L: ack
    F2-->>L: ack
    Note over L: majority acked, commit
    L->>F: commit 0x501
    L->>F2: commit 0x501
    F-->>C: ok (zxid 0x501)
    C->>F: getData /config (served locally)
```

**Zab and recovery.** The leader turns each request into an **idempotent state change** ("set version
to 7," not "increment") and broadcasts it with **Zab**, a leader-based atomic broadcast protocol.
Servers keep the tree in memory, log to disk, and take **fuzzy snapshots** without pausing; because
transactions are idempotent, replaying the log over a snapshot that mixes old and new values still
converges. A server will not accept a reconnecting client until it has caught up to the last **zxid**
that client saw, so clients never see time go backwards when switching servers.

**Recipes.** The paper shows that higher-level primitives live entirely in client code:

| Recipe | How it works |
| --- | --- |
| Configuration | Store config in a znode; processes read it with a watch and re-read on change |
| Ready-znode reconfiguration | New leader deletes `ready`, rewrites many config znodes asynchronously, then creates `ready`; ordering guarantees mean anyone who sees `ready` sees all the changes |
| Group membership | Each member creates an ephemeral child under `/group`; list children with a watch |
| Leader election | Each candidate creates an ephemeral sequential znode; the lowest sequence number leads |
| Lock without herd effect | Create `lock-` ephemeral sequential; if not lowest, watch only the next-lower znode |
| Read-write locks, double barriers | Variations of the sequential-znode pattern |

The **herd effect** deserves attention because it shows up everywhere. A naive lock has every waiter
watch the same znode. When it is deleted, all N waiters wake up, all try to grab it, and N minus one
fail, producing a burst of O(N) traffic for every handoff. The sequential recipe forms a queue where
each waiter watches only its predecessor, so a release wakes exactly one client. Ephemeral nodes mean
a crashed waiter or holder cleans itself up.

The ready-znode recipe also shows why FIFO order matters: at about 2 ms per write, a new leader
updating 5,000 znodes one at a time needs 10 seconds, while pipelining them asynchronously finishes in
under a second, as the paper notes.

### etcd: the modern equivalent

etcd, which originated at CoreOS and is the standard store behind Kubernetes, replicates a flat key-value store
with **Raft** (see [consensus](../distributed/consensus.md) and the [Raft lab](../labs/raft.md)) and
gives every change a cluster-wide **MVCC revision**. Three differences matter:

- **Leases replace sessions.** Keys attached to a TTL lease are deleted when it expires: ZooKeeper's
  ephemeral node, decoupled from the TCP connection.
- **Watches are streams from a revision**, not one-time triggers, so a client can resume from the last
  revision it processed without missing events in retained history.
- **Transactions** (`if compare then ops else ops`) give multi-key compare-and-swap, and a key's
  revision doubles as a fencing token.

etcd reads are linearizable by default (the leader confirms leadership with a quorum before
answering), with opt-in serializable reads from a local replica: the reverse of ZooKeeper's default.

| Property | Chubby | ZooKeeper | etcd |
| --- | --- | --- | --- |
| Consensus | Paxos | Zab | Raft |
| Data model | Files and directories, locks on nodes | Tree of znodes | Flat keys with MVCC revisions |
| Liveness primitive | Session plus KeepAlive lease | Session plus ephemeral znodes | Lease with TTL attached to keys |
| Change notification | Events, consistent cache invalidation | One-time watches (persistent ones since 3.6) | Resumable watch streams from a revision |
| Default read consistency | Served by master (consistent) | Local replica, possibly stale; `sync` for fresh | Linearizable; serializable optional |
| Fencing | Sequencer with lock generation | Transaction ID (zxid) or sequence number | Key revision |
| Open source | No | Yes (Apache) | Yes (CNCF) |

## What was clever

1. **Coordination as a shared service.** Instead of every team implementing Paxos, a handful of experts
   run one hardened cell per data center. The paper's point that a lock service provides a "generic
   electorate" is subtle: a client system with one live process can still make a safe decision.
2. **Consistent caching instead of TTLs.** Invalidation-based caching let one Chubby master serve
   about 90,000 clients and made Chubby Google's primary internal **name service**. The paper's
   arithmetic: with a 60-second DNS TTL, one 3,000-process job whose processes all talk to each other
   would generate 150,000 lookups per second.
3. **Fencing at the resource, not at the lock.** Sequencers acknowledge that no lock can be safe on
   its own when processes pause and networks delay packets. Safety requires the protected resource to
   check a monotonically increasing token.
4. **Wait-free primitives plus ordering is enough.** Linearizable writes, FIFO client order, ordered
   notifications and `sync` suffice to build locks, barriers and elections, while letting any replica
   serve reads: hundreds of thousands of operations per second for read-dominant workloads.
5. **Idempotent state changes make recovery simple.** Converting requests into idempotent
   transactions lets ZooKeeper take fuzzy snapshots and tolerate redelivery during recovery, a trick
   that applies to any replicated log.

## What they got wrong or what changed later

**Developers misused the service.** Chubby's "lessons learned" section is one of the most useful parts
of the paper:

- Tight retry loops polling for missing files forced Chubby to cache file absence and make repeated
  `Open()` calls cheap; teams also tried to use it as a data store or pub/sub system.
- **Developers rarely considered availability.** One system of hundreds of machines ran recovery
  procedures taking tens of minutes on every Chubby master election, magnifying a short blip a
  hundredfold. Many applications crashed on the failover event meant only as a hint to re-check
  state.
- *Up* is not *available to you*: the global cell was almost always up, yet clients saw lower
  availability from it than from their local cell because of network partitions.

**Name service load was underestimated.** Starting a 3,000-process job could still flood the master.
Google added proxies and a dedicated name-lookup server, and the paper says it would have built a
separate name service earlier had it foreseen this use.

**ZooKeeper's sharp edges.** One-time watches collapse events, surprising people who expect a change
feed; follower reads are stale without `sync`; a long garbage-collection pause can expire a session
and silently drop ephemeral nodes, and with them leadership; and larger ensembles slow writes. Systems
that used ZooKeeper as a data store moved data out (Kafka's consumer offsets), and
[Kafka](kafka.md) replaced ZooKeeper with an internal Raft log and removed it in 4.0 (2025). Apache Curator exists
because the recipes are hard to implement correctly by hand.

**Locks still need fencing, and many skip it.** Martin Kleppmann's 2016 analysis of Redis-based
locking repeats Chubby's 2006 point: a lock without a token checked by the resource is an efficiency
optimization, never a correctness guarantee.

## Lessons you can reuse

1. **Do not implement consensus yourself.** Use etcd, ZooKeeper, Consul or your cloud's equivalent
   for leader election, membership and small critical config. Your job is to use it correctly.
2. **Keep coordination coarse.** Elect a leader that holds its role for hours, or assign shards to
   owners, then do the fine-grained work without touching the coordination service. If you are
   acquiring a distributed lock per request, the design is wrong.
3. **Always fence.** Pass the lock generation, lease revision or epoch with every write to the
   protected resource, and have the resource reject older tokens. This is the only defense against a
   paused process that still believes it is leader.
4. **Design for coordination-service outages.** Running services should keep running on cached state
   when the coordinator is briefly unreachable. Treat "lost session" as "stop doing leader-only work
   and re-campaign," not "crash."
5. **Avoid the herd.** Any time many clients wait on one event (a lock release, a cache miss, a config
   change), arrange for one to wake, or add jitter. The same principle drives memcache leases in
   [TAO and Memcache](tao-memcache.md).
6. **Prefer invalidation plus re-read over pushing values.** Notifications should say "something
   changed"; clients fetch the current value. It is simpler and tolerates lost or coalesced events.

!!! tip "Principal's lens"
    A coordination service's blast radius is every system that uses it, so its *consumers* determine
    its real availability. The highest-leverage work is reviewing how teams depend on it: do they
    cache, survive a 30-second election, fence, avoid polling? Chubby's team learned to review designs
    before onboarding users. Budget the failure-detection trade-off explicitly: a short session timeout
    fails over fast but turns a GC pause into a leadership change.

## Where it shows up in interviews

- **Leader election and fencing:** any design with a single writer per shard, a scheduler leader in
  the [job scheduler](../case-studies/job-scheduler.md), or a primary in the
  [key-value store](../case-studies/key-value-store.md). Strong answers name the coordination service,
  describe lease-based leadership, and say how stale leaders are fenced.
- **Service discovery and config:** registering instances with ephemeral nodes or leases and watching
  for changes, as in [API gateway and service discovery](../building-blocks/gateway-discovery.md).
- **Shard assignment:** storing the partition map in a coordination service and having routers watch
  it, as in [partitioning](../building-blocks/partitioning.md).
- **Failure detection:** session timeouts are failure detectors, with all the trade-offs in
  [failure modes](../distributed/failure-modes.md).
- **Distributed locks:** for "can you use Redis for a distributed lock?", distinguish efficiency locks
  (occasional double work is fine) from correctness locks (consensus-backed storage plus fencing).

## Check yourself

??? question "Why does Chubby recommend coarse-grained locks instead of fine-grained ones?"
    Coarse locks (held for hours, such as primary election) are acquired rarely, so lock-service load
    is independent of the application's transaction rate, and a short lock-service outage barely
    affects clients. Fine-grained locks would put every transaction on the critical path of the lock
    service, so any blip stalls everyone and the service must scale with total application
    throughput. Applications that need fine-grained locks can use Chubby to assign lock groups to
    their own lock servers.

??? question "A leader holding a lease pauses for 40 seconds in garbage collection, its lease expires, a new leader is elected, then the old one wakes up and writes to storage. How do you prevent corruption?"
    Fencing. Each time leadership is granted, the coordination service hands out a monotonically
    increasing token (Chubby's sequencer generation, the zxid that created a ZooKeeper lock node, an etcd revision). The
    leader sends the token with every write, and the storage layer rejects any write with a token
    lower than the highest it has seen. Timeouts and lease checks on the client alone cannot fix this,
    because the pause can happen between the check and the write.

??? question "What is the herd effect in a ZooKeeper lock, and how does the standard recipe avoid it?"
    If all waiters watch one lock znode, its deletion wakes every waiter, all race to create it, and
    all but one fail, so each release costs O(N) requests. The recipe has each client create an
    ephemeral sequential znode and watch only the znode immediately before its own. A release wakes
    exactly one waiter, which forms a fair FIFO queue, and ephemeral nodes clean up after crashed
    clients.

??? question "ZooKeeper reads can be stale. How can a client be sure it reads the latest committed value, and why isn't that the default?"
    Call `sync` and then read. `sync` is ordered by the leader after all pending writes, so the
    connected server applies everything committed before the sync before serving the read. It is not
    the default because coordination workloads are read-dominated, and serving reads from any local
    replica is what lets ZooKeeper scale reads by adding servers. Most recipes only need FIFO order
    and ordered watches, not linearizable reads.

??? question "When should you NOT put something in ZooKeeper or etcd?"
    When it is large, high-churn, or high-volume: user data, per-request state, metrics, queues of
    work items, or consumer offsets updated thousands of times per second. Every write goes through a
    single leader and a majority fsync, and the dataset is held in memory on every member, so these
    systems are sized for small, slowly changing metadata. Store a pointer to the data there instead.

## Sources

- Mike Burrows. [The Chubby lock service for loosely-coupled distributed systems](https://research.google/pubs/the-chubby-lock-service-for-loosely-coupled-distributed-systems/), OSDI 2006 ([PDF](https://static.googleusercontent.com/media/research.google.com/en//archive/chubby-osdi06.pdf)).
- Hunt, Konar, Junqueira, Reed. [ZooKeeper: Wait-free coordination for Internet-scale systems](https://www.usenix.org/conference/usenix-atc-10/zookeeper-wait-free-coordination-internet-scale-systems), USENIX ATC 2010 ([PDF](https://www.usenix.org/legacy/event/atc10/tech/full_papers/Hunt.pdf)).
- [Apache ZooKeeper recipes and solutions](https://zookeeper.apache.org/doc/r3.10.0/developer/recipes/).
- [etcd: why etcd](https://etcd.io/docs/latest/learning/why/) and [etcd API guarantees and model](https://etcd.io/docs/latest/learning/api/).
- Diego Ongaro, John Ousterhout. [In Search of an Understandable Consensus Algorithm (Raft)](https://raft.github.io/raft.pdf), USENIX ATC 2014.
- Martin Kleppmann. [How to do distributed locking](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html), 2016.
