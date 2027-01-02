# Multi-Region & Cell-Based Architecture

!!! abstract "In one minute"
    Multi-region architecture protects you from losing a whole region and puts compute near users; cell-based
    architecture protects you from yourself, by splitting a fleet into independent copies so a bad deploy,
    poison request or noisy tenant hurts only a fraction of customers. Both are applications of one idea:
    **bound the blast radius**. The hard part is never the stateless tier; it is data. Every cross-region
    design is a choice between write latency (synchronous replication), data loss on failover (asynchronous
    replication) and conflict resolution (multi-writer). Start with clear RPO/RTO targets, pin each user's
    writes to a home region, keep the request-path data plane independent of the control plane, and practice
    failover until it is boring.

## Why it matters

A single region is a single failure domain. Cloud providers' regions are built from multiple availability
zones (AZs), and well-designed services survive an AZ loss; but region-wide incidents (a control-plane bug,
a bad network configuration, a regional dependency such as an identity or DNS service) do happen, and when
they do every single-region customer goes down together. On 19–20 October 2025, a race condition in
DynamoDB's DNS automation left its us-east-1 endpoint with an empty record; the effects spread to EC2
launches and network load balancers and lasted more than 14 hours
([AWS summary](https://aws.amazon.com/message/101925/)).

There are three distinct reasons to go multi-region, and they lead to different designs:

1. **Latency.** A cross-continent round trip is ~70–150 ms (see [latency numbers](../foundations/latency-numbers.md)).
   A user in Sydney talking to Virginia pays roughly 200 ms per round trip. A fresh HTTPS request needs
   several round trips (TCP, TLS, request), so the first byte can easily take 600–800 ms before your server
   does any work. A nearby region or edge termination ([CDN & edge](../building-blocks/cdn.md)) removes most
   of that.
2. **Availability.** If your SLO is stricter than what one region can deliver, you need a second one. See
   [availability and SLOs](../foundations/availability-slos.md).
3. **Compliance and data residency.** Laws and contracts may require that certain users' data is stored or
   processed within a jurisdiction. This forces data partitioning by geography, not replication.

Be honest about which one you are solving. Latency for reads can often be solved with caches and read
replicas; residency is a partitioning problem; only availability really requires full failover capability.

## Core ideas

### Deployment topologies

| Topology | What runs in the second region | RPO (data loss) | RTO (downtime) | Relative cost |
|---|---|---|---|---|
| Backup and restore | Nothing; backups copied cross-region | Hours (backup interval) | Hours to a day | ~1.1x |
| Pilot light | Replicated data, minimal or no compute | Seconds to minutes (replication lag) | Tens of minutes to hours (provision and scale compute) | ~1.2–1.4x |
| Warm standby | Full stack at reduced scale, data replicated | Seconds to minutes | Minutes (scale up, then shift traffic) | ~1.5x |
| Active-passive (hot standby) | Full-scale stack, idle or serving reads | Seconds (async) or zero (sync) | Minutes (promote database, shift traffic) | ~2x |
| Active-active | Full-scale stacks all serving traffic | Zero to seconds, depending on replication | Seconds to minutes (shift traffic away) | 2x+ plus significant engineering |
| Follow-the-sun | Active region rotates with the business day | Depends on handoff | Planned handoffs; failover as above | Varies |

The first four names follow AWS's
[disaster recovery options whitepaper](https://docs.aws.amazon.com/whitepapers/latest/disaster-recovery-workloads-on-aws/disaster-recovery-options-in-the-cloud.html).

Two subtleties experienced engineers always raise:

- **RTO is dominated by decision time and untested steps, not by DNS TTLs.** A warm-standby failover that
  has never been rehearsed has an RTO of "hours, plus whatever breaks".
- **Active-passive standby capacity rots.** If the passive region never takes traffic, its capacity,
  config and dependencies drift. Many organizations run passive regions with a slice of real traffic just
  to keep them honest.

### Cross-region data replication

Stateless services are easy to run everywhere. The data tier decides everything.

**Asynchronous replication.** The primary region commits locally and ships changes to other regions in the
background. Writes are fast (no cross-region wait). On failover, any change not yet replicated is lost or
must be reconciled later: **RPO = replication lag**, usually sub-second to seconds, but potentially minutes
during the very network problems that trigger a failover.

**Synchronous replication.** A write commits only after a remote region acknowledges it. RPO is zero, but
every write pays at least one cross-region round trip. With a consensus protocol across three regions, a
write waits for a majority, so its latency is the round trip to the *nearest other* region:

$$
\text{write latency} \approx \text{local work} + \text{RTT}_{\text{nearest quorum peer}}
$$

Placing replicas in Virginia, Ohio and Oregon gives roughly 10–15 ms for a Virginia leader (Ohio is close),
but a full continental round trip (to Oregon) whenever Ohio is down, and no quorum at all if one event takes
out both Virginia and Ohio. Placement is a latency-versus-correlated-failure trade-off. See [replication](../building-blocks/replication.md) and [consensus](../distributed/consensus.md).

**Managed global databases** package these choices:

| System | Model | Writes | Consistency | Notes |
|---|---|---|---|---|
| [Spanner](https://research.google/pubs/spanner-googles-globally-distributed-database-2/) | Paxos groups replicated across regions; TrueTime for external consistency | Leader per split; quorum across regions | Strong (externally consistent) | Writes pay quorum RTT plus commit wait. See [Spanner](../papers/spanner.md) |
| [DynamoDB global tables](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/GlobalTables.html), default mode (MREC) | Multi-active; every region accepts writes | Local, replicated asynchronously | Eventual across regions; last writer wins on conflict | RPO above zero. See [Dynamo](../papers/dynamo.md) |
| DynamoDB global tables, [strong mode (MRSC)](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/V2globaltables_HowItWorks.html) | Multi-active across exactly three regions (three replicas, or two plus a witness) | Acknowledged after reaching a second region | Strong across regions | RPO zero, higher write latency. The mode cannot be changed after the table is created |
| [Aurora DSQL](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/what-is-aurora-dsql.html) | Active-active, PostgreSQL-compatible; peered regions plus a witness | Any peered region, replicated synchronously | Strong, with snapshot isolation | Supports a subset of PostgreSQL features; check yours first |
| [Aurora Global Database](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-global-database.html) | One writer region; storage-level replication to read-only secondaries | Single region | Strong in primary; secondaries lag (typically under a second) | Managed promotion of a secondary. See [Aurora](../papers/aurora.md) |
| [CockroachDB multi-region](https://www.cockroachlabs.com/docs/stable/multiregion-overview) | Raft ranges; per-table or per-row home region | Leaseholder per range | Strong | "Regional by row" pins rows near their users |

### Conflict handling

If two regions can accept writes to the same record concurrently, conflicts will occur, and you must pick
a resolution policy (see [CRDTs & conflict resolution](../distributed/crdts.md)):

- **Last writer wins (LWW)**: simple, built into many stores, and silently discards one of the writes.
  Acceptable for "last seen at" timestamps; unacceptable for a balance or a cart.
- **CRDTs**: data types whose merges are commutative and convergent (counters, sets, registers). Good for
  carts, likes and presence; awkward for invariants like "balance must not go negative".
- **Application merge**: keep both versions (siblings) and resolve in application code or with the user.
- **Avoid conflicts**: route all writes for a given entity to one region. This is the approach most large
  systems take, because invariants such as uniqueness and non-negative balances cannot be merged after the
  fact.

### Home region and user pinning

The pragmatic active-active design is **active-active for the fleet, single-writer per entity**. Every user
(or tenant, or account) has a **home region** that owns their writes. Reads can be served locally from
replicas; writes are forwarded to the home region.

```mermaid
flowchart TB
    U1["User A (Europe)"] --> GLB["Global traffic manager<br/>(GeoDNS or anycast)"]
    U2["User B (US)"] --> GLB
    GLB --> EUFE["EU front end"]
    GLB --> USFE["US front end"]
    subgraph EU["Region eu-west"]
        EUFE --> EUAPP["App tier"]
        EUAPP --> EUDB[("Primary for EU-homed users")]
        EUREP[("Replica of US-homed users")]
    end
    subgraph US["Region us-east"]
        USFE --> USAPP["App tier"]
        USAPP --> USDB[("Primary for US-homed users")]
        USREP[("Replica of EU-homed users")]
    end
    EUDB -->|"async replication"| USREP
    USDB -->|"async replication"| EUREP
    USAPP -.->|"forward writes for EU-homed user"| EUAPP
```

Details that matter:

- **The home-region directory** (user ID to region) must be highly available and cached everywhere; it is a
  small, read-mostly dataset, ideal for a globally replicated store.
- **Choose home by where writes originate**, usually the user's sign-up country, with an explicit,
  online migration process when users move (copy, catch up, flip ownership with a fence, then redirect).
- **On regional failure**, a surviving region promotes its replica of the failed region's users. You accept
  losing the last seconds of their writes (async RPO) or design per-feature mitigations, for example
  idempotent client retries that resubmit recent actions.
- **Cross-user operations** (a message from a US user to an EU user) cross regions by design; make them
  asynchronous where possible.

### Traffic management and region evacuation

How users reach a region, and how you move them:

| Mechanism | How it works | Failover speed | Caveats |
|---|---|---|---|
| GeoDNS / latency-based DNS | DNS answers with the IP of a nearby or healthy region | TTL plus resolver caching: tens of seconds to minutes; some resolvers ignore TTLs | Resolver location is not user location (EDNS Client Subnet helps) |
| Anycast | The same IP prefix is announced via BGP from many sites; the network routes to the nearest one | Seconds (BGP withdrawal) | Route changes can move long-lived TCP flows; needs your own network or a provider |
| Global L7 load balancer | Anycast front end terminates TLS at the edge and forwards to healthy backends, as in [Google Cloud's global load balancer](https://cloud.google.com/load-balancing/docs/https) | Seconds, per request | You depend on the provider's global control plane |
| Client-side routing | Apps receive a region list and fail over themselves | Fast, fully under your control | Needs client releases; old clients linger |

See [load balancing](../building-blocks/load-balancing.md) and [networking](../foundations/networking.md).

**Region evacuation** is the planned removal of all traffic from a region, for incidents or maintenance.
The mechanics are simple (shift weights); the hard parts are:

- **Capacity.** With N active regions, each must absorb its share of the evacuated region's load. To
  survive losing one of 3 regions, each needs headroom for 1.5x its normal load, so normal utilization at
  peak must stay below about 67%. This is the same \( N/(N-1) \) static-stability arithmetic used for
  zones in [resilience](resilience.md).
- **Cold caches.** Traffic arriving in a region whose caches have never seen those users produces a burst of
  cache misses on the databases. Shift gradually (for example, 10% steps a few minutes apart).
- **Data.** Users homed in the evacuated region must either tolerate forwarded writes (if the region's
  database still works) or a database promotion (if it does not).

### Control plane vs data plane

The **data plane** is everything on the per-request path: load balancers forwarding packets, servers
answering queries, databases serving reads and writes. The **control plane** configures the data plane:
deploying, scaling, creating resources, changing routes, updating health state.

Control planes are more complex, change more often and depend on more things, so they fail more often.
Amazon's guidance, summarized in the whitepaper on
[control planes and data planes](https://docs.aws.amazon.com/whitepapers/latest/aws-fault-isolation-boundaries/control-planes-and-data-planes.html)
and the article on [static stability](https://aws.amazon.com/builders-library/static-stability-using-availability-zones/):

- **The data plane must keep working when the control plane is down**, using the last known good
  configuration.
- **Recovery actions should use data-plane operations**, not control-plane ones. Example: failover that
  flips a pre-provisioned health-check or routing control (a data-plane operation; Amazon's
  [Application Recovery Controller](https://docs.aws.amazon.com/r53recovery/latest/dg/what-is-route53-recovery.html)
  is built around this idea) rather than editing DNS records or launching instances during the event.
- **Pre-provision instead of reacting.** A standby that must be created during the incident depends on the
  control plane at the worst possible moment.
- **Prefer push of full, versioned config** over the data plane querying the control plane per request;
  the related "constant work" idea is in Amazon's
  [Reliability, constant work, and a good cup of coffee](https://aws.amazon.com/builders-library/reliability-and-constant-work/).

### Cell-based architecture

Regions and zones protect you from infrastructure failures. They do not protect you from **your own
changes**: a bad deploy, a poison request that crashes every server it touches, a tenant whose workload
triggers a pathological query. Those failures replicate perfectly across every region. Cells contain them.

A **cell** is a complete, independent instance of a service (its own compute, storage and queues) serving a
fixed subset of customers. A thin **cell router** maps each request's partition key (tenant ID, account
ID) to a cell. Cells share nothing on the request path, so a failure inside one cell affects only the
customers mapped to it. See AWS's whitepaper
[Reducing the scope of impact with cell-based architecture](https://docs.aws.amazon.com/wellarchitected/latest/reducing-scope-of-impact-with-cell-based-architecture/reducing-scope-of-impact-with-cell-based-architecture.html).

```mermaid
flowchart TB
    C["Clients"] --> R["Cell router<br/>(thin, mostly static)"]
    MAP[("Partition map<br/>tenant to cell")] -.->|"pushed config"| R
    subgraph CELL1["Cell 1"]
        A1["App fleet"] --> D1[("DB + cache")]
    end
    subgraph CELL2["Cell 2"]
        A2["App fleet"] --> D2[("DB + cache")]
    end
    subgraph CELL3["Cell 3"]
        A3["App fleet"] --> D3[("DB + cache")]
    end
    R -->|"tenants 1-1000"| A1
    R -->|"tenants 1001-2000"| A2
    R -->|"tenants 2001-3000"| A3
    CP["Control plane<br/>(provisioning, migration)"] -.-> MAP
```

**Blast radius math.** With N equal cells, a failure contained in one cell affects \( 1/N \) of customers.
Deploy in waves (one cell first, then 10%, then the rest, with bake time) and a bad release reaches
\( 1/N \) of customers before automated rollback, instead of all of them. With 20 cells, a single-cell
incident affects 5% of customers; with 100 cells, 1%.

**Cell sizing.**

- **Fix a maximum cell size** and test it. A cell's limits (largest database, largest tenant) are known and
  load-tested, so you never discover a new scaling cliff in production; you add cells instead.
- **Smaller cells** mean smaller blast radius and easier testing, but more fixed overhead (each cell has its
  own databases, monitoring and minimum capacity) and lower utilization.
- **Larger tenants** may need dedicated cells; the router supports explicit overrides.
- A cell must stay below the scale where it needs sharding internally, otherwise you have reintroduced
  shared failure modes inside it.

**The cell router** is the one shared component, so it must be as simple as possible: a lookup in a
cached, pushed map and a proxy hop. No business logic, no synchronous dependency on the control plane.
Cell migration (moving a tenant between cells) is a control-plane workflow: copy data, catch up, fence
writes briefly, flip the map, redirect.

Shopify's **pods** and Slack's **AZ-based cells** (below) are cells by another name.

### Shuffle sharding

Plain sharding puts each customer on one shard; a poison customer takes down their whole shard and every
neighbor on it. **Shuffle sharding** gives each customer a random *combination* of k workers out of n, so
two customers rarely share the same full set.

Amazon's [Workload isolation using shuffle-sharding](https://aws.amazon.com/builders-library/workload-isolation-using-shuffle-sharding/)
uses 8 workers. Split into 4 plain shards of 2, one bad customer affects 25% of customers. With shuffle
sharding and 2 workers per customer, there are

$$
\binom{8}{2} = 28
$$

combinations, so a customer whose two workers are both poisoned shares that exact pair with about
\( 1/28 \approx 3.6\% \) of customers, and everyone else still has at least one healthy worker (as long as
clients retry on the other worker).

The isolation grows combinatorially. With 100 hosts and 5 hosts per customer:

$$
\binom{100}{5} = \frac{100 \cdot 99 \cdot 98 \cdot 97 \cdot 96}{5!} = 75{,}287{,}520
$$

The chance that another random customer has exactly the same five hosts is about 1 in 75 million. Overlap
on *some* hosts is common (about 23% of customers share at least one host with any given customer, since
\( 1 - \binom{95}{5}/\binom{100}{5} \approx 0.23 \)), but losing one of five hosts is survivable with
retries. Route 53 applies this to name servers: each domain gets 4 of 2,048 virtual name servers,
\( \binom{2048}{4} \approx 7.3 \times 10^{11} \) combinations.

Shuffle sharding needs **clients that fail over across their assigned workers**; without retries to a
different member of the shard, the isolation is lost.

### Zonal isolation

The same idea at AZ granularity: run each AZ as an independent stack and keep a request inside one AZ
from front end to database replica wherever possible. Benefits: lower latency, no cross-AZ data transfer
charges on the hot path, and the ability to drain a misbehaving AZ entirely, including during *gray
failures* where components disagree about what is healthy. Slack migrated to this model after an incident
in which a faulty network link in one AZ caused errors despite their multi-AZ design
([Slack's migration to a cellular architecture](https://slack.engineering/slacks-migration-to-a-cellular-architecture/)).

### DR testing and game days

Untested failover is a hypothesis. Practices that work:

- **Regular region evacuations** during business hours, starting with a small traffic percentage, with the
  same runbook and tooling as a real incident.
- **Game days**: scheduled exercises injecting a realistic failure (region loss, database promotion,
  dependency outage) with the on-call team responding as if it were real. Measure actual RTO and RPO.
- **Chaos engineering**: continuous, automated fault injection (instance termination, latency injection);
  Netflix's [Chaos Monkey](https://netflix.github.io/chaosmonkey/) is the best-known tool.
- **Restore drills** for backups. A backup you have never restored is not a backup.
- **Dependency audits**: find the hidden single-region dependencies (a CI system, a secrets store, an
  identity provider, a third-party API pinned to one region) before an incident finds them. See
  [SRE practices](../operations/sre.md).

## How it works under the hood

A typical mature setup for a large consumer service:

1. **Edge**: anycast global front end terminates TLS near the user and routes to the nearest healthy region,
   with per-region weights controllable within seconds.
2. **Regions**: 3+ active regions, each sized at \( N/(N-1) \) of its normal share, each with multiple
   AZs.
3. **Cells within regions**: each region holds many cells; a tenant lives in one cell in its home region.
4. **Data**: per-cell databases with synchronous replication across AZs (RPO 0 for AZ loss) and
   asynchronous replication to a paired cell in another region (seconds of RPO for region loss). A small
   global tier (directory, configuration, identity) uses a strongly consistent global store.
5. **Control plane**: separate from the data plane; pushes versioned configuration; its outage freezes
   changes but does not affect serving.

## Trade-offs

| Decision | Option A | Option B | Choose A when |
|---|---|---|---|
| Topology | Active-passive | Active-active | RTO of minutes is acceptable and you want simpler data semantics |
| Replication | Async (fast writes, RPO seconds) | Sync (RPO 0, slower writes) | Losing seconds of writes in a rare regional disaster is acceptable |
| Write model | Single writer per entity (home region) | Multi-writer with conflict resolution | You have invariants (uniqueness, balances) |
| Routing | DNS-based | Anycast / global LB | You need simplicity and can tolerate slower failover |
| Isolation unit | Few large cells | Many small cells | Per-cell overhead is high and tenants are large |
| Shard assignment | Plain sharding | Shuffle sharding | Clients cannot fail over across shard members |

## Numbers to remember

- Cross-region RTT: ~10–30 ms within a continent, ~70–150 ms across continents, ~200+ ms for
  far pairs such as US East to Australia.
- Headroom to survive losing 1 of N regions or zones: provision \( N/(N-1) \) of peak: 2x for 2,
  1.5x for 3, 1.33x for 4.
- Blast radius with N cells: \( 1/N \).
- Shuffle sharding: \( \binom{n}{k} \) combinations; 8 choose 2 = 28; 100 choose 5 ≈ 75 million.
- Async cross-region replication lag: typically sub-second to seconds; this *is* your RPO.
- Cross-region data transfer on major clouds is billed per GB (on the order of cents per GB). Example:
  replicating 50 MB/s of changes is \( 50 \text{ MB/s} \times 2.5 \times 10^6 \text{ s} \approx 125 \text{ TB} \)
  per month, about $2,500/month per destination region at $0.02/GB, before any compute.

## Failure modes and gotchas

- **Split brain on failover.** The old primary region was only partitioned, not dead, and keeps accepting
  writes after the new primary is promoted. Use fencing (epoch numbers on writes, revoking the old region's
  write credentials) before promoting.
- **Failover that depends on the failed region.** The runbook needs a console, a CI system or a secrets
  store that lives in the region that just went down.
- **Hidden cross-region synchronous calls.** A "regional" service calls a global auth or config service in
  one region on every request. That region is now a single point of failure for all of them.
- **Capacity cliffs on evacuation.** Surviving regions were sized for normal load; they collapse under the
  evacuated traffic and the outage spreads.
- **Unbounded replication backlog.** During a long partition, replication queues grow; when the link
  returns, catch-up saturates bandwidth and lag explodes.
- **Cell router as a single point of failure.** A router with business logic, a database lookup per request
  or a synchronous control-plane dependency becomes the new global blast radius.
- **Global configuration pushes.** Deploying config to every cell or region at once defeats the isolation.
  Configuration must roll out in waves like code.
- **Cost surprise.** Doubled infrastructure, cross-region transfer, and the engineering time to keep data
  semantics correct. Multi-region is often a 2–3x cost decision; make it deliberately.

## In the real world

- **Amazon** builds services in cells and AZ-independent stacks and has documented the principles: static
  stability, shuffle sharding, control-plane/data-plane separation
  ([Builders' Library: shuffle sharding](https://aws.amazon.com/builders-library/workload-isolation-using-shuffle-sharding/),
  [cell-based architecture whitepaper](https://docs.aws.amazon.com/wellarchitected/latest/reducing-scope-of-impact-with-cell-based-architecture/reducing-scope-of-impact-with-cell-based-architecture.html)).
  See [Amazon Builders' Library](../real-world/amazon.md).
- **Shopify** groups shops into **pods**, each with its own isolated datastores, routes requests to the
  right pod at the load balancer, and can move a pod to its recovery data center in about a minute
  ([A Pods Architecture To Allow Shopify To Scale](https://shopify.engineering/a-pods-architecture-to-allow-shopify-to-scale)).
  See [Shopify](../real-world/shopify.md).
- **Slack** siloed services per AZ so that a whole AZ can be drained (target: within 5 minutes, in
  increments as small as 1%) using Envoy weight changes, after a 2021 gray-failure incident
  ([Slack's migration to a cellular architecture](https://slack.engineering/slacks-migration-to-a-cellular-architecture/)).
  See [Slack](../real-world/slack.md).
- **Google Spanner** offers synchronous multi-region replication with external consistency, trading write
  latency for zero RPO ([Spanner](../papers/spanner.md)).
- **Netflix** described in 2013 how it runs active-active across AWS regions and can shift all traffic away
  from one of them, in
  [Active-Active for Multi-Regional Resiliency](https://netflixtechblog.com/active-active-for-multi-regional-resiliency-c47719f6685b); see
  [Netflix](../real-world/netflix.md).

!!! tip "Principal's lens"
    Multi-region is a business decision dressed up as a technical one. A principal engineer starts from
    the cost of downtime per hour and the RPO the business can actually accept, then picks the cheapest
    topology that meets them, and frequently that is a well-rehearsed warm standby, not active-active.
    They also know that most outages come from changes, not disasters, so they often get more
    availability per dollar from cells, staged deployments and zonal isolation than from a second region.
    And they design the *recovery path* as carefully as the steady state: data-plane-only failover,
    fencing, capacity headroom, cache warming, and a game-day calendar that proves it works. The question
    to ask in every review: "If this region vanished right now, what exactly would happen in the next
    ten minutes, and when did we last test it?"

## Interview angle

Multi-region and cells come up as scaling follow-ups ("now make it global", "how do you survive a region
outage?") and in infrastructure-heavy questions (design a global KV store, a payment system, a SaaS
platform).

Strong answers:

- State RPO and RTO targets before choosing a topology.
- Pin writes to a home region and explain how failover promotes replicas and what data can be lost.
- Explain how traffic is steered and how fast it can move.
- Mention capacity headroom with the \( N/(N-1) \) math.
- Bring up cells and staged rollouts for blast-radius reduction, not just regions.
- Separate control plane from data plane.

Sample questions:

1. Make a chat application available in the US, EU and Asia with low latency and region-failure tolerance.
2. Your SaaS has 10,000 tenants; one tenant's bad query took down the platform. Redesign.
3. What is your RPO with asynchronous cross-region replication, and how would you reduce it for payments
   only?
4. How do you evacuate a region safely? What can go wrong?
5. Explain shuffle sharding and compute the isolation for 50 hosts with 3 per customer.

## Check yourself

??? question "Why is 'active-active with single writer per user' more common than true multi-writer?"
    Because many invariants (unique usernames, non-negative balances, inventory counts) cannot be repaired
    by merging conflicting writes after the fact. Pinning each user's writes to a home region keeps
    per-entity writes serialized in one place, while all regions still serve traffic and local reads. You
    accept async RPO for the home region's recent writes if it fails.

??? question "You run 3 active regions at 70% peak utilization. Can you evacuate one?"
    No. The evacuated region's load splits across the other two, raising each to
    \( 70\% \times 1.5 = 105\% \). To survive losing one of three regions, peak utilization must stay
    below about 67% (each region must absorb half of another's load), ideally lower to leave margin for
    cold caches.

??? question "What is the difference between a control plane and a data plane, and why does it matter during an outage?"
    The data plane serves requests; the control plane changes configuration (scaling, deploys, routing
    changes). Control planes are more complex and fail more often, frequently during large incidents. If
    recovery requires control-plane actions (launching instances, editing DNS), recovery fails exactly when
    needed. Statically stable designs pre-provision capacity and make failover a data-plane operation.

??? question "Compute shuffle-shard combinations for 50 hosts with 3 per customer. Why does it isolate customers?"
    \( \binom{50}{3} = \frac{50 \cdot 49 \cdot 48}{6} = 19{,}600 \). A poison customer can take down
    only its 3 hosts; another customer shares all 3 with probability about 1 in 19,600, and anyone sharing
    one or two hosts still has a healthy host to retry against. Isolation depends on clients retrying across
    their shard's members.

??? question "Why should a cell router be 'boring'?"
    It is the only component shared across all cells, so its failures are global. Keeping it to a cached
    map lookup plus forwarding, with configuration pushed from the control plane rather than queried per
    request, and deploying it in waves, keeps it from becoming the new single point of failure.

??? question "Why is DNS-based failover slower than expected?"
    Clients and recursive resolvers cache answers for the TTL, some ignore low TTLs, and long-lived
    connections persist regardless of DNS. Effective failover can take minutes for a meaningful fraction of
    users. Anycast or a global load balancer moves traffic in seconds, and client-side failover lists help
    for apps.

## Further reading

- AWS whitepaper, [Reducing the Scope of Impact with Cell-Based Architecture](https://docs.aws.amazon.com/wellarchitected/latest/reducing-scope-of-impact-with-cell-based-architecture/reducing-scope-of-impact-with-cell-based-architecture.html).
- Amazon Builders' Library, [Workload isolation using shuffle-sharding](https://aws.amazon.com/builders-library/workload-isolation-using-shuffle-sharding/)
  and [Static stability using Availability Zones](https://aws.amazon.com/builders-library/static-stability-using-availability-zones/).
- AWS whitepaper, [AWS Fault Isolation Boundaries: static stability](https://docs.aws.amazon.com/whitepapers/latest/aws-fault-isolation-boundaries/static-stability.html).
- AWS whitepaper, [Disaster recovery options in the cloud](https://docs.aws.amazon.com/whitepapers/latest/disaster-recovery-workloads-on-aws/disaster-recovery-options-in-the-cloud.html).
- Slack Engineering, [Slack's Migration to a Cellular Architecture](https://slack.engineering/slacks-migration-to-a-cellular-architecture/).
- Shopify Engineering, [A Pods Architecture To Allow Shopify To Scale](https://shopify.engineering/a-pods-architecture-to-allow-shopify-to-scale).
- Microsoft Azure Architecture Center, [Deployment Stamps pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/deployment-stamp).
- Google, [Spanner: Google's Globally-Distributed Database](https://research.google/pubs/spanner-googles-globally-distributed-database-2/).
