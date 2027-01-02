# Design an Authorization Service

!!! abstract "The problem in one minute"
    Build the service that answers "may this user do this action on this object?" for a SaaS product
    shaped like Google Drive or GitHub: organizations, teams, nested groups, folders, documents,
    repositories, sharing links and guests. Authentication tells you *who* the caller is;
    authorization decides *what* they may touch, and it runs on **every request**, often several times.
    That makes it a latency-critical, availability-critical dependency of every product surface, and a
    security boundary where one stale answer leaks a document to someone who was just removed. The
    design that works at scale keeps **relationships as data** in a Zanzibar-style tuple store,
    evaluates **conditions as policy** in a local engine such as Cedar or OPA, uses **consistency tokens**
    so that revocations are never ignored, and spends most of its engineering on caching, group
    indexing, "list what I can see" queries, audit, and the migration away from checks scattered
    through application code. The [Zanzibar paper page](../papers/zanzibar.md) explains Google's
    system; this page designs the product around those ideas.

## 1. Clarify the problem

| Question | Why it matters | Assumed answer |
|---|---|---|
| What kind of product? | Shapes the permission model | B2B collaboration SaaS: orgs, teams (nested), folders, documents, repositories, comments |
| How do users get access? | ReBAC vs RBAC | Direct shares, team membership, folder inheritance, org-wide roles, "anyone with the link", external guests |
| Any attribute conditions? | Policy engine needed? | Yes: org IP allowlists, "require MFA for confidential docs", time-limited guest access, data-classification rules |
| Custom roles per customer? | Multi-tenant schema | Yes for enterprise tenants ("Billing viewer", "Contractor") |
| Scale? | Sizing | ~100K tenant orgs, largest 300K users; 20M daily active users; ~10B protected objects |
| Latency target? | Architecture | Check p99 < 10 ms in-region, p50 < 2 ms; local policy decisions < 1 ms |
| Consistency requirement? | Hardest correctness property | A removed user must never see content added after the removal; revocations take effect everywhere within seconds |
| "Show me everything I can access"? | Reverse queries | Yes: search, recent files, folder listings must be permission-filtered |
| Audit and compliance? | Decision logging | Every grant and revoke attributable; "why was this allowed?" answerable for at least a year |
| Regions and residency? | Data placement | 3 regions; EU tenants' data, including their permission data, stays in the EU |
| Where do checks live today? | Migration | Scattered `if user.is_admin or doc.owner_id == user.id` checks in ~40 services |

## 2. Requirements

**Functional**

- `Check(subject, permission, resource, context)` returns allow or deny plus a consistency token; batch
  form for many resources.
- `LookupResources(subject, permission, type)`: paginated list of resources a subject can access.
- `LookupSubjects(resource, permission)`: who can access a resource (sharing dialogs, access reviews).
- Write and delete relationships atomically, with preconditions ("only if this tuple still exists").
- A versioned **schema** per product describing object types, relations and how permissions derive from
  them; validated before rollout.
- **Policies** for conditions and organization-wide rules (deny external sharing, require MFA).
- `Expand` and `Explain`: show the tree of usersets or the path that granted access.
- `Watch`: an ordered change stream of relationship writes for caches, indexes and audit.
- Decision and change audit logs, queryable by tenant admins.

**Non-functional**

- **Latency:** check p99 < 10 ms server-side in-region; authorization's share of a product request
  < 10% of its latency budget.
- **Availability:** 99.99% for the check path, higher than any product that depends on it. On failure,
  **fail closed**; never fail open.
- **Correctness:** no "new enemy" anomalies for protected content; revocations visible within a bounded
  staleness (5 s) for everything else; writers read their own writes.
- **Scale:** ~1.2M checks/s at peak, ~10¹⁰ to 10¹¹ tuples, ~20K tuple writes/s at peak.
- **Isolation:** no cross-tenant leakage; per-tenant quotas so one tenant's bulk job cannot degrade
  another's checks.
- **Auditability:** immutable logs of grants, revokes, schema and policy changes, and decisions.

**Out of scope:** authentication, SSO and token issuance (see [Authentication & SSO](auth-sso.md) and
[Security Architecture](../operations/security.md)), network-level policy, secrets management.

## 3. Back-of-the-envelope estimates

**Check traffic.** 20M daily active users each make ~200 product API calls per day:

$$
\frac{20 \times 10^6 \times 200}{10^5 \text{ s}} = 4 \times 10^4 \text{ API RPS average},\quad \approx 1.2 \times 10^5 \text{ at 3x peak}
$$

A single API call does about 10 checks on average: the object itself, its parent for breadcrumbs, a few
field-level or action checks for which buttons to render, and filtering of list pages. So:

$$
4 \times 10^4 \times 10 = 4 \times 10^5 \text{ checks/s average},\quad \approx 1.2 \times 10^6 \text{ checks/s at peak}
$$

