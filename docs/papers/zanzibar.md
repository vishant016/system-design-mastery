# Zanzibar

!!! abstract "Why read this"
    Zanzibar ("Zanzibar: Google's Consistent, Global Authorization System", Pang, Cáceres, Burrows
    and others, USENIX ATC 2019) is the authorization service behind Google Calendar, Cloud, Drive,
    Maps, Photos and YouTube. It models every permission as a **relation tuple** ("user U is a viewer
    of doc D", "members of group G are viewers of doc D"), lets each application declare how
    relations imply one another in a **namespace config**, and answers "can U do R on O?" at more
    than ten million queries per second with p95 latency under 10 ms. Its most important idea is
    about consistency: the **"new enemy" problem** and the **zookie**, a token that lets most checks
    use slightly stale local replicas while guaranteeing that a check never ignores an ACL change
    the user could have caused. The paper started a wave of open-source relationship-based access
    control systems, notably **SpiceDB** and **OpenFGA**.

## Context — the problem they faced

Before Zanzibar, each Google product had its own access-control system. That made sharing semantics
inconsistent between apps, made cross-app cases (a Drive file embedded in another product) awkward,
and made shared infrastructure such as an ACL-aware search index hard to build. Every team also had
to solve the same hard problems separately: consistency, hot spots, deep group nesting, global
latency.

The goals listed in the paper are worth memorizing, because they are the requirements for any
authorization service:

- **Correctness:** decisions must respect what users intended, including the order of their changes.
- **Flexibility:** owners, editors, commenters, viewers, groups, nested groups, folder inheritance,
  enterprise policies.
- **Low latency:** checks sit on the critical path, and a search results page may need tens to
  hundreds of them, so tail latency matters.
- **High availability:** if authorization is down, clients must deny access, which looks like an
  outage.
- **Large scale:** billions of users and objects, with requests for any object coming from anywhere,
  so the data cannot be partitioned by geography.

The scale at publication: **more than 2 trillion relation tuples** (close to 100 TB) across more than
1,500 namespaces, replicated in **more than 30 locations**, served by more than 10,000 servers, with
more than 10 million client queries per second. It had been in production for over five years and
kept **availability above 99.999%** for the three years measured.

## Key ideas / architecture

### Relation tuples and usersets

Every ACL entry and group membership is one tuple:

```text
tuple   ::= object '#' relation '@' user
object  ::= namespace ':' object_id
user    ::= user_id | userset
userset ::= object '#' relation

doc:readme#owner@10                      user 10 owns doc:readme
group:eng#member@11                      user 11 is a member of group:eng
doc:readme#viewer@group:eng#member       members of group:eng can view doc:readme
doc:readme#parent@folder:A#...           doc:readme lives in folder:A
```

The **userset** (`object#relation` in the user position) is what unifies ACLs and groups: a group is
just an object with a `member` relation, and nested groups are tuples pointing at other usersets. A
check becomes a graph search: is there a path from the object's relation to the user?

### Namespace configs and userset rewrites

Storing "every editor is also a viewer" as a tuple per document would waste space and make policy
changes require rewriting billions of rows. Instead each namespace declares **userset rewrite rules**
per relation, built from three leaves:

| Rewrite leaf | Meaning | Example |
|---|---|---|
| `_this` | Users from tuples stored directly for this object and relation (the default) | Explicitly shared viewers |
| `computed_userset` | Another relation on the same object | Every editor is a viewer |
| `tuple_to_userset` | Follow a relation to other objects, then take a relation there | Viewers of the parent folder are viewers of the document |

Leaves combine with **union, intersection and exclusion**. A three-line config can express
"viewer = direct viewers + editors + parent folder's viewers", and changing inheritance rules means
editing config, not data. Clients such as Cloud used `tuple_to_userset` to represent deep resource
hierarchies with one tuple per hop.

### The new enemy problem and zookies

The paper's central consistency argument uses two scenarios:

- **Neglecting update order:** Alice removes Bob from a folder, then asks Charlie to move new
  documents into it. If a check sees the second change but not the first, Bob sees the new
  documents.
- **Old ACL on new content:** Alice removes Bob from a document, then adds new content. If Bob's
  check is evaluated against an ACL snapshot from before his removal, he sees the new content.

Avoiding both requires two properties. **External consistency:** if update x causally precedes
update y, then x's timestamp is lower, so any snapshot that includes y also includes x. Zanzibar
gets this by storing tuples in [Spanner](spanner.md), whose TrueTime commit timestamps reflect
causal order. **Snapshot reads with bounded staleness:** a check on new content must use a snapshot at
least as new as that content.

Always reading the latest snapshot would satisfy the second property but would require cross-region
coordination on every check. Instead Zanzibar involves the client:

```mermaid
sequenceDiagram
    participant A as App (e.g. Drive)
    participant Z as Zanzibar
    participant DB as App storage
    Note over A: Alice saves new content
    A->>Z: content-change check at latest snapshot
    Z-->>A: allowed, plus zookie (timestamp T1)
    A->>DB: write content version with zookie T1
    Note over A: later, Bob opens the document
    A->>DB: read content and its zookie
    A->>Z: check(doc#viewer, Bob, zookie T1)
    Note over Z: evaluate at any snapshot at least as fresh as T1,<br/>usually already replicated locally
    Z-->>A: denied (Bob's removal precedes T1)
```

A **zookie** is an opaque token encoding a global timestamp. The app stores it with each content
version and passes it on later checks. Zanzibar may evaluate at **any snapshot at least as fresh** as
the zookie, which gives it freedom: most checks run at a default staleness on data already
replicated nearby, and timestamps can be rounded to share cache entries. The token is opaque so
clients cannot pick arbitrary timestamps and so the encoding can change.

### APIs

- **Read** tuples (at one snapshot, optionally bounded by a zookie).
- **Write** tuples, with optimistic concurrency: read the object's tuples including a "lock" tuple,
  then write conditionally on that lock tuple being unchanged.
- **Watch** a namespace's changes in timestamp order, used by clients and by Leopard to maintain
  secondary indexes.
- **Check** whether a user has a relation to an object.
- **Expand** a userset into its full tree after applying rewrites, used to build ACL-aware search
  indexes.

### Architecture

```mermaid
flowchart TB
    CL["Client services<br/>Drive, Photos, Cloud IAM ..."] -->|"Check, Read, Expand, Write"| AS["aclservers<br/>clusters worldwide,<br/>fan out, cache, dedupe"]
    CL -->|"Watch"| WS["watchservers<br/>tail the changelog"]
    AS <-->|"snapshot reads, writes"| SP[("Spanner<br/>tuples per namespace,<br/>namespace configs, changelog")]
    WS --> SP
    AS -->|"deep or wide group checks"| LP["Leopard index<br/>in-memory set operations"]
    SP -->|"periodic snapshot dumps"| OP["Offline pipeline"]
    OP --> LP
    SP -->|"changelog stream"| LP
```

Tuples are stored in one Spanner database per namespace, keyed by shard ID, object ID, relation,
user and commit timestamp, so all tuples for an object are contiguous and old versions remain
readable within a garbage-collection window. Every write commits atomically to both the tuple table
and a changelog shard. The five voting replicas sat in three metro areas in the eastern and central
United States, within 25 ms of each other so Paxos commits stay fast, with read replicas elsewhere.
Namespace configs are also versioned; each request evaluates against one config snapshot across all
servers that touch it.

### Check evaluation and Leopard

A check is turned into a boolean expression over the rewrite tree. All leaves are evaluated
**concurrently**, and as soon as one branch decides the outcome (a union finds a match), the others
are cancelled. Reads for the same check are pooled to cut Spanner RPCs.

Following group pointers recursively is fine for shallow groups but slow for deep or very wide ones.
For namespaces with that shape, **Leopard** precomputes the transitive closure. It stores two set
types: `GROUP2GROUP(ancestor)` (all groups nested under it, at any depth) and
`MEMBER2GROUP(user)` (groups the user directly belongs to). Membership becomes one set
intersection: user U is in group G if `MEMBER2GROUP(U)` and `GROUP2GROUP(G)` share an element. Sets
are sorted integer lists in skip lists, sharded and held mostly in memory. An offline builder creates
index shards from Spanner snapshots, and an incremental layer applies changes from the Watch stream
at their timestamps, so queries remain consistent at a given snapshot. One tuple change can fan out to
tens of thousands of Leopard updates. Leopard answered in under 150 µs at the median and under 1 ms at
the p99.

### Hot spots, caching and hedging

The authors call hot-spot handling the most critical frontier for latency and availability. Zanzibar
keeps data **normalized** in Spanner for consistency (Leopard is the exception), so a popular group
referenced by millions of ACLs becomes a hot key. The defenses:

- **Distributed cache with consistent hashing.** Each cluster's servers cache check and read results,
  including intermediate results. Requests are forwarded by a key derived from the object ID, so
  sub-checks on the same object land on the same server. Results are cached on both the caller and
  the callee, forming cache trees; Slicer spreads hot keys.
- **Timestamp quantization.** Cache keys include the snapshot timestamp, so Zanzibar rounds
  evaluation timestamps up to a coarse granularity (one or ten seconds), within zookie limits. Most
  concurrent checks then share a timestamp and a cache entry. Rounding up is safe because a Spanner
  read at a future timestamp simply waits until it is safe.
- **Lock table against cache stampedes.** Concurrent requests for the same key wait for one
  in-flight computation.
- **Prefetch hot objects.** When many users check the same object, Zanzibar reads and caches all of
  the object's tuples at once instead of one lookup per user.
- **Delay cancellation when others are waiting.** Cancelled sub-checks would leave cache keys empty
  for blocked waiters.
- **Request hedging** to Spanner and Leopard: send to a second replica if the first is slower than
  a dynamically estimated percentile. Hedging is **not** used between Zanzibar servers, because
  check costs vary widely and hedging an expensive check doubles the most expensive work.
- **Performance isolation:** per-client CPU quotas in hardware-independent "cpu-seconds", limits on
  outstanding RPCs per client and per object, and separate lock-table keys per client.

The numbers show why: about 200 million in-memory cache lookups per second at peak and 22 million
internal delegated RPCs per second, against only about 20 million read RPCs per second to Spanner.

### Freshness in practice

Requests split into **Safe** (zookie older than 10 seconds, usually served locally) and **Recent**
(younger, often needing a cross-region trip). Safe checks outnumbered Recent ones by about two
orders of magnitude. Over a week in December 2018, Check Safe latency peaked at roughly 3, 11, 20
and 93 ms at p50, p95, p99 and p99.9. Writes, which always need Spanner coordination, averaged 127 ms
at the median. A default staleness is tuned automatically per server from statistics on how often
reads at each staleness required an out-of-zone hop.

## What was clever

- **One data model for ACLs and groups.** Usersets make nesting, inheritance and group membership
  the same mechanism, so one engine and one cache serve them all.
- **Policy as config, facts as tuples.** Rewrites keep storage small and let policy change without
  data migrations.
- **Consistency as a client contract.** The zookie gives exactly the guarantee users need (no new
  enemies) while leaving Zanzibar free to serve from stale replicas and shared cache entries.
- **Normalized storage plus targeted denormalization.** Keep the source of truth simple and
  consistent; denormalize only the shapes that need it (nested groups) in a separate, incrementally
  maintained index.
- **Engineering for the tail.** Quantized timestamps, request coalescing, hedging and isolation were
  added from production experience, and the paper says which ones mattered.

## What they got wrong or what changed later

The paper is a report from production rather than a list of regrets, but it is open that several
features were **added after launch**: computed usersets to infer owners from object IDs (saving
space for Drive and Photos), `tuple_to_userset` for hierarchies, hot-object prefetching, delayed
cancellation and the isolation safeguards. The lesson is that the first data model and serving path
were not enough on their own.

Some limits are visible in the design:

- **The zookie protocol pushes work onto every client.** Apps must request a content-change check,
  store the zookie atomically with each content version, and pass it back. Clients that skip it get
  only default-staleness guarantees.
- **Writes are slow and centralized** by design (voting replicas in one geographic area), which is
  fine at about 25K writes per second versus millions of reads, but not for write-heavy permission
  churn.
- **"List everything user U can see"** is not a first-class operation in the 2019 paper. Expand
  works from the object side, and clients build their own ACL-aware search indexes using Watch.
  Open-source descendants added reverse lookups because applications kept asking for them.
- **It depends on Spanner and TrueTime.** Open-source reimplementations run on Postgres, MySQL,
  CockroachDB or Spanner, and each has to decide how to approximate the consistency model.

### Open-source descendants

- **SpiceDB** (AuthZed) implements the Zanzibar model with a schema language and calls its zookie
  equivalent a **ZedToken**. Requests choose consistency per call: minimize latency, at least as
  fresh as a given ZedToken, exactly at a ZedToken's snapshot, or fully consistent.
- **OpenFGA**, which grew out of Auth0's fine-grained authorization work and became a CNCF incubating
  project in 2025, follows the same tuple and rewrite model. Its documentation contrasts its
  per-request consistency preference (default, or a slower `HIGHER_CONSISTENCY` mode) with
  Zanzibar's zookies.

Both are worth knowing by name when an interviewer asks how you would build fine-grained,
relationship-based authorization without writing it from scratch.

## Lessons you can reuse

1. **Model permissions as relationships, not role tables per app.** A tuple store plus rewrite rules
   handles sharing, groups, folders and organizations uniformly. See
   [Security Architecture](../operations/security.md).
2. **Name your consistency anomaly before choosing a model.** "New enemy" is concrete: a removed user
   sees content added after their removal. Design the guarantee for that, not for "strong
   consistency everywhere".
3. **Give clients a causality token instead of global strong reads.** The zookie pattern (also
   session tokens, LSNs, "read your writes" cookies) lets most reads use stale replicas safely. See
   [Consistency Models](../distributed/consistency-models.md).
4. **Quantize timestamps or keys to make caches effective.** Rounding to a coarse snapshot trades a
   little staleness, within the client's bound, for high hit rates. See
   [Caching](../building-blocks/caching.md).
5. **Coalesce identical in-flight requests.** A per-server lock table prevents cache stampedes on hot
   keys; this is the same idea as Facebook's memcache leases (see
   [TAO & Memcache at Facebook](tao-memcache.md)).
