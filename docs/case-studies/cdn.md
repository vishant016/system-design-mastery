# Design a Content Delivery Network (CDN)

!!! abstract "The problem in one minute"
    You are the CDN provider. Thousands of customers point their hostnames at you, and you must
    serve their content from hundreds of points of presence (PoPs) worldwide: 100 Tbps at peak, tens
    of millions of requests per second, with most users within a few tens of milliseconds of a PoP.
    The data plane is a planet-sized, multi-tenant cache: route each user to a good PoP, terminate TLS
    for millions of hostnames, find the object in a cache hierarchy without storing it twenty times,
    and protect origins from both misses and attacks. The control plane is the dangerous part: every
    customer's configuration, certificates and purges must reach every server within seconds, and the
    same speed that makes the product good is what has taken large parts of the Internet offline. The
    design that wins treats the edge as a statically stable data plane that keeps serving on its last
    known good state, and treats every configuration change like a software deploy.

This page designs the CDN itself. For how to *use* a CDN as an application architect (cache headers,
versioned URLs, signed URLs, multi-CDN, cost), read [CDN & Edge](../building-blocks/cdn.md) first;
this page builds on it and does not repeat it. [Cloudflare](../real-world/cloudflare.md) covers one
provider's anycast load balancing, configuration system and outages in depth.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
|---|---|---|
| Who are the customers? | Thousands of businesses, from small sites to streaming services; ~1M configured properties, ~10M hostnames | Multi-tenancy, config and certificate scale |
| What content? | Static web assets, images, software downloads, VOD and live video segments, plus uncacheable API and HTML traffic | Object sizes from 1 KB to tens of GB; dynamic acceleration needed too |
| Peak traffic? | 100 Tbps egress, ~55M requests/s | PoP count, server count, backbone |
| Pull or push? | Pull from customer origins, with optional pre-warming for big releases | Cache hierarchy and coalescing do the heavy lifting |
| Latency target? | Cache hit served with p50 under 20 ms time-to-first-byte from the PoP for most of the world's users | PoP placement and routing |
| Purge speed? | Purge by URL or tag visible globally in under 1 s at p50 and under 5 s at p99 | Purge fan-out design |
| Config change speed? | Customer config live globally within a minute, emergency security rules within seconds | Control plane, staged rollout |
| TLS? | Every request is HTTPS; customers bring their own certificates or we issue them automatically | Certificate management at scale |
| Security scope? | DDoS absorption, WAF and rate limiting included | Anycast, per-PoP mitigation |
| Billing? | By bytes delivered and requests, per customer, per region | Complete, accurate usage counts |

## 2. Requirements

**Functional**

