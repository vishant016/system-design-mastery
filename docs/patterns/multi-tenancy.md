# Multi-Tenancy (SaaS Architecture)

!!! abstract "In one minute"
    A multi-tenant system serves many customers (tenants) from one product and, usually, shared
    infrastructure. The central decision is how much to share at each layer: **silo** (dedicated
    resources per tenant), **pool** (everything shared, rows tagged with `tenant_id`) or **bridge**
    (a mix, often chosen per layer or per pricing tier). Sharing cuts cost per tenant and operational
    load by one to two orders of magnitude, but it moves isolation from infrastructure into code and
    policy, and it creates noisy neighbors. Mature platforms are hybrids: the long tail of small
    tenants in pooled cells, large or regulated tenants in dedicated ones, and a control plane that
    can move a tenant between them without downtime.

## Why it matters

Almost every B2B product is multi-tenant, and the tenancy model decides more about the business than
any other early architectural choice:

- **Unit economics.** If each tenant needs its own database and compute, your smallest viable
  customer costs a few hundred dollars a month to serve. A pooled design can serve the same tenant for
  a few dollars, which is what makes a free tier or a $20/month plan possible.
- **Security.** In a pooled design, a single missing `WHERE tenant_id = ?` leaks one customer's data to
  another. Cross-tenant data exposure is the most damaging incident a SaaS company can have, because
  it breaks the basic promise of the product.
- **Reliability.** One tenant's bulk import, runaway report or traffic spike can degrade everyone on
  the same shared resources. The noisy neighbor is the most common multi-tenant incident.
- **Sales and compliance.** Enterprise deals ask "is my data isolated?", "can I hold the encryption
  key?", "will my data stay in the EU?" and "can you delete everything when we leave?". The
  architecture either answers yes cheaply or not at all.

The trap is that every model looks fine at 50 tenants. The silo model breaks operationally at a few
thousand tenants (thousands of databases to migrate and patch), and the naive pool model breaks at the
first whale tenant or the first enterprise security review. Design for the tenant distribution you will
have in three years: typically a long tail of tiny tenants and a handful of very large ones.

## Core ideas

### Silo, pool and bridge