6. **Hedge only requests with similar costs.** Hedge storage reads, not variable-cost computations,
   and only after a percentile-based delay so extra load stays small.
7. **Keep the source of truth normalized and add precomputed indexes for pathological shapes.**
   Leopard denormalizes only nested groups and stays consistent by replaying the change stream at
   timestamps.

## Where it shows up in interviews

- **"Design Google Drive / Dropbox sharing"** or **"design an authorization service."** Strong answers
  describe tuples, inherited permissions via parent relations, group nesting, the check path with
  caching, and how a removed user is guaranteed to lose access. See
  [File Sync & Storage](../case-studies/file-sync.md).
- **"RBAC, ABAC or ReBAC?"** Zanzibar is relationship-based access control; the paper notes several
  clients implemented RBAC on top of it.
- **"How do you avoid stale permission checks while serving from replicas?"** Zookie-style causality
  tokens versus always reading the leader.
- **"How do you handle a hot key?"** Request coalescing, caching at multiple tiers, prefetching the
  whole hot object, consistent-hash forwarding.
- **Multi-tenant SaaS authorization.** See [Multi-Tenancy](../patterns/multi-tenancy.md).

## Check yourself

??? question "Explain the new enemy problem with a concrete example and say which two properties prevent it."
    Alice removes Bob from a document's ACL, then adds confidential content. If Bob's check runs
    against a replica that has not yet applied his removal, he can read content added after he was
    removed. Preventing it needs external consistency (causally later updates get later timestamps,
    so snapshots respect order) and snapshot reads bounded by the content version's timestamp (the
    check uses a snapshot at least as new as the content), which zookies provide.

