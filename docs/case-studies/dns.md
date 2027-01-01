# Design a Global DNS Service

!!! abstract "The problem in one minute"
    Build a managed, authoritative DNS service in the style of Amazon Route 53: customers host millions
    of zones with you, and every lookup of their names on the Internet ends at your name servers. The
    data plane answers tens of millions of queries per second from hundreds of anycast points of
    presence, computes some answers per query (weighted, latency-based, geographic, health-checked
    failover), and must never go down, because when it does, the customer's whole domain disappears.
    The control plane accepts record changes and must put them on every server worldwide within about a
    minute. The hard parts are not parsing packets: they are distributing zone data safely to a thousand
    servers, staying up while the control plane is down, surviving DDoS attacks aimed at one customer
    without hurting the rest, signing with DNSSEC without breaking resolution, and pushing software and
    configuration to a system whose availability target is 100%. The design that wins is statically
    stable, shuffle-sharded, and rolls out every change one slice of name servers at a time.

This page designs the authoritative service, with a section on the recursive resolver side
([section 7.10](#710-the-recursive-resolver-side)). The basics of resolution, TTLs, GeoDNS and anycast
are in [Networking for Architects](../foundations/networking.md#dns-the-first-dependency-of-every-request)
and are not repeated. The [CDN case study](cdn.md#71-pop-placement-tiers-and-request-routing) uses DNS
as one of its routing mechanisms; this page is the DNS provider it depends on.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
|---|---|---|
| Authoritative, recursive, or both? | Authoritative for customer zones is the product; we also sketch a public recursive resolver | Different caching, abuse and scaling problems |
| How many zones and records? | ~10M hosted zones, ~500M record sets | Data size on every server |
| Query volume? | ~15M queries/s average, ~30M/s at peak, legitimate | Server count is driven by DDoS headroom, not this |
| Attack volume to survive? | Volumetric attacks of several Tbps and random-subdomain floods of hundreds of millions of queries/s | Footprint, per-customer isolation |
| Routing features? | Simple, weighted, latency-based, geolocation, failover with health checks, multi-answer | Answers computed per query on the server |
| Change propagation? | A change is visible on all name servers within 60 s at p99, with an API to confirm it | Distribution pipeline |
| Availability target? | 100% for query answering, defined per zone (below) | Every change must be unable to break all of a zone's name servers at once |
| DNSSEC? | Optional per zone | Signing, key management, response size |
| Health checks? | ~5M customer health checks, 10 s or 30 s intervals, from many locations | A second large distributed system inside the product |
| Private DNS inside cloud networks? | Out of scope | Different data path |

## 2. Requirements

**Functional**

- Create hosted zones; return the set of name servers to delegate to at the registrar.
- Create, update and delete record sets in atomic change batches; query change status.
- Routing policies: weighted, latency-based, geolocation, failover, and multi-value answers, each
  optionally tied to a health check.
- Health checks (HTTP, HTTPS, TCP) from multiple locations, plus calculated checks that combine others.
- DNSSEC signing per zone, with key rollover and the DS record to hand to the parent.
- Query logs and per-zone query counts for billing.

**Non-functional**

- **Availability:** 100% for answering queries. A zone counts as unavailable in a minute only if *all*
  its name servers fail to answer; this is how AWS defines it for Route 53, with service credits starting
  below 100% ([Route 53 SLA](https://aws.amazon.com/route53/sla/)).
- **Latency:** answer from a PoP within ~20 ms round trip of most users' resolvers; server processing
  well under 1 ms.
- **Propagation:** p99 under 60 s from API acceptance to every server; an API to confirm `INSYNC`.
- **Static stability:** the data plane keeps answering correctly (including health-based failover) if
  the control plane is completely down.
- **Isolation:** an attack on one customer's zone must not take down other customers' zones.
- **Correctness:** never answer with data older than what the API reported as in sync; never serve
  another customer's records.

**Out of scope**

- Domain registration (the registrar and the TLD registry), although we must hand them DS records.
- Private DNS for cloud networks, service discovery (see [API Gateway & Service Discovery](../building-blocks/gateway-discovery.md)).
- Building the health-check probes' HTTP stack in detail.

## 3. Back-of-the-envelope estimates

**Zone data.** 500M record sets at ~200 bytes each in a compiled, indexed in-memory form (owner name,
type, TTL, data, routing policy, health check reference):

$$
5 \times 10^{8} \times 200\ \text{B} = 10^{11}\ \text{B} = 100\ \text{GB}
$$

With lookup indexes and DNSSEC signatures for the ~10% of zones that are signed, plan ~150 GB. That fits
in the RAM of one server with 512 GB, so **every server can hold every zone**. This matters: any server
can answer for any name server address, which makes moving addresses between servers a routing change
rather than a data migration.

**Queries and servers.** Assume one server answers ~1M queries/s for in-memory authoritative data (an
assumption; tuned authoritative servers on many cores can do more). Legitimate peak needs only

$$
\frac{3 \times 10^{7}\ \text{QPS}}{10^{6}\ \text{QPS per server}} = 30\ \text{servers}
$$

But the service runs in ~200 PoPs to be close to resolvers everywhere, with at least 8 servers per PoP
for the isolation scheme of section 7.7: ~1,600 servers, about **50 times** the legitimate peak. DNS
capacity is sized by attack traffic and footprint, not by customers.

**Bandwidth.** 30M QPS × ~250 bytes per response is 7.5 GB/s, about 60 Gbps of egress fleet-wide:
small. Attack traffic is what fills ports. With ~200 Gbps of edge capacity per PoP, the fleet has
\( 200 \times 200\ \text{Gbps} = 40\ \text{Tbps} \), but an attack is never spread evenly; botnets
concentrate on the PoPs nearest them.

**Changes.** Assume 2,000 record changes/s at peak (automation, certificate validation records,
deployment pipelines). At ~1 KB per change including metadata, each server receives ~2 MB/s of deltas,
and the distribution tier sends \( 2\ \text{MB/s} \times 1{,}600 \approx 3.2\ \text{GB/s} \) in total: a fan-out
tree through regional relays, not 1,600 connections to one database.

**Health checks.** 5M checks, each probed from 8 locations every 30 s (checks on the 10 s interval
triple their share):

$$
\frac{5 \times 10^{6} \times 8}{30\ \text{s}} \approx 1.3 \times 10^{6}\ \text{probes/s}
$$

The resulting state is tiny: one bit per check is 5M bits, **625 KB**, so the whole health vector can be
broadcast to every server every second (~8 Gbps fleet-wide through the same fan-out tree) and answers
never wait on a health lookup.

**TTLs decide load on us.** A resolver cache asks us about a name at most once per TTL. If a popular name
sits in ~500,000 resolver caches (ISP, enterprise and public resolver instances):

| TTL | Queries/s to us for that name |
|---|---|
| 60 s | \( 5 \times 10^{5} / 60 \approx 8{,}300 \) |
| 300 s | ~1,700 |
| 3,600 s | ~140 |

Customers choose short TTLs for agility and pay for it in query volume (which is also how DNS services
bill). Section 7.4 covers the trade-off.

**Logs.** 15M QPS average × 86,400 s ≈ 1.3 × 10¹² queries/day. At ~100 bytes per log line, that is
~130 TB/day raw if every query were logged, so logs are opt-in per zone, and billing uses per-zone
counters aggregated on each server.

!!! info "What the numbers tell you"
    The data is small and the legitimate traffic is modest; neither drives the design. Three things do:
    attack capacity and isolation (servers are bought for DDoS headroom), the fan-out of changes and
    health state to ~1,600 servers within seconds, and the fact that the data fits on every server,
    which allows any server to answer for any customer. The product's cost line is query volume, and
    customers control it through TTLs.

## 4. API design

```http
POST /v1/zones
{ "name": "example.com.", "caller_reference": "c4f1...", "dnssec": false }
201 Created
{ "zone_id": "Z07X", "name_servers": [
    "ns-1187.dns-a.example-provider.com.", "ns-334.dns-b.example-provider.net.",
    "ns-1602.dns-c.example-provider.org.", "ns-1990.dns-d.example-provider.co.uk." ] }

POST /v1/zones/Z07X/changes
{ "comment": "blue/green cutover",
  "changes": [
    { "action": "UPSERT", "record_set": {
        "name": "api.example.com.", "type": "A", "ttl": 60,
        "set_id": "eu", "policy": { "latency": { "region": "eu-west" } },
        "health_check_id": "hc_19", "values": ["192.0.2.10"] } },
    { "action": "UPSERT", "record_set": {
        "name": "api.example.com.", "type": "A", "ttl": 60,
        "set_id": "us", "policy": { "latency": { "region": "us-east" } },
        "health_check_id": "hc_20", "values": ["198.51.100.7"] } } ] }
202 Accepted { "change_id": "C9A2", "status": "PENDING", "zone_version": 118 }

GET /v1/changes/C9A2
200 OK { "status": "INSYNC", "zone_version": 118, "in_sync_at": "2027-01-01T10:00:41Z" }

POST /v1/health-checks
{ "type": "HTTPS", "target": "192.0.2.10", "path": "/healthz", "interval_s": 10,
  "failure_threshold": 3, "regions": 8 }

POST /v1/zones/Z07X/dnssec:enable
200 OK { "ksk_tag": 48213, "ds": "example.com. IN DS 48213 13 2 9F86D0..." }
```

- **Change batches are atomic and versioned.** A batch either applies completely or not at all, and
  produces a new zone version. Servers apply versions in order, so no resolver ever sees half a batch.
- **`PENDING` then `INSYNC`.** Route 53's `GetChange` uses the same two states: `INSYNC` means the change
  has propagated to all of its DNS servers for the zone
  ([GetChange](https://docs.aws.amazon.com/Route53/latest/APIReference/API_GetChange.html)). Automation
  (certificate validation, blue/green cutovers) waits on it instead of sleeping.
- **Optimistic concurrency.** Batches may carry the expected zone version, so two automation systems
  editing the same zone cannot silently overwrite each other.
- **Name servers span four TLDs.** Route 53 gives each hosted zone four name servers across four
  different top-level domains, so a problem in one TLD cannot remove all of them
  ([Route 53 FAQs](https://aws.amazon.com/route53/faqs/)). We copy the idea.

## 5. Data model

| Entity | Key | Main attributes | Where it lives |
|---|---|---|---|
| `zone` | `zone_id` | Apex name, owner account, assigned name server set, DNSSEC state, current version | Control-plane database (source of truth) |
| `record_set` | `zone_id`, name, type, `set_id` | TTL, values, routing policy, health check reference | Control-plane database; compiled into zone snapshots |
| `change_batch` | `change_id` | Zone, ordered changes, resulting version, status | Control-plane database; change log |
| `zone_snapshot` | `zone_id`, version | Compiled, indexed, optionally signed zone | Object storage and every server's memory |
| `ns_assignment` | `zone_id` | Four virtual name server IDs, one per color (section 7.7) | Control-plane database; compiled into a routing table on every server |
| `virtual_ns` | `vns_id` | Anycast address and the prefix it is announced in, color, current server pool | Routing control plane |
| `health_check` | `hc_id` | Target, protocol, interval, threshold, regions | Health-check control plane |
| `health_vector` | epoch | One bit per health check (plus last-change time) | Broadcast to every server every second |
| `dnssec_key` | `zone_id`, key tag | KSK and ZSK metadata, state in the rollover, private key reference in an HSM | Key service; private keys never leave it in offline-signing mode |
| `server_state` | `server_id` | Applied version per stream, health, PoP, color | Distribution tracker |

On the server, each zone is an in-memory structure keyed by owner name (a hash map or a
label-reversed trie that also finds the closest enclosing name for wildcards and delegations), with each
name holding its record sets and their routing policies. A query is a lookup plus, for policy records,
an evaluation against local state: the resolver's location (or EDNS Client Subnet), the latency table
and the health vector. **No query ever makes a network call.**

## 6. High-level design

```mermaid
flowchart LR
    CU["Customer API"] --> CP["Control plane<br/>validate, version"]
    CP --> DB[("Zone database<br/>source of truth")]
    DB --> CMP["Compiler and signer<br/>snapshots, deltas, RRSIGs"]
    CMP --> OS[("Versioned snapshots<br/>object storage")]
    CMP --> REL["Regional relays<br/>fan-out tree"]
    OS -.->|"bootstrap"| SRV
    REL --> AG["PoP agent"]
    AG --> SRV["Name servers<br/>all zones in memory"]
    HC["Health checkers<br/>many regions"] --> AGG["Health aggregator"]
    AGG -->|"health vector every 1 s"| REL
    R["Recursive resolvers"] -->|"anycast UDP and TCP"| SRV
    SRV -.->|"applied version"| TRK["Sync tracker<br/>INSYNC"]
    TRK -.-> CP
    RC["Routing control<br/>BGP announcements"] -.-> SRV
```

**Query path.** A recursive resolver sends a query to one of the zone's four name server addresses.
Each address is an anycast prefix announced from every PoP (section 7.2), so BGP delivers the packet to
a nearby PoP, where routers spread it across the servers of that address's pool. The server finds the
zone, evaluates any routing policy against local state, and answers from memory. If the resolver gets no
answer, it retries another of the four name servers.

**Change path.** The API validates the batch, writes it to the zone database with a new version, and the
compiler produces a delta (and a new snapshot periodically), signs it if the zone uses offline DNSSEC,
and publishes it into the distribution tree. PoP agents apply deltas in version order and servers swap
in the new zone version atomically. Each server reports the version it applied; when every server
serving the zone has it, the change is `INSYNC`.

**Health path.** Health checkers probe targets from many regions and report to aggregators, which decide
healthy or unhealthy per check and broadcast the whole health vector. Servers use the latest vector for
every policy answer.

```mermaid
sequenceDiagram
    participant C as Customer automation
    participant A as Control plane API
    participant K as Compiler
    participant R as Regional relay
    participant P as PoP agent
    participant S as Name server
    participant T as Sync tracker
    C->>A: change batch, expected version 117
    A->>A: validate, write version 118
    A-->>C: 202 PENDING
    A->>K: change log entry 118
    K->>R: delta 117 to 118, signed if needed
    R->>P: delta 118
    P->>P: verify checksum and sequence
    P->>S: atomic swap to version 118
    S->>T: applied zone Z07X v118
    T->>A: all servers for Z07X at 118
    C->>A: GetChange
    A-->>C: INSYNC
```

## 7. Deep dives

### 7.1 Authoritative and recursive roles

The two halves of DNS have opposite jobs:

| | Authoritative (this product) | Recursive resolver |
|---|---|---|
| Answers | Only for zones it hosts, from its own data | Any name, by walking the hierarchy and caching |
| Clients | Recursive resolvers (ISPs, enterprises, public resolvers) | Stub resolvers in operating systems and apps |
| State | Zone data, pushed by the operator | Cache, filled by queries, expired by TTL |
| Failure impact | The customer's domain vanishes for everyone, after caches expire | The resolver's users cannot resolve anything |
| Main attacks | Volumetric floods, random-subdomain floods, use as a reflector | Cache poisoning, use as an open reflector, abusive clients |

Two consequences shape the authoritative design:

- **Our clients are resolvers, not users.** The source address we see, and the location we route on, is
  the resolver's, unless it sends EDNS Client Subnet (section 7.5).
- **Resolvers retry across name servers.** A zone has several NS records; a resolver that gets no answer
  from one tries another, and many resolvers prefer the fastest-responding server over time. This
  built-in client failover is what makes a 100% target thinkable: the service only fails for a zone if
  all of its name servers fail together. Our job is to make their failures independent.

### 7.2 Anycast deployment: what it gives and what it does not

Every virtual name server address is an anycast prefix announced from every PoP (see
[Anycast and BGP basics](../foundations/networking.md#anycast-and-bgp-basics)). A /24 is the smallest IPv4
prefix that is widely accepted across the Internet, so addresses that must be withdrawn or moved
independently need their own /24 (or /48 for IPv6).

**What anycast gives:**

- **Proximity without DNS tricks.** Resolvers reach a nearby PoP by BGP; no second lookup is needed to
  find the name server.
- **Failover without client changes.** When a PoP dies, its BGP sessions drop and routes move to the
  next PoP as fast as BGP converges: seconds with fast failure detection (BFD), up to a minute or more if
  peers must wait for a hold timer. A PoP can be drained deliberately, and faster, by withdrawing its
  announcements.
- **Attack dilution.** A globally distributed botnet's traffic lands on many PoPs, each taking a share.
- **Good fit for DNS.** Most queries are a single UDP packet each way with no connection state, so it does
  not matter if consecutive queries reach different PoPs.

**What anycast does not give:**

- **Load awareness.** BGP picks paths by policy and AS-path length, not by PoP load or latency. A PoP
  whose catchment (the set of networks that route to it) includes a large ISP or a botnet can be
  overloaded while its neighbours are idle. Operators shape catchments with selective announcements,
  AS-path prepending and community tags, and measure them continuously.
- **Latency optimality.** "Nearest by BGP" can be a different continent for some networks. Measure from
  real resolvers (for example by logging which PoP serves each resolver prefix) and fix outliers with
  peering and announcement changes.
- **TCP guarantees.** If routes change mid-connection, packets of a TCP session can land on a PoP that
  has no state for it ([RFC 4786](https://www.rfc-editor.org/rfc/rfc4786) discusses this). DNS over TCP
  sessions are short, so this is rare and the resolver simply retries, but it matters for long-lived
  encrypted DNS sessions.
- **Independence.** If all four of a zone's addresses are announced from the same PoPs and served by the
  same servers, a single bad announcement or server bug hits all four. Section 7.7 splits them.

**Self-withdrawal needs a floor.** A PoP should withdraw its routes when it cannot serve correctly (for
example, if its data is too stale). But if the health signal is shared, every PoP withdraws at once.
That is what happened to Facebook on October 4, 2021: a command meant to assess backbone capacity
disconnected the backbone, and the DNS servers, designed to disable their BGP advertisements when they
could not reach the data centers, all withdrew, making the still-running DNS servers unreachable
([Facebook engineering](https://engineering.fb.com/2021/10/05/networking-traffic/outage-details/)).
Cloudflare's view from outside: routes to Facebook's DNS prefixes disappeared at about 15:58 UTC and
DNS worked again around 21:28 UTC, while resolvers handled about 30 times their usual query load from
retries ([Cloudflare](https://blog.cloudflare.com/october-2021-facebook-outage/)). Rule: automated
withdrawal may remove a PoP, never more than a small fraction of PoPs, and never the last announcement
of an address; a global decision to withdraw needs a human.

### 7.3 Zone data distribution: control plane to data plane

The control plane is in one primary region (Route 53's control plane is in us-east-1); the data plane
is global, in over 200 PoPs
([Route 53 control and data plane concepts](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/route-53-concepts.html#route-53-concepts-control-and-data-plane);
[AWS fault isolation boundaries](https://docs.aws.amazon.com/whitepapers/latest/aws-fault-isolation-boundaries/global-services.html)).
Getting 2,000 changes/s to 1,600 servers within 60 s, safely, is the core of the system.

**Versioned snapshots plus deltas.**

- Each zone has a monotonically increasing version. The compiler emits a **delta** per change batch
  (version n → n+1) and a **full snapshot** of each zone periodically and on demand.
- Deltas flow through a fan-out tree: compiler → a few regional relays → PoP agents → servers. Every
  message carries the zone ID, version and a checksum of the resulting zone, so a server can verify it
  applied the delta correctly and detect gaps.
- A server missing a version (a gap) fetches the delta from its relay, or the latest snapshot from object
  storage, instead of applying out of order.
- A new or rebooted server bootstraps from a global snapshot in object storage (~150 GB; a couple of
  minutes at 10 Gbps), then replays deltas from the snapshot's version. It does not announce its
  addresses until it has caught up. A server that starts serving before it has all zones answers
  `NXDOMAIN` or `REFUSED` for names that exist, the worst possible failure.

The standard DNS mechanism for this is zone transfer: `NOTIFY` ([RFC 1996](https://www.rfc-editor.org/rfc/rfc1996)),
incremental transfer ([IXFR, RFC 1995](https://www.rfc-editor.org/rfc/rfc1995)) and full transfer
([AXFR, RFC 5936](https://www.rfc-editor.org/rfc/rfc5936)), with the SOA serial as the version. It works
for one primary and a handful of secondaries. For 1,600 servers and 10M zones, a purpose-built log with
batched deltas is simpler to operate, but the model is the same. Offer AXFR/IXFR outward for customers
who run secondary DNS elsewhere. Cloudflare's [Quicksilver](../real-world/cloudflare.md#quicksilver-configuration-on-every-machine)
is a published example of the same pattern for configuration: a replicated log into a read-optimized
local store on every machine.

**Propagation SLO and `INSYNC`.** The tracker knows, for each zone, the set of servers that serve it and
are currently announcing, and the version each has applied. `INSYNC` is declared when all of them report
the version (or a later one). A server that is out of rotation (dead, drained, withdrawn) is left out of
that set, so one broken machine cannot hold every change `PENDING`; the price is the rule that it must
catch up before it announces again. The SLO is p99 under 60 s; the alert is on *lag*, the age of the
oldest unapplied version per server.

**Lag is judged against peers, not against the log head.** A single server that falls behind the rest of
its PoP and color by more than a threshold (say 5 minutes) stops announcing: its peers hold fresh data and
take its traffic, so withdrawing it costs nothing. But if many servers fall behind together, the fault is
in the distribution tier, not in the servers, and withdrawing them would turn a stalled pipeline into a
global outage (section 7.2). Then they keep serving what they have, the self-withdrawal cap applies, and
the pipeline is what gets paged.

**Static stability.** If the control plane, the compiler or the relays fail, servers keep serving their
last applied versions **indefinitely**, and health-based routing keeps working because the health
pipeline is part of the data plane. This is a deliberate departure from classic secondary DNS, where a
secondary stops answering for a zone once it has been unable to refresh for the SOA `EXPIRE` interval
([RFC 1034](https://www.rfc-editor.org/rfc/rfc1034), [RFC 1035](https://www.rfc-editor.org/rfc/rfc1035)).
AWS documents this split for Route 53: the control plane (the APIs that create, update and delete records
and health checks) is in us-east-1; the data plane answers queries "based on your hosted zones and health
check data", and the health-check data plane performs the checks, aggregates the results and delivers
them to the DNS data plane; AWS advises using data-plane functions where availability matters
([Route 53 control and data plane concepts](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/route-53-concepts.html#route-53-concepts-control-and-data-plane)).
The customer-facing lesson: build failover on health checks (data plane), not on API calls that edit
records (control plane). Since December 2025 Route 53 also offers
[accelerated recovery](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/accelerated-recovery.html),
an opt-in standby control plane in us-west-2 that lets record changes resume within about 60 minutes of a
us-east-1 impairment; changes accepted in us-east-1 but not yet copied are lost and must be resubmitted.
See [control plane vs data plane](../patterns/multi-region-cells.md#control-plane-vs-data-plane).

### 7.4 TTLs and negative caching

TTL is the customer's trade-off between agility and load (the table in section 3 and the
[networking page](../foundations/networking.md#dns-the-first-dependency-of-every-request)). The service's
job is to make the trade-off explicit and safe:

- **Defaults by record role.** 300 s for ordinary records, 60 s for records with health checks or
  routing policies, and long TTLs (a day or more) for the zone's NS records and the name server hosts'
  address records, which rarely change and which every resolver needs. (The copies in the parent zone,
  the delegation NS records and glue, carry TTLs set by the TLD registry, not by us.)
- **Failover time is detection plus propagation plus TTL.** With a 10 s check interval and a threshold of
  3 failures, detection takes ~30 s, health distribution ~1–2 s, and then resolvers keep the old answer
  for up to the TTL. A 60 s TTL gives ~1.5 minutes end to end, plus resolvers that hold records longer
  than told and clients that never re-resolve (connection pools). Say so in the documentation.
- **Lowering a TTL takes one old TTL to take effect.** Before a planned migration, lower the TTL at
  least one old TTL in advance. The API can warn when a change to a long-TTL record is followed by a
  value change within that period.

**Negative caching** ([RFC 2308](https://www.rfc-editor.org/rfc/rfc2308)). An `NXDOMAIN` or `NODATA`
answer carries the zone's SOA record, and resolvers cache the negative answer for the *minimum of the
SOA record's TTL and its `MINIMUM` field*; that field now means exactly this negative-caching TTL. The RFC
suggests resolvers cap negative caching, reporting that one to three hours works well as a default cap.
The classic failure: automation queries `_acme-challenge.example.com` before creating it, gets `NXDOMAIN`,
and the resolver caches that for the negative TTL, so validation fails after the record is created.
Default the negative TTL to a few minutes, not the day that older templates used, and tell automation
to wait for `INSYNC` before querying. RFC 2308 also lets resolvers cache server failures, for at most five
minutes, which is why a brief authoritative outage can linger in resolvers.

### 7.5 Health-checked failover, latency and geo routing, and EDNS Client Subnet

**Answer computation.** A policy record set is a small decision tree evaluated on the server:

```mermaid
flowchart TD
    Q["Query api.example.com A<br/>from resolver or ECS subnet"] --> L["Latency policy:<br/>rank regions for this subnet"]
    L --> H1{"Best region's<br/>health check healthy?"}
    H1 -->|"yes"| A1["Answer eu-west<br/>TTL 60"]
    H1 -->|"no"| H2{"Next region<br/>healthy?"}
    H2 -->|"yes"| A2["Answer us-east<br/>TTL 60"]
    H2 -->|"no"| F["All unhealthy:<br/>fail open, answer all"]
```

- **Latency routing** needs a table from client network (resolver address or ECS subnet, aggregated to
  prefixes) to measured latency per region. Build it offline from measurements (real-user monitoring,
  probes), compile it like zone data, and ship it to every server. It changes slowly, so daily updates
  suffice.
- **Geolocation routing** maps the client network to a country or region with an IP geolocation
  database, with a mandatory default record for unmapped networks.
- **Weighted routing** picks among record sets by weight per query. Resolvers cache the answer for the
  TTL, so weights apply per resolver cache, not per user; a large public resolver sees one answer for a
  whole TTL. Weights are accurate only over many resolvers.
- **Fail open.** If every candidate is unhealthy, answer with all of them rather than nothing. A false
  "all unhealthy" (the checkers' own network broke) must not turn into an outage of the customer's
  domain.

**Health checks.** The checker fleet probes each target from several regions, and an aggregator decides.
Route 53 considers an endpoint healthy if more than 18% of its health checkers report it healthy. AWS
says the value was chosen "to make sure that health checkers in multiple regions consider the endpoint
healthy", and that it prevents an endpoint from being marked unhealthy only because network conditions
isolated it from some checking locations
([Route 53 health checks](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/dns-failover-determining-health-of-endpoints.html)).
Put the other way round, at least 82% of checkers must see a failure before the endpoint is marked
down. The same page notes that you choose an interval of 10 or 30 seconds. Design rules for the checker
fleet:

- **Quorum across regions**, as above, so one checker region's connectivity cannot flip answers globally.
- **Rate-limit flapping**: require a state to hold for some time, and dampen checks that flip
  repeatedly.
- **Health state is data plane.** Checkers, aggregators and the broadcast of the health vector must run
  independently of the control plane (section 7.3).
- **Checkers are a traffic source.** 1.3M probes/s land on customers' endpoints; spread them over time
  and publish the checker address ranges so customers can allow them through firewalls.

**EDNS Client Subnet (ECS).** Without ECS, a user in Singapore using a resolver in the US gets the US
answer. [RFC 7871](https://www.rfc-editor.org/rfc/rfc7871) lets the resolver pass a truncated client
prefix (it recommends /24 for IPv4 and /56 for IPv6), and the authoritative server returns a scope saying
how widely its answer applies. The costs, which the RFC spells out:

- **Privacy.** The client's network is exposed to every authoritative server involved. The RFC
  recommends the option be off by default and suggests resolvers send it only to an allow-list of
  authoritative servers that use it, and never to root or TLD servers.
- **Cache fragmentation.** The resolver caches one answer per scope. A resolver serving users from 10,000
  /24 networks can hold 10,000 copies of one name where it held one, and asks us up to 10,000 times as
  often. The RFC warns that ECS "will significantly increase the size of the cache".
- **Our side:** return the *widest* correct scope. If the answer for a name is the same for all of
  Europe, return a short scope prefix so the resolver can share the cache entry; return /24 scope only
  for names whose answer really varies at that granularity. For names without routing policies, return
  scope 0.

### 7.6 DNSSEC signing

DNSSEC ([RFC 4033](https://www.rfc-editor.org/rfc/rfc4033), [4034](https://www.rfc-editor.org/rfc/rfc4034),
[4035](https://www.rfc-editor.org/rfc/rfc4035)) adds signatures (RRSIG) to record sets, with the zone's
public keys (DNSKEY) vouched for by a DS record in the parent zone. Validating resolvers reject answers
that do not verify, which turns every signing mistake into an outage for the zone.

**Offline versus online signing.**

| | Offline (pre-signed) | Online (signed at the server) |
|---|---|---|
| Where the private key lives | HSM in the control plane only | On, or reachable from, every name server |
| Signing cost | At change time, in the compiler | Per unique response (cached) |
| Dynamic answers (latency, geo, weighted, failover) | Must pre-sign every possible answer variant | Natural |
| Negative answers | Pre-computed NSEC or NSEC3 chain | Synthesized per query ("black lies") |
| Key compromise blast radius | Small | Any compromised server can sign anything for the zone |

**Decision:** offline signing for static record sets, where a change re-signs only the changed set; a
small number of pre-signed variants for policy records (each region's answer is a finite set, so each
variant is signed once); and online signing with ECDSA P-256 (algorithm 13,
[RFC 6605](https://www.rfc-editor.org/rfc/rfc6605)) for negative answers, with a per-zone signing key held
in a local signing service with restricted access. ECDSA keeps signatures at 64 bytes, far smaller than
RSA's, which matters for response size (section 7.8). Be clear about what the mix buys: any key in the
zone's DNSKEY set can sign any record, so a stolen online key forges positive answers too. The mixed
design has the online column's key-compromise blast radius; what it gains over fully online signing is
less signing work at query time, not a smaller blast radius.

**Denial of existence and zone walking.** To prove that a name does not exist, the classic NSEC record
names the next existing name in sorted order, which lets anyone enumerate a zone by walking the chain.
NSEC3 ([RFC 5155](https://www.rfc-editor.org/rfc/rfc5155)) hashes the names, but common names fall to
offline dictionary attacks, and extra hash iterations cost resolvers CPU without stopping them;
[RFC 9276](https://www.rfc-editor.org/rfc/rfc9276) recommends no extra iterations and no salt. Online
signers can avoid the chain entirely: Cloudflare's "black lies" answer a nonexistent name as if it
existed with no data (`NOERROR`, not `NXDOMAIN`), with an NSEC owned by the queried name whose next name is
the queried name with a `\000` label prepended, proving nothing else and revealing nothing; for a name that
does exist, the `NODATA` answer's NSEC lists every type except the one asked for
([Cloudflare](https://blog.cloudflare.com/black-lies/)). [RFC 9824](https://www.rfc-editor.org/rfc/rfc9824)
(2025) standardises this "compact denial of existence" and adds an `NXNAME` type in the NSEC bitmap so
resolvers can still tell a nonexistent name from an empty one. Two costs: every distinct nonexistent name
needs its own signature, and each NSEC covers only one name, so resolvers cannot reuse it to answer other
names (section 7.7).

**Key rollover.** Use a zone-signing key (ZSK) rolled frequently by pre-publishing the new key before
using it, and a key-signing key (KSK) rolled rarely, because it requires a new DS record in the parent
([RFC 6781](https://www.rfc-editor.org/rfc/rfc6781), [RFC 7583](https://www.rfc-editor.org/rfc/rfc7583)).
Every step must wait out the TTLs of the old records in resolvers' caches. CDS and CDNSKEY records
([RFC 7344](https://www.rfc-editor.org/rfc/rfc7344), [RFC 8078](https://www.rfc-editor.org/rfc/rfc8078))
let the parent pick up new DS records automatically, removing the manual registrar step where it is
supported.

**A real failure.** Slack's DNSSEC rollout on September 30, 2021 caused an outage for under 1% of its
users that lasted about 24 hours. A wildcard record (`*.slack.com`), a shape none of the domains Slack had
already signed had, triggered a bug in its provider's DNSSEC responses: `AAAA` queries for names covered
by the wildcard got an NSEC whose type bitmap omitted the `A` record that did exist, and resolvers doing
aggressive NSEC caching then answered `A` queries with no data. Rollback was slow because the `.com` zone has resolvers cache the DS record for 24 hours,
so removing it did not stop validation
([Slack engineering](https://slack.engineering/what-happened-during-slacks-dnssec-rollout/)). Lessons for
the provider: test signing against every record shape (wildcards, CNAMEs at delegations, empty
non-terminals) with several validating resolvers before enabling it for a zone, and make the DS TTL in the
parent part of the rollback plan.

### 7.7 DDoS resilience: shuffle sharding, random subdomains and reflection

**Shuffle sharding of name servers.** If every zone were served by the same four addresses, an attack on
any customer would hit every customer. AWS's Builders' Library describes Route 53's answer: 2,048 virtual
name servers, each zone assigned a shuffle shard of four, giving about 730 billion possible shards, with
the assignment arranged so that no two customer domains share more than two virtual name servers
([Workload isolation using shuffle-sharding](https://aws.amazon.com/builders-library/workload-isolation-using-shuffle-sharding/)).
Check the arithmetic:

$$
\binom{2048}{4} = \frac{2048 \times 2047 \times 2046 \times 2045}{24} \approx 7.3 \times 10^{11}
$$

If an attack saturates the four addresses of one zone, every other zone still has at least two
unaffected name servers, and resolvers retry to them. The general pattern is in
[shuffle sharding](../patterns/multi-region-cells.md#shuffle-sharding).

**Colors: making the four independent.** We add one constraint: split the 2,048 virtual name servers into
four **colors** of 512, and assign each zone one from each color. Then give each color its own server
pool in every PoP (at least two servers per color, hence the 8 servers per PoP in section 3), its own
anycast prefixes, its own name server domain (one of the four TLDs) and, crucially, its own deployment
wave (section 7.9). A bug, overload or bad announcement confined to one color removes at most one of
each zone's four name servers. The constraint costs little isolation: there are still
\( 512^{4} \approx 6.9 \times 10^{10} \) combinations, thousands of times more than the 10M zones.

**Random-subdomain ("water torture") attacks.** The attacker sends queries for random names under a
victim's zone (`x7f3k.example.com`, `q9z2a.example.com`, ...) through ordinary recursive resolvers.
Every name is new, so every resolver cache misses and forwards to us; the queries arrive from legitimate
resolver addresses, so they cannot be blocked by source. Defences:

- **Make the miss path cheap.** `NXDOMAIN` is a lookup in memory, and nothing in the path touches a
  database. Signed zones are the exception to "cheap": with online denial (section 7.6) every random name
  needs a fresh ECDSA signature that no cache can reuse, so a flood against a signed zone is a flood of
  signing work. Budget signing CPU per zone and let the admission rule below shed it.
- **Per-zone admission.** Track queries per zone per server (a count-min sketch or per-zone counters) and,
  when a zone is under attack, prioritize queries for names that exist in the zone (a hash set lookup)
  over those that do not. Legitimate traffic for real names keeps flowing; the flood of nonexistent names
  is shed.
- **Isolation.** Shuffle sharding and colors confine the damage to the victim's four addresses.
- **Help from resolvers.** Validating resolvers that implement aggressive use of NSEC and NSEC3
  ([RFC 8198](https://www.rfc-editor.org/rfc/rfc8198)) can answer random names from cached denial ranges
  without asking us, but only for signed zones that publish a real NSEC or NSEC3 chain, and the RFC itself
  notes this will not always be an effective defence. Our online "black lies" answers cover one name each,
  so they give resolvers nothing to reuse: the design trades this defence for not exposing zone contents.

**Being used as a reflector.** An attacker spoofs a victim's address in small queries and our large
responses hit the victim. Defences:

- **Response rate limiting (RRL).** Limit identical responses to the same client network per second;
  excess responses are dropped or truncated, and a legitimate resolver that gets a truncated answer
  retries over TCP, whose handshake an off-path spoofer cannot complete
  ([ISC: Using Response Rate Limiting](https://kb.isc.org/docs/aa-00994)).
- **Minimal `ANY` responses** ([RFC 8482](https://www.rfc-editor.org/rfc/rfc8482)), so the classic
  amplification query returns one small record set.
- **DNS cookies** ([RFC 7873](https://www.rfc-editor.org/rfc/rfc7873)) let servers recognize returning
  clients whose address is not spoofed and exempt them from rate limits.

**Volumetric floods.** Drop junk early (XDP/eBPF filters on the servers, upstream filtering with transit
providers), spread load with anycast, and keep per-PoP headroom. The mechanics match the
[CDN's DDoS section](cdn.md#710-origin-protection-and-ddos).

### 7.8 UDP size, truncation and TCP

- **512 bytes.** Classic DNS over UDP limits messages to 512 bytes ([RFC 1035](https://www.rfc-editor.org/rfc/rfc1035));
  a larger response is truncated with the TC bit, and the resolver retries over TCP.
- **EDNS(0)** ([RFC 6891](https://www.rfc-editor.org/rfc/rfc6891)) lets the resolver advertise a larger UDP
  buffer. Large UDP responses fragment at the IP layer, and fragments are often dropped by firewalls and
  can be abused for cache poisoning. DNS Flag Day 2020 recommended an EDNS buffer size of **1,232 bytes**
  (the IPv6 minimum MTU of 1,280 minus 48 bytes of headers), which avoids fragmentation on nearly all
  networks, and restated that DNS must work over TCP and that resolvers must retry over TCP on a
  truncated answer ([DNS Flag Day 2020](https://www.dnsflagday.net/2020/);
  [RFC 7766](https://www.rfc-editor.org/rfc/rfc7766)).
- **Design for small answers.** Cap the number of records in a multi-value answer, use ECDSA keys for
  DNSSEC, and avoid stuffing large TXT records into names that are queried often. Every truncated
  response costs a resolver an extra TCP round trip or two.
- **TCP at scale.** TCP needs connection state, so it is where SYN floods and connection exhaustion
  attacks land. Use SYN cookies, short idle timeouts, per-source connection limits, and size TCP capacity
  for the fraction of legitimate traffic that needs it (DNSSEC-heavy zones, RRL slips) plus attack
  headroom.

### 7.9 The 100% target and change safety

A 100% availability target, defined as "at least one of the zone's name servers answers", has direct
design consequences:

- **No single change may touch all of a zone's name servers at once.** Software, configuration,
  routing changes and data-pipeline changes roll out **one color at a time**, and within a color one PoP
  at a time, with a bake period and automated health checks between steps. Because every zone has one
  name server per color, a bad change can remove at most one of four.
- **Data changes are changes too.** A compiler bug can produce a snapshot that breaks every zone it
  touches. Validate every compiled delta (the zone still parses, its record counts and SOA are sane,
  apex records exist), canary it on one color's servers in one PoP, compare answers from the new and old
  versions for a sample of names, and only then fan out. A delta that fails validation stops the
  pipeline and servers keep the last good version (fail stale).
- **Diversity against correlated bugs.** Some operators run two independent DNS server implementations
  in different colors, so one parsing bug cannot take down every name server. It doubles the testing
  work; weigh it against the blast radius.
- **Emergency paths are narrow.** Some changes must move fast (DDoS mitigation rules); they get their own
  reviewed, audited path and still respect colors.

The public record shows what happens otherwise:

- **Akamai, July 22, 2021.** A software configuration update triggered a bug in the DNS system of its
  Secure Edge CDN at 15:45 UTC, affecting the availability of some customer websites; the disruption
  lasted up to an hour, until the update was rolled back ([Akamai](https://www.akamai.com/blog/news/akamai-summarizes-service-disruption-resolved)).
- **Facebook, October 4, 2021.** Section 7.2: health-driven BGP withdrawal removed every DNS PoP at once
  ([Facebook engineering](https://engineering.fb.com/2021/10/05/networking-traffic/outage-details/)).
- **Cloudflare 1.1.1.1, July 14, 2025.** A configuration error made on June 6 for a not-yet-live service
  accidentally referenced the public resolver's addresses; a later change triggered a global refresh that
  withdrew the resolver's prefixes worldwide for 62 minutes. Cloudflare noted that the legacy system
  involved did not use a gradual, staged deployment
  ([Cloudflare](https://blog.cloudflare.com/cloudflare-1-1-1-1-incident-on-july-14-2025/)).

All three are control-plane or configuration changes that reached every location at once. The general
practice is in [configuration changes are deployments](../operations/deployment.md#configuration-changes-are-deployments)
and [progressive delivery](../operations/deployment.md#progressive-delivery-zone-region-global).

```mermaid
flowchart LR
    B["New build or config"] --> V["Validate and replay<br/>query corpus"]
    V --> C1["Color 1, one PoP"]
    C1 --> C1A["Color 1, all PoPs"]
    C1A --> C2["Color 2, one PoP"]
    C2 --> C2A["Color 2, all PoPs"]
    C2A --> C3["Color 3"]
    C3 --> C4["Color 4"]
    C1 -.->|"answer diff or error rate"| RB["Halt and roll back<br/>only that color"]
    C1A -.-> RB
    C2 -.-> RB
    C2A -.-> RB
```

**Availability arithmetic.** If each color were independently unavailable for a zone 0.1% of the time,
all four together would be \( 0.001^{4} = 10^{-12} \) of the time; this is the
[parallel redundancy](../foundations/availability-slos.md#parallel-redundancy-adds-nines-if-failures-are-independent)
argument, and it is only as good as the independence. Correlated failures (a shared config push, a
shared BGP policy, a shared software bug) are the real risk, which is why the design spends its effort on
making the colors independent rather than on making each one more reliable. Two caveats customers should
know: a resolver that first tries a dead name server waits for a timeout (hundreds of milliseconds or
more) before trying the next, so "available" can still be slow; and the 100% target covers our servers
answering, not the customer's records being correct.

### 7.10 The recursive resolver side

A public recursive resolver (in the style of 1.1.1.1 or 8.8.8.8) is a different system: a global cache
that serves users' stub resolvers and talks to everyone's authoritative servers.

```mermaid
flowchart LR
    ST["Stub resolvers<br/>UDP, TCP, DoT, DoH"] --> FE["Resolver frontends<br/>anycast PoP"]
    FE -->|"hash of query name"| CA["Cache shard owner<br/>in the PoP"]
    CA -->|"miss"| IT["Iterator<br/>root, TLD, authoritative"]
    IT --> AU["Authoritative servers<br/>worldwide"]
    IT --> VA["DNSSEC validator"]
    VA --> CA
    CA --> FE
```

- **Cache sharding inside a PoP.** If every server caches independently, a PoP's hit ratio is one
  server's. Hash the query name to an owner server in the PoP, as a CDN does with cache keys (see the
  [CDN's one-cache-per-PoP design](cdn.md#74-one-cache-per-pop-consistent-hashing-and-request-coalescing)),
  and coalesce concurrent misses for the same name into one upstream query.
- **Prefetch and serve stale.** Refresh popular names shortly before their TTL expires, so users rarely
  wait. When authoritative servers are unreachable, serve expired answers for a bounded period
  ([RFC 8767](https://www.rfc-editor.org/rfc/rfc8767)), which turns a short authoritative outage into
  nothing visible.
- **Timeouts and retries are the resolver's main lever and main risk.** Track round-trip time per
  authoritative server and prefer fast ones, but bound retries: during the Facebook outage resolvers saw
  about 30 times their usual load from retries and returned and cached `SERVFAIL`
  ([Cloudflare](https://blog.cloudflare.com/october-2021-facebook-outage/)). Cache failures briefly and
  apply retry budgets (see the [retry storm lab](../labs/retry-storm.md)).
- **Privacy.** Support encrypted transport from stubs (DNS over TLS, [RFC 7858](https://www.rfc-editor.org/rfc/rfc7858);
  DNS over HTTPS, [RFC 8484](https://www.rfc-editor.org/rfc/rfc8484)), send only the minimum query name
  to each server on the way down (QNAME minimisation, [RFC 9156](https://www.rfc-editor.org/rfc/rfc9156)),
  and decide deliberately whether to send ECS (section 7.5): it improves CDN mapping and costs privacy and
  cache efficiency.
- **Validation.** Validate DNSSEC, use aggressive NSEC caching for signed zones
  ([RFC 8198](https://www.rfc-editor.org/rfc/rfc8198)), and randomize source ports and query IDs against
  spoofed-response cache poisoning.
- **Abuse.** Rate-limit per client network, refuse to be an open amplifier for spoofed UDP (prefer
  TCP or cookies for heavy sources), and watch for clients sending random-subdomain floods through you
  at someone else's zone.
- **Resolver outages are total for their users.** Unlike an authoritative outage (one domain), a resolver
  outage breaks every name for everyone using it, as the 1.1.1.1 incident of section 7.9 showed. Stub
  configurations should list resolvers from two independent operators.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks next |
|---|---|---|---|
| v1: a few servers | Thousands of zones, thousands of QPS | Open-source authoritative server (BIND, NSD, Knot style) on 4–6 unicast servers in 2–3 regions, zone files from a database, AXFR/IXFR to secondaries | DDoS capacity, propagation tracking, every zone on the same few servers |
| v2: anycast | ~100K zones, ~1M QPS | Anycast from ~20 PoPs, a pushed snapshot and delta pipeline, health checks, weighted and failover policies, `INSYNC` API | One attack hits every customer; global config pushes hit every server at once |
| v3: shuffle-sharded | ~10M zones, ~30M QPS, Tbps attacks | 2,048 virtual name servers in four colors, per-color rollout, data-plane health vector, ECS and latency tables, offline and online DNSSEC, XDP filtering | Control-plane region dependency for changes, catchment engineering across 200 PoPs |
| v4: control-plane resilience | Same, with stricter change SLOs | Control plane able to fail over to a second region for record changes (as Route 53's accelerated recovery does, section 7.3), per-customer change rate limits, continuous answer-diff canaries | Operating cost of independence (four colors, two implementations) |

## 9. Failure modes and mitigations

| Failure | Symptom | Detection | Mitigation |
|---|---|---|---|
| Bad software or config push | Wrong answers, crashes or no answers on updated servers | Answer-diff canaries, per-color error rates, external probes | One color at a time, automated halt and rollback, fail stale on bad config |
| Compiler emits a broken zone | A customer's domain answers `NXDOMAIN` for existing names | Delta validation, record-count and SOA checks, answer diffs | Reject the delta, keep last good version, alert |
| Server serves before catching up | `NXDOMAIN` for names that exist | Applied version vs log head | Never announce addresses until caught up |
| Distribution lag | Changes not `INSYNC`, stale answers | Per-server lag alert | Relays redundant per region, snapshot catch-up, withdraw a server that lags its peers; a fleet-wide lag keeps serving (pipeline fault) |
| Control plane down | No changes accepted | API health | Data plane keeps serving; health-based failover still works (static stability) |
| Mass self-withdrawal | Whole service unreachable | Announcement count per address | Automated withdrawal capped; never withdraw last announcements; human approval for global actions |
| Volumetric DDoS on one zone | That zone's four addresses saturated in some PoPs | Per-address traffic, PoP port utilization | Shuffle sharding limits blast radius; XDP drop; catchment shaping; upstream filtering |
| Random-subdomain flood | High `NXDOMAIN` rate for one zone, CPU rise | Per-zone query and `NXDOMAIN` rates | Prioritize existing names, per-zone admission, isolation by shard |
| Used as a reflector | Outbound traffic spikes to one victim | Identical responses per destination | RRL with TCP fallback, minimal ANY, DNS cookies |
| Health checkers partitioned | False failovers, flapping | Agreement between checker regions | Cross-region quorum, flap damping, fail open when all are unhealthy |
| DNSSEC signing error or rollover mistake | Validating resolvers return `SERVFAIL` for the whole zone | External validation probes from several resolvers | Pre-publish keys, wait out TTLs, test record shapes, rollback plan includes DS TTL |
| Large responses fragment | Timeouts for some resolvers | TC rate, TCP share, response size histograms | 1,232-byte EDNS limit, ECDSA, capped answer sizes, solid TCP support |
| BGP route leak or hijack | Queries land at the wrong network | External route monitoring | RPKI route origin validation, monitoring, max-prefix limits with peers |
| Negative answer cached before record exists | Validation or cutover fails for minutes | Customer reports, negative TTL audits | Short default negative TTL, wait for `INSYNC` in automation |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | When to switch |
|---|---|---|---|
| Reachability | Anycast from every PoP | Unicast name servers per region | Small footprint or no BGP capability |
| Data placement | Every zone on every server | Partition zones across servers | Data larger than server RAM |
| Distribution | Custom log of deltas plus snapshots | AXFR/IXFR between primaries and secondaries | Few servers, or interoperating with third-party secondaries |
| Control-plane failure | Serve last data indefinitely | Expire zones after SOA `EXPIRE` | Never for an anycast fleet; stale and answering beats silent |
| Isolation | Shuffle-sharded virtual name servers in four colors | Same name servers for all zones | A private DNS service with one tenant |
| Health state | Full bit vector broadcast every second | Per-check lookups at query time | Never; queries must not make network calls |
| DNSSEC | Offline for static sets, online ECDSA for negative answers | Fully online or fully offline | Fully offline if keys must never leave an HSM and zones are static |
| ECS | Honour it, return the widest correct scope | Ignore ECS | Zones without location-based policies (most zones) |
| Rollout | One color at a time, PoP by PoP | Global push with canary | Only a narrow, audited emergency path |

!!! tip "Principal's lens"
    - **Your availability is the independence of four things.** Resolvers already fail over across a
      zone's name servers. Spend the engineering on making those name servers fail independently
      (colors, separate prefixes, separate TLDs, separate rollout waves), not on making any one of them
      perfect.
    - **The control plane can be down; the data plane cannot.** Put everything that affects answers
      (zone data, health state, latency tables) on every server, and make sure a dead control plane only
      stops changes.
    - **Most outages in this space were changes.** DDoS attacks aside, the famous DNS outages were
      configuration pushes, automation and routing decisions applied everywhere at once. The rollout
      system is the most important component you will build.
    - **Capacity is bought for attackers.** Legitimate load needs a few dozen servers; the fleet is
      fifty times that. Measure the business by attack headroom per PoP and by blast radius per customer.
    - **Be honest about what DNS failover can do.** TTLs, resolver behaviour and client connection pools
      mean DNS moves traffic in minutes, not seconds. Sell it for region-level failover and point
      customers to anycast or load balancers for faster moves
      ([global load balancing](../building-blocks/load-balancing.md#global-load-balancing)).

## 11. Interview follow-ups

??? question "What does anycast give a DNS service, and what does it not?"
    It gives proximity without an extra lookup, failover through BGP convergence (seconds to a minute or
    so) with no client changes, and attack dilution
    across PoPs, and it suits DNS because most queries are stateless UDP. It does not give load awareness
    or latency-optimal routing (BGP picks by policy and path length), stable TCP under route changes, or
    independence: if all of a zone's addresses share PoPs, servers and routing policy, one mistake hits all
    of them.

??? question "How do you get a record change to 1,600 servers within a minute, and prove it?"
    Version every zone; emit a delta per change batch and periodic snapshots; push deltas through a fan-out
    tree of regional relays to PoP agents, which apply them in order and verify checksums; new servers
    bootstrap from a snapshot and replay. Each server reports its applied version to a tracker, which marks
    the change `INSYNC` when every server currently serving the zone has it (servers out of rotation must
    catch up before they announce again). Alert on lag, and pull an individual server that falls too far
    behind its peers out of rotation; if many fall behind together, the pipeline is broken, and they keep
    serving what they have.

??? question "The control plane region is down. What still works?"
    Everything that answers queries: servers keep their last applied zone versions, health checkers and
    the health vector keep flowing, and failover records keep switching on health. Record changes, new
    zones and health-check configuration changes fail until the control plane returns. That is why
    customers should fail over with health checks rather than by editing records.

??? question "Explain shuffle sharding for name servers, with numbers."
    With 2,048 virtual name servers and four per zone, there are about 7.3 × 10¹¹ combinations, so each
    zone can have its own, and assignments can keep any two zones from sharing more than two. An attack
    that takes out one zone's four addresses leaves every other zone with at least two working ones, and
    resolvers retry to them. Adding colors (one name server per zone from each of four groups) also bounds
    what any single deployment can break.

??? question "A customer's domain is under a random-subdomain attack. What do you do?"
    The queries come through real resolvers, so source blocking does not work. Keep the `NXDOMAIN` path
    cheap and in memory, detect the per-zone spike, and prioritize queries for names that exist in the zone
    over nonexistent ones; shuffle sharding confines the load to the victim's four addresses. For zones
    signed with a real NSEC or NSEC3 chain, resolvers doing aggressive NSEC caching absorb part of the
    flood; with online per-name denial they cannot, and each random name costs a signature, so per-zone
    signing budgets matter.

??? question "Why did the ACME challenge fail even though the TXT record was created?"
    Something queried the name before it existed, got `NXDOMAIN`, and the resolver cached that answer for
    the negative TTL: the minimum of the SOA record's TTL and its MINIMUM field (RFC 2308). Keep negative
    TTLs short and make automation wait for the change to be `INSYNC` before anything queries the name.

??? question "Online or offline DNSSEC signing?"
    Offline keeps private keys in an HSM and costs nothing per query, but every possible answer must be
    pre-signed, which is awkward for latency, geo and weighted records, and negative answers need an
    NSEC or NSEC3 chain that leaks the zone's names. Online signing handles dynamic answers and minimal
    denial ("black lies") but puts signing keys near the edge. A mixed design signs static sets offline
    and negative answers online with ECDSA P-256; it saves signing work, but because any zone key can sign
    any record, the online key still needs edge-grade protection.

??? question "What does a 100% availability SLA change in your deployment process?"
    It forbids any change from reaching all of a zone's name servers at once. Group name servers into
    colors so each zone has one per color, then roll out software, configuration, routing and data-pipeline
    changes one color (and one PoP) at a time with automated answer-diff checks. A bad change then
    removes at most one of four name servers, and resolvers route around it.

## References

- [RFC 1034: Domain Names, Concepts and Facilities](https://www.rfc-editor.org/rfc/rfc1034) and
  [RFC 1035: Domain Names, Implementation and Specification](https://www.rfc-editor.org/rfc/rfc1035).
- [RFC 2308: Negative Caching of DNS Queries](https://www.rfc-editor.org/rfc/rfc2308).
- DNSSEC: [RFC 4033](https://www.rfc-editor.org/rfc/rfc4033), [RFC 4034](https://www.rfc-editor.org/rfc/rfc4034),
  [RFC 4035](https://www.rfc-editor.org/rfc/rfc4035), [RFC 5155 (NSEC3)](https://www.rfc-editor.org/rfc/rfc5155),
  [RFC 9276 (NSEC3 parameters)](https://www.rfc-editor.org/rfc/rfc9276),
  [RFC 9824 (compact denial of existence)](https://www.rfc-editor.org/rfc/rfc9824), [RFC 6605 (ECDSA)](https://www.rfc-editor.org/rfc/rfc6605),
  [RFC 6781 (operational practices)](https://www.rfc-editor.org/rfc/rfc6781), [RFC 7583 (rollover timing)](https://www.rfc-editor.org/rfc/rfc7583),
  [RFC 7344](https://www.rfc-editor.org/rfc/rfc7344) and [RFC 8078](https://www.rfc-editor.org/rfc/rfc8078) (CDS/CDNSKEY),
  [RFC 8198 (aggressive use of the validated cache)](https://www.rfc-editor.org/rfc/rfc8198).
- Transport and size: [RFC 6891 (EDNS(0))](https://www.rfc-editor.org/rfc/rfc6891), [RFC 7766 (DNS over TCP)](https://www.rfc-editor.org/rfc/rfc7766),
  [DNS Flag Day 2020](https://www.dnsflagday.net/2020/), [RFC 8482 (minimal ANY)](https://www.rfc-editor.org/rfc/rfc8482),
  [RFC 7873 (DNS cookies)](https://www.rfc-editor.org/rfc/rfc7873).
- Zone transfer: [RFC 1995 (IXFR)](https://www.rfc-editor.org/rfc/rfc1995), [RFC 1996 (NOTIFY)](https://www.rfc-editor.org/rfc/rfc1996),
  [RFC 5936 (AXFR)](https://www.rfc-editor.org/rfc/rfc5936).
- [RFC 7871: Client Subnet in DNS Queries](https://www.rfc-editor.org/rfc/rfc7871) and
  [RFC 4786: Operation of Anycast Services](https://www.rfc-editor.org/rfc/rfc4786).
- Resolver side: [RFC 8767 (serve stale)](https://www.rfc-editor.org/rfc/rfc8767), [RFC 9156 (QNAME minimisation)](https://www.rfc-editor.org/rfc/rfc9156),
  [RFC 7858 (DNS over TLS)](https://www.rfc-editor.org/rfc/rfc7858), [RFC 8484 (DNS over HTTPS)](https://www.rfc-editor.org/rfc/rfc8484).
- AWS: [Workload isolation using shuffle-sharding](https://aws.amazon.com/builders-library/workload-isolation-using-shuffle-sharding/),
  [Route 53 SLA](https://aws.amazon.com/route53/sla/), [Route 53 FAQs](https://aws.amazon.com/route53/faqs/),
  [How Route 53 determines health](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/dns-failover-determining-health-of-endpoints.html),
  [GetChange](https://docs.aws.amazon.com/Route53/latest/APIReference/API_GetChange.html),
  [Route 53 control and data plane concepts](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/route-53-concepts.html#route-53-concepts-control-and-data-plane),
  [Route 53 accelerated recovery](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/accelerated-recovery.html),
  [AWS Fault Isolation Boundaries: global services](https://docs.aws.amazon.com/whitepapers/latest/aws-fault-isolation-boundaries/global-services.html).
- Incidents: [Akamai, July 22, 2021](https://www.akamai.com/blog/news/akamai-summarizes-service-disruption-resolved),
  [Facebook, October 4, 2021](https://engineering.fb.com/2021/10/05/networking-traffic/outage-details/) and
  [Cloudflare's view of it](https://blog.cloudflare.com/october-2021-facebook-outage/),
  [Slack DNSSEC rollout, September 30, 2021](https://slack.engineering/what-happened-during-slacks-dnssec-rollout/),
  [Cloudflare 1.1.1.1, July 14, 2025](https://blog.cloudflare.com/cloudflare-1-1-1-1-incident-on-july-14-2025/).
- Cloudflare: [DNSSEC done right: black lies](https://blog.cloudflare.com/black-lies/).
- ISC: [Using Response Rate Limiting (RRL)](https://kb.isc.org/docs/aa-00994).
- [Root server system](https://root-servers.org/): 13 root server identities run by 12 operators from
  more than 2,000 anycast instances, the largest anycast DNS deployment.
- Related on this site: [Networking for Architects](../foundations/networking.md), [CDN](cdn.md),
  [Load Balancing](../building-blocks/load-balancing.md), [Multi-Region & Cells](../patterns/multi-region-cells.md),
  [Deployment & Release Engineering](../operations/deployment.md), [Availability & SLOs](../foundations/availability-slos.md),
  [Cloudflare](../real-world/cloudflare.md), [Rate limiter](rate-limiter.md), [retry storm lab](../labs/retry-storm.md).
