# Design a Distributed Lock Service (Chubby/ZooKeeper-like)

!!! abstract "The problem in one minute"
    Thousands of services need to agree on small facts: which replica is the leader of shard 7, which
    worker owns the nightly settlement job, which configuration version is live. A lock service
    provides that agreement as infrastructure, so product teams do not each implement consensus. The
    hard parts are not the lock table, which fits in memory; they are (1) keeping the table
    **linearizable** across replica failures, which needs a consensus protocol, (2) deciding when a
    silent client is dead, which needs **sessions and leases**, which in turn means a lock can be
    revoked from a holder that is merely paused, and (3) making that revocation **safe**, which needs
    **fencing tokens** checked by the resource the lock protects. Get any of those wrong and the
    service works in every demo and corrupts data during the first long garbage-collection pause.
    This case study designs the service end to end: the replicated core, the session protocol, the
    client library, read scaling, multi-region placement, and where a lock is the wrong tool
    (payments, for one).

The mechanisms (leases, fencing, the Redlock debate, ZooKeeper and etcd recipes) are covered in
[distributed locks and leases](../building-blocks/distributed-locks.md), and the original systems in
[Chubby and ZooKeeper](../papers/chubby-zookeeper.md). This page is about building and operating the
service.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
|---|---|---|
| Who are the clients? | Internal services: leader election, job ownership, shard assignment, small config | We control the client library |
| Coarse or fine-grained locks? | Coarse: held for seconds to days. Not per-request locks | Load is small; availability matters more than throughput |
| How many clients? | ~50,000 client processes per region | Session and keep-alive load |
| How many locks? | ~200,000 named locks plus small metadata nodes | State fits in memory |
| Lock operations? | ~2,000/s average, 10,000/s during deploys and failover storms | Consensus write rate |
| Reads? | ~200,000/s (leader lookups, config reads) | Read scaling is the real scaling problem |
| How fast must a crashed holder's lock be released? | Within ~15 s | Session TTL |
| Global locks? | A few (global config, global leader of some batch systems); most are regional | Regional cells plus one global cell |
| Can the protected resources check tokens? | Our storage systems can; some external APIs cannot | Fencing coverage decides safety |
| Availability target? | 99.99% for a regional cell | Five replicas, failure-domain placement |

## 2. Requirements

**Functional**

- Sessions with a TTL, kept alive by the client library.
- Named locks (exclusive and shared), with a blocking acquire that queues fairly, and try-lock.
- A **fencing token** with every acquisition, strictly increasing per lock.
- Ephemeral nodes (deleted when the owning session ends) and sequential nodes.
- Small key-value data (up to ~1 MB, typically under 1 KB) with conditional writes by version.
- Watches: notify clients when a node or a prefix changes.
- ACLs per namespace; quotas per tenant.

**Non-functional**

- **Safety:** at most one session holds an exclusive lock at a time, as seen by the service, under
  any combination of crashes, partitions and message delays. Linearizable lock operations.
- **Liveness:** a lock held by a crashed or partitioned client becomes available within a bounded
  time; waiting clients acquire in FIFO order.
- Lock acquire latency p99 under 50 ms within a region (uncontended).
- Availability 99.99% for a regional cell; survive two simultaneous replica failures.
- Watch notification within 1 s of a change.

**Out of scope**

- High-rate fine-grained locking (row-level locks for every request): that belongs inside the
  database. Bulk data storage: the service holds small coordination data only.

!!! note "Safety versus liveness"
    **Safety** says nothing bad happens: two clients never both believe, *with the service's
    agreement*, that they hold the lock. **Liveness** says something good eventually happens: a dead
    holder's lock is eventually released and a waiter eventually gets it. Leases buy liveness by
    revoking locks from clients that look dead, and the cost is that a client that is only *slow*
    loses its lock without knowing. Fencing tokens are what restore safety at the resource. A design
    review should ask about each property separately.

## 3. Back-of-the-envelope estimates

**State size.** 200,000 locks × ~1 KB (path, holder, data, versions, ACL) = 200 MB. 50,000 sessions
× ~200 B = 10 MB. Waiter nodes, metadata and config add a few hundred MB. Total under 1 GB, held in
memory on every replica, as in ZooKeeper and etcd. A full snapshot to bootstrap a new replica is
about 1 GB: about 10 s at 1 Gbit/s.

**Consensus writes.** Acquire, release, session create and session expire are writes:
2,000/s average, 10,000/s peak. At ~1 KB per entry, peak replication traffic from the leader to four
followers is \( 10{,}000 \times 1 \text{ KB} \times 4 = 40 \) MB/s. Comfortable for one leader,
provided entries are batched (one disk sync and one round of messages for many entries).

**Write latency.** One write = leader appends to its log + parallel send to followers + fsync on a
majority + commit. In one region with ~0.5 ms round trips and ~1 ms fsyncs: roughly 2–5 ms at the
median. Across regions it is dominated by the round trip to the nearest quorum member (section 7.8).

**Keep-alives.** With a 12 s session TTL and renewals every 4 s:

$$
\frac{50{,}000 \text{ sessions}}{4 \text{ s}} = 12{,}500 \text{ keep-alives/s}
$$

If each keep-alive were a consensus write, that alone would exceed the peak lock-operation rate.
Keep-alives are therefore handled in the leader's memory and **not** written to the log (section 7.2).

**Reads.** 200,000/s. If the client library caches with invalidation and achieves a 90% hit rate,
the cell sees 20,000/s; spread over five replicas, 4,000/s each. Without client caching, it would be
200,000/s on five servers, still feasible for in-memory reads but with no headroom for a reconnect
storm.