??? question "Why does the zookie say 'at least as fresh as T' rather than 'exactly at T'?"
    It states the only guarantee the client needs while leaving Zanzibar free to choose the
    snapshot. Zanzibar can use a default staleness already replicated locally, avoiding cross-region
    reads, and can round timestamps up so many checks share cache entries. A newer snapshot is always
    safe because it includes every update the client could have caused.

??? question "How does Leopard turn a nested group membership check into a single operation?"
    It precomputes, for each group, the set of all groups nested beneath it at any depth
    (GROUP2GROUP), and for each user the groups they belong to directly (MEMBER2GROUP). User U is in
    group G if those two sets intersect, which is one sorted-list intersection instead of a recursive
    walk. An incremental layer fed by the Watch API applies changes at their timestamps so answers
    stay consistent with a snapshot.

??? question "Why does Zanzibar hedge requests to Spanner but not between its own servers?"
    Hedging works when duplicate requests cost about the same, so sending a second copy after a delay
    just races two similar operations. Spanner and Leopard reads fit that. Check requests between
    Zanzibar servers vary hugely in cost; hedging them would duplicate the most expensive checks and
    make latency worse. Zanzibar relies on replicas, sharding and slow-server detection instead.

??? question "A viral document gets a burst of checks from millions of different users. Which Zanzibar mechanisms help?"
    Consistent-hash forwarding sends all checks for that object to the same servers, where caches on
    both caller and callee absorb repeats. Timestamp quantization makes concurrent checks share
    snapshot timestamps and cache entries. The lock table coalesces identical in-flight checks. And
    hot-object detection makes Zanzibar read and cache all of that object's tuples at once instead of
    one storage lookup per user. Per-client and per-object limits keep the burst from starving others.