AWS's SaaS guidance names three models
([SaaS Lens](https://docs.aws.amazon.com/wellarchitected/latest/saas-lens/silo-pool-and-bridge-models.html)).
In all three, tenants still share one identity system, onboarding flow and operational tooling. What
makes it SaaS rather than hosting is that you run **one product** with one release train, whatever the
infrastructure underneath.

```mermaid
flowchart TB
    CP["Shared control plane<br/>identity, onboarding, billing, tenant directory"]
    subgraph SILO["Silo: dedicated per tenant"]
        SA["Tenant A stack<br/>compute + DB + keys"]
        SB["Tenant B stack<br/>compute + DB + keys"]
    end
    subgraph POOL["Pool: shared by many tenants"]
        PC["Shared compute fleet"] --> PD[("Shared DB<br/>rows tagged tenant_id")]
    end
    subgraph BRIDGE["Bridge: mixed per layer"]
        BC["Shared compute"] --> BD1[("DB for tenant C")]
        BC --> BD2[("DB for tenant D")]
    end
    CP -.-> SILO
    CP -.-> POOL
    CP -.-> BRIDGE
```

The models are chosen **per layer and per tier**, not once for the whole system. A common shape:
pooled web tier and pooled queues for everyone; pooled database cells for free and standard tiers; a
dedicated database (and perhaps a dedicated cell) for enterprise tiers; dedicated encryption keys for
anyone who asks.

### Data isolation: three database patterns

| | Database per tenant | Schema per tenant | Shared tables + `tenant_id` |
|---|---|---|---|
| Isolation | Strong: separate DB, credentials, backups | Medium: same DB server, separate namespaces | Logical only: code and row-level security |
| Cost per small tenant | Highest (fixed overhead per DB) | Medium | Lowest (marginal rows only) |
| Tenants per server | Tens to hundreds | Hundreds to low thousands | Effectively unlimited; shard by tenant |
| Schema migrations | N migrations, run in waves | N migrations, catalog bloat | One migration |
| Per-tenant backup and restore | Trivial | Feasible | Hard (filter by `tenant_id`) |
| Per-tenant customization | Easy (risky: drift) | Possible | Requires extension columns or metadata |
| Cross-tenant analytics | Must aggregate across DBs | Must union across schemas | Simple SQL |
| Noisy neighbor risk | Low at DB level | Shared server resources | Highest |
| Typical fit | Enterprise, regulated, BYOK | Mid-size tenant counts, ISVs | Long tail, self-serve SaaS |

**Migrations are the hidden cost of per-tenant databases.** If a schema migration takes 2 s per
tenant database, 10,000 tenants take 20,000 s, about 5.6 hours run serially, or about 17 minutes
with 20 in parallel. During that window, some tenants run the old schema and some the new, so
application code must support both. Failures in the middle leave the fleet in a mixed state you must
track per tenant. This is manageable with tooling, but it is a permanent tax.

**Schema per tenant** has a specific failure mode in PostgreSQL and similar systems: every schema
duplicates every table and index in the system catalog. 10,000 schemas × 100 tables is a million
relations, which slows catalog lookups, backups and every migration. It works well into the hundreds
or low thousands of tenants per server, not beyond.

**Shared tables** scale furthest. Put `tenant_id` first in every primary key and index
(`PRIMARY KEY (tenant_id, invoice_id)`), so each tenant's rows cluster together and every query uses a
tenant-prefixed index. That same column becomes the [partition key](../building-blocks/partitioning.md)
when you shard, which keeps a tenant's joins and transactions on one shard.

### Enforcing isolation below the application

In a pooled database, relying on every developer to remember `WHERE tenant_id = ?` will eventually
fail. Make unscoped access impossible, or at least loud:

1. **Derive tenant context from authentication**, never from a request parameter. The tenant id comes
   from the verified token (a claim) or from the domain the request arrived on, resolved at the edge.
2. **Carry it through every hop** in request context, message headers and job payloads, so a
   background worker processing a message knows which tenant it is acting for.
3. **Enforce in the data layer.** PostgreSQL **row-level security** applies a policy to every query
   ([PostgreSQL docs](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)):

    ```sql
    ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
    ALTER TABLE invoices FORCE ROW LEVEL SECURITY;   -- apply to the table owner too
    CREATE POLICY tenant_isolation ON invoices
        USING (tenant_id = current_setting('app.tenant_id')::uuid)
        WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);

    -- per request, inside the transaction, so pooled connections never leak context:
    BEGIN;
    SET LOCAL app.tenant_id = '6f1c9a2e-0000-4000-8000-000000000001';
    SELECT * FROM invoices WHERE status = 'open';    -- policy adds the tenant filter
    COMMIT;
    ```

    Superusers and roles with `BYPASSRLS` skip policies, so the application must connect as an
    ordinary role. Use `SET LOCAL` (transaction-scoped), not `SET`, or a pooled connection will carry
    one tenant's context into the next tenant's request.
4. **Scope credentials** where the platform allows it: per-tenant IAM policies limited to a key
   prefix (`s3://bucket/tenants/<id>/`), per-tenant database users in silo tiers.
5. **Test for leaks.** Run automated tests that authenticate as tenant A and try to read tenant B's
   objects through every API, and alert on any query that runs without tenant context.

The broader security controls are covered in [Security Architecture](../operations/security.md).

### Isolation at every layer

Data is only one layer. Each shared component needs a tenant story:

| Layer | Pooled approach | Isolation risk | Mitigation |
|---|---|---|---|
| Compute | Shared fleet, tenant in request context | CPU or memory hog; untrusted tenant code | Per-tenant concurrency limits; sandboxes (containers, microVMs, isolates) for tenant code |
| Cache | Shared cluster, keys prefixed `t:<tenant>:` | Key collisions; one tenant evicting everyone's hot set | Tenant-prefixed keys enforced in the client library; per-tenant memory budgets for large tenants |
| Queues and streams | Shared topics or queues | A whale's backlog delays everyone (head-of-line blocking) | Per-tier or per-tenant queues; fair scheduling across tenants; partition by `(tenant, entity)` not tenant alone |
| Search | Shared index with a tenant filter | Filter forgotten; one tenant's huge index slows queries | Index or alias per large tenant; routing by tenant |
| Object storage | Shared bucket, tenant prefix | Prefix guessing; broad IAM | Per-tenant prefixes with scoped credentials; per-tenant keys |
| Logs and analytics | Shared pipelines | Tenant data in logs visible to support staff | Tenant id on every log line; access controls and redaction |

### Noisy neighbors, quotas and fair scheduling

The noisy neighbor is one tenant consuming a shared resource so heavily that others suffer
([Azure's antipattern guide](https://learn.microsoft.com/en-us/azure/architecture/antipatterns/noisy-neighbor/noisy-neighbor)).
Defenses work in layers:

- **Quotas at the edge.** Per-tenant rate limits (requests per second) and concurrency limits
  (in-flight requests), sized by plan. Concurrency limits matter more than rate limits for expensive
  endpoints, because ten slow 30 s reports hold resources that a thousand fast calls would not. See
  [Rate Limiting](../building-blocks/rate-limiting.md).
- **Cost-based limits.** Charge expensive operations more tokens: a search costs 10, an export 100,
  a simple read 1. Limits based on request count alone let one tenant send cheap-looking requests
  that are expensive to serve.
- **Fair queuing for background work.** A single FIFO queue lets the tenant that enqueues 1M jobs
  delay everyone's jobs behind it. Schedule round-robin or weighted across tenants: each worker pulls
  from the tenant whose share is most behind. A simple version keeps one queue per active tenant and
  a rotating cursor.
- **Admission control and load shedding.** When the system is saturated, shed load from the tenants
  exceeding their fair share first, not uniformly. Amazon describes this layered approach in
  [Fairness in multi-tenant systems](https://aws.amazon.com/builders-library/fairness-in-multi-tenant-systems/).

A worked example: a shared API tier handles 50,000 RPS at its capacity limit and serves 5,000 active
tenants. Average demand is 10 RPS per tenant, but a single tenant's burst could reach 20,000 RPS. Cap
any one tenant at 2% of capacity (1,000 RPS) by default, with higher caps for enterprise plans
negotiated against provisioned headroom. Then no single tenant can take more than 2% of the tier, and
it takes 50 tenants bursting simultaneously to saturate it, which is a capacity-planning problem
rather than a noisy-neighbor problem.

Quotas protect the request path, but **shared databases** need their own guards: statement timeouts,
per-tenant connection limits, and routing heavy analytical queries to replicas or a warehouse.

### Tenant-aware routing and cells

As the tenant count grows, a single pooled deployment becomes a single blast radius. The standard
answer is to group tenants into **cells**: complete, independent copies of the stack, each serving a
subset of tenants, behind a thin router that maps tenant to cell. See
[Multi-Region & Cell-Based Architecture](multi-region-cells.md) for cell sizing and blast-radius math.

```mermaid
flowchart LR
    U["Request<br/>acme.app.example.com"] --> EDGE["Edge / gateway<br/>authenticate, resolve tenant"]
    EDGE --> DIR[("Tenant directory<br/>tenant to cell, tier, region, key")]
    EDGE -->|"tenant acme in cell 7"| C7["Cell 7: pooled<br/>800 small tenants"]
    EDGE -->|"tenant megacorp"| CD["Dedicated cell<br/>one enterprise tenant"]
    EDGE -->|"EU tenants"| CEU["EU cell<br/>data stays in EU"]
    C7 --> RLS[("Shared DB<br/>RLS on tenant_id")]
```

The **tenant directory** is the most important table in a multi-tenant platform. It records each
tenant's cell or shard, region, tier, encryption key reference and lifecycle state. Every request path
consults it (through a cache pushed to the edge), so it must be highly available and simple. Because
placement is a directory lookup rather than a hash, you can move one tenant without touching any other.

### Whales: large-tenant handling

Tenant sizes are heavily skewed. In many SaaS products, a few tenants generate a large share of load
and data, and a single whale can outgrow the shard it started on. Plan for it:

- **Detect early.** Track per-tenant usage (rows, storage, QPS, CPU-seconds) and alert when any
  tenant exceeds a fixed fraction of its shard, say 20%.
- **Isolate by moving.** Move the whale to a less loaded shard, or to a dedicated one. This is the
  main reason to use a directory instead of hash-based tenant placement.
- **Split within the tenant** when a tenant outgrows one machine: partition the tenant's own data by
  a second key (`tenant_id, project_id`) across several shards, accepting cross-shard queries for that
  tenant only.
- **Price it.** Dedicated capacity is a product feature with a price, not a free escalation.

### Moving tenants between shards

Moving a tenant is a small, per-tenant version of resharding
([Partitioning](../building-blocks/partitioning.md)):

```mermaid
sequenceDiagram
    participant CP as Control plane
    participant SRC as Source shard
    participant DST as Target shard
    participant DIR as Tenant directory
    CP->>DST: 1. bulk copy tenant rows (throttled)
    CP->>SRC: 2. tail change log for this tenant
    SRC-->>DST: replay changes until lag is near zero
    CP->>SRC: 3. block writes for this tenant only
    SRC-->>DST: drain final changes, verify counts and checksums
    CP->>DIR: 4. flip tenant to target shard
    Note over CP,DIR: writes resume on target, pause is seconds
    CP->>SRC: 5. delete source copy after a safety period
```

Shopify moves shops between database shards this way with its open-source tool Ghostferry: batch copy,
binlog tailing, a brief per-shop write pause guarded by a lock, then a routing-table update
([Shopify engineering](https://shopify.engineering/mysql-database-shard-balancing-terabyte-scale)).
Time scales with tenant size: copying a 500 GB tenant at a throttled 100 MB/s takes 5,000 s, about
1.4 hours, before catch-up. The write pause at cutover depends only on the replication lag, so it can
be seconds even for a large tenant.

## How it works under the hood

### Tenant lifecycle: onboarding to deletion

**Onboarding** should be a single automated workflow in the control plane: create the tenant record,
choose placement (cell, region, tier), provision what the tier needs (nothing for pooled tiers; a
database, keys and DNS for silo tiers), seed configuration, and create the first admin identity. For
pooled tiers, onboarding takes milliseconds and can be self-serve. For silo tiers, it may take minutes
of infrastructure provisioning, so run it asynchronously and show progress.

**Offboarding and deletion** are harder than onboarding and often neglected:

1. **Suspend**: block access but keep data, for a contractual grace period (often 30–90 days), in
   case the customer returns or needs an export.
2. **Export**: give the customer their data in a documented format.
3. **Delete everywhere**: primary databases, replicas, caches, search indexes, object storage,
   analytics warehouses, data lakes, logs, queues, and third-party processors. This requires a
   **data inventory keyed by tenant**: every store that holds tenant data must be listed and must
   support deletion by `tenant_id`.
4. **Backups**: you usually cannot surgically delete rows from immutable backups. Either let backups
   age out under a documented retention period, or use **crypto-shredding**: encrypt each tenant's
   data with its own key, and destroy the key. Every copy, including backups, becomes unreadable at
   once.
5. **Prove it**: record the deletion with timestamps per store, which customers and auditors will
   ask for.

Regulation adds deadlines. Under the GDPR, a data subject's erasure request must be handled without
undue delay ([Article 17](https://gdpr-info.eu/art-17-gdpr/)), and controllers generally have one
month to respond to such requests ([Article 12](https://gdpr-info.eu/art-12-gdpr/)). A deletion
pipeline that needs an engineer to run scripts against 14 stores will not meet that reliably.

### Per-tenant encryption keys

With **envelope encryption**, each tenant gets its own key-encryption key in a KMS. Data is encrypted
with data keys that are themselves encrypted under the tenant's key. The benefits:

- A logic bug that returns another tenant's rows still returns ciphertext if decryption is scoped to
  the caller's key.
- Crypto-shredding becomes possible, as above.
- **Bring your own key (BYOK)**: enterprise customers can hold or control their key and revoke it,
  which cuts off your access to their data. That is a strong sales feature and an operational risk:
  a customer revoking a key by mistake takes their tenant down, so build clear error states for it.

The cost is KMS calls and key management at scale. Cache decrypted data keys briefly in memory, and
generate data keys per object or per time window rather than per row, to keep KMS request rates and
latency manageable. Envelope encryption details are in
[Security Architecture](../operations/security.md).

### Cost attribution

To price plans and spot unprofitable tenants, you need **cost per tenant**, which pooled systems hide.
Measure each tenant's share of the dominant cost drivers (CPU-seconds, storage bytes, requests,
egress) and allocate each shared bill proportionally. If a shared database cluster costs $30,000 per
month and tenant A consumed 12% of its CPU-seconds and 5% of its storage, a weighted split (say 70%
CPU, 30% storage) attributes \(30{,}000 \times (0.7 \times 0.12 + 0.3 \times 0.05) = 30{,}000 \times 0.099 = \$2{,}970\)
to tenant A. The precise weights matter less than having **some** consistent model, so that a tenant
paying $500 a month and costing $3,000 shows up on a dashboard before it shows up in the margin.
Tag every metric and log line with `tenant_id` from day one; adding it later is a large retrofit.

### Compliance and data residency

Data residency requirements ("EU customer data stays in the EU") turn region into a placement
attribute in the tenant directory. Route each tenant to cells in its home region, keep its primary
data, backups and logs there, and audit every cross-region flow (analytics, support tooling,
third-party processors). Certifications such as SOC 2, ISO 27001 or HIPAA apply to the whole
platform, but some customers require dedicated infrastructure as part of their own risk posture,
which is a strong reason to support a silo tier from the start, even if few tenants use it.

## Trade-offs

| Decision | Option A | Option B | Choose A when | Choose B when |
|---|---|---|---|---|
| Default model | Pool | Silo | Many small tenants, self-serve, low price points | Few large tenants, regulated industries, contract-driven isolation |
| Tenant placement | Hash of `tenant_id` | Directory lookup | Tenants are similar and small; simplicity matters | Skewed tenant sizes, moves, residency, dedicated tiers |
| Data isolation | Shared tables + RLS | Database per tenant | Long tail; cross-tenant analytics; one migration | Per-tenant restore, customization, strict separation |
| Blast radius | One pooled deployment | Cells of tenants | Early stage, under a few hundred tenants | A single incident affecting all tenants is unacceptable |
| Encryption | Platform keys | Per-tenant keys (BYOK) | Smaller tenants, simpler ops | Enterprise requirements, crypto-shredding for deletion |
| Fairness | Per-tenant rate limits | Fair scheduling + cost-based quotas | Uniform, cheap requests | Expensive or long-running operations, background jobs |

## Numbers to remember

- Silo per-tenant fixed cost: the smallest dedicated database plus compute is typically tens to
  hundreds of dollars per month; pooled marginal cost for a small tenant can be cents to a few dollars.
- Per-tenant migrations: 2 s × 10,000 tenants = 5.6 hours serial, ~17 minutes at 20-way parallelism.
- Schema per tenant: 10,000 schemas × 100 tables = 1M catalog relations, which is where things hurt.
- Fair-share cap example: 2% of a 50,000 RPS tier = 1,000 RPS per tenant; 50 simultaneous bursts to
  saturate.
- Tenant move: 500 GB at 100 MB/s ≈ 1.4 hours of copy; cutover pause of seconds.
- GDPR: respond to data subject requests within one month (extendable in some cases).
- Cell blast radius: one cell out of N affects about 1/N of tenants (20 cells → 5%).

## Failure modes and gotchas

- **Missing tenant filter.** One query without `tenant_id` returns or updates every tenant's rows.
  Enforce with RLS or a mandatory scoped data-access layer, and test cross-tenant access
  continuously.
- **Tenant context leaking across requests.** Session variables, thread-locals or connection state
  carried from one request to the next in a pool. Use transaction-scoped settings and clear context
  in `finally` blocks.
- **Tenant id from the client.** Accepting `tenant_id` from a header or body lets any user name any
  tenant. Derive it from the authenticated identity.
- **Cache key collisions.** A cache key without the tenant prefix (`report:monthly`) serves one
  tenant's data to another. Build tenant prefixes into the cache client, not into each call site.
- **Whale on a hash-placed shard.** One tenant grows to 60% of a shard, and you cannot move it
  because placement is `hash(tenant_id) mod N`. Use a directory from the start.
- **Head-of-line blocking in shared queues.** One tenant's million-job backlog delays every other
  tenant's jobs by hours. Use per-tenant fair scheduling.
- **Incomplete deletion.** Data is removed from the primary database but survives in the search
  index, the warehouse, logs and a vendor's system. Maintain a tenant data inventory and test the
  deletion pipeline.
- **Per-tenant customization drift.** Silo tenants accumulate custom schema changes and pinned
  versions until the platform is many products. Keep one codebase and one schema; express
  customization as configuration.
- **Global admin tools.** Internal support tools with access to all tenants become the easiest path
  to a cross-tenant breach. Scope, audit and time-limit them.

## In the real world

- **AWS** documents silo, pool and bridge models and tenant isolation strategies:
  [SaaS Lens](https://docs.aws.amazon.com/wellarchitected/latest/saas-lens/silo-pool-and-bridge-models.html)
  and [SaaS Tenant Isolation Strategies](https://docs.aws.amazon.com/whitepapers/latest/saas-tenant-isolation-strategies/saas-tenant-isolation-strategies.html).
- **Microsoft Azure** publishes a detailed multitenant architecture guide, including tenancy models:
  [Architect multitenant solutions on Azure](https://learn.microsoft.com/en-us/azure/architecture/guide/multitenant/overview).
- **Shopify** runs shops in isolated **pods** and rebalances shops between shards with Ghostferry:
  [pods](https://shopify.engineering/a-pods-architecture-to-allow-shopify-to-scale) and
  [shard balancing](https://shopify.engineering/mysql-database-shard-balancing-terabyte-scale). See
  [Shopify](../real-world/shopify.md).
- **Notion** sharded its Postgres fleet by workspace id, its tenant boundary:
  [Herding elephants](https://www.notion.com/blog/sharding-postgres-at-notion).
- **Citus** documents the shared-tables pattern with `tenant_id` as the distribution column:
  [Citus multi-tenant guide](https://docs.citusdata.com/en/stable/use_cases/multi_tenant.html).
- **Slack** moved to cell-based isolation by availability zone:
  [Slack engineering](https://slack.engineering/slacks-migration-to-a-cellular-architecture/); see
  [Slack](../real-world/slack.md).

!!! tip "Principal's lens"
    - **The tenant directory is the architecture.** Placement by lookup, not by hash, is what makes
      whales movable, residency enforceable, tiers sellable and cells possible. Build it on day one,
      even if it maps everyone to one database.
    - **Tiers are product decisions with architectural consequences.** "Enterprise gets a dedicated
      database" is a pricing promise you must operate for years. Make sure every tier maps to a
      supported, automated deployment shape, and price dedicated capacity honestly.
    - **Isolation must fail closed.** Missing tenant context should be an error, not "all tenants".
      This one rule, enforced in the data layer, prevents most cross-tenant leaks.
    - **Deletion is a feature.** Customers, regulators and auditors will ask you to prove it. A tenant
      data inventory, per-tenant keys and a tested deletion pipeline are cheaper to build early than
      to retrofit across 15 stores.
    - **Measure cost per tenant.** Without it, pricing is guesswork and the most demanding customers
      are often the least profitable. Tag everything with `tenant_id`.

## Interview angle

Multi-tenancy shows up whenever the prompt says "SaaS", "B2B", "for businesses" or "workspaces": Slack,
Notion, Jira, Shopify, a CRM, an analytics product. Strong answers:

- State the **tenancy model per layer** and justify it from the tenant distribution and price points.
- Explain **how isolation is enforced** (tenant context from auth, RLS or scoped data access, prefixed
  cache keys), not just "add tenant_id".
- Address **noisy neighbors** with per-tenant quotas, fair scheduling and cells.
- Handle the **whale**: directory-based placement and tenant moves.
- Mention **deletion, residency and per-tenant keys** when the prompt involves enterprises or
  regulated data.

Sample questions:

1. Design the data layer for a B2B SaaS with 50,000 tenants, where the top 10 tenants generate 40% of
   the load.
2. Database per tenant or shared tables? Defend your choice and describe your migration process.
3. One tenant's nightly export is slowing everyone's API. What do you change, short and long term?
4. A customer churns and asks for proof that all their data is deleted. Walk through your design.
5. How would you move a 2 TB tenant to a new shard without downtime?

## Check yourself

??? question "Why should tenant_id lead the primary key and every index in a pooled table?"
    Each tenant's rows cluster together, every tenant-scoped query uses an index prefix instead of
    scanning across tenants, and the same column becomes the shard key later, keeping each tenant's
    joins and transactions on one shard. It also makes per-tenant export and deletion efficient
    range operations.

??? question "Your app uses Postgres RLS with SET app.tenant_id on each request, behind a connection pool. What can go wrong?"
    A plain `SET` persists on the connection after the request ends, so the next request that
    borrows that connection runs with the previous tenant's context if it fails to set its own.
    Use `SET LOCAL` inside a transaction, so the setting ends with the transaction, and make the
    policy fail closed when the setting is missing. Also ensure the app role is not a superuser and
    does not have `BYPASSRLS`, and use `FORCE ROW LEVEL SECURITY` if it owns the tables.

??? question "Why does a directory-based tenant-to-shard map beat hash(tenant_id) mod N?"
    Hashing fixes each tenant's placement by formula, so you cannot move a single whale, pin a tenant
    to an EU cell, or give an enterprise tenant a dedicated shard without changing the formula for
    everyone. A directory makes placement data: moving one tenant is a copy plus one row update.

??? question "Per-tenant migrations take 3 s each. You have 12,000 tenant databases. How long does a migration take, and what must the application tolerate?"
    Serially, 36,000 s = 10 hours; with 30-way parallelism, about 20 minutes. Throughout the rollout
    some tenants run the old schema and some the new, so the application must work with both: use
    expand-and-contract migrations (add new columns first, deploy code that handles both, remove the
    old ones later) and track migration state per tenant.

??? question "How does crypto-shredding help with deleting a tenant's data from backups?"
    Backups are usually immutable and cannot be edited row by row. If each tenant's data is encrypted
    under its own key, destroying that key makes every copy of the tenant's data unreadable at once,
    including copies in backups, replicas and archives, without restoring and rewriting them.

??? question "A free-tier tenant submits 1M background jobs into a shared FIFO queue. What happens, and how do you fix it?"
    Every other tenant's jobs wait behind the million jobs, potentially for hours: head-of-line
    blocking. Fix with fair scheduling across tenants (per-tenant queues or virtual queues with
    round-robin or weighted selection), per-tenant concurrency caps by tier, and an admission limit
    on enqueue rate for free tiers.

## Further reading

- [SaaS Lens: Silo, pool and bridge models — AWS](https://docs.aws.amazon.com/wellarchitected/latest/saas-lens/silo-pool-and-bridge-models.html)
- [SaaS Tenant Isolation Strategies — AWS whitepaper](https://docs.aws.amazon.com/whitepapers/latest/saas-tenant-isolation-strategies/saas-tenant-isolation-strategies.html)
- [Architect multitenant solutions on Azure](https://learn.microsoft.com/en-us/azure/architecture/guide/multitenant/overview)
- [Tenancy models for a multitenant solution — Azure](https://learn.microsoft.com/en-us/azure/architecture/guide/multitenant/considerations/tenancy-models)
- [Fairness in multi-tenant systems — Amazon Builders' Library](https://aws.amazon.com/builders-library/fairness-in-multi-tenant-systems/)
- [PostgreSQL row security policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)
- [Shard Balancing: Moving Shops Confidently with Zero-Downtime at Terabyte-scale — Shopify](https://shopify.engineering/mysql-database-shard-balancing-terabyte-scale)
- [Workload isolation using shuffle-sharding — Amazon Builders' Library](https://aws.amazon.com/builders-library/workload-isolation-using-shuffle-sharding/)