**Failover storm.** After a leader change, every session must reconnect to the new leader. 50,000
reconnects in one second is a 50,000/s burst; spread with jitter over 5 s it is 10,000/s, which is the
cell's planned peak.

!!! info "What the numbers tell you"
    The data is tiny and the write rate is modest. The design is driven by **failure semantics**
    (what happens to locks when anything pauses or partitions), by **fan-out load** (keep-alives,
    reads, watch notifications, reconnect storms) that dwarfs the lock operations themselves, and by
    the **blast radius** of a service that every other system depends on.

## 4. API design

A gRPC-style interface, close to what etcd and ZooKeeper expose, plus a lock API built on top:

```text
// Sessions
OpenSession(ttl_seconds=12)               -> { session_id, ttl }
KeepAlive(session_id)                     -> { ttl_remaining, events[] }   // streaming
CloseSession(session_id)

// Nodes (paths like /svc/billing/leader)
Create(path, data, ephemeral, sequential, acl) -> { path, create_rev }
Get(path, watch=false, linearizable=true)      -> { data, version, mod_rev }
Set(path, data, if_version)                    -> { version } | VERSION_MISMATCH
Delete(path, if_version)
List(prefix, watch=false)                      -> [ children ]
Watch(prefix, from_revision)                   -> stream of { type, path, rev }

// Locks (implemented server-side for a clean client contract)
Acquire(lock_name, session_id, mode=EXCLUSIVE, wait_timeout=30s)
    -> { acquired: true, fencing_token: 88412, holder_path }
     | { acquired: false, reason: TIMEOUT }
Release(lock_name, fencing_token)
```

Contract details worth stating in a review:

- `fencing_token` is strictly increasing per lock name across all leaders and restarts. Our choice:
  the **log index (revision) of the acquire entry**, which consensus already makes unique and
  monotonic.
- `Release` carries the token, so a stale holder cannot release a lock that has since been granted to
  someone else.
- Every mutating call carries a client request ID so the library can retry after a timeout without
  creating duplicate waiter nodes (section 7.4).

## 5. Data model

| Entity | Key | Attributes | Where it lives |
|---|---|---|---|
| `node` | `path` | `data`, `version`, `create_rev`, `mod_rev`, `ephemeral_owner`, `acl` | Replicated state machine |
| `session` | `session_id` | `ttl`, `client_id`, owned ephemeral paths | Creation and expiry replicated; renewal time in leader memory |
| lock queue | `/locks/{name}/w-{guid}-{seq}` | waiter's session, mode | Ephemeral sequential nodes |
| `watch` | `(connection, prefix)` | from-revision | Memory of the server holding the connection; not replicated |
| log | `index` | command, term | Write-ahead log on each replica, compacted by snapshots |
| request dedupe | `(session_id, request_id)` | result | Replicated, short retention |

Every mutation is a deterministic command in the replicated log (`create node X with revision R`,
`expire session S`), applied identically by every replica. Commands are written as **resulting
states**, not relative operations, so replaying a log over a snapshot converges, the trick ZooKeeper
uses for fuzzy snapshots.

## 6. High-level design

```mermaid
flowchart LR
    subgraph CLIENTS["Client processes"]
        LIB1["Client library<br/>session, cache, lock API"]
        LIB2["Client library"]
    end
    LIB1 --> PX["Proxy tier<br/>keep-alives, read cache, watch coalescing"]
    LIB2 --> PX
    subgraph CELL["Regional cell: 5 replicas over 3 zones"]
        LDR["Leader<br/>writes, session timers"]
        F1["Follower"]
        F2["Follower"]
        F3["Follower"]
        F4["Follower"]
    end
    PX -->|"writes"| LDR
    PX -->|"reads, watches"| F1
    PX -->|"reads, watches"| F2
    LDR -->|"Raft log"| F1
    LDR -->|"Raft log"| F2
    LDR -->|"Raft log"| F3
    LDR -->|"Raft log"| F4
    LIB1 -->|"write + fencing token"| RES[("Protected resource<br/>rejects stale tokens")]
    GC["Global cell<br/>5 replicas over 3 regions"] -.->|"rare global locks"| PX
```

**Write path.** Client → (proxy) → leader. The leader appends the command, replicates it with Raft
(see [consensus](../distributed/consensus.md), the [Raft paper notes](../papers/raft.md) and the
[Raft lab](../labs/raft.md)), commits once a majority has it durably, applies it to the in-memory
tree, and responds. A lock grant's fencing token is the index of the committed acquire entry that
created the waiter's node (section 7.4); because waiters are granted in creation order, tokens increase
in grant order even when a waiter is granted long after it queued.

**Read path.** Linearizable reads confirm with the leader that no newer write exists before
answering (section 7.6); stale-tolerant reads are served from any replica or from the client cache.

**Sessions and watches** are connection-oriented: each client keeps one long-lived stream to a
server (or proxy) that carries keep-alives out and notifications back.

## 7. Deep dives

### 7.1 The replicated core

**Why consensus and not primary-backup with async replication.** A lock service's one job is
agreement. With asynchronous replication, a failover can lose a grant that the old primary already
acknowledged, and the new primary grants the same lock to someone else: two holders, both told yes by
the service. Consensus (Raft, Multi-Paxos, Zab) commits a grant only when a majority has it, and any
future leader must contain every committed entry, so acknowledged grants survive any minority failure.