??? question "You are adopting SpiceDB or OpenFGA. What must your application do to avoid new enemy bugs?"
    After any permission change, or when saving content that should be protected by recent changes,
    keep the consistency token the service returns (a ZedToken in SpiceDB) with the content or
    session, and pass it on later checks so they are evaluated at least that fresh. Where the
    service offers only a stronger-consistency flag, use it for checks that follow recent ACL changes
    and accept the latency cost. Default, possibly stale, evaluation is fine for most other reads.

## Sources

- Pang et al. "Zanzibar: Google's Consistent, Global Authorization System." USENIX ATC 2019.
  [USENIX](https://www.usenix.org/conference/atc19/presentation/pang) ·
  [research.google](https://research.google/pubs/zanzibar-googles-consistent-global-authorization-system/)
- AuthZed. SpiceDB documentation, "Consistency" (ZedTokens).
  [authzed.com](https://authzed.com/docs/spicedb/concepts/consistency) ·
  [SpiceDB on GitHub](https://github.com/authzed/spicedb)
- OpenFGA documentation, "Query Consistency."
  [openfga.dev](https://openfga.dev/docs/interacting/consistency)
- CNCF. "OpenFGA Becomes a CNCF Incubating Project." November 2025.
  [cncf.io](https://www.cncf.io/blog/2025/11/11/openfga-becomes-a-cncf-incubating-project/)