- Serve HTTP/1.1, HTTP/2 and HTTP/3 for customer hostnames, caching according to HTTP semantics
  ([RFC 9111](https://www.rfc-editor.org/rfc/rfc9111)) and customer rules.
- Customer configuration: origins, cache rules, cache key rules, headers, redirects, WAF and rate
  limiting policies, edge functions. Versioned, with activation and rollback.
- Purge by URL, by tag (surrogate key), by prefix and by hostname, with hard or soft semantics.
- TLS for every hostname: customer-uploaded or automatically issued certificates.
- Range requests, large-file and video segment delivery.
- Logs and usage: real-time analytics, optional raw log delivery to customers, exact billing counts.

**Non-functional**

- Availability: 99.99% for the data plane per customer, which in practice means no global outages;
  a single PoP failing must be invisible beyond a brief reroute.
- Latency: hit served within a few milliseconds of server time; the rest is network distance.
- Static stability: PoPs keep serving with the last known good configuration if the control plane is
  unreachable.
- Isolation: one customer's traffic, attack or configuration cannot degrade others.
- Origin protection: the origin sees roughly one request per object per TTL, not one per PoP or per
  server.

**Out of scope**

- The customer's origin and storage (see [object storage](../building-blocks/object-storage.md)).
- Video encoding and packaging (see [video streaming](video-streaming.md) and
  [live streaming](live-streaming.md)); we deliver the segments.
- Building the WAF rule language and bot detection models in detail.

## 3. Back-of-the-envelope estimates

**Requests.** Split the 100 Tbps peak into two classes, because they behave nothing alike. Assume 80% of
bytes are video and large files averaging 2 MB per response, and 20% are web objects and API responses
averaging 50 KB:

$$
\frac{80 \times 10^{12}\ \text{b/s}}{8 \times 2 \times 10^{6}\ \text{B}} = \frac{10^{13}\ \text{B/s}}{2 \times 10^{6}\ \text{B}} = 5 \times 10^{6}\ \text{RPS (video)}
$$

$$
\frac{20 \times 10^{12}\ \text{b/s}}{8 \times 5 \times 10^{4}\ \text{B}} = \frac{2.5 \times 10^{12}\ \text{B/s}}{5 \times 10^{4}\ \text{B}} = 5 \times 10^{7}\ \text{RPS (web)}
$$

About **55M requests/s** at peak. Video carries 80% of the bytes with under 10% of the requests; web
objects carry 90% of the requests with 20% of the bytes. Bytes drive network and disk; requests drive
CPU, TLS and logs.

**Servers.** Plan a modern edge server (2 × 100 GbE, NVMe, TLS offload or kTLS) at **50 Gbps sustained** for
a mixed workload, leaving headroom for TLS, cache misses and bursts:

$$
\frac{100\ \text{Tbps}}{50\ \text{Gbps}} = 2{,}000 \text{ servers at perfect placement}
$$

Per server that is \( 55 \times 10^{6} / 2{,}000 = 27{,}500 \) RPS, comfortably within what a tuned proxy
does. Bandwidth, not requests, is the binding constraint. Real capacity must be **~2.5x** higher, about
**5,000 edge servers**, because:

- Capacity is fixed per PoP while demand peaks locally each evening, so every PoP is sized for its own peak.
- Each PoP must absorb a neighbor's traffic when that neighbor is drained (N+1 at the PoP level).
- Volumetric DDoS attacks land on the same links and CPUs as customers.

**PoPs.** To put most users within ~20–30 ms round trip of a PoP, plan **~250 edge PoPs**. That averages
20 servers (about 1 Tbps) per PoP, but the distribution is heavily skewed: large metro PoPs (Frankfurt,
Ashburn, Tokyo) run hundreds of servers, small PoPs in secondary cities run a handful.

**Cache storage.** Each server holds ~512 GB of RAM and 8 × 7.68 TB ≈ 60 TB of NVMe:

| Scope | RAM | SSD |
|---|---|---|
| One server | 0.5 TB | 60 TB |
| Average PoP (20 servers, hashed, each object stored once) | 10 TB | 1.2 PB |
| Whole edge (5,000 servers) | 2.5 PB | 300 PB |

The middle row only holds if the PoP acts as one cache (section 7.4). If each server cached independently,
the PoP's effective capacity would be one server's 60 TB, not 1.2 PB.

**Hit ratio and origin traffic.** Assume the edge achieves a 90% byte hit ratio and the tiers behind it
(regional tier and shield together) hit 70% of what the edge misses:

$$
\text{origin bytes} = 100\ \text{Tbps} \times (1 - 0.9) \times (1 - 0.7) = 100 \times 0.1 \times 0.3 = 3\ \text{Tbps}
$$

For requests, assume an 85% edge request hit ratio (lower than the byte ratio because uncacheable API and
HTML calls are small and numerous) and 60% at the shield tier:

$$
55 \times 10^{6} \times 0.15 = 8.25 \times 10^{6}\ \text{RPS to tier 2}, \qquad 8.25 \times 10^{6} \times 0.4 = 3.3 \times 10^{6}\ \text{RPS to origins}
$$

The 10 Tbps between edge and tier 2 crosses your backbone or paid transit, so the tier-2 hit ratio is a
cost line too.

**Logs.** At an average of ~60% of peak, 33M requests/s:

$$
33 \times 10^{6} \times 86{,}400 \approx 2.85 \times 10^{12}\ \text{log lines/day}
$$

At ~500 bytes per line that is \( 2.85 \times 10^{12} \times 500 \approx 1.4 \times 10^{15} \) B, about
**1.4 PB/day raw**, roughly 140 TB/day at 10:1 compression. The log pipeline is a large system in its own
right.

**Control plane.** If customers make ~300 configuration changes per second at peak, delivering each to
5,000 servers is \( 300 \times 5{,}000 = 1.5 \times 10^{6} \) deliveries/s: a fan-out tree, not a central
push. Purges at 10K/s to 250 PoPs are \( 2.5 \times 10^{6} \) PoP-level deliveries/s; batching every 10 ms
cuts that to \( 250 \times 100 = 25{,}000 \) batch messages/s.

**Certificates.** 10M hostnames at ~5 KB per certificate and key is ~50 GB. With 90-day certificates
renewed at 60 days, \( 10^{7} / (60 \times 86{,}400\ \text{s}) \approx 1.9 \) renewals/s.
Plan for more: the CA/Browser Forum
[caps public certificates](https://www.digicert.com/blog/tls-certificate-lifetimes-will-officially-reduce-to-47-days)
at 200 days since March 2026, 100 days from 15 March 2027 and 47 days from 15 March 2029. At 47 days, renewed
after about 31, the rate roughly doubles to ~3.7/s.

**TLS handshakes.** At ~10 requests per connection, 55M RPS is 5.5M new connections/s. If half resume a
session, 2.75M full handshakes/s across 5,000 servers is 550 per server per second: trivial for ECDSA
signing in steady state, but a handshake flood multiplies this by orders of magnitude.

!!! info "What the numbers tell you"
    Bytes decide hardware: 100 Tbps needs thousands of servers and the binding constraint is NIC and
    disk bandwidth, not request rate. Hit ratio is the multiplier on everything behind the edge: each
    point of edge byte hit ratio is 1 Tbps of backbone traffic (0.3 Tbps of it reaching origins). The control plane looks small
    (a few hundred changes per second) but fans out to millions of deliveries per second and reaches
    every server, which makes it the highest blast-radius component. Logs, at over a petabyte a day
    raw, are the largest data system you will run.

## 4. API design

Three surfaces: the customer control-plane API, the HTTP contract between customer origins and the CDN,
and the contract with end users.

**Control plane** (versioned configuration, explicit activation):

```http
POST /v1/services/svc_81/versions                    # clone active version into a draft
PUT  /v1/services/svc_81/versions/42
{ "hostnames": ["www.shop.example", "img.shop.example"],
  "origins": [{ "name": "primary", "host": "origin.shop.example", "port": 443,
                "shield": "fra", "connect_timeout_ms": 1000 }],
  "cache_key": { "query": { "allow": ["page", "size", "v"] }, "headers": ["X-Device-Class"],
                 "cookies": [] },
  "rules": [{ "match": "path ^/api/", "cache": "bypass" },
            { "match": "path ^/static/", "default_ttl": "1y" }],
  "waf": { "policy": "owasp-core", "mode": "block" } }

POST /v1/services/svc_81/versions/42/activate        # validated, then staged rollout
{ "rollout": "standard" }                            # or "emergency" (audited, security only)
202 Accepted { "activation_id": "act_9c", "status": "validating" }

GET  /v1/activations/act_9c
200 { "status": "rolling_out", "stage": "canary_pops", "servers_converged": 0.04 }
```

**Purge:**

```http
POST /v1/services/svc_81/purge
{ "tags": ["product-123"], "mode": "soft" }          # or "urls": [...], "prefix": "/img/2026/"
202 Accepted { "purge_id": "pg_51e", "accepted_at": "2026-12-31T10:00:00.120Z" }

GET /v1/purges/pg_51e
200 { "status": "complete", "pops_confirmed": 250, "pops_total": 250, "p99_ms": 1840 }
```

**Certificates and usage:**

```http
POST /v1/certificates          { "hostnames": ["www.shop.example"], "issuance": "managed" }
GET  /v1/usage?service=svc_81&from=2026-12-01&to=2026-12-31&group_by=region
```

**Origin-to-CDN contract.** The origin controls caching with standard headers: `Cache-Control` with
`s-maxage`, `stale-while-revalidate` and `stale-if-error`; `CDN-Cache-Control`
([RFC 9213](https://www.rfc-editor.org/rfc/rfc9213)) for CDN-only policy; validators (`ETag`,
`Last-Modified`); and a tag header (vendors call it `Surrogate-Key` or `Cache-Tag`) listing the purge tags
for the response.

**CDN-to-user contract.** Responses carry `Age` and the standard `Cache-Status` header
([RFC 9211](https://www.rfc-editor.org/rfc/rfc9211)), for example
`Cache-Status: ExampleCDN-shield; fwd=uri-miss; stored, ExampleCDN-edge; hit` (the cache nearest the
origin is listed first), so customers can debug
which tier served a response without opening a support ticket.

## 5. Data model

| Entity | Key | Main attributes | Where it lives | Access pattern |
|---|---|---|---|---|
| `service_config` | `service_id`, `version` | Hostnames, origins, rules, cache key policy, WAF policy, edge code reference | Control-plane database (source of truth); compiled snapshot on every server | Read on every request (local, microseconds); written a few hundred times/s globally |
| `hostname_index` | Hostname (and wildcard) | `service_id`, active version, certificate ID | Every server, memory-mapped key-value store | Lookup per new connection (SNI) and per request (`Host`) |
| `certificate` | `cert_id` | Chain, key reference (local, HSM or remote key server), expiry, hostnames | Regional key store; cached in PoP memory on demand | Load on first SNI match; renewed ~2/s globally |
| `cache_object` | Hash of the normalized cache key | Storage location (RAM, SSD offset, chunk map), size, `fetched_at`, freshness lifetime, validators, `Vary` secondary keys, tags, tenant ID | Local to the owning server(s) in a PoP | Lookup per request; insert on admitted miss |
| `purge_record` | `purge_id` | Service, scope (URL, tag, prefix, all), mode (hard, soft), timestamp, sequence number | Durable purge log; recent window on every PoP | Applied once; checked lazily on hits |
| `usage_counter` | `customer`, `service`, `pop`, `minute` | Requests, bytes by class, status codes | Aggregated on server, shipped to a billing store | Upserted every minute; idempotent by key |
| `pop_state` | `pop_id` | Capacity, health, BGP announcements, drain state | Routing control plane | Read by DNS mapping and drain automation |

The cache index on each server is an in-memory hash table from the 128-bit hash of the cache key to
metadata (about 100 bytes per object). A server with 60 TB of SSD and a 100 KB average object holds
\( 6 \times 10^{13} / 10^{5} = 6 \times 10^{8} \) objects, so the index is ~60 GB of RAM. Small objects
make the index, not the disk, the limit; that is why some designs keep only a compact digest in RAM and the
rest of the metadata on SSD next to the object.

Configuration is the one piece that must be present on every server before it can serve a byte. Store it
the way [Cloudflare's Quicksilver](../real-world/cloudflare.md) does: a read-optimized, memory-mapped
local store, replicated from a single-writer log with sequence numbers, so a server can always serve from
its last consistent snapshot.

## 6. High-level design

```mermaid
flowchart LR
    U["Users"] -->|"DNS or anycast"| L4["PoP edge routers<br/>and L4 balancer"]
    subgraph POP["Edge PoP"]
        L4 --> FE["Frontend proxy<br/>TLS, WAF, rules"]
        FE -->|"hash of cache key"| OWN["Owner cache server<br/>RAM and SSD"]
    end
    OWN -->|"miss, coalesced"| T2["Regional tier<br/>larger disks"]
    T2 -->|"miss, coalesced"| SH["Origin shield<br/>PoP near origin"]
    SH -->|"warm connections"| ORG["Customer origin"]
    API["Customer API"] --> CP["Config and purge<br/>control plane"]
    CP -.->|"fan-out tree"| FE
    CP -.->|"purge stream"| OWN
    FE -.->|"logs, counters"| LOGS["Log and billing<br/>pipeline"]
    RT["Routing control<br/>health, BGP, DNS map"] -.-> L4
```

**Request path.** The user reaches a nearby PoP via anycast or DNS mapping (section 7.1). An L4 load
balancer spreads connections across servers; any server can terminate TLS, apply the customer's rules
and WAF, and compute the cache key. It then forwards the request to the server that owns that key in the
PoP (consistent hashing), which serves from RAM or SSD or fetches upstream. Misses climb a regional tier
and an origin shield before reaching the origin, and at each level concurrent misses for the same key
collapse into one fetch.

**Control path.** Customer changes go to the control-plane API, are validated and compiled into a
snapshot, then roll out in stages through a fan-out tree to every server. Purges take a separate,
faster path, because their blast radius is limited to cache contents, not behavior.

**Observability path.** Every server aggregates exact per-customer counters locally and ships them for
billing, and ships sampled or full request logs into the analytics pipeline.

The data plane depends on the control plane for *changes*, never for *serving*. If the control plane
disappears, every PoP keeps serving with its last known good configuration, certificates and routes.

```mermaid
sequenceDiagram
    participant U as User
    participant F as Frontend server
    participant O as Owner server
    participant T as Regional tier
    participant S as Origin shield
    participant G as Origin
    U->>F: GET /img/p123.jpg (TLS, SNI img.shop.example)
    F->>F: hostname to service, rules, WAF, cache key
    F->>O: lookup key hash
    alt fresh in RAM or SSD
        O-->>F: object
    else miss or stale
        O->>T: conditional GET (one per key, others wait)
        T->>S: forward on miss
        S->>G: GET with If-None-Match
        G-->>S: 200 or 304
        S-->>T: object
        T-->>O: object
        O->>O: admission check, store
        O-->>F: object
    end
    F-->>U: 200, Age, Cache-Status
```

## 7. Deep dives

### 7.1 PoP placement, tiers and request routing

**Placement.** PoPs go where users and networks meet: Internet exchange points and carrier-neutral
colocation facilities in large metros, where you can peer directly with eyeball ISPs (settlement-free
peering is far cheaper than transit). The largest CDNs also place servers *inside* ISP networks, as
[Akamai described](https://dl.acm.org/doi/10.1145/1842733.1842736) and Netflix Open Connect does,
trading operational complexity for proximity and avoided transit. The tiers:

| Tier | Count (our design) | Role | Hardware bias |
|---|---|---|---|
| Edge PoP | ~250 | Terminate users, serve the head of the popularity curve | RAM and NVMe, high NIC bandwidth |
| Regional tier | ~15–25 | Aggregate many edges so long-tail objects get enough requests to be worth caching | Large SSD and HDD capacity |
| Origin shield | 1 per origin (customer picks a PoP near their origin), with a standby PoP for failover | Collapse all misses for an origin into one cache, protect the origin | Same as regional |

Each tier trades extra latency on a miss for a higher combined hit ratio. A regional tier is worth it
when the extra hop (often 10–40 ms) costs less than the origin round trip it saves and the backbone is
cheaper than origin egress.

**Routing users to a PoP.** Two mechanisms, which large CDNs often combine:

| | DNS-based mapping (GeoDNS) | Anycast |
|---|---|---|
| How | Authoritative DNS returns the IP of a PoP chosen per resolver (or client subnet) | Every PoP announces the same prefixes; BGP picks the path |
| Load awareness | High: the mapper sees PoP load and can shift map units | Low: BGP knows nothing about load |
| Granularity | Per resolver or per /24 with EDNS Client Subnet ([RFC 7871](https://www.rfc-editor.org/rfc/rfc7871)) | Per network path, decided by other people's routers |
| Failover speed | Bounded by DNS TTLs (often 20–60 s), and some resolvers hold records longer | BGP convergence, usually seconds |
| Accuracy | Wrong when the user's resolver is far from the user (public resolvers) | Wrong when BGP's shortest AS path is not the lowest-latency path |
| DDoS | Attack follows the DNS answer to one PoP | Attack is spread across every PoP announcing the prefix |
| Connection stability | Stable: a client keeps its IP | A route change mid-connection can land packets at another PoP and break TCP ([RFC 4786](https://www.rfc-editor.org/rfc/rfc4786) discusses this) |

Akamai's mapping system, described in [The Akamai Network](https://dl.acm.org/doi/10.1145/1842733.1842736)
and in Maggs and Sitaraman's [Algorithmic Nuggets in Content Delivery](https://people.cs.umass.edu/~ramesh/Site/HOME_files/CCRpaper_1.pdf),
assigns "map units" (an IP prefix plus a traffic class) to clusters with a generalized stable-allocation
algorithm, and the authors stress that assignments must be *sticky*: moving a map unit to a cluster with
similar preference throws away a warm cache.

**Decision: anycast for the bulk of traffic, plus DNS steering among anycast groups.** Announce a few
anycast address groups (global, plus regional groups) and let the authoritative DNS, which itself runs on
anycast, choose which group's address to hand out. This keeps anycast's DDoS absorption and simple
failover, and adds a load-aware lever: when a PoP is near capacity, its DNS answers start returning an
address that the hot PoP does not announce, pushing new traffic to the next layer. Microsoft's
[FastRoute](https://www.usenix.org/conference/nsdi15/technical-sessions/presentation/flavel) (NSDI 2015)
is a published example of using DNS on top of anycast to make anycast load-aware.

**Draining a PoP.** To take a PoP out (maintenance, overload, failure), withdraw its BGP announcements,
in stages per prefix group, or prepend the AS path to make it less attractive. Traffic moves to the next
nearest PoP within seconds of convergence. Three cautions:

- **Capacity check first.** The neighbor that inherits the traffic must have headroom; automation must
  refuse a drain that would overload it, or you turn one PoP failure into a cascade.
- **Drain gracefully.** Stop accepting new connections before withdrawing routes where possible, and let
  long-lived connections (large downloads, WebSockets) finish or migrate.
- **Health-driven withdrawal is a feedback loop.** A PoP that withdraws itself when overloaded pushes load
  to neighbors that then withdraw too. Distinguish one sick PoP from regional overload, as the
  [Unimog write-up](../real-world/cloudflare.md) describes for servers inside a data center.

Inside the PoP, routers spread packets across servers with ECMP, and an L4 layer keeps connections pinned
to the same server when the server set changes; see [Load Balancing](../building-blocks/load-balancing.md)
and the Unimog section of the [Cloudflare](../real-world/cloudflare.md) page.

### 7.2 TLS at the edge for millions of hostnames

Every connection starts with a TLS handshake ([TLS 1.3, RFC 9846](https://www.rfc-editor.org/rfc/rfc9846),
which replaced RFC 8446 in July 2026).
The client names the hostname in the **Server Name Indication** extension
([RFC 6066](https://www.rfc-editor.org/rfc/rfc6066)), and the server must find the right certificate
before the handshake can proceed.

- **Certificate lookup by SNI.** The hostname index maps exact names and wildcards to a certificate ID.
  With 10M hostnames (~50 GB), keep the index on every server but load certificates and keys lazily into
  memory from a regional store on first use, with an LRU of hot certificates. The cold path (a cache miss
  on a certificate) adds a few milliseconds to one handshake; precompute and push the certificates of the
  busiest hostnames.
- **Automated issuance and renewal.** Issue through ACME ([RFC 8555](https://www.rfc-editor.org/rfc/rfc8555))
  with HTTP-01 or DNS-01 validation, renew well before expiry (~2/s today, ~4/s with 47-day
  certificates), and use more than one CA so a CA outage or revocation event does not block renewals. Expiry monitoring is a first-class
  alert: an expired certificate is an outage for that customer even though every server is healthy.
- **Where the private key lives.** Three options, in increasing order of customer control:

| Option | How | Cost |
|---|---|---|
| Key on every edge server | Encrypted at rest, decrypted into memory | Simplest and fastest; the customer trusts the CDN with the key |
| HSM or key service inside the CDN | Edge servers ask a local or regional signing service | Keys never sit in proxy memory; adds a hop on full handshakes |
| Keyless (remote key server run by the customer) | Edge does the handshake, sends only the private-key operation to the customer's key server over mutual TLS | Customer keeps the key; handshake latency depends on reaching the key server |

  Cloudflare's [Keyless SSL](https://blog.cloudflare.com/keyless-ssl-the-nitty-gritty-technical-details/)
  write-up explains the split: the private key is used once per handshake (a decryption for RSA key
  exchange, a signature for ECDHE), so only that operation needs to leave the edge, and session
  resumption does not contact the key server at all.

- **Session resumption.** TLS 1.3 resumption with pre-shared keys skips certificate signing and saves a
  round trip. Resumption tickets are encrypted with a ticket key that must be shared by all servers that
  may see the returning client (with anycast, potentially the whole PoP or region) and rotated
  frequently, because a stolen ticket key lets an attacker decrypt early (0-RTT) data and any resumed
  session that skipped a fresh key exchange. Treat
  ticket keys like any other secret distributed by the control plane.
- **0-RTT is replayable.** Early data can be captured and resent, and single-use ticket tracking across
  every server that shares a ticket key is impractical. Accept 0-RTT only for idempotent requests (`GET`,
  `HEAD`), and mark forwarded early-data requests with `Early-Data: 1` so the origin can answer
  `425 Too Early` ([RFC 8470](https://www.rfc-editor.org/rfc/rfc8470)).
- **Prefer ECDSA certificates.** An ECDSA P-256 signature is far cheaper than an RSA-2048 signature, which
  matters most during a handshake flood. Serve RSA only to the few clients that cannot do ECDSA.

### 7.3 Cache keys and HTTP caching semantics

**The cache key** is the identity of a cached object. Build it from a normalized form of the request:

```text
key = tenant_id | scheme | lowercase(host) | normalized_path
      | sorted(allowed query params) | selected header values | selected cookie values
```

- **Tenant first.** Two customers can both serve `/logo.png`; the tenant (service) ID in the key makes
  cross-tenant collisions impossible regardless of host header tricks.
- **Normalize the path**: decode percent-encoded unreserved characters, resolve `.` and `..` segments,
  collapse duplicate slashes only if the customer opts in (some origins treat them as different).
  Forward the same normalized form to the origin: if the key and the origin interpret a path
  differently, one user's response can be stored under another URL's key.
- **Query strings**: sort parameters, keep an allow-list (or drop a deny-list such as `utm_*`). An
  unbounded query string is the most common way customers destroy their own hit ratio.
- **Headers and cookies are excluded by default** and included only by explicit rule, usually after
  normalization into a small set of values (device class, not User-Agent; `br`/`gzip`/identity, not the
  raw `Accept-Encoding`).

**`Vary`** is handled as a secondary key: the primary key maps to a small list of variants, each keyed by
the normalized values of the headers the response varies on. Cap the number of variants per primary key
(say 16) and stop storing new variants past it; a response with `Vary: User-Agent` or `Vary: Cookie`
should be treated as uncacheable unless a customer rule normalizes the header. Anything that changes the
response but is not in the key is a cache poisoning bug; see the failure modes in
[CDN & Edge](../building-blocks/cdn.md).

**Freshness.** The CDN implements [RFC 9111](https://www.rfc-editor.org/rfc/rfc9111) as a shared cache,
with customer overrides on top. The order of precedence for the CDN's own TTL:

1. A customer rule that forces a TTL (explicit override in config). An override changes the TTL; it
   should not make a `private`, `no-store` or `Set-Cookie` response cacheable unless the rule says so
   explicitly.
2. `CDN-Cache-Control` or a vendor surrogate header. Vendor headers are stripped before the response
   leaves the CDN; `CDN-Cache-Control` is usually forwarded so downstream CDNs can use it (RFC 9213 §3).
3. `s-maxage`, then `max-age`, then `Expires`.
4. Heuristic freshness when the response has none of these but is heuristically cacheable: RFC 9111
   allows a fraction of the time since `Last-Modified`, and suggests 10% as typical. Many CDNs instead
   apply a configured default TTL per status code.

Rules a shared cache must get right:

- **Do not store `private` or `no-store` responses**, and do not store responses to requests carrying
  `Authorization` unless the response explicitly allows it (`public`, `s-maxage` or `must-revalidate`;
  RFC 9111 §3.5).
- **Do not cache `Set-Cookie` responses by default.** The standard allows it, but it is how one user's
  session leaks to the next.
- **Revalidate with validators.** An expired object with an `ETag` or `Last-Modified` is revalidated
  with a conditional request; a `304 Not Modified` refreshes its lifetime without moving the body.
- **Serve stale deliberately** ([RFC 5861](https://www.rfc-editor.org/rfc/rfc5861)).
  `stale-while-revalidate` lets the edge answer immediately from a stale copy while one background
  request refreshes it, which removes expiry from the user's latency. `stale-if-error` lets the edge
  serve a stale copy when the origin returns 5xx or is unreachable, turning an origin outage into
  staleness. Keep stale objects on disk past their TTL for this reason (evict them last among
  equals).
- **Negative caching.** 404 and 410 are heuristically cacheable; cache them for seconds to a minute by
  default, never hours, and never cache 5xx unless the customer asks.
- **Report what happened** in `Age` and `Cache-Status`; customers debug caching from response headers.

### 7.4 One cache per PoP: consistent hashing and request coalescing

**The duplication problem.** If the L4 balancer spreads requests randomly and each server caches what it
serves, every popular object ends up on every server. A 20-server PoP then has the effective capacity of
one server, and each server's misses go upstream independently.

**Solution: two roles in every server.** Any server can act as a *frontend* (TLS, rules, cache key) and
as a *cache owner* for a slice of the key space. The frontend hashes the cache key to the owner using
consistent or rendezvous hashing, and forwards to it over the PoP's internal network if it is not
itself the owner. Each object is stored once per PoP, and the PoP's 20 servers act as one 1.2 PB cache.
Akamai's consistent hashing, the company's first algorithmic innovation according to Maggs and
Sitaraman, was invented for exactly this job of balancing load inside a cluster. Facebook's photo stack
routes edge misses to origin cache servers by a hash of the photo ID, so the origin tier also stores each
photo once ([Huang et al., 2013](https://www.cs.princeton.edu/~wlloyd/papers/fb-photo-caching-sosp13.pdf)).
Try it in the [consistent hashing lab](../labs/consistent-hashing.md) and see
[partitioning](../building-blocks/partitioning.md).

Why rendezvous (highest random weight) hashing is a good fit here: with a few dozen servers per PoP, you
can afford to score every server per key, it needs no virtual nodes to balance, and when a server leaves,
only its keys move.

**The hot-object problem.** Hashing concentrates each object on one server. A single object at 30 Gbps (a
game patch on release day, a viral video) would saturate its owner. Fixes:

- **Detect hot keys** with a count-min sketch or top-k counter on each frontend, and **replicate hot
  objects** into the frontends' own RAM so any server serves them locally.
- **Hash large objects per chunk**, not per object (section 7.7), so a 50 GB file is spread over every
  server in the PoP.
- **Bounded-load consistent hashing**: cap each owner's share and spill to the next server in hash order.

**Request coalescing (collapsed forwarding).** When a miss is in flight, later requests for the same key
join a waiting list instead of going upstream. With hashing, all requests for a key in a PoP meet at
the same owner, so coalescing is local and exact. Apply it at every tier:

Example: 1M viewers request a new live segment within 2 seconds, spread over 250 PoPs of 20 servers
each, behind ~20 regional caches and one shield.

| Level | Fetches sent upstream if this level does not coalesce | If it does |
|---|---|---|
| Servers inside each PoP | Up to 20 per PoP, 20 × 250 = 5,000 in total | 1 per PoP (at the owner), 250 in total |
| Regional tier | Up to 250 (one per PoP) | ~20 (one per regional cache) |
| Origin shield | Up to ~20 | 1 fetch reaches the origin |

Without coalescing anywhere, the origin could see all 5,000 fetches for one segment.

Caveats from [Fastly's request collapsing documentation](https://www.fastly.com/documentation/guides/concepts/edge-state/cache/request-collapsing/),
which apply to any implementation: if the response turns out to be uncacheable or `private`, it can only
serve the request that triggered it, and the waiting requests then go upstream *one after another*,
which can be catastrophically slow. Remember "this URL is uncacheable" for a short period (a hit-for-pass
marker) so later requests bypass the waiting list, and put a time limit on waiting. A cacheable response
with `Vary` may only go to waiters whose request headers match the variant; the rest must fetch their
own. For large objects,
stream the in-flight response to every waiter as bytes arrive rather than waiting for completion.
NGINX's [`proxy_cache_lock`](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_cache_lock)
is a simple single-server version of the same idea.

### 7.5 Hit ratio math

**Combined hit ratio.** With an edge hit ratio \( h_e \) and a tier-2 hit ratio \( h_s \) measured on the
stream of edge misses:

$$
\text{fraction reaching origin} = (1 - h_e)(1 - h_s)
$$

Tier 2 almost always looks worse than the edge, because the edge has already absorbed the head of the
popularity curve. In Facebook's photo stack, browsers served 65.5% of requests, edge caches had a 58.0%
hit ratio on what reached them, and the origin cache only 31.8%, yet the origin cache still cut backend
requests by about a third ([Huang et al., 2013](https://www.cs.princeton.edu/~wlloyd/papers/fb-photo-caching-sosp13.pdf)).
Judge a tier by the traffic it removes downstream, not by its own hit ratio.

**Think in miss ratio.** Going from a 90% to a 95% hit ratio halves origin traffic. The same paper found
that switching the San Jose edge cache from FIFO to S4LRU would raise its object hit ratio from 59.2% to
67.7%, which cuts downstream requests by 20.8%:

$$
\frac{(1 - 0.592) - (1 - 0.677)}{1 - 0.592} = \frac{0.408 - 0.323}{0.408} \approx 0.208
$$

**Long tails and cache size.** If popularity follows a Zipf distribution with exponent near 1 over
\( N \) objects, a cache holding the \( C \) most popular objects has a hit ratio of about
\( H_C / H_N \approx (\ln C + 0.58) / (\ln N + 0.58) \) (harmonic numbers; 0.58 is the
Euler–Mascheroni constant). With \( N = 10^{9} \):

| Objects cached \( C \) | Approximate hit ratio |
|---|---|
| 10⁶ | \( (13.8 + 0.58) / (20.7 + 0.58) \approx 68\% \) |
| 10⁷ | \( (16.1 + 0.58) / 21.3 \approx 78\% \) |
| 10⁸ | \( (18.4 + 0.58) / 21.3 \approx 89\% \) |

Each 10x of cache buys a roughly constant ~10 points of hit ratio. That is why pooling capacity (one
cache per PoP instead of per server, a regional tier that sees 20 PoPs' traffic) matters more than buying
bigger disks for each server. Real exponents vary by workload (often below 1 for web objects, which
lowers these hit ratios and makes pooling matter even more).

**Byte versus request hit ratio.** They diverge because object size correlates with popularity in both
directions:

- Small, popular objects (icons, JS bundles, video manifests) push **request hit ratio** up.
- Large, unpopular objects (old episodes, software versions nobody downloads) pull **byte hit ratio** down.
- Uncacheable API calls are small and numerous and pull **request hit ratio** down without moving bytes.

Request hit ratio drives origin CPU and connection load; byte hit ratio drives backbone, origin egress
and disk write bandwidth. Report both, per customer and per content class, because a blended number
hides regressions (a cache-key bug on one customer's API vanishes in 100 Tbps of video).

### 7.6 Storage tiers, eviction and admission

| Tier | Capacity per server | Bandwidth | Holds |
|---|---|---|---|
| RAM | ~0.5 TB | Hundreds of Gbps | The hottest objects, small objects, hot chunks of large files, the index |
| NVMe SSD | ~60 TB | Several GB/s per drive, more than the NIC across 8 drives | The working set |
| HDD (regional tier only) | Hundreds of TB | ~200 MB/s and ~100–200 random IOPS per drive | Long tail of large objects, read sequentially |

Two constraints shape the policy: SSDs wear out with writes, and every write of an object that is never
read again is wasted endurance and wasted bandwidth.

**Admission matters more than eviction.** Maggs and Sitaraman report that on an Akamai cluster, 74% of
roughly 400 million objects seen over two days were requested only once ("one-hit wonders"). Their
**cache-on-second-hit** rule records each object in a Bloom filter on first request and caches it only on
a second request within a window; two rotating filters keep the false-positive rate bounded. On about
47 production servers it raised the byte hit rate from around 74% to 83% and cut disk writes from
10,209 to 5,738 per second, a 44% drop
([Maggs and Sitaraman, 2015](https://people.cs.umass.edu/~ramesh/Site/HOME_files/CCRpaper_1.pdf)).

**Eviction policies** to know:

| Policy | Idea | Strength | Weakness |
|---|---|---|---|
| LRU | Evict least recently used | Simple, adapts quickly | One scan of cold objects flushes the hot set |
| FIFO | Evict oldest inserted | Cheap, flash-friendly (no reordering writes) | Ignores reuse |
| S4LRU | Four LRU segments; hits promote an object one segment up | Protects objects with repeated hits | More bookkeeping |
| Second-hit admission + LRU | Do not admit until requested twice | Removes one-hit wonders; saves writes | Every object's first request is a miss |
| W-TinyLFU | A small LRU window, then admit to the main cache only if the candidate's estimated frequency beats the victim's | Near-optimal hit ratios on skewed workloads with a tiny frequency sketch | More complex; needs tuning of window size |

TinyLFU ([Einziger, Friedman and Manes](https://arxiv.org/abs/1512.00727)) estimates frequency with an
approximate counting sketch and periodically halves counts so popularity can age. Compare policies on
skewed traces in the [cache eviction lab](../labs/cache-eviction.md); the general trade-offs are in
[caching](../building-blocks/caching.md).

**Decision:** admission filter (second hit) for the SSD tier, W-TinyLFU or S4LRU for RAM, size-aware
eviction (cost per byte) so one 10 GB object cannot evict a million small hot ones, and a per-tenant
floor so no single customer's catalog can push everyone else out.

### 7.7 Large files, range requests and video

**Range requests** ([RFC 9110 §14](https://www.rfc-editor.org/rfc/rfc9110#section-14)) let clients
fetch part of an object (`Range: bytes=1048576-2097151`, answered with `206 Partial Content`). Video
players, download managers and resumable downloads depend on them.

**Chunked caching.** Do not cache a 20 GB file as one object. Split every large object into fixed-size
chunks (1–2 MB is a common choice) and treat each chunk as its own cache entry, keyed by
`object key + chunk index`:

- A range request maps to the chunks it covers; only missing chunks are fetched upstream, aligned to
  chunk boundaries.
- Chunks hash to different owners, so one hot file spreads across the whole PoP.
- Unpopular tails of files (the end of a movie few people finish) are evicted chunk by chunk.
- **Every chunk must come from the same version.** Store the validator (`ETag`) with each chunk and
  check it on assembly; if the origin's `ETag` changes mid-file, drop the old chunks rather than splice
  two versions into one response.
- The first request for an uncached file should not wait for the whole file: stream the first chunks
  as they arrive.

**HLS and DASH** already cut video into segments of a few seconds ([RFC 8216](https://www.rfc-editor.org/rfc/rfc8216)),
which are natural cache objects: immutable, long TTL, high hit ratio. The hard part is live video:
playlists change every segment duration (short TTL, or a TTL of about one segment) and every viewer
asks for the newest segment within the same second or two. That is the coalescing table in section 7.4.
Low-latency variants deliver partial segments and hold playlist requests open until the next part exists,
which raises request rates several-fold; the edge must hold many concurrent waiting requests cheaply.
The application side is in [video streaming](video-streaming.md) and [live streaming](live-streaming.md).

**Pre-warming.** For a known event (a game patch at 17:00, a season premiere), customers can push or
pre-fetch objects into the regional tier and the biggest edge PoPs before the event, so the first
minute does not hammer the origin.

### 7.8 Purge and invalidation at global scale

Purge must reach 250 PoPs and the right servers within each, in under a second at p50, without a full
scan of petabytes of cache.

```mermaid
flowchart LR
    API["Purge API"] --> LOG[("Durable purge log<br/>sequence numbers")]
    LOG --> FAN["Regional fan-out<br/>batch every 10 ms"]
    FAN --> P1["PoP purge agent"]
    FAN --> P2["PoP purge agent"]
    P1 -->|"URL purge: owners and hot copies"| S1["Owner servers"]
    P1 -->|"tag purge: all servers"| S2["All cache servers"]
    P1 -.->|"gossip catch-up"| P2
    P1 -->|"ack with sequence"| ACK["Completion tracker"]
    P2 -->|"ack with sequence"| ACK
```

**Make purge cheap to apply.** Deleting matching objects eagerly means finding them; for a tag purge
that could be millions of objects. Instead, apply purges lazily and clean up in the background:

- Each server keeps a recent window of purge records in memory: (scope, timestamp).
- On a cache hit, compare the object's `fetched_at` with the newest purge that matches its URL, tags,
  prefix or service. If a purge is newer, treat the object as purged (hard) or stale (soft).
- `fetched_at` must be when the copy left the origin (the time the origin request was sent, carried down
  the tiers as now minus `Age`), not when this server stored it, and the comparison needs a margin for
  clock skew. Otherwise a fill that was in flight when the purge arrived, or a refill from a tier-2 copy
  that has not applied the purge yet, survives the purge with a fresh timestamp.
- A background job uses a local tag index to delete or mark the matching objects, after which the purge
  record can age out of the window.

Cloudflare described this evolution in [Instant Purge](https://blog.cloudflare.com/instant-purge/)
(2024): purges enter at any data center and fan out directly instead of through a core, each machine
indexes cached files by hostname, tag and URL in a local RocksDB-based service, and the proxy checks
pending purges on every hit while deletion happens in the background. They report a global p50 under
150 ms for tag, hostname and prefix purges. Fastly's
[purging system](https://www.fastly.com/blog/building-fast-and-reliable-purging-system) uses bimodal
multicast: an unreliable broadcast for speed plus a gossip protocol in which servers exchange summaries
of purges they have seen and fetch what they missed. In the network incidents Fastly describes, purges
were delayed but not lost.

**Hard versus soft purge.**

| | Hard purge | Soft purge |
|---|---|---|
| Effect | Object removed; next request is a miss | Object marked stale; next request revalidates (or serves stale per `stale-while-revalidate`) |
| Origin load after a broad purge | Full miss storm for everything purged | Mostly `304 Not Modified` responses, no body transfer |
| Use for | Legal takedowns, leaked content, wrong content that must never be served again | Routine content updates |

**Correctness under partition.** A PoP that is cut off from the purge stream will keep serving purged
content. Track per-PoP purge lag (the newest sequence number applied versus the log head); if a PoP falls
behind by more than a few seconds, it should treat cached objects as stale and revalidate (only for the
services with unapplied purges, if heartbeats carry per-service sequence numbers), and if it falls far behind, withdraw itself. A purge SLO is only honest if lagging PoPs
degrade rather than lie.

**The alternative: versioned URLs.** For assets the customer can rename (`app.3f9a1c.js`), no purge is
needed at all, and that is still the best answer. Purge exists for canonical URLs: HTML, API responses,
images at stable URLs. Advise customers accordingly; a CDN with fewer purges has fewer origin storms. See
[CDN & Edge](../building-blocks/cdn.md) for the customer side.

### 7.9 Dynamic content acceleration and edge compute

A large share of requests (API calls, personalized HTML, checkout) cannot be cached. The CDN still makes
them faster:

- **Terminate TCP and TLS near the user.** The handshake round trips happen over a 10 ms path instead of
  a 150 ms one.
- **Reuse connections to the origin.** A pool of warm, long-lived connections from the shield (or the
  edge) to the origin removes handshakes and TCP slow start from the long leg. Cloudflare reported that
  its Pingora proxy, by sharing connection pools across all threads of a server, raised the connection
  reuse ratio for one major customer from 87.1% to 99.92% and cut new connections to origins by 160x for
  that customer ([Pingora, 2022](https://blog.cloudflare.com/how-we-built-pingora-the-proxy-that-connects-cloudflare-to-the-internet/)).
- **Route over your own backbone.** Edge to shield to origin over a measured, managed path, avoiding
  congested public routes.
- **Tune transport.** Larger initial congestion windows, a modern congestion controller such as BBR on
  long paths, and HTTP/3 over QUIC ([RFC 9000](https://www.rfc-editor.org/rfc/rfc9000)) to clients on
  lossy mobile networks, where it avoids TCP head-of-line blocking and survives client address changes
  (only if the PoP's L4 layer routes QUIC packets by connection ID rather than by address and port, and
  only while anycast keeps the client on the same PoP).
  See [Networking for Architects](../foundations/networking.md).

**Edge compute** (customer code in V8 isolates or WebAssembly) is, for the provider, a multi-tenancy
problem: per-request CPU and memory budgets, code shipped through the staged config pipeline. See
[Serverless & Edge Computing](../patterns/serverless-edge.md) and the Workers section of
[Cloudflare](../real-world/cloudflare.md).

### 7.10 Origin protection and DDoS

The CDN is the customer's shield, and it is under attack all the time.

- **Absorb volumetric attacks with anycast.** An attack from a botnet spread over the world lands on many
  PoPs, each taking a fraction. Total edge capacity (our 250 Tbps of serving capacity, plus more in
  network ports) is the defense. A DNS-mapped CDN concentrates the attack wherever the DNS points.
- **Drop early and cheaply.** Filter L3/L4 floods in the NIC or in XDP/eBPF before they reach the
  proxy, detect locally on each server and push signatures down the stack; Cloudflare's dosd and Gatebot
  are the published example (see [Cloudflare](../real-world/cloudflare.md)).
- **Protect the handshake.** TLS handshake floods attack CPU; use ECDSA, rate-limit new connections per
  source, and prefer resumption.
- **L7 rate limiting and WAF at the edge.** Count per PoP and propagate block decisions globally rather
  than synchronizing counters across 250 PoPs; the design is in the
  [rate limiter case study](rate-limiter.md). WAF rules must run with bounded cost: linear-time regex
  engines and per-rule CPU budgets (the lesson of section 7.12).
- **Isolate attacked customers.** Assign customers to groups of anycast addresses. If one customer draws
  a massive attack, its addresses can be moved, rate limited or announced from fewer PoPs without
  touching other customers' addresses.
- **Cap origin concurrency.** Per-origin limits on concurrent connections and requests from the shield,
  with queueing and `stale-if-error` fallback, so a cache-busting attack (random query strings) cannot
  turn the CDN into an amplifier against the origin. Combine with origin cloaking (only CDN addresses,
  mutual TLS or a signed header accepted at the origin).

### 7.11 Multi-tenancy, observability and the log pipeline

**Isolation between tenants** is enforced in every resource:

| Resource | Noisy-neighbour risk | Control |
|---|---|---|
| Cache space | One customer's huge catalog evicts others' hot objects | Per-tenant floors and soft quotas in eviction; size-aware admission |
| CPU | Expensive WAF rules, edge code, image transforms | Per-request CPU budgets; separate worker pools for heavy features |
| Origin connections | One slow origin ties up proxy workers | Async I/O, per-origin connection and timeout limits |
| Network | One customer's attack or flash crowd | Per-customer address groups, per-customer rate limits, priority under congestion |
| Configuration | One customer's config triggers a bug that crashes the proxy for everyone | Validate and test-load each config in a sandbox; process isolation for risky features; staged rollout (section 7.12) |

**Logs and billing are two different pipelines.** At ~2.85 trillion requests a day:

- **Billing counters must be complete.** Each server aggregates per-customer, per-service counters
  (requests, bytes by region and content class, status codes) every minute and ships them with an
  idempotent key (`server, customer, minute`), so a retry never double-counts. Counters survive restarts
  via a local write-ahead file. Billing typically needs 5-minute byte totals per customer to compute 95th
  percentile bandwidth.
- **Analytics can be sampled.** Ship 1% (or adaptive) samples of request logs for dashboards, anomaly
  detection and debugging; most questions ("what is my hit ratio per path?") are answered with sampling
  error well under a percent at this volume.
- **Full logs are a paid feature.** Customers who want every line get them streamed to their own storage,
  billed accordingly; the pipeline is per-customer partitioned so one customer's log destination outage
  cannot back up others.
- **Never block serving on logging.** Bounded local buffers; when full, drop sampled logs first, then
  full logs (with a gap marker), never counters.

The general design of such a pipeline is in the [logging platform](logging-platform.md) and
[metrics and monitoring](metrics-monitoring.md) case studies.

**Operational signals** worth a dashboard per PoP and per customer: hit ratio (request and byte),
origin error and timeout rate, time-to-first-byte split by hit and miss, purge lag, config version
convergence, certificate expiry horizon, and drop rate in the DDoS filters.

### 7.12 Control plane, data plane and safe global configuration

The control plane holds the truth (customer configuration, certificates, purge log, routing intent);
the data plane serves traffic from local copies. Rules for the boundary:

- **Static stability.** A server can serve indefinitely from its last consistent snapshot. Losing the
  control plane stops *changes*, never *traffic*.
- **Single-writer, versioned distribution.** Changes are serialized into a log with sequence numbers and
  replicated down a fan-out tree; gaps are detectable and convergence is measurable (the
  [Quicksilver design](../real-world/cloudflare.md)).
- **Fail stale, not crash.** A consumer that receives a config it cannot parse, or one that breaks a size
  or schema limit, keeps the last known good version and raises an alert. A process that crashes soon
  after loading a new version restarts on the last known good one instead of crash-looping.
- **Stage every change that alters behavior.** Configuration, WAF rules, feature files and edge code are
  code. Roll them out like binaries.

```mermaid
flowchart LR
    CH["Config change"] --> VAL["Validate<br/>schema, limits, CPU cost"]
    VAL --> SBX["Load in sandbox proxy<br/>replay sample traffic"]
    SBX --> C1["Internal PoP"]
    C1 --> C2["Canary PoPs<br/>small share of traffic"]
    C2 --> C3["One region"]
    C3 --> GL["Global"]
    C1 -.->|"health regression"| RB["Automatic rollback<br/>to last good version"]
    C2 -.->|"health regression"| RB
    C3 -.->|"health regression"| RB
```

The public record shows why:

- **Cloudflare, July 2, 2019.** A WAF rule with a regular expression that backtracked catastrophically was
  pushed globally in seconds through the configuration system, which, unlike software, had no staged
  rollout for rules. CPU on every HTTP-serving core went to nearly 100% and the outage lasted 27 minutes.
  The fixes included staged rollout for rules, profiling rule CPU in tests and a regex engine with
  run-time guarantees ([post-mortem](https://blog.cloudflare.com/details-of-the-cloudflare-outage-on-july-2-2019/)).
- **Fastly, June 8, 2021.** A software deployment on May 12 introduced a bug that a specific customer
  configuration could trigger. On June 8 a customer pushed a *valid* configuration change, and 85% of
  Fastly's network returned errors. Fastly detected it within a minute and had 95% of the network
  recovered within 49 minutes ([summary](https://www.fastly.com/blog/summary-of-june-8-outage)). A
  sandbox load of each new customer config against the current binary, before it reaches production,
  is the defense.
- **Cloudflare, 2025.** Two further incidents, a generated feature file and a global killswitch, and the
  resulting "Code Orange: Fail Small" program to give configuration the same health-mediated rollout as
  software, are summarized on the [Cloudflare](../real-world/cloudflare.md) page.

**Keep an emergency path, and make it narrow.** Security responses (a new WAF rule against an active
exploit) sometimes must go global in minutes. Allow it only for specific change types, with extra
review, audit and a tested rollback, and never as the default.

**Keep your own tools off your own edge, or keep a bypass.** In 2019 Cloudflare's engineers and customers
could not reach the dashboard and API because they ran through the failing edge. The control plane and
break-glass access need a path that does not depend on the data plane they repair.

## 8. Scaling and evolution

| Stage | Load | Design | What breaks next |
|---|---|---|---|
| v1: a few PoPs | ~100 Gbps, tens of customers | Caching reverse proxies (NGINX or Varnish style) in 5–10 metros, GeoDNS, per-server caches, config files pushed by scripts, purge by URL over SSH or a simple API | Duplicate caching per server, origin storms on expiry, manual cert handling, configuration drift |
| v2: tens of PoPs | ~5 Tbps, thousands of customers | Consistent hashing inside PoPs, request coalescing, a regional tier and origin shield, purge by tag through a message bus, ACME automation, central config store with pushed snapshots | DNS failover too slow, DDoS concentrates on single PoPs, global config pushes take everything down at once |
| v3: hundreds of PoPs | ~100 Tbps, ~1M properties | Anycast with DNS steering among address groups, own backbone, XDP DDoS filtering, admission-controlled SSD caches, sub-second lazy purge, staged health-mediated config rollout, edge compute, split billing and analytics pipelines | Control-plane blast radius, log volume and cost, tenant isolation for edge compute |
| v4: embedded | Beyond, with ISP partnerships | Servers inside ISP networks, predictive pre-positioning for video, per-tenant cells of address space and proxy processes | Operating hardware in thousands of third-party sites |

**Where the bottlenecks actually are.** At each stage the first wall is rarely raw serving capacity,
which scales by adding servers. It is, in order of how often it hurts:

1. **The control plane's blast radius.** More PoPs and customers mean more changes per second reaching
   more servers faster. Staged rollout and fail-stale consumers are the scaling fix.
2. **Hit ratio dilution.** More PoPs mean each sees a smaller share of traffic, so edge hit ratios fall
   and tier-2 load rises. Regional tiers and pooling (section 7.5) are the fix; more PoPs are not
   always better.
3. **Peering and backbone capacity.** Bytes have to get into the PoP from somewhere; the edge is useless
   if the tier-2 backbone or the PoP's upstream ports saturate during a flash crowd.
4. **Log volume.** It grows linearly with requests and becomes one of the largest cost lines; sampling and
   aggregation at the edge are mandatory.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Bad configuration pushed globally | Errors or CPU exhaustion everywhere at once | Error rate and CPU per config version; canary health | Validation, sandbox load, staged rollout, auto rollback, fail-stale consumers |
| Single server dies | Its slice of the PoP's cache is lost; in-flight requests fail | L4 health checks | Rendezvous hashing moves only its keys; clients retry; misses go upstream (coalesced) |
| Whole PoP fails | Users in that area lose service until rerouted | BGP session loss, external probes | Anycast withdrawal (automatic if the routers die); neighbors sized N+1; DNS stops handing out the PoP |
| Neighbor overload after a drain | Cascading PoP overload | Utilization of the receiving PoP | Capacity-checked drains, partial withdrawals per prefix group, DNS steering to spread the shifted load |
| Origin shield PoP fails | All misses for its origins lose their shared cache and coalescing point | Shield health per origin | Fail over to the standby shield PoP; otherwise go from the regional tier to the origin under per-origin concurrency caps; serve stale |
| Origin down or slow | Misses fail | Origin error and timeout rate per customer | `stale-if-error`, keep stale objects on disk, per-origin concurrency caps, customer alerts |
| Purge storm (purge-all on a big site) | Origin overwhelmed by misses | Origin request rate after purges | Soft purge by default, shield and coalescing, rate-limit broad purges, warn in the API |
| PoP partitioned from purge stream | Purged content still served | Purge lag per PoP | Revalidate when lag exceeds a threshold; self-withdraw when far behind |
| Hot object saturates its owner | One server's NIC full, latency for its other keys | Per-key request rate, per-server egress skew | Replicate hot objects to frontends, chunk large files, bounded-load hashing |
| Cache-busting attack (random query strings) | Misses flood the origin, cache churn | Miss rate and unique key rate per customer | Query allow-lists, per-origin concurrency caps, L7 rate limits, admission filter keeps junk out of SSD |
| Certificate expires | That customer's site fails TLS everywhere | Expiry horizon monitoring | Automated renewal starting at 2/3 of lifetime, multiple CAs, alerts days ahead |
| Key server unreachable (keyless customers) | New full handshakes fail for that customer | Key server latency and error rate | Session resumption keeps existing users working; customer runs redundant key servers |
| Cache poisoning via unkeyed input | Malicious content served to everyone | Customer reports, response anomaly detection | Strip unknown headers, key on every response-affecting input, purge by tag |
| Route leak or BGP hijack of our prefixes | Traffic misrouted or black-holed | External route monitoring | RPKI route origin validation, monitoring services, maximum-prefix limits with peers |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | When to switch |
|---|---|---|---|
| User routing | Anycast with DNS steering among address groups | Pure DNS mapping | You need fine per-ISP control and have weak DDoS exposure, or cannot run BGP at every site |
| Cache layout in a PoP | Hash to an owner, store once, replicate hot objects | Every server caches independently | Tiny PoPs (2–3 servers), where the extra hop is not worth it |
| Hierarchy | Edge, regional tier, per-origin shield | Edge straight to origin | Very small footprint, or content with near-100% edge hit ratio |
| SSD admission | Cache on second hit (Bloom filters) | Admit everything, rely on eviction | Workloads with few one-hit wonders, or RAM-only tiers |
| Purge | Lazy check on hit plus background deletion, soft by default | Eager deletion only | Very small caches where scanning is cheap |
| Private keys | On edge servers, encrypted at rest, with keyless as an option | Keyless or HSM for everyone | Regulated customers who require key custody |
| Config rollout | Staged, health-mediated, with a narrow emergency path | Global in seconds | Only for audited emergency security changes |
| Logs | Exact counters plus sampled logs, full logs as a paid stream | Full logs for everything internally | Compliance requirements on every request, at high cost |
| Large objects | Fixed-size chunks as cache entries | Whole-object caching | Small objects only |

!!! tip "Principal's lens"
    - **The control plane is the product's biggest risk.** The data plane fails in pieces (a server, a
      PoP), and anycast heals it. The control plane fails everywhere at once. Spend your reliability
      budget on staged configuration, fail-stale consumers and fast rollback before anything else.
    - **Hit ratio is a business metric.** Each point of byte hit ratio is backbone cost, origin cost
      for the customer and latency for the user. Pooling capacity (per PoP, per region) and admission
      control earn more than bigger disks.
    - **Design for the worst-case cache, not the average.** Purges, PoP drains and new customers all
      produce cold caches. Coalescing, shields, soft purge and per-origin limits decide whether a cold
      cache is a blip or an outage for a customer's origin.
    - **Multi-tenancy is the whole system.** Every shared resource (cache space, CPU, connections,
      address space, config pipeline) needs a per-tenant limit, or the noisiest customer sets everyone
      else's SLO.
    - **Physical footprint is a long-term bet.** PoP sites, peering agreements and ISP embeds take
      years and contracts to build. Decide where to be from measured user latency and traffic cost, not
      from a map with dots on it.

## 11. Interview follow-ups

??? question "Why does a CDN need consistent hashing inside a PoP if it already has a load balancer?"
    The L4 load balancer balances connections, not objects. If every server caches whatever it serves,
    popular objects are stored on every server, the PoP's effective capacity is one server's disk, and
    each server misses independently. Hashing the cache key to an owner server stores each object once
    per PoP (20 servers become one 20x larger cache) and makes request coalescing exact, because all
    requests for a key meet at the same server. Hot objects are then replicated deliberately.

??? question "Anycast or DNS-based routing for a new CDN?"
    Anycast if you can run BGP at every PoP: failover in seconds, natural DDoS spreading and no resolver
    location problems. Its weakness is load-blindness, so add a DNS layer that chooses among several
    anycast address groups to shed load from a hot PoP. Pure DNS mapping gives finer control but slower
    failover (TTLs, resolvers that ignore them) and concentrates attacks on whatever PoP the DNS points to.

??? question "A customer purges a tag that matches 5 million objects. How do you make it fast?"
    Do not look for the objects first. Record the purge (tag, timestamp) on every server via the purge
    stream, and on each cache hit compare the object's fetch time with the newest purge for its tags. The
    purge takes effect as soon as the record arrives; a background job uses a tag index to delete the
    objects later. Make it a soft purge by default so the origin sees mostly 304s.

??? question "Your edge hit ratio dropped from 92% to 85% overnight. How do you investigate?"
    Origin traffic just roughly doubled (8% to 15% misses), so treat it as an incident. Break the hit
    ratio down by customer, PoP and path: a single customer adding a random query parameter or a
    `Vary: User-Agent` header, a cache-busting attack, a config change to cache keys, a PoP drain that
    moved users to cold caches, or a purge-all. Compare unique key counts per customer before and after;
    key fragmentation shows up as an explosion of unique keys with unchanged request rates.

??? question "How do you serve a 50 GB game patch to 10 million players at release?"
    Pre-position it: push or pre-fetch into regional tiers and large edge PoPs before release. Cache it in
    1–2 MB chunks hashed across every server in each PoP so no single server carries it, serve ranges,
    and coalesce chunk fetches at every tier. Check that peering and backbone capacity can carry the
    burst, and give the patch a versioned URL so no purge is ever needed.

??? question "How do you stop one customer's configuration from taking down every other customer?"
    Validate it (schema, size limits, rule CPU cost), load it into a sandbox proxy running the
    production binary and replay sample traffic, then roll out in stages with health checks and automatic
    rollback. On the servers, isolate risky features into separate processes or runtimes and make every
    config consumer fall back to the last known good version instead of crashing. The Fastly 2021 outage
    is the reference case: a valid customer config triggered a latent bug in all servers at once.

??? question "What happens to cached content and TLS if your control plane is down for an hour?"
    Nothing visible to users. Servers keep serving from their last configuration snapshot, certificates
    in memory and on disk, and cache contents. New customer changes and purges queue up and apply when
    the control plane returns. The risk is certificates close to expiry, which is why renewal starts
    weeks ahead, and purges that matter legally, which need an out-of-band emergency path.

## References

- [RFC 9111: HTTP Caching](https://www.rfc-editor.org/rfc/rfc9111) and
  [RFC 9110: HTTP Semantics](https://www.rfc-editor.org/rfc/rfc9110) (range requests in §14).
- [RFC 5861: HTTP Cache-Control Extensions for Stale Content](https://www.rfc-editor.org/rfc/rfc5861),
  [RFC 9213: Targeted HTTP Cache Control](https://www.rfc-editor.org/rfc/rfc9213) and
  [RFC 9211: The Cache-Status HTTP Response Header Field](https://www.rfc-editor.org/rfc/rfc9211).
- [RFC 9846: TLS 1.3](https://www.rfc-editor.org/rfc/rfc9846) (2026, obsoletes RFC 8446),
  [RFC 6066: TLS Extensions (SNI)](https://www.rfc-editor.org/rfc/rfc6066),
  [RFC 8555: ACME](https://www.rfc-editor.org/rfc/rfc8555),
  [RFC 8470: Using Early Data in HTTP](https://www.rfc-editor.org/rfc/rfc8470).
- [RFC 4786: Operation of Anycast Services](https://www.rfc-editor.org/rfc/rfc4786) and
  [RFC 7871: Client Subnet in DNS Queries](https://www.rfc-editor.org/rfc/rfc7871).
- [RFC 9000: QUIC](https://www.rfc-editor.org/rfc/rfc9000) and
  [RFC 8216: HTTP Live Streaming](https://www.rfc-editor.org/rfc/rfc8216).
- Nygren, Sitaraman and Sun (2010). [The Akamai Network: A Platform for High-Performance Internet Applications](https://dl.acm.org/doi/10.1145/1842733.1842736).
- Maggs and Sitaraman (2015). [Algorithmic Nuggets in Content Delivery](https://people.cs.umass.edu/~ramesh/Site/HOME_files/CCRpaper_1.pdf) —
  stable allocation for mapping, consistent hashing, cache-on-second-hit with Bloom filters.
- Huang et al. (2013). [An Analysis of Facebook Photo Caching](https://www.cs.princeton.edu/~wlloyd/papers/fb-photo-caching-sosp13.pdf)
  (SOSP 2013, [doi:10.1145/2517349.2522722](https://doi.org/10.1145/2517349.2522722)) — layer-by-layer hit
  ratios, S4LRU, collaborative edge caching.
- Einziger, Friedman and Manes. [TinyLFU: A Highly Efficient Cache Admission Policy](https://arxiv.org/abs/1512.00727).
- Flavel et al. (2015). [FastRoute: A Scalable Load-Aware Anycast Routing Architecture for Modern CDNs](https://www.usenix.org/conference/nsdi15/technical-sessions/presentation/flavel).
- Cloudflare: [Keyless SSL: The Nitty Gritty Technical Details](https://blog.cloudflare.com/keyless-ssl-the-nitty-gritty-technical-details/),
  [Instant Purge](https://blog.cloudflare.com/instant-purge/),
  [How we built Pingora](https://blog.cloudflare.com/how-we-built-pingora-the-proxy-that-connects-cloudflare-to-the-internet/),
  [Details of the July 2, 2019 outage](https://blog.cloudflare.com/details-of-the-cloudflare-outage-on-july-2-2019/).
- Fastly: [Building a Fast and Reliable Purging System](https://www.fastly.com/blog/building-fast-and-reliable-purging-system),
  [Request collapsing](https://www.fastly.com/documentation/guides/concepts/edge-state/cache/request-collapsing/),
  [Summary of June 8 outage](https://www.fastly.com/blog/summary-of-june-8-outage).
- NGINX: [`proxy_cache_lock`](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_cache_lock).
- Related pages: [CDN & Edge](../building-blocks/cdn.md), [Cloudflare](../real-world/cloudflare.md),
  [caching](../building-blocks/caching.md), [load balancing](../building-blocks/load-balancing.md),
  [partitioning](../building-blocks/partitioning.md), [networking](../foundations/networking.md),
  [consistent hashing lab](../labs/consistent-hashing.md), [cache eviction lab](../labs/cache-eviction.md),
  [video streaming](video-streaming.md), [live streaming](live-streaming.md),
  [rate limiter](rate-limiter.md), [feature flags and config](feature-flags.md).