For scale comparison, Zanzibar reported more than 10 million client queries per second
([paper page](../papers/zanzibar.md)), and Airbnb's Zanzibar-inspired Himeji grew from zero to 850K
entities per second in its first year with p99 latency of 12 ms
([Airbnb Tech Blog](https://medium.com/airbnb-engineering/himeji-a-scalable-centralized-system-for-authorization-at-airbnb-341664924574)).

**Relationship data.** 10B objects with ~3 tuples each (parent, owner, one share on average), plus group
memberships (20M active users × ~20 direct memberships, a few hundred million more):

$$
3 \times 10^{10} \text{ tuples} \times 100 \text{ B (row + primary index)} = 3 \text{ TB}
$$

A reverse index for lookups doubles it to ~6 TB, and three replicas make ~18 TB. That is a sharded
database, not a single box, but it is not exotic.

**Writes.** Users create ~10 objects per active day, each writing ~3 tuples:
\( 2 \times 10^8 \times 3 = 6 \times 10^8 \) tuples/day ≈ 6K writes/s average, ~18K/s at peak. Reads
outnumber writes by ~70:1.

**Cache and storage reads.** With a 95% hit rate in the check cache, 5% of 1.2M checks miss. A miss
fans out to ~3 storage reads on average (direct tuple, group hop, parent folder):

$$
1.2 \times 10^6 \times 0.05 \times 3 \approx 1.8 \times 10^5 \text{ storage reads/s}
$$

At ~20K indexed point reads/s per replica, that is ~9 replicas fully busy, so plan ~20–30 serving
replicas across shards and zones with headroom. Each point of hit rate is worth ~36K reads/s; Himeji's
cache tier targets a ~98% hit rate for this reason.

**Latency budget.** A product request with a 200 ms p99 budget gives authorization ~20 ms. Requests make
up to three *sequential* rounds of checks (load object, then check children, then render actions), so
each round gets **~6 ms**, and a round of parallel checks is as slow as its slowest check. The 10 ms
p99 in the requirements is therefore a ceiling, not the design point. One uncached check with a 4-hop
path (doc → folder → folder → team → user) at ~1.5 ms per indexed read is already 6 ms before tail
effects. Hence: parallel evaluation of branches, caching of intermediate results, and a flattened
group index.

**Decision logs.** 4 × 10⁵ decisions/s × 10⁵ s = 4 × 10¹⁰ decisions/day. At ~200 B each that is 8 TB/day
raw, under 1 TB/day compressed in columnar files. Logging every decision is affordable if it goes to a
[data lakehouse](data-lakehouse.md), not to a search cluster.

## 4. API design

The data plane is gRPC (HTTP shown for readability). Every response carries a **consistency token**.

```http
POST /v1/check
{ "subject": "user:alice", "permission": "edit", "resource": "doc:d_81",
  "context": { "ip": "203.0.113.7", "mfa": true },
  "consistency": { "at_least_as_fresh": "ct_9f2..." } }
-> 200 { "decision": "ALLOW", "token": "ct_a71...", "decision_id": "dec_5c1..." }

POST /v1/check:batch          { "subject": "user:alice", "permission": "view",
                                "resources": ["doc:d_1", "doc:d_2", "..."] }  -> per-item decisions
POST /v1/lookup-resources     { "subject": "user:alice", "permission": "view",
                                "resource_type": "doc", "page_size": 100, "cursor": "..." }
POST /v1/lookup-subjects      { "resource": "doc:d_81", "permission": "view", "subject_type": "user" }

POST /v1/relationships:write
{ "updates": [ { "op": "TOUCH",  "tuple": "doc:d_81#viewer@team:t_9#member" },
               { "op": "DELETE", "tuple": "doc:d_81#editor@user:bob" } ],
  "preconditions": [ { "must_exist": "doc:d_81#owner@user:alice" } ] }
-> 200 { "token": "ct_a72..." }   | 409 precondition failed

POST /v1/explain   { "subject": "user:alice", "permission": "edit", "resource": "doc:d_81" }
-> { "decision": "ALLOW", "path": ["doc:d_81#parent", "folder:f_3#editor", "team:t_9#member", "user:alice"] }

GET  /v1/watch?since=ct_a70...          (server stream of ordered tuple changes)
PUT  /v1/schema    (validate, dry-run diff against sampled checks, then publish a new version)
```

**Schema.** Each product declares types, relations and permissions. The syntax below is illustrative,
modeled on SpiceDB's schema language: `+` is union, `-` is exclusion, `->` follows a relation to
another object and evaluates a permission there (Zanzibar's `tuple_to_userset`).

```text
definition user {}

definition team {
  relation member: user | team#member            // nested teams
}

definition org {
  relation admin:  user
  relation member: user | team#member
}

definition folder {
  relation parent: folder | org
  relation owner:  user
  relation editor: user | team#member
  relation viewer: user | team#member | org#member | user:*      // user:* = any user (link sharing)
  permission edit = owner + editor + parent->edit
  permission view = edit + viewer + parent->view
}

definition doc {
  relation parent: folder
  relation owner:  user
  relation editor: user | team#member
  relation viewer: user | team#member | org#member | user:*
  relation blocked: user
  permission edit = (owner + editor + parent->edit) - blocked
  permission view = (edit + viewer + parent->view) - blocked
}
```

**Policies** cover what relationships cannot: attributes of the request and of the organization. In
Cedar, a `forbid` that matches overrides any `permit`, and a request with no matching `permit` is
denied ([Cedar authorization](https://docs.cedarpolicy.com/auth/authorization.html)). Because
relationships grant access in this design, the policy tier is a guardrail: one blanket `permit` plus
org-level `forbid` rules such as:

```text
// Illustrative Cedar policies: the relationship check grants; policies can only take away.
permit (principal, action, resource);

// Confidential docs need MFA, whatever the relationships say.
forbid (principal, action == Action::"view", resource)
when { resource.classification == "confidential" && !context.mfa };
```

## 5. Data model

**Tuples are the source of truth.** One row per relationship, versioned for snapshot reads:

| Column | Example | Notes |
|---|---|---|
| `tenant_id` | `org_42` | Leading key component everywhere; enforces isolation and drives sharding |
| `resource_type`, `resource_id`, `relation` | `doc`, `d_81`, `viewer` | Forward lookup key |
| `subject_type`, `subject_id`, `subject_relation` | `team`, `t_9`, `member` | A userset when `subject_relation` is set |
| `caveat`, `caveat_context` | `ip_allowlist`, `{...}` | Optional condition evaluated at check time |
| `created_at_txn`, `deleted_at_txn` | commit positions | MVCC: a tuple is visible at snapshot T if created ≤ T < deleted |

Indexes and companions:

- **Forward index** `(tenant, resource_type, resource_id, relation, subject...)`: "who is a viewer of
  doc d_81?", the access pattern of `Check` and `Expand`.
- **Reverse index** `(tenant, subject_type, subject_id, subject_relation, resource_type, relation)`:
  "which teams is alice in?", "which docs list team t_9?", the access pattern of `LookupResources` and
  the group index builder.
- **Changelog** `(tenant_shard, commit_position) → tuple delta`, written in the same transaction: feeds
  Watch, caches, the group index, search ACL indexing and audit.
- **Schema and policy registry:** versioned documents; every decision records the versions it used.

**Store choice.** Zanzibar stores tuples in Spanner because Google's objects have no tenant boundary and
are accessed from anywhere. A B2B SaaS product has a natural boundary: almost every check stays inside
one tenant. So the decision here is **tenant-homed cells**: each tenant's tuples live in one home region
in a sharded relational store (PostgreSQL or a distributed SQL database), sharded by `tenant_id` with
large tenants split further by `resource_id` hash. Other regions hold asynchronous read replicas. This
gives strongly consistent writes and cheap consistency tokens (the commit positions of the tenant's
shards, usually just one) without global consensus on every write. The cost is cross-region write latency for users
far from their tenant's home, and an explicit design for cross-tenant sharing (section 7.7). See
[multi-region and cells](../patterns/multi-region-cells.md) and [partitioning](../building-blocks/partitioning.md).

```mermaid
erDiagram
    TENANT ||--o{ RELATION_TUPLE : "owns"
    TENANT ||--o{ CHANGELOG_ENTRY : "orders"
    SCHEMA_VERSION ||--o{ DECISION_LOG : "evaluated with"
    POLICY_VERSION ||--o{ DECISION_LOG : "evaluated with"
    RELATION_TUPLE {
        string tenant_id
        string resource_type
        string resource_id
        string relation
        string subject_type
        string subject_id
        string subject_relation
        string caveat
        bigint created_at_txn
        bigint deleted_at_txn
    }
    CHANGELOG_ENTRY {
        string tenant_shard
        bigint commit_position
        string op
        string tuple
    }
    SCHEMA_VERSION {
        string product
        int version
        string definition
        timestamp published_at
    }
    POLICY_VERSION {
        string tenant_id
        int version
        string bundle_hash
    }
    DECISION_LOG {
        string decision_id
        string subject
        string resource
        string permission
        string decision
        string token
        int schema_version
        int policy_version
    }
```

## 6. High-level design

```mermaid
flowchart LR
    APP["Product service<br/>authz SDK + local cache"]
    PDP["Local policy engine<br/>sidecar, Cedar or OPA"]
    GW["Check routers<br/>consistent hash by object"]
    CACHE["Check cache tier<br/>keyed by snapshot"]
    GIDX["Group index<br/>flattened memberships"]
    DB[("Tuple store<br/>tenant-homed shards")]
    REP[("Read replicas<br/>other regions")]
    WATCH["Watch service<br/>ordered changelog"]
    SRCH["Search ACL indexer"]
    AUD["Decision and change logs<br/>to the lakehouse"]
    CP["Control plane<br/>schema, policies, bundles"]

    APP -->|"conditions, coarse rules"| PDP
    APP -->|"Check, Lookup"| GW
    GW --> CACHE
    CACHE --> GIDX
    CACHE --> DB
    CACHE --> REP
    APP -->|"WriteRelationships"| DB
    DB --> WATCH
    WATCH --> GIDX
    WATCH --> SRCH
    GW --> AUD
    WATCH --> AUD
    CP --> PDP
    CP --> GW
```

**Check path.** The product service calls its SDK. The SDK first evaluates **local policies** in a
sidecar (or in-process library) for anything decidable from the request: token scopes, org settings,
IP allowlists, MFA. That costs well under a millisecond and needs no network call. For object-level
questions the SDK checks a small in-process cache, then calls a **check router**, which forwards the
request by consistent hashing on the resource ID so that sub-checks on the same object land on the same
cache node ([consistent hashing lab](../labs/consistent-hashing.md)). The cache node picks an evaluation
snapshot no older than the caller's token, resolves the permission's rewrite tree in parallel, uses the
**group index** for "is user U in team T, transitively?", reads tuples from the nearest replica that
has caught up to the snapshot, caches every intermediate result, and returns the decision with a new
token. The decision is logged asynchronously.

**Write path.** A sharing change calls `WriteRelationships` on the tenant shard that owns the object
(for most tenants, their only shard) in the home region. Tuples and a
changelog entry commit in one transaction, and the response returns a token encoding the commit
positions. The changelog feeds the Watch service, which updates the group index, the search ACL index
and the audit log in commit order. The check cache is not invalidated by these events (section 7.2).

**The new-enemy flow.** The sequence below is the contract between the product and the service. It is the
Zanzibar zookie protocol adapted to tokens issued by a tenant's home shards
([SpiceDB recommends](https://authzed.com/docs/spicedb/concepts/consistency) storing such tokens in the
application's database next to the protected content).

```mermaid
sequenceDiagram
    participant A as Alice (owner)
    participant P as Docs service
    participant Z as Authz service
    participant D as Docs DB
    participant B as Bob (removed)
    A->>P: remove Bob from doc d_81
    P->>Z: WriteRelationships DELETE viewer Bob
    Z-->>P: ok, token T1
    A->>P: save new confidential paragraph
    P->>Z: Check Alice edit d_81, fully consistent
    Z-->>P: ALLOW, token T2 (T2 after T1)
    P->>D: write content version 7 with token T2
    B->>P: open doc d_81
    P->>D: read version 7 and token T2
    P->>Z: Check Bob view d_81, at least as fresh as T2
    Note over Z: replica lags behind T2, so wait briefly or forward to the home shard
    Z-->>P: DENY
    P-->>B: 403
```

## 7. Deep dives

### 7.1 Choosing the model: roles, attributes, relationships and policy engines

[Security Architecture](../operations/security.md) defines RBAC, ABAC and ReBAC. The design question here
is what each costs **inside an authorization service**: where the facts live, how expensive a check is,
whether "list what I can see" is answerable, and whether you can analyze the policy.

| Approach | Facts live in | Check cost | "List what U can see" | Analyzability | Breaks down when |
|---|---|---|---|---|---|
| RBAC (roles per org or resource) | Role-binding table | One or two lookups | Easy per role | High | Per-object sharing; roles explode into "editor of folder X" |
| ABAC with a general policy engine (OPA/Rego) | Request input plus data loaded into the engine | Microseconds to ~1 ms in memory | Hard: needs partial evaluation into a query | Medium; Rego is a general language | Facts are huge and change constantly (who is in which group, which folder holds which doc) |
| ABAC with an analyzable language (Cedar) | Entities passed with each request | Fast; bounded evaluation with no loops | Hard for the same reason | High: Cedar was designed for automated reasoning; its semantics are formalized in Lean, with key properties proved | Same data problem: the caller must supply the relevant entities |
| ReBAC (Zanzibar-style tuples + rewrites) | Central tuple store | Graph walk: 1–N reads, cached | Yes, via reverse index or Expand + Watch | High: rules are small set algebra | Pure attribute conditions (time, IP, MFA) and rules over arbitrary attributes |

The decisive issue is **data, not language**. A policy engine is fast because it evaluates over data in
memory. OPA's own guidance gives a decision budget "in the order of 1 millisecond" for microservice API
authorization and warns that data loaded as raw JSON costs about 20x its serialized size in memory: its
example of 10,000 ACL-style rules uses about 130 MB and 100,000 rules about 1.1 GB
([OPA policy performance](https://www.openpolicyagent.org/docs/policy-performance)). Its options for
external data range from baking it into tokens (stale until the next login), to bundles that OPA pulls
periodically (the docs' example adds up to a 7-minute lag), to pushing data through OPA's API, to
calling out during evaluation, which reintroduces network latency and availability coupling
([OPA external data](https://www.openpolicyagent.org/docs/external-data)). Ten billion share
relationships cannot be shipped to every sidecar.

**Decision: a hybrid with a clear split of responsibility.**

- **Relationships are data** in the central tuple store: ownership, sharing, team and org membership,
  folder hierarchy, custom-role bindings. They change with user actions and must be consistent.
- **Policies are code** evaluated locally by a policy engine against the request and small, slowly
  changing data (org settings, classification labels, token claims). They change with admin and
  security decisions, are reviewed like code, and ship as signed bundles.
- **Small per-relationship conditions** (a guest share that expires on a date) attach to the tuple as a
  caveat, evaluated during the graph walk. SpiceDB's caveats and OpenFGA's conditions both use CEL
  expressions for this, and SpiceDB returns a "conditional" result listing missing context instead of
  guessing ([SpiceDB caveats](https://authzed.com/docs/spicedb/concepts/caveats),
  [OpenFGA conditions](https://openfga.dev/docs/modeling/conditions)).
- **Combining rule:** allow only if the relationship check allows **and** no policy forbids. This is the
  same "explicit deny wins" rule AWS IAM uses across policy types
  ([IAM evaluation logic](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_evaluation-logic.html)),
  and it makes org-wide guardrails (no external sharing, MFA for confidential data) impossible to
  bypass with a share.

Why Cedar rather than Rego for the local tier: Cedar's semantics are deliberately narrow (permit and
forbid, default deny, no loops), policies are validated against a schema at write time, and its authors
built it so that tools can answer questions like "does this refactoring change who is allowed?"
([Cutler et al., OOPSLA 2024](https://arxiv.org/abs/2403.04651)). Rego is the better choice when the
same engine must also cover Kubernetes admission, infrastructure and CI policy, where OPA is the common
standard. Either way the policy tier must be **total and fail-safe**. Cedar's rule is *skip on error*:
a policy whose evaluation errors is ignored and reported in the diagnostics, so one broken policy
cannot deny everything. For a guardrail tier that cuts both ways: a `forbid` that errors (say,
`context.mfa` is missing) is skipped, and the request is allowed. Validate policies against a schema
that makes such context required, and have the enforcement point **deny when the diagnostics report an
error in any `forbid`** ([Cedar authorization](https://docs.cedarpolicy.com/auth/authorization.html)).

### 7.2 Consistency: tokens, snapshots and revocation

The new-enemy problem (a removed user sees content added after the removal) is explained on the
[Zanzibar page](../papers/zanzibar.md). Product teams face a concrete menu of options:

| Option | How | Latency | Safety |
|---|---|---|---|
| Always fully consistent | Every check reads the home shard primary | Cross-region RTT (70–150 ms) for remote users; primary load | Safe; expensive |
| Default staleness only | Read a replica or cache, accept a few seconds of lag | Fast | Unsafe window: exactly the new-enemy bug |
| Consistency token with the content | Store the token from a content-change check with each content version; later checks must be at least as fresh | Fast in steady state; slow only right after a change | Safe for protected content |
| Session token | The writer's session carries the token from its last ACL write | Fast | Gives read-your-writes for the actor, not protection for others |

**Decision:** tokens for content, session tokens for actors, bounded staleness for everything else.

1. **Content writes** do a fully consistent check and store the returned token with the content
   version (one extra column in the product database). Reads of that content pass the token.
2. **ACL writes** return a token; the sharing UI keeps it in the user's session so the person who just
   shared or revoked sees the result immediately.
3. **Everything else** (list badges, "shared with me" counts, search snippets) uses the default
   staleness, bounded at 5 s and monitored. Each surface's owner decides explicitly which tier it is in.

**Evaluating at a snapshot.** A token encodes the commit position of **every shard of the tenant** at
the moment it was issued: one number for most tenants, a short vector for a whale split across shards.
Recording only the shard the doc lives on is not enough: Bob's access may run through a team on
another shard, and his removal from that team must be covered too. (Zanzibar avoids the vector because
Spanner gives one global timestamp.) A replica that has applied at least those positions can evaluate
locally. If it has not, the server waits a few milliseconds for replication, then forwards to the home
shard. In steady state replicas lag by well under a second, so only checks issued right after a change
pay the extra cost. Zanzibar measured the same pattern: checks with tokens older than 10 seconds
outnumbered fresher ones by about two orders of magnitude.

**Caches keyed by snapshot need no invalidation, under conditions.** A check result computed at
snapshot T is correct forever *for snapshot T*. Zanzibar puts the snapshot timestamp in its cache keys
and rounds evaluation timestamps up to a coarse granularity (1 or 10 s) so that concurrent checks share
entries. Here each home shard publishes a checkpoint position every second; a request is evaluated at
the newest checkpoint its replica has applied, or, if it carries a token, at the first checkpoint at
or after the token (waiting for it if needed). Entries never become wrong; they stop being requested
and are evicted by LRU. That sidesteps the hardest problem in [caching](../building-blocks/caching.md),
but only if:

- **Everything the result depends on is in the key or fixed by it:** the snapshot, the schema version,
  and the caveat context. Results that depend on request context (IP, time) are either keyed by it or
  not cached.
- **Every input is read at that same snapshot**, including the group index. Zanzibar's Leopard index
  merges an incremental layer of updates up to the query timestamp on top of its offline index for this
  reason.
- **Freshness comes from choosing the snapshot**, not from the cache. A stale-but-valid entry is still
  served to any request whose chosen snapshot is that old, so the staleness bound is the checkpoint
  interval plus replica lag.

The SDK's TTL cache, policy bundles and the search ACL index meet none of these conditions; they are
bounded by TTLs and re-checks instead. The alternative is invalidation from change events. Himeji's
cache is invalidated by mutation notifications that Airbnb's SpinalTap change-data-capture system
publishes over Kafka ([InfoQ summary](https://www.infoq.com/news/2021/05/airbnb-himeji)). Any scheme
of that kind leaves a window between the commit and the invalidation in which a revoked grant can
still be served; this is our inference about the general approach, not a reported Himeji incident.

**Revocation guarantees, stated precisely.** For content checked with a token: never stale with respect to
changes that preceded the content. For everything else: stale by at most the replica lag plus the
checkpoint interval (target p99 under 5 s), with lag alerts. Sessions and tokens issued by the identity
provider are a separate revocation problem: a fired employee's access token may still be valid for its
remaining lifetime, so short token lifetimes plus server-side session revocation matter as much as the
authorization service.

### 7.3 Evaluation, caching, group indexing and hot spots

**Evaluating a check.** The schema turns `doc#view` into an expression tree: union of direct viewers,
`edit`, and `parent->view`, minus `blocked`. The evaluator dispatches all leaves concurrently, short-circuits
a union on the first match and an intersection on the first miss, enforces a **maximum depth** (for
example 50 hops) and detects cycles, which arise naturally when team A contains team B and someone adds
A as a member of B. An *allow* through an exclusion (`- blocked`) needs both sides evaluated (the base
true, `blocked` false), so keep exclusions near the leaves where they are cheap.

**Three cache levels.**

| Level | What | TTL / key | Hit rate role |
|---|---|---|---|
| SDK in-process | Recent `(subject, permission, resource)` results | ~1–5 s, only for checks without a fresher token | Absorbs repeated checks within one request burst |
| Check cache tier | Final and **intermediate** results (`folder:f_3#view@user:alice`) | Key includes checkpoint snapshot and schema version | Most of the 95–98% hit rate; intermediate results are shared across many docs in the same folder |
| Group index | Flattened group membership | Updated from Watch at commit positions | Turns deep nesting into one lookup |

Coalesce concurrent identical requests on a cache node (one in-flight computation per key, others wait),
the same defense as memcache leases in [TAO & Memcache](../papers/tao-memcache.md). Hedge storage reads
to a second replica after a percentile-based delay, but do not hedge whole checks: their cost varies too
much ([resilience patterns](../patterns/resilience.md), [tail latency lab](../labs/tail-latency.md)).

**Group index (Leopard-style).** Nested teams make checks deep. The Zanzibar paper's Leopard index
precomputes two set families so membership becomes one set intersection. Applied here:

- `MEMBER_OF(user)`: teams a user belongs to **directly**.
- `DESCENDANTS(team)`: all teams nested under a team, at any depth, including itself.
- User U is in team T if `MEMBER_OF(U) ∩ DESCENDANTS(T)` is non-empty.

Why this split and not "all teams a user is in, transitively"? Write amplification. Suppose team
*Contractors* (10,000 members) is added under *Engineering*, which has 5 ancestor teams. A fully
flattened user-to-team index must update 10,000 × 6 = 60,000 entries. The split index updates only
`DESCENDANTS` of *Engineering* and its 5 ancestors: 6 set insertions (each inserting *Contractors* and its
descendants). Membership changes of a single user touch only that user's `MEMBER_OF` set. The cost moves
to the `DESCENDANTS` side: one nesting change touches (ancestors) × (descendants of the moved team)
entries, which is why Zanzibar notes that one tuple change can produce tens of thousands of Leopard
index events. Removal is harder than insertion because a team can be reachable along several paths;
keep a path count per (ancestor, descendant) pair, or recompute the affected sets, rather than deleting
blindly. Size, assuming ~50M registered users who each directly belong to ~20 teams:
\( 5 \times 10^7 \) × 20 × 8 B ≈ 8 GB of `MEMBER_OF` entries across all tenants, sharded by tenant and
held in memory.

**Hot spots and their fixes.**

| Hot spot | Symptom | Fix ([hot keys lab](../labs/sharding.md)) |
|---|---|---|
| "Anyone with the link" doc goes viral | Millions of distinct users check one object | Model as a wildcard subject `user:*` (one tuple, not millions); the router pins the object to a node, which prefetches all of its tuples once. Keep wildcard grants out of `LookupResources` and search, or every public doc lands in every user's lists and the link stops being needed |
| "All employees" org group with 300K members | Every check in a tenant touches it | Do not expand it: `org#member` resolves from the user's own membership tuple (one reverse lookup), never by enumerating members |
| Folder with 500K documents | Every doc check walks `parent->view` to it | Intermediate result `folder#view@user` is cached once per user and shared by all docs |
| One tenant runs a bulk export | Floods its shard and cache nodes | Per-tenant and per-caller quotas in cpu-time, concurrency caps per object, admission control ([multi-tenancy](../patterns/multi-tenancy.md)) |
| Huge ACL fan-out write (share a 1M-doc folder) | None, if inheritance is used | Inherit through `parent->`; never copy the grant onto each document |

### 7.4 "List what I can see": lookup and filtering

`Check` answers yes or no for one object. Search results, folder listings and "recent files" need the
reverse: which of millions of objects can this user see? Four strategies:

| Strategy | How | Good when | Bad when |
|---|---|---|---|
| Post-filter | Product fetches candidates, then batch-checks them and drops denials | User can see most candidates (folder listing) | Sparse access: search returns 10,000 hits, user may see 3, and you check pages until you fill one |
| `LookupResources` | Authz service walks the graph backwards from the user | Small result sets ("my teams", "shared with me") | Large sets: OpenFGA bounds ListObjects by default to a 3 s deadline and 1,000 results ([relationship queries](https://openfga.dev/docs/interacting/relationship-queries)) |
| Pre-filter in the search index | Index each doc with the principals allowed to view it (users, teams, org, ancestor folders); query adds `allowed IN user's principals` | Full-text search over large corpora | Index updates fan out when a folder share changes; index is eventually consistent |
| Policy partial evaluation | Compile the policy for a known user into a database filter (OPA supports partial evaluation) | Attribute rules over columns the product DB already has | Deep relationship graphs |

**Decision: choose per surface, and always re-check the final page.** Search uses the pre-filtered index:
each document stores its ancestor folder IDs and its direct principals; at query time the service
expands the user's principals (user ID, flattened teams from the group index, org, and the folders
granted to those principals, capped) and the search engine filters on them
([search](../building-blocks/search.md)). Folder listings post-filter with batch checks because density
is high. "Shared with me" uses `LookupResources` over the reverse index. The final page of results is
always batch-checked against the authoritative service before display, so a stale index can only
*hide* an item for a few seconds or return a candidate that the re-check drops; it can never leak one.
That is the fail-closed property that makes an eventually consistent index acceptable. (Hit counts and
facets computed inside the index are not re-checked, so do not show exact counts where the existence
of a document is itself sensitive.)

### 7.5 Where decisions run: library, sidecar or central service

| Placement | Latency | Data available | Freshness | Operational cost | Use for |
|---|---|---|---|---|---|
| In-process library | ~µs | Request + bundle | Bundle lag (seconds to minutes) | SDK per language, upgrades | Token scopes, org settings, simple roles |
| Sidecar or host daemon | ~0.1–1 ms (localhost) | Request + bundle | Same | One more process per pod | Polyglot fleets; same rules as library |
| Central service | ~1–10 ms (network + graph) | Everything, consistent | Snapshot with tokens | A critical tier-0 service | Object-level and relationship checks |
| Edge or gateway | ~µs at the gateway | Token claims, route | Token lifetime | Cheap | Coarse checks only; cannot see objects |

OPA's documentation frames the same options: integrate "as a sidecar, host-level daemon, or library"
([OPA philosophy](https://www.openpolicyagent.org/docs/philosophy)), with policy and data cached in
memory and refreshed as bundles that OPA polls with ETags or long polling, and can persist to disk so it
starts from the last activated bundle when the bundle server is unreachable
([OPA bundles](https://www.openpolicyagent.org/docs/management-bundles)).

**Decision.** Gateway for authentication and coarse scope checks; local engine (sidecar or library)
for policies; central relationship service for object checks, called from the **data-owning service**,
not from every presentation layer. Airbnb learned this the hard way: checks in presentation services were
duplicated and hard to manage, so they moved checks into data services backed by the central Himeji
system
([Airbnb Tech Blog](https://medium.com/airbnb-engineering/himeji-a-scalable-centralized-system-for-authorization-at-airbnb-341664924574),
[InfoQ summary](https://www.infoq.com/news/2021/05/airbnb-himeji)).
Enforcing at the data service also closes the OWASP API Top 10's first item, broken object level
authorization, where an API trusts an object ID from the client without checking ownership
([OWASP API1:2023](https://api-security.owasp.org/editions/2023/en/0xa1-broken-object-level-authorization)).
Add database row-level security as a backstop for tenant isolation; in PostgreSQL, enabling it with no
policy defaults to deny, and table owners bypass it unless you `FORCE` it
([PostgreSQL row security](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)).

**When the central service is unreachable.** Fail closed, but degrade deliberately:

- Denies are always honored, cached or not.
- Cached *allows* for read-only actions may be served up to a hard maximum age (say 60 s), and only
  when the request carries no token newer than the cached entry; writes, sharing changes and admin
  actions fail closed. Be explicit that this means a revocation from the last 60 s may not apply
  during the outage; that is the price security signs off on.
- Policy evaluation continues from the last good bundle.
- Product surfaces show "temporarily unavailable" rather than empty lists, so users do not conclude their
  files were deleted.

Never let a client library default to "allow" on timeout. A timeout that becomes an allow converts an
availability incident into a security incident.

### 7.6 Audit and explainability

Three questions arrive from customers, auditors and on-call engineers:

1. **"Who has access to this?"** `LookupSubjects` at the current snapshot, grouped by path (direct, via
   team, via folder, via link). This powers sharing dialogs and periodic access reviews.
2. **"Why was Bob allowed to open this on March 3?"** The decision log records `decision_id`, subject,
   resource, permission, result, token (snapshot), schema version, policy bundle revision, caller service
   and latency. OPA's decision logs carry similar fields, including the bundle revisions used, and
   support masking sensitive input fields before upload
   ([OPA decision logs](https://www.openpolicyagent.org/docs/management-decision-logs)). `Explain`
   re-evaluates at the recorded snapshot and returns the path. MVCC keeps old tuple versions only within
   a garbage-collection window (days), so older explanations replay the changelog archived in the
   lakehouse.
3. **"Who granted it?"** The change log records actor, tool, reason and request ID for every tuple write.
   Grants made by automation (an HR sync adding someone to a team) name the automation and its source
   event.

Logging every allow is ~1 TB/day compressed (section 3), affordable in columnar storage. If you must
sample, sample allows of low-sensitivity resources, never denies, writes, or anything touching resources
labeled sensitive.

### 7.7 Multi-tenant schema design

- **One schema per product, not per tenant.** Customer-specific roles are **data**: a `role` object with
  relations to permissions, and role bindings as tuples (`folder:f_3#binding@role_binding:rb_1`,
  `role_binding:rb_1#role@role:billing_viewer`, `role_binding:rb_1#subject@team:t_9#member`). Forking the
  schema per tenant multiplies validation, caching and migration work by the number of tenants.
- **Tenant ID in every key**, checked by the API: a traversal may not leave the tenant except through an
  explicit guest principal. External guests are represented inside the resource tenant as
  `guest:<tenant>/<external id>`, linked to their home identity, so a check never needs to read another
  tenant's shard.
- **Whales** (the 300K-user tenant) get dedicated shards and cache capacity; small tenants pool. Moving a
  tenant between shards uses the changelog: copy, catch up, cut over with a brief write pause
  ([multi-tenancy](../patterns/multi-tenancy.md)). Tokens carry a placement epoch, and a token from the
  old placement is satisfied by any snapshot of the new one taken after the cut-over.
- **Schema changes are migrations.** Adding a permission is safe; changing what an existing permission
  means is not. Publish a new schema version, dry-run it against a sample of recent logged checks, and
  report every decision that would flip before rollout.

### 7.8 Migrating from checks in application code

Most teams start with authorization written inline. The migration is the riskiest part of the project
because a mistake either locks customers out or leaks data.

```mermaid
stateDiagram-v2
    [*] --> Inventory
    Inventory --> Modeled: schema covers every check found
    Modeled --> Backfilled: tuples built from source tables
    Backfilled --> DualWrite: services write tuples on every change
    DualWrite --> Shadow: both decisions computed, old one enforced
    Shadow --> Shadow: fix model or data, mismatch rate falls
    Shadow --> Enforced: mismatch below threshold per endpoint
    Enforced --> Cleaned: old code and columns removed
    Cleaned --> [*]
```

1. **Inventory** every check: grep for role and owner comparisons, list endpoints, classify by resource.
2. **Model** the schema so that every existing rule is expressible; record deliberate behavior changes.
3. **Backfill** tuples from database snapshots with a shared batch job, so each service owner only
   describes how their rows map to tuples. Himeji built tooling on Airflow and Spark for porting
   existing permission data.
4. **Dual-write** going forward, through the transactional outbox or CDC so a crash cannot leave the
   tuple store behind the source of truth ([event-driven patterns](../patterns/event-driven.md)).
5. **Shadow mode:** compute the new decision alongside the old one, enforce the old one, and log
   mismatches with both explanations. Mismatches are either data bugs (missed backfill, missed dual
   write), model bugs, or latent bugs in the old code that the new model fixes.
6. **Enforce per endpoint behind a flag**, ramping by percentage with the old path as instant fallback
   ([feature flags](feature-flags.md)).
7. **Delete** the old checks and the denormalized columns they read, or they will drift.

The order matters: shadow mode against real traffic is what makes the cut-over boring.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks first |
|---|---|---|---|
| v1 | One app, thousands of users | Library in the monolith; owner and role columns; a few shared helper functions | Rules duplicated across endpoints; no sharing model; "who can access X?" unanswerable |
| v2 | Tens of services, millions of users | Central check service with a tuple store in one region, schema, SDK cache, audit log | Deep nested teams make checks slow; list pages do hundreds of checks; one region |
| v3 | 20M DAU, ~1M checks/s | Tenant-homed cells across 3 regions, read replicas, snapshot-keyed cache tier, group index, consistency tokens, search ACL index, local policy engine | Hot objects and whale tenants; index fan-out on big folder shares; schema governance across many product teams |
| v4 | Platform for many products | Self-service schema reviews, decision dry-runs, access-review product, per-tenant policy authoring, cross-tenant guest federation | Organizational: who owns the shared schema and how changes get reviewed |

The first thing to break is rarely throughput. It is **correctness of the model**: an inheritance rule
nobody intended, a team nested in itself, a migration that missed one table. Invest early in
explainability and shadow comparisons.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Replica lag grows | Default-staleness checks miss recent revokes; token checks slow down | Lag per replica, rate of forwarded checks | Route to caught-up replicas, shed default-staleness traffic to cache, alert at a lag SLO |
| Check service overloaded | Product latency rises, then timeouts | p99, queue depth, per-tenant usage | Admission control and per-tenant quotas, request coalescing, cached-allow grace for reads only |
| Client treats timeout as allow | Data leak during an outage | SDK conformance tests, fault injection | SDK fails closed by construction; no configuration knob to change it |
| Cache bug serves stale allows after revoke | New-enemy exposure | Canary checks that revoke then re-check; sampled re-evaluation against storage | Snapshot- and schema-keyed cache entries; tokens on protected content |
| Group cycle or explosive nesting | Deep or infinite evaluation | Depth-limit hits, evaluation time histogram | Cycle detection on write, max depth, group index |
| Bad schema or policy published | Mass lockout or mass over-grant | Dry-run diff on logged checks, error rate after rollout | Staged rollout of schema and bundles, instant rollback to previous version |
| Dual-write gap during migration | Old and new decisions diverge | Shadow mismatch dashboard | Outbox or CDC, periodic reconciliation of tuples against source tables |
| Search ACL index lags a revoke | Item appears in results briefly | Index lag metric | Final-page re-check against the authoritative service |
| Viral public object | Hot node, cache stampede | Per-key QPS | Wildcard tuple, prefetch, coalescing, replicate hot keys |
| Home region of a tenant lost | Writes for that tenant fail; reads continue on replicas | Region health | Reads at bounded staleness, writes fail closed; promote a replica with fencing per runbook. Replicate synchronously across zones inside the home region, because promoting an asynchronous cross-region replica can lose acknowledged writes, including revocations; treat that as a security event and re-apply them |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why / when to switch |
|---|---|---|---|
| Permission model | ReBAC tuples + local policies + tuple caveats | Pure RBAC; pure policy engine | RBAC cannot express per-object sharing; a policy engine cannot hold 10¹⁰ relationships in memory |
| Store | Tenant-homed sharded SQL with replicas | Globally consistent database (Spanner-like) | Choose global when objects have no tenant home and are shared across the world (Zanzibar's case) |
| Consistency | Tokens for content, bounded staleness elsewhere | Fully consistent every check | Fully consistent costs cross-region latency on every check for remote users |
| Cache invalidation | Snapshot-keyed entries | Invalidate on change events | Invalidation is simpler to build but has a race window; snapshot keys cost some hit rate |
| Lists | Per-surface: pre-filtered index, lookup, post-filter, always re-check | One mechanism for everything | No single strategy is efficient at both high and low access density |
| Build vs buy | Build on the Zanzibar model, or adopt SpiceDB / OpenFGA | Managed services (e.g., Amazon Verified Permissions, which uses Cedar) | Open-source and managed options are good until scale, residency or deep integration dominate |
| Check API | Own API shaped like section 4 | The OpenID [AuthZEN Authorization API 1.0](https://openid.net/specs/authorization-api-1_0-final.html) (final, January 2026) | When third-party gateways or apps must call your decision service, or you want to swap engines; consistency tokens then travel in the request context |
| Placement | Central for relationships, local for policies | Everything local | Local data goes stale and cannot be complete; everything central costs a network hop for trivial rules |

!!! tip "Principal's lens"
    - **Authorization is a product, not a library.** Its users are every engineering team, every tenant
      admin and every auditor. Budget for schema reviews, explain tooling and access reviews, not just
      the check path.
    - **Fail closed, and design the degraded mode on purpose.** "Deny everything" during an outage is an
      outage; "allow on timeout" is a breach. The bounded cached-allow grace for reads is a deliberate
      middle that security and product sign off on together.
    - **Name the consistency contract per surface.** Teams will default to the fast path. Make the
      token-carrying path easy (one SDK call) and make the choice visible in code review.
    - **The migration is the project.** Most of the risk and most of the calendar time is moving 40
      services off inline checks, not building the service. Shadow mode with mismatch triage is
      non-negotiable.
    - **Keep schema and policy ownership centralized but contributions open.** A product team can add
      a permission; only a reviewed change can redefine what an existing one means.

## 11. Interview follow-ups

??? question "Why not just put roles in the JWT and check them in each service?"
    Roles in tokens work for coarse, slowly changing rights ("billing admin"), and you should use them
    there. They cannot express per-object sharing (a token cannot list every document you can see),
    they go stale until the token expires, and they grow the token on every request. Object-level
    access needs a check against current relationship data at the data-owning service.

??? question "Alice removes Bob from a folder and then uploads a sensitive file into it. How do you guarantee Bob can't open it?"
    The upload does a fully consistent check and stores the returned token with the file version.
    Bob's later check must be evaluated at a snapshot at least as fresh as that token. The token
    records the current position of every shard of the tenant, taken after his removal was
    acknowledged, so the snapshot includes the removal whichever shard it landed on. If the nearest
    replica is behind, the check waits briefly or is forwarded to the home region.

??? question "A search returns 10,000 matches but the user can only see 4. How do you avoid checking all 10,000?"
    Filter inside the search engine: index each document with its allowed principals and ancestor
    folders, expand the user's principals (user, flattened teams, org, granted folders), and filter
    on them in the query. Then batch-check only the final page against the authoritative service, so
    index lag can never leak a document.

??? question "How do you check membership in deeply nested teams quickly, and what does adding a big team cost?"
    Keep a Leopard-style index: each user's direct teams and each team's descendants at any depth.
    Membership is a set intersection. Adding a 10,000-member team under a team with 5 ancestors
    updates 6 descendant sets instead of 60,000 user entries, because user sets store only direct
    memberships. Removals need a path count per (ancestor, descendant) pair, since a team can be
    nested along more than one path.

??? question "Your authorization service is down. What happens to the product?"
    Writes, sharing changes and admin actions fail closed. Denies are always honored. Read-only checks
    may use cached allows up to a hard maximum age, and local policies keep evaluating from the last
    good bundle. The UI shows "temporarily unavailable". Nothing ever defaults to allow.

??? question "How would you support customer-defined roles without forking the schema per tenant?"
    Represent roles as objects and role bindings as tuples: a binding links a subject, a role and a
    scope (org, folder, repo), and the schema derives permissions from the binding's role. Tenants
    create roles as data; the schema, cache and evaluation code stay identical for everyone.

??? question "How do you migrate 40 services from inline checks without an incident?"
    Inventory, model, backfill tuples, dual-write via outbox or CDC, then run in shadow mode computing
    both decisions while enforcing the old one. Triage mismatches into data bugs, model bugs and old
    bugs. Enforce per endpoint behind a flag with ramping, and delete the old code afterwards.

??? question "When would you use OPA or Cedar alone, without a relationship store?"
    When the facts are small and arrive with the request: infrastructure policy, Kubernetes
    admission, API gateways, or an app whose permissions are roles plus attributes with no user-to-user
    sharing. Once users share individual objects with each other and with groups, you need a
    relationship store.

## References

- R. Pang et al., [Zanzibar: Google's Consistent, Global Authorization System](https://www.usenix.org/conference/atc19/presentation/pang), USENIX ATC 2019. Summary on this site: [Zanzibar](../papers/zanzibar.md).
- A. Yao et al., [Himeji: A Scalable Centralized System for Authorization at Airbnb](https://medium.com/airbnb-engineering/himeji-a-scalable-centralized-system-for-authorization-at-airbnb-341664924574), Airbnb Tech Blog, 2021; [InfoQ summary](https://www.infoq.com/news/2021/05/airbnb-himeji), 2021.
- J. Cutler et al., [Cedar: A New Language for Expressive, Fast, Safe, and Analyzable Authorization](https://arxiv.org/abs/2403.04651), OOPSLA 2024 (extended version on arXiv); [Cedar documentation](https://docs.cedarpolicy.com/) and [authorization semantics](https://docs.cedarpolicy.com/auth/authorization.html).
- Open Policy Agent docs: [Philosophy](https://www.openpolicyagent.org/docs/philosophy), [Policy performance](https://www.openpolicyagent.org/docs/policy-performance), [External data](https://www.openpolicyagent.org/docs/external-data), [Bundles](https://www.openpolicyagent.org/docs/management-bundles), [Decision logs](https://www.openpolicyagent.org/docs/management-decision-logs).
- SpiceDB docs: [Consistency](https://authzed.com/docs/spicedb/concepts/consistency) and [Caveats](https://authzed.com/docs/spicedb/concepts/caveats).
- OpenFGA docs: [Relationship queries](https://openfga.dev/docs/interacting/relationship-queries) and [Conditions](https://openfga.dev/docs/modeling/conditions).
- NIST SP 800-162, [Guide to Attribute Based Access Control (ABAC) Definition and Considerations](https://csrc.nist.gov/pubs/sp/800/162/upd2/final).
- OWASP, [API1:2023 Broken Object Level Authorization](https://api-security.owasp.org/editions/2023/en/0xa1-broken-object-level-authorization).
- AWS, [IAM policy evaluation logic](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_evaluation-logic.html).
- PostgreSQL, [Row security policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html).
- Related on this site: [Security architecture](../operations/security.md), [Multi-tenancy](../patterns/multi-tenancy.md), [Multi-region and cells](../patterns/multi-region-cells.md), [Consistency models](../distributed/consistency-models.md), [Spanner](../papers/spanner.md), [Caching](../building-blocks/caching.md), [Search](../building-blocks/search.md), [File sync & storage](file-sync.md), [Feature flags](feature-flags.md), [Consistent hashing lab](../labs/consistent-hashing.md).