**Replica count.** A cluster of \( n \) replicas tolerates \( \lfloor (n-1)/2 \rfloor \) failures:

| Replicas | Quorum | Failures tolerated | Notes |
|---|---|---|---|
| 3 | 2 | 1 | Fine for small or test cells; a rolling upgrade leaves zero slack |
| 4 | 3 | 1 | Worse than 3: larger quorum, same tolerance |
| **5** | **3** | **2** | **Chosen:** one replica down for maintenance plus one unplanned failure still leaves quorum |
| 7 | 4 | 3 | Slower commits, rarely worth it |

Place the five replicas across three zones (2-2-1) so that losing any one zone leaves three. Try the
arithmetic in the [quorum lab](../labs/quorum.md).

**State machine discipline.** The tree, the sessions and the lock queues are all derived from the log.
Snapshots are taken periodically so the log can be truncated, and a lagging or new follower installs
a snapshot and then replays the tail. Every replica must apply identical commands identically, so
anything nondeterministic (wall-clock time, randomness) is decided by the leader and written into the
command.

### 7.2 Sessions, leases, keep-alives and ephemeral nodes

A **session** is the service's belief that a client is alive. It is a **lease**: the service promises
to keep the client's locks and ephemeral nodes for at least the TTL after the last renewal it
acknowledged, and the client promises to stop relying on them when its own conservative timer runs
out (the lease concept is from Gray and Cheriton's [leases paper](https://dl.acm.org/doi/10.1145/74850.74870)).

**Keep-alives without consensus writes.** Only session creation and session expiry go through the
log. Renewals are tracked in the leader's memory. When a leader fails, the new leader does not know
when each session last renewed, so it does what Chubby and ZooKeeper do: it **grants every session a
fresh full TTL** from the moment it takes over. That prevents a mass expiry of healthy clients during
failover, and it is safe because it only delays expiry, but only under two conditions. First, a leader
acknowledges keep-alives only while it can confirm it still leads (check-quorum or a leader lease); a
deposed leader in a minority partition that kept answering from memory would extend leases the new
leader knows nothing about. Second, the fresh TTL must start late enough to cover any keep-alive the
old leader could still have acknowledged; etcd, for example, extends every lease by about an election
timeout on top of its TTL when a new leader takes over. The cost is liveness: a client that died
just before the failover keeps its locks for up to

$$
\underbrace{12 \text{ s}}_{\text{remaining TTL}} + \underbrace{2 \text{ s}}_{\text{election}} + \underbrace{12 \text{ s}}_{\text{fresh TTL}} \approx 26 \text{ s}
$$

in the worst case, against the 15 s goal. Accept it (failovers are rare) or shorten the TTL at the
cost of more keep-alive traffic and more false expiries during GC pauses.

**Choosing the TTL** is a trade between two failure costs:

| Shorter TTL (e.g., 5 s) | Longer TTL (e.g., 30 s) |
|---|---|
| Faster takeover after a real crash | Slow takeover: up to 30 s with no leader for that shard |
| A 6 s GC pause or network blip expires a healthy client, causing a needless failover | Tolerates pauses and brief partitions |
| 2.4x more keep-alive traffic than at 12 s | Less traffic |

12 s is a reasonable default for coarse locks. Chubby's default lease was 12 s as well.

**Ephemeral nodes** are owned by a session and deleted, through a logged `expire session` command,
when it ends. They encode liveness in data: a leader's ephemeral node `/svc/billing/leader` exists
exactly as long as its session, and group membership is "list the ephemeral children of `/group`".

**Holding keep-alives (an optimization from Chubby).** The server can hold a keep-alive request
open until the lease is nearly due and piggyback pending events and cache invalidations on the reply.
That bounds the request rate and guarantees a client cannot stay alive while ignoring invalidations.

### 7.3 Fencing tokens: what makes a lease-based lock safe

The failure every lease-based lock must survive:

```mermaid
sequenceDiagram
    participant A as Client A
    participant L as Lock service
    participant B as Client B
    participant S as Storage
    A->>L: acquire lock
    L-->>A: granted, token 33
    Note over A: long GC pause, longer than the TTL
    L->>L: A's session expires
    B->>L: acquire lock
    L-->>B: granted, token 34
    B->>S: write (token 34)
    S-->>B: ok, highest token = 34
    Note over A: pause ends, A still believes it holds the lock
    A->>S: write (token 33)
    S-->>A: rejected, 33 < 34
```

Without the last check, A's late write silently overwrites B's. No timeout setting prevents this: a
process can pause at any instruction, including between "check the lease is still valid" and "send the
write". The resource must reject stale holders itself.

**Token source.** The log index of the acquire command is unique and strictly increasing across
leaders and restarts. etcd exposes the lock key's revision, ZooKeeper the creation zxid (`czxid`) of
the lock node (its sequence suffix also works, but only while the parent node is never deleted and
recreated, because the counter lives in the parent and restarts with it), Chubby a **sequencer** with a lock generation number, and Consul a
`LockIndex` that increments on each acquisition ([Consul sessions](https://developer.hashicorp.com/consul/docs/automate/session)).

**Resource-side check.** The protected system stores the highest token it has seen per resource and
rejects lower ones, atomically with the write:

```sql
UPDATE shard_owner_state
SET    data = :data, fence = :token
WHERE  shard_id = :shard AND fence <= :token;   -- 0 rows updated => stale holder, abort
```

**When the resource cannot check tokens** (an email provider, a third-party API, a legacy file
server), you have three weaker options: make the operation idempotent at the resource (an idempotency
key, which section 7.9 argues for in payments); use Chubby's **lock-delay**, where a lock released by
an expired session cannot be re-granted for a configurable period so in-flight requests can drain;
or accept the risk and treat the lock as an efficiency lock.

**The Redlock debate, briefly and fairly.** Redlock acquires a lock on a majority of independent Redis
nodes with a TTL. Martin Kleppmann's
[How to do distributed locking](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)
argues it is unsafe for correctness: it produces no monotonic fencing token, and its safety depends on
bounded pauses, network delays and clock drift, which real systems violate. Salvatore Sanfilippo
(antirez) replied in [Is Redlock safe?](http://antirez.com/news/101): a large random token can be
used for check-and-set at the resource instead of an ordered one; Redlock needs clocks to advance at
similar rates rather than agree; acquisition time is measured and long acquisitions are rejected; and
the paused-client problem applies to every auto-expiring lock, not just Redlock. Both points about
pauses are right, which is exactly why this design hands out fencing tokens from a consensus log and
expects resources to check them. Our position: a single Redis `SET NX PX` lock is fine for
**efficiency** (avoiding duplicate work); for **correctness**, use a consensus-backed service *and*
fencing. The full treatment is in [distributed locks](../building-blocks/distributed-locks.md#the-redlock-debate-fairly).

### 7.4 Lock acquisition queue and the herd effect

The naive lock is "create `/locks/job` if it does not exist; otherwise watch it and retry when it is
deleted". With 1,000 waiters, every release wakes all 1,000, they all race to create the node, and 999
fail and re-watch: O(N) traffic per handoff, which is the **herd effect**.

The fair, herd-free recipe uses ephemeral sequential nodes (the
[ZooKeeper lock recipe](https://zookeeper.apache.org/doc/r3.9.6/recipes.html)):

1. Create `/locks/job/w-{guid}-` as **ephemeral sequential**; the server appends a sequence number,
   giving for example `w-{guid}-0000000017`.
2. List the children (no watch). If yours has the lowest sequence number, you hold the lock; the
   fencing token is your node's creation revision.
3. Otherwise, watch **only the node immediately below yours**. When it is deleted, go back to step 2.
   Do not assume you are now the lowest: the predecessor may have been a waiter whose session expired,
   not the holder.

```mermaid
sequenceDiagram
    participant A as Client A
    participant Z as Lock service
    participant B as Client B (holder)
    participant C as Client C (waiter)
    A->>Z: create /locks/job/w-a1-  ephemeral sequential
    Z-->>A: w-a1-0000000017
    A->>Z: list /locks/job
    Z-->>A: w-b7-15, w-c3-16, w-a1-17
    A->>Z: exists w-c3-16, watch
    Note over C: C's session expires
    Z-->>A: watch fired: w-c3-16 deleted
    A->>Z: list /locks/job
    Z-->>A: w-b7-15, w-a1-17
    A->>Z: exists w-b7-15, watch
    B->>Z: release: delete w-b7-15
    Z-->>A: watch fired: w-b7-15 deleted
    A->>Z: list /locks/job
    Z-->>A: w-a1-17 is lowest
    Note over A: lock held, fencing token = creation revision of w-a1-17
```

Each release wakes exactly one client, waiters are served in arrival order, and a crashed waiter or
holder removes itself when its session ends.

**The `{guid}` in the name is not decoration.** If the `create` succeeds but the response is lost
(connection reset), the client does not know its node's name. Retrying blindly creates a second node,
and the first one, still owned by the live session, sits in the queue forever. With a GUID in the
name, the client lists the children after a recoverable error and finds its own node, exactly as the
ZooKeeper recipe prescribes.

etcd's lock implements the same queue with revisions: each waiter puts a key under the lock prefix
attached to its lease and waits for the deletion of the key with the next-lower creation revision.
Our service exposes `Acquire` server-side with this algorithm built in, so teams cannot get it wrong.

**Shared (read) locks** extend the recipe: readers wait only for earlier writers; writers wait for
everything earlier.

### 7.5 Watches and notifications

Two models exist:

| Model | Semantics | Strength | Weakness |
|---|---|---|---|
| One-time trigger (classic ZooKeeper; 3.6+ also offers persistent watches) | Fires once; client re-reads and re-registers | Simple; client always reads the latest state | Changes between fire and re-register are seen only as final state |
| Stream from a revision (etcd) | Every change after revision R, in order | Resumable; no missed intermediate events while history is retained | History compaction can make a resume impossible, forcing a full re-read |

**Decision: revision streams**, with the rule that a client that falls behind compaction re-reads the
full state and resumes from its revision. Notifications are delivered at least once and in revision
order; clients must tolerate duplicates.

**Watch fan-out is the scaling problem.** If 50,000 clients watch `/config/global` and it changes,
the cell sends 50,000 notifications and receives up to 50,000 re-reads in the next second. Mitigations:

- **Coalesce watches in the proxy tier.** Many client watches on one key become one upstream watch per
  proxy; etcd's [gRPC proxy](https://etcd.io/docs/v3.7/op-guide/grpc_proxy/) does exactly this.
- **Send the new value with the notification** so clients do not need to re-read.
- **Jitter** re-reads and reconnects.
- **Do not use the lock service as a message bus.** It is for small, slowly changing facts.

### 7.6 Scaling reads: caches, proxies and follower reads

The cell's write capacity is fixed by consensus; reads are where scale must come from.

| Technique | Consistency | Cost | Used by |
|---|---|---|---|
| Linearizable read through the leader | Linearizable | Leader CPU; one quorum check per batch | Simple Raft deployments |
| **ReadIndex** on a follower | Linearizable | Follower asks the leader for the commit index (leader confirms leadership with a heartbeat round), waits to apply it, then answers | etcd's default linearizable reads; other Raft implementations ([Raft dissertation](https://github.com/ongardie/dissertation), section 6.4) |
| Leader lease reads | Linearizable if clock drift is bounded | No round trip per read; unsafe if clocks misbehave | Several Raft systems as an option |
| Serializable read from any replica | Possibly stale, never torn | Cheapest | ZooKeeper default, etcd opt-in |
| **Client cache with invalidation** | Consistent: a write completes only after caches are invalidated or leases expire | Writes slower; reads free | Chubby |
| Proxies | Same as what the proxy uses upstream | Extra hop; protects the cell from connection counts | Chubby proxies, etcd gRPC proxy, ZooKeeper observers |

**Decision.** The client library caches node data and invalidates through the session stream
(Chubby's model); writes to a cached node wait until every caching session has acknowledged the
invalidation or its lease has expired. Lock operations always go to the leader. Leader discovery and
config reads are cached. A proxy tier terminates connections from tens of thousands of clients,
batches keep-alives, coalesces watches and serves cached reads, so the cell sees a few hundred
connections rather than 50,000.

**Beyond one cell.** If a single cell's write rate is ever insufficient, partition the **namespace**
across independent cells (`/svc/payments/*` in one, `/svc/search/*` in another). Never split one lock
across cells; that reintroduces the coordination problem the cell exists to solve.

### 7.7 The client library: grace period, jeopardy and lost-lock handling

Most production incidents with lock services are client-library bugs, not server bugs. The library is
part of the product.

```mermaid
stateDiagram-v2
    [*] --> Connecting
    Connecting --> Connected: session opened
    Connected --> Connected: keep-alive acknowledged
    Connected --> Jeopardy: local lease timer ran out
    Jeopardy --> Connected: reached a leader within grace period (safe)
    Jeopardy --> Expired: grace period elapsed
    Connected --> Expired: server reports session expired
    Expired --> Connecting: new session, locks must be re-acquired
    Connected --> Closed: CloseSession
    Closed --> [*]
```

Responsibilities, most important first:

1. **A conservative local lease.** Start the local timer when the keep-alive is **sent**, not when the
   reply arrives, and shorten it by a drift allowance. With a 12 s TTL and a 1% drift bound, the
   client trusts its session for at most \( 12 \times 0.99 = 11.88 \) s after sending the renewal. The
   server measures from receipt, which is later, so the client always gives up first. Use a monotonic
   clock for every duration; wall-clock jumps (NTP steps, VM migration) must not extend a lease.
2. **Jeopardy and grace period.** When the local timer runs out, the session is in **jeopardy**: the
   library stops serving cached data, tells the application to **pause protected work** (not abandon
   it), and keeps trying to reach a leader. If it succeeds within the grace period (Chubby used 45 s),
   the session was preserved by the server and the application resumes (a "safe" event). If not, the
   session is **expired**: every lock is lost and the application must abort in-flight protected
   work and start again.
3. **A lost-lock signal that code cannot ignore.** Expose locks as an object with a cancellation
   context (a channel, a future, a cancellation token) that fires on jeopardy and expiry, and pass it
   into every protected operation. A boolean `isLocked()` that callers poll is how split-brain bugs
   are written.
4. **Fencing by default.** `lock.token()` is returned by `Acquire`; the library's storage adapters
   attach it automatically.
5. **Idempotent retries.** Every mutation carries a request ID, and lock waiter nodes carry a GUID
   (section 7.4), so retries after timeouts never create duplicates.
6. **Reconnect with jittered exponential backoff** and a randomized server order, so a failover does
   not become a synchronized reconnect storm (see [resilience patterns](../patterns/resilience.md)).
7. **Keep-alive isolation.** Run keep-alives on a dedicated thread with high priority. This does not
   help with stop-the-world GC pauses, which freeze every thread; only fencing does.

### 7.8 Multi-region

A consensus group's commit latency is the round trip to the nearest majority. That decides placement.

| Option | Write latency | Survives | Use for |
|---|---|---|---|
| One cell per region | ~2–5 ms | Zone loss; not region loss (that region's locks are unavailable, which is fine for regional resources) | **Default for regional locks** |
| One global cell, 5 replicas over 3 regions (2-2-1) | Round trip to the nearest other region, typically tens of ms | Loss of any one region | **Rare global locks** |
| One global cell, 3 replicas in 3 regions | Same | Loss of one region, with zero slack | Not recommended |

With 2-2-1 placement and the leader in region A, a commit needs three acknowledgments: the leader,
its in-region peer, and the closest replica in another region. Losing region A (two replicas) leaves
three, which is still a quorum, and a new leader is elected in B or C.

**Keep global locks rare and non-critical-path.** Google's SRE book describes the global Chubby
service being so reliable that teams added dependencies on it, and SRE responding with deliberate
planned outages whenever availability exceeded its SLO, to flush out those hidden dependencies
([SRE book: Service Level Objectives](https://sre.google/sre-book/service-level-objectives/)). The
lesson: a service that every system depends on must be engineered so that its *unavailability*
is survivable, through cached last-known values, regional fallbacks and no lock acquisition on the
request path.

### 7.9 Designing a fault-tolerant payment flow that uses it

A common design-review proposal: "take a distributed lock on the order ID before charging the card,
so we never charge twice." It sounds right and is the wrong primary mechanism. The
[payment system](payment-system.md) case study prevents duplicates with **idempotency keys**, and the
reasons are instructive:

1. **The lock does not survive the failure it is meant to cover.** A client sends "pay", times out,
   and retries a few seconds later. By then the first attempt has released (or lost) the lock, so the
   retry acquires it freely and charges again. Duplicate prevention needs **durable memory** of the
   first attempt and its outcome, not mutual exclusion in time.
2. **The payment provider cannot check your fencing token.** The external charge is exactly the kind
   of resource that cannot reject a stale lock holder (7.3). A paused worker whose lock expired will
   still send its charge. Providers do, however, accept an **idempotency key** and deduplicate on
   their side (see [Stripe's idempotent requests](https://docs.stripe.com/api/idempotent_requests)),
   which makes the external effect idempotent end to end.
3. **A unique constraint is a stronger, cheaper lock.** Inserting `(idempotency_key)` into the
   payments table with a unique index serializes concurrent attempts inside one transaction and
   records the result for every future retry. No lease, no session, no extra dependency on the
   critical path.
4. **Availability.** Making every payment depend on the lock service couples checkout availability to
   it. An idempotency record lives in the same database as the payment itself.

```mermaid
sequenceDiagram
    participant C as Client
    participant P as Payment API
    participant D as Payments DB
    participant X as Payment provider
    C->>P: POST /payments (Idempotency-Key k1)
    P->>D: INSERT payment(k1, state=started) unique on k1
    D-->>P: inserted
    P->>X: charge (provider idempotency key = k1)
    X--xP: timeout
    C->>P: retry POST /payments (k1)
    P->>D: INSERT k1
    D-->>P: conflict: existing row, state=started
    P->>X: charge again with key k1
    X-->>P: same charge result (deduplicated by provider)
    P->>D: state = succeeded, store response
    P-->>C: 201 (same response on every later retry)
```

**Where the lock service does belong in a payment platform:**

- **Single active instance of the recovery sweeper.** A background job finds payments stuck in
  `started` (unknown outcome) and resolves them by querying the provider. Two sweepers would each be
  safe (the provider call is idempotent) but wasteful and confusing; leader election through the lock
  service keeps one active, and the fencing token is written with each state transition
  (`UPDATE ... WHERE fence <= :token`) so a deposed sweeper cannot overwrite newer state.
- **Ownership of a ledger partition** when a single writer per partition is part of the design (see
  [digital wallet](digital-wallet.md)): the partition owner's epoch is the fencing token, and the
  ledger store rejects writes from older epochs.
- **Settlement and reconciliation batch jobs** that must run once per window.

Further reading on the payment side: [Brandur Leach on idempotency keys](https://brandur.org/idempotency-keys)
and [Airbnb on avoiding double payments](https://medium.com/airbnb-engineering/avoiding-double-payments-in-a-distributed-payments-system-2981f6b070bb).
The general principle, from [distributed locks](../building-blocks/distributed-locks.md): before
reaching for a lock, ask whether a conditional write, a unique constraint or an idempotency key can
make the operation safe without one.

## 8. Scaling and evolution

| Stage | Need | Design | What breaks next |
|---|---|---|---|
| v1 | A few cron jobs must not run twice | Database advisory lock or `SET NX PX` in Redis, accepted as an efficiency lock | First correctness requirement; Redis failover drops a lock |
| v2 | Leader election for stateful services | A shared 3-node etcd or ZooKeeper cluster; fencing tokens added to the storage systems that matter | Noisy tenants; client libraries reimplemented per team, with bugs |
| v3 | Platform for hundreds of teams | 5-replica regional cells, one global cell, a standard client library (jeopardy, cancellation, fencing adapters), proxy tier, per-tenant quotas, ACLs | Watch fan-out and reconnect storms at tens of thousands of clients |
| v4 | Very large fleets | Namespace partitioning across cells, client-cache invalidation, planned-outage drills to keep dependents honest | Operational maturity rather than technology |

The biggest jump in safety is v2's **fencing tokens in the resources**, not the choice of consensus
implementation. The biggest jump in reliability is v3's **shared client library**.

## 9. Failure modes and mitigations

**GC pauses and process freezes.** Any pause longer than the remaining lease (stop-the-world GC, VM
live migration, a swapped-out page, `SIGSTOP`) lets the lock move to another client while the
paused one still believes it holds it. Mitigation: fencing at the resource (7.3). Tuning GC only
lowers the probability.

**Clock skew and drift.** Leases are durations, so they depend on clock *rates*, not agreement on
absolute time. The client must assume its clock may run slow relative to the server's and subtract a
drift margin; both sides must use monotonic clocks. Leader-lease reads add a dependency on the bound
between servers. See [time and clocks](../distributed/time-clocks.md).

**Network partition.** A client cut off from the majority stops receiving keep-alive replies, enters
jeopardy, and stops protected work before its lease could have expired on the server. A leader cut off
from the majority cannot commit and steps down when its leadership lease lapses; the majority side
elects a new leader. Requests that reach the minority side fail or time out rather than being
answered wrongly. See [failure modes](../distributed/failure-modes.md) and
[CAP and PACELC](../distributed/cap-pacelc.md): this service chooses consistency over availability,
by design.

**Slow disks.** Consensus waits on fsync. A disk with multi-second latency spikes on the leader
delays heartbeats, followers start elections, and the cell churns leaders. Use dedicated low-latency
disks, alert on fsync latency, and isolate the service from noisy neighbors.

**Live but stuck holders.** A session keeps a lock as long as the client's library keeps renewing,
even if the application thread that took the lock is deadlocked. Leases detect death, not progress.
Add a maximum hold time for locks that should be short, tie sessions to health checks (Consul binds
sessions to them), or have the application renew a progress-dependent lease.

**Quorum loss.** With three of five replicas down, the cell cannot commit or expire sessions. Clients
enter jeopardy, and after the grace period every lock is lost, so every leader-elected system steps
down at once. This is the largest blast radius in the infrastructure. Mitigations: five replicas in
three zones, conservative change management (one replica at a time, never during an incident),
grace periods long enough to ride out a short quorum loss, and disaster-recovery runbooks for
restoring a cell from snapshot.

**Abuse as a database.** Teams will store large blobs, high-churn data and message queues in it
because it is consistent and always up. Enforce quotas on node size, node count, write rate and
watches per tenant, and review new tenants, as the Chubby paper recommends from experience.

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Client GC pause beyond TTL | Two clients act as holder | Fencing rejections at resources | Fencing tokens; rejections are alerts, not noise |
| Leader crash | Writes pause ~1–2 s; reconnect storm | Leader-change metric | Fresh TTL for all sessions, jittered reconnects, proxies |
| Minority partition of clients | Those clients lose locks | Jeopardy events | Conservative local lease; pause then abort |
| Slow fsync on leader | Leader churn | fsync p99, election rate | Dedicated disks, alerting, move leader away |
| Quorum loss | Global step-down after grace period | Commit failures | 5 replicas over 3 zones; careful changes; DR restore |
| Watch storm on hot config | Overloaded cell | Notification rate | Proxy coalescing, value-in-notification, jitter |
| Leaked waiter nodes | Queue blocked | Waiter age | GUID in names; ephemeral nodes; max-wait alarms |
| Tenant abuse | Cell overloaded or large snapshots | Per-tenant usage | Quotas and reviews |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why |
|---|---|---|---|
| Core replication | Raft, 5 replicas over 3 zones | Async primary-backup | Acknowledged grants must survive failover |
| Keep-alives | Leader memory, fresh TTL on failover | Logged renewals | 12,500/s renewals would dominate the log |
| Session TTL | 12 s | 5 s or 30 s | Balances takeover time vs false expiries on pauses |
| Fencing | Log index per acquire, checked by resources | Rely on lease timing | Pauses make timing-only locks unsafe |
| Lock queue | Server-side sequential-waiter queue | Client recipes | Teams get fairness and herd avoidance without reimplementing it |
| Reads | Client cache with invalidation + proxies + follower ReadIndex | Everything through the leader | Reads outnumber writes 100:1 |
| Multi-region | Regional cells + small global cell | One global cell for everything | Regional latency and blast radius |
| Payments dedupe | Idempotency keys + unique constraint | Lock per order ID | Durable, survives retries, works with external providers |

### Comparison of real options

| | ZooKeeper | etcd | Consul | Redis Redlock | Database advisory locks |
|---|---|---|---|---|---|
| Replication | Zab consensus | Raft | Raft | None between nodes; majority of independent primaries | The database's own (often async replicas) |
| Liveness mechanism | Session timeout via heartbeats; ephemeral nodes | Leases with TTL | Sessions, optionally tied to health checks; lock-delay (15 s default) | Key TTL | Released when the DB session or transaction ends |
| Fencing token | Lock node's `czxid` (sequence number only if the parent persists) | Key revision | `LockIndex` | None built in (random value only) | None built in; a sequence or row version can serve |
| Notifications | One-time watches (persistent watches since 3.6) | Revision streams | Blocking queries | None reliable | `LISTEN/NOTIFY` in some databases |
| Default read consistency | Local replica (may be stale); `sync` to catch up | Linearizable | Served by the leader without a quorum check by default; `consistent` and `stale` modes | N/A | Per database |
| Typical acquire latency (one region) | Milliseconds | Milliseconds | Milliseconds | Sub-millisecond to a few ms | Sub-millisecond to ms |
| Best for | Mature JVM ecosystems, recipes | Kubernetes-adjacent systems, revision-based fencing | Service discovery plus locks, health-bound sessions | Efficiency locks only | Locks protecting data in the same database |
| Main gotcha | Session semantics and connection loss handling are subtle | Compaction and lease handling in clients | Session invalidation semantics need care | Timing assumptions; no fencing | Poolers in transaction mode break session locks |

If the protected resource *is* the database, skip the lock service: use a transaction with a row lock
or a conditional update; atomicity makes fencing unnecessary. Kubernetes controllers use
[Lease objects](https://kubernetes.io/docs/concepts/architecture/leases/) stored in etcd for the
same leader-election pattern described here.

!!! tip "Principal's lens"
    - **The lock is only as safe as the resource's check.** Budget the work to add fencing to every
      storage system that holds lock-protected data; without it, the consensus core is decoration.
    - **Own the client library.** Jeopardy, grace periods, cancellation and retries are where
      split-brain bugs are born. One well-tested library beats a dozen team-specific wrappers.
    - **Design for the cell being down.** Everything depends on it, so its outage is a fleet-wide
      event. Cached last-known values, long grace periods for coarse locks, and periodic planned
      outages in staging keep dependents honest.
    - **Say no to fine-grained use.** Per-request locking belongs in databases; message passing
      belongs in queues; big data belongs in storage. Quotas encode those boundaries.
    - **Prefer designs that need no lock.** Idempotency keys, conditional writes and single-writer
      partitioning remove whole classes of failure. A lock service is for the few places where
      exclusive ownership is the real requirement.

## 11. Interview follow-ups

??? question "Why not run the lock service on a single Redis instance with SET NX PX?"
    It is fine as an efficiency lock. For correctness it fails in two ways: a Redis failover with
    asynchronous replication can lose a granted lock and grant it again, and there is no monotonic
    fencing token for resources to check. A consensus-backed service fixes the first; fencing tokens
    fix the paused-holder problem that affects every lease-based lock, including ours.

??? question "Walk through what happens when the leader of the lock cell crashes."
    Followers stop receiving heartbeats, and after an election timeout (on the order of a second)
    one with a complete log becomes leader. It extends every session by a fresh TTL because it does not
    know their last renewal times. Clients whose keep-alives failed during the gap may be in jeopardy;
    they reconnect (with jitter) within the grace period and get a "safe" event. No committed grant is
    lost, because the new leader's log contains every committed entry.

??? question "How do you pick a fencing token, and who checks it?"
    Use something consensus already makes strictly increasing: the log index or revision of the
    acquire. The holder sends it with every write; the resource stores the highest token seen per
    protected object and rejects lower ones atomically with the write. If the resource cannot do that,
    the lock cannot provide safety there, and you need idempotency at the resource instead.

??? question "1,000 workers wait on the same lock. What goes wrong with a naive implementation, and how do you fix it?"
    If all of them watch one node, every release wakes 1,000 clients that race and 999 fail: O(N)
    traffic per handoff. Use ephemeral sequential waiter nodes, each watching only its predecessor, so
    a release wakes exactly one client and order is FIFO. Re-list on every wake, since the predecessor
    may have been a waiter that died rather than the holder.

??? question "A client's network flaps for 20 seconds. What should the application experience?"
    After its conservative local lease runs out (under 12 s), the library enters jeopardy and tells the
    application to pause protected work. If it reconnects within the grace period and the server still
    has the session, it gets a "safe" event and resumes. If not, the session has expired, every lock is
    gone, and the application must abort and re-acquire. Any late write it sends anyway is rejected by
    fencing.

??? question "Would you put one lock cell across three regions for all locks?"
    No. Every write would pay a cross-region round trip, and the cell's blast radius would be global.
    Use regional cells for regional resources and a small global cell (5 replicas, 2-2-1 across three
    regions) for the few truly global locks, with clients designed to survive its unavailability.

??? question "Why do idempotency keys beat locks for preventing duplicate payments?"
    Duplicates come from retries after timeouts, which happen after a lock would have been released,
    and from paused workers whose external calls cannot be fenced. An idempotency key stored under a
    unique constraint remembers the first attempt and its outcome forever, and passing the same key to
    the payment provider makes the external charge idempotent too. Locks still help for single-instance
    background jobs, with fencing on their state transitions.

## References

- Burrows. [The Chubby lock service for loosely-coupled distributed systems](https://static.googleusercontent.com/media/research.google.com/en//archive/chubby-osdi06.pdf), OSDI 2006.
- Hunt, Konar, Junqueira, Reed. [ZooKeeper: Wait-free coordination for Internet-scale systems](https://www.usenix.org/legacy/event/atc10/tech/full_papers/Hunt.pdf), USENIX ATC 2010;
  [ZooKeeper recipes](https://zookeeper.apache.org/doc/r3.9.6/recipes.html) (locks, GUIDs, herd effect).
- Ongaro and Ousterhout. [In Search of an Understandable Consensus Algorithm (Raft)](https://raft.github.io/raft.pdf), and the
  [Raft dissertation](https://github.com/ongardie/dissertation) for ReadIndex and lease reads.
- Gray and Cheriton. [Leases: an efficient fault-tolerant mechanism for distributed file cache consistency](https://dl.acm.org/doi/10.1145/74850.74870), SOSP 1989.
- Kleppmann. [How to do distributed locking](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html);
  Sanfilippo. [Is Redlock safe?](http://antirez.com/news/101)
- [etcd API](https://etcd.io/docs/v3.7/learning/api/), [etcd gRPC proxy](https://etcd.io/docs/v3.7/op-guide/grpc_proxy/),
  [Jepsen: etcd 3.4.3](https://jepsen.io/analyses/etcd-3.4.3) (on lock safety without fencing).
- [Consul sessions](https://developer.hashicorp.com/consul/docs/automate/session) — lock-delay and `LockIndex`.
- [Kubernetes Leases](https://kubernetes.io/docs/concepts/architecture/leases/).
- [Google SRE book: Service Level Objectives](https://sre.google/sre-book/service-level-objectives/) — the
  global Chubby planned-outage story.
- [Amazon Builders' Library: Leader election in distributed systems](https://aws.amazon.com/builders-library/leader-election-in-distributed-systems/).
- [Stripe: Idempotent requests](https://docs.stripe.com/api/idempotent_requests) and
  [Brandur Leach: Implementing Stripe-like idempotency keys in Postgres](https://brandur.org/idempotency-keys).
- Related pages: [distributed locks](../building-blocks/distributed-locks.md),
  [Chubby and ZooKeeper](../papers/chubby-zookeeper.md), [consensus](../distributed/consensus.md),
  [Raft lab](../labs/raft.md), [quorum lab](../labs/quorum.md), [time and clocks](../distributed/time-clocks.md),
  [payment system](payment-system.md), [job scheduler](job-scheduler.md).
