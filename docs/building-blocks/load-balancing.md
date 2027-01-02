# Load Balancing

!!! abstract "In one minute"
    A load balancer spreads requests across a pool of servers so the pool behaves like one larger,
    more available server. **L4** balancers route connections by IP and port and are fast and
    protocol-agnostic. **L7** balancers understand HTTP or gRPC and route individual requests by
    path, header or cookie, at the cost of terminating connections and using more CPU. The algorithm
    matters more than people expect. *Power of two choices* and *least outstanding requests* beat
    round robin under uneven load, and consistent or Maglev hashing keep cache affinity when the pool
    changes. The hard parts are health checking that neither misses failures nor causes cascades,
    draining without dropping requests, and keeping the load balancer itself from becoming a single point
    of failure.

## Why it matters

Load balancers sit on the request path of nearly every request your company serves, so their
behavior *is* your availability and tail latency. A bad algorithm sends traffic to a GC-paused
server. An overly strict health check removes your whole fleet when a shared dependency hiccups. A
missing drain step turns every deploy into a burst of 502s. Long-lived connections (gRPC,
WebSockets) quietly defeat connection-level balancing and leave new servers idle. None of these show
up in a box-and-arrow diagram labeled "LB", and all of them show up in incident reviews.

Load balancing also exists at several layers at once: DNS or anycast picks a region, an L4 tier picks
an L7 proxy, the L7 proxy picks a service instance, and a client library may pick a replica. Each layer
needs its own decision about algorithm, health and failure behavior.

## Core ideas

### A layered picture

```mermaid
flowchart TB
    C["Clients"] --> DNS["Global steering<br/>DNS / anycast / GSLB"]
    DNS --> R["Edge routers<br/>ECMP across L4 nodes"]
    R --> L4A["L4 LB node 1<br/>(Maglev / Katran / NLB)"]
    R --> L4B["L4 LB node 2"]
    L4A --> L7A["L7 proxy 1<br/>(Envoy / NGINX / HAProxy / ALB)"]
    L4A --> L7B["L7 proxy 2"]
    L4B --> L7A
    L4B --> L7B
    L7A --> S1["Service instance A"]
    L7A --> S2["Service instance B"]
    L7B --> S2
    L7B --> S3["Service instance C"]
```

Large providers stack these layers: routers spread packets across a fleet of stateless L4
balancers using ECMP, those forward flows to L7 proxies that terminate TLS and route per request,
and the proxies pick backend instances. Each layer scales horizontally and tolerates node loss
without a single active/passive pair.

### L4 vs L7

| | L4 (transport) | L7 (application) |
|---|---|---|
| Decides on | 5-tuple: protocol, src/dst IP, src/dst port | HTTP method, path, host, headers, cookies, gRPC service/method |
| Granularity | Per connection (TCP) or flow (UDP) | Per request (and per stream in HTTP/2) |
| Terminates TCP/TLS | No (forwards packets, optionally NAT) | Yes, two connections: client↔LB, LB↔backend |
| Throughput per node | Very high (millions of packets/s, line rate with kernel bypass) | Lower (parsing, TLS, buffering) |
| Features | Any TCP/UDP protocol, preserves client IP, static IPs | Path routing, retries, header rewrite, auth, WAF, compression, canary splits |
| Long-lived connections | All requests on a connection go to one backend | Rebalances each request, even on one HTTP/2 connection |
| Examples | Google Maglev, Facebook Katran, AWS NLB, LVS/IPVS | Envoy, NGINX, HAProxy (HTTP mode), AWS ALB, Google Cloud external HTTP(S) LB |

Use L4 at the edge of a datacenter for raw scale and protocol neutrality. Use L7 wherever you need
request awareness: routing by path, gRPC balancing, retries, canaries. Most real systems use both.

### Algorithms

Try each of these against skewed request costs in the [Load Balancer Algorithms lab](../labs/load-balancer.md).

**Round robin / weighted round robin.** Rotate through backends, with weights for heterogeneous
capacity. Simple, stateless, perfectly fair *in request count*. It ignores that requests differ in cost
and that servers slow down (GC, noisy neighbor), so a slow server keeps receiving its full share and
its queue grows.

**Least connections.** Send to the backend with the fewest open connections. A good fit for long-lived
connections of similar cost (database proxies, WebSockets).

**Least outstanding requests (LOR) / least request.** Send to the backend with the fewest in-flight
*requests*. A slow server accumulates in-flight requests and automatically receives less traffic.
This is the right default for request/response services with variable latency. AWS ALB offers it as
a routing option.

**Power of two choices (P2C).** Pick **two** backends at random and send to the less loaded one (by
outstanding requests or a latency-weighted score). Why it works:

- *Random* assignment of \( n \) requests to \( n \) servers leaves the busiest server with roughly
  \( \frac{\ln n}{\ln \ln n} \) requests, a load that keeps growing with fleet size.
- Choosing the better of **two** random candidates drops the maximum to about
  \( \frac{\ln \ln n}{\ln 2} + O(1) \): an *exponential* improvement. A third choice adds little more.
  This is Mitzenmacher's well-known balls-into-bins result.
- It avoids the **herding** problem of "pick the global minimum". If many load balancers (or
  clients) share slightly stale load data, they all pick the same "least loaded" server at
  once and overload it. With P2C, every balancer samples different pairs, so stale data does
  little harm.
- Each decision is O(1) and needs only local counters.

Envoy's least-request balancer uses P2C by default, and Netflix and others have described P2C-based
balancing in their edge and RPC layers.

**Hash-based (affinity).** Hash a key (client IP, user ID, cache key) to pick a backend, so the same
key always lands on the same server, keeping its cache warm. Plain `hash(key) mod N` remaps almost
every key when N changes. Hence:

- **Consistent hashing (ring hash):** servers occupy many points (virtual nodes) on a hash ring.
  A key goes to the next server clockwise. Adding or removing a server moves only ~1/N of keys.
  Lookup is O(log V) by binary search over V virtual nodes, and load can be uneven unless V is large.
  See [Partitioning & Consistent Hashing](partitioning.md).
- **Rendezvous (highest random weight) hashing:** score every server with `hash(key, server)` and
  pick the highest. Minimal disruption and good balance, but O(N) per lookup.
- **Maglev hashing (Google):** builds a fixed-size lookup table, with a prime size much larger than the
  number of backends (65,537 is a typical choice). Each backend has its own pseudo-random
  permutation of table slots. Backends take turns claiming their next preferred free slot until
  the table is full. Lookup is a single array index (O(1)). Each backend gets an almost equal share
  of slots, and when a backend is removed, most slots keep their owner. Maglev trades a little
  disruption on change for much better balance and fast lookups, the right trade for a packet-rate L4
  balancer.

**Weighted / adaptive.** Weights adjusted from live signals: latency (EWMA), error rate, CPU
reported by backends (Google's SRE book describes "weighted round robin" fed by backend utilization
reports). Powerful, but it needs damping or it oscillates.

| Algorithm | State needed | Handles variable request cost | Handles slow servers | Cache affinity | Typical use |
|---|---|---|---|---|---|
| Round robin | Counter | No | No | No | Homogeneous, uniform requests |
| Weighted RR | Counter + weights | No | Only via manual weights | No | Mixed instance sizes |
| Least connections | Conn counts | Partly | Partly | No | Long-lived connections |
| Least outstanding requests | In-flight counts | Yes | Yes | No | General HTTP/gRPC default |
| Power of two choices | In-flight counts (local) | Yes | Yes | No | Large fleets, many balancers |
| Consistent / ring hash | Ring | No | No | Yes | Caches, sharded stateful services |
| Maglev | Lookup table | No | No | Yes, plus even spread | L4 balancers, connection consistency across LB nodes |

### Health checks

**Active health checks** probe each backend periodically (`GET /healthz` every 5–10 s). After
*U* consecutive failures the backend is marked unhealthy, and after *H* consecutive successes it is
healthy again. Detection time is roughly interval × U: with 10 s × 3, a dead server keeps getting
traffic for up to 30 s.

**Passive health checks / outlier detection** watch real traffic: consecutive 5xx responses, connect
failures, timeouts, or latency outliers relative to the pool. Envoy, for example, ejects a host after
a configurable number of consecutive errors (5 by default) for a base ejection time multiplied by
how many times it has been ejected, and caps the percentage of the pool that may be ejected at once.
Passive checks detect failures in seconds and catch "up but broken" hosts that active probes miss.

**Shallow vs deep checks:**

| | Shallow ("process is up, can serve") | Deep ("can reach DB, cache, dependencies") |
|---|---|---|
| Catches | Crashed or hung process, bad deploy | Host-local dependency problems (bad config, broken credentials) |
| Danger | Misses broken dependencies | **A shared dependency blip fails every host at once, and the LB removes the entire fleet** |

The standard guidance (well covered in the Amazon Builders' Library) is: use shallow checks for
load-balancer membership, report dependency health separately, and make the load balancer
**fail open**. If every backend looks unhealthy, it is more likely the check is wrong than the
whole fleet, so keep sending traffic to all of them. AWS ALB behaves this way when all targets in a
target group are unhealthy. Envoy's *panic threshold* does the same when too much of the pool is unhealthy.

Separate **liveness** (restart me if this fails) from **readiness** (don't send me traffic right now).
Conflating them makes an overloaded instance get killed instead of temporarily skipped, which
adds load to everyone else.

### Connection draining

When removing an instance (deploy, scale-in), stop sending it *new* requests but let in-flight ones
finish:

1. The instance fails its readiness check or is deregistered from the LB.
2. The LB stops routing new requests. Existing connections continue for a **drain timeout**
   (AWS calls it the deregistration delay, 300 s by default).
3. The server finishes in-flight requests, sends `Connection: close` (HTTP/1.1) or `GOAWAY`
   (HTTP/2, gRPC) so clients move to another instance, then exits.

For WebSockets and other long-lived connections, a drain timeout of minutes is not enough. You need
the server to close connections gradually (spread over minutes, with jitter) so a fleet-wide deploy
doesn't cause a reconnect storm. See [Deployment & Release Engineering](../operations/deployment.md).

### Sticky sessions, and why to avoid them

Session affinity (cookie- or IP-based) pins a user to one backend, usually because session state
lives in that backend's memory. Costs:

- **Uneven load**: heavy users and NAT'd corporate networks (thousands of users behind one IP) hot-spot
  a single server.
- **Failure loses state**: when that server dies, its users are logged out or lose their carts.
- **Deploys and autoscaling get harder**: you can't move users off a server without breaking
  sessions, so draining takes as long as the longest session.

Prefer **stateless services** with session state in a shared store (Redis, a database) or in a signed
token. Use affinity only as a *performance* hint (cache warmth via consistent hashing), never as a
correctness requirement. Legitimate exceptions exist: stateful real-time connections, or
game servers holding in-memory match state, but those systems are designed around routing to the
owner, not around LB stickiness.

### TLS termination, re-encryption and passthrough

| Mode | How | Pros | Cons |
|---|---|---|---|
| Terminate at LB | LB decrypts, forwards plaintext | Offloads crypto, enables L7 routing, WAF, central cert management | Plaintext inside the network. Usually unacceptable for regulated data or zero-trust |
| Terminate and re-encrypt | LB decrypts, inspects, opens a new TLS (often mTLS) connection to the backend | L7 features plus encryption in transit everywhere | Double crypto cost. Two cert systems to manage |
| Passthrough (L4) | LB forwards encrypted bytes, backend terminates | End-to-end encryption, LB never holds keys | No L7 routing. SNI-based routing at most |

Modern defaults: terminate at the edge for performance and L7 features, re-encrypt with mTLS to
services (often via a [service mesh](gateway-discovery.md)), and keep private keys in hardware or
keyless setups at the edge. See [Security Architecture](../operations/security.md).

### Direct server return (DSR)

Requests are small, responses are big (web pages, video). With **DSR**, the L4 balancer forwards the
inbound packet to the backend (often by rewriting only the MAC address or by encapsulating it in
IP-in-IP/GUE), and the backend replies **directly to the client** using the VIP as its source address.
The balancer only sees the inbound direction, so it handles far more traffic per node.

```mermaid
sequenceDiagram
    participant C as Client
    participant LB as L4 LB (VIP)
    participant S as Backend (also owns VIP on loopback)
    C->>LB: SYN to VIP:443
    LB->>S: forward (encapsulated or MAC rewrite)
    S-->>C: SYN-ACK from VIP (bypasses LB)
    C->>LB: request packets
    LB->>S: forward
    S-->>C: large response directly
```

Costs: backends must be configured to accept the VIP (loopback alias, decapsulation), the LB can't
see responses (no L7 features, no response-based health), and debugging asymmetric paths is harder.
Maglev, Katran and GitHub's GLB all use encapsulation-based forwarding with direct return.

### Making the load balancer itself highly available

- **Active/passive pair with VRRP** (for example keepalived): two nodes share a virtual IP, and the
  standby takes over the VIP (gratuitous ARP) when heartbeats stop. Simple, but half the capacity
  sits idle, failover drops in-flight connections unless state is synced, and it scales only
  vertically.
- **ECMP fleet**: upstream routers spread flows across N active LB nodes via equal-cost multipath
  hashing. Losing a node changes the ECMP hash and can move existing flows to other LB nodes. Those
  nodes must route each flow to the *same backend* the old node chose, which is why Maglev combines
  **consistent (Maglev) hashing**, so every LB node picks the same backend for a given 5-tuple, with
  a local connection-tracking table.
- **Anycast across sites**: the same VIP announced from many locations via BGP. Withdraw the route to
  fail a site over in seconds. See [Networking for Architects](../foundations/networking.md).

### Global load balancing

Choosing a *region* is a different problem from choosing an instance:

| Mechanism | How it steers | Failover speed | Notes |
|---|---|---|---|
| DNS-based (GeoDNS, latency-based, weighted) | Returns region-specific IPs | Minutes or worse (TTL caching, connection reuse) | Cheap and universal. Sees the resolver's location, not the user's |
| Anycast | BGP delivers to the nearest site announcing the IP | Seconds to minutes (BGP convergence) | One IP worldwide. "Nearest" means BGP-nearest |
| Global anycast L7 (Google Cloud global LB, Cloudflare, Front Door-style) | Anycast to the edge, then L7 routing to the best healthy backend region by capacity and latency | Seconds | Combines both. Can do capacity-aware spillover between regions |
| GSLB appliances | DNS answers driven by health and load of each site | Minutes | Classic enterprise approach |

At global scale, balancing needs **capacity awareness**. Sending every European user to the nearest
region is right until that region is full, and then you must spill over to the next-nearest. Google
describes this kind of utilization-aware global balancing in the SRE book.

### Client-side load balancing

In service-to-service traffic the *client* can balance: it resolves the full set of backend
endpoints (from DNS, a service registry, or an xDS control plane) and picks one per request with
P2C or round robin. gRPC supports this natively.

- **Pros:** no extra hop, no central bottleneck, per-request balancing over long-lived HTTP/2
  connections, client-observed latency feeds the algorithm.
- **Cons:** every client library in every language must implement it correctly. Clients need a
  discovery system. Many clients each holding connections to every backend creates N×M
  connections (use subsetting: each client connects to a deterministic subset of backends).

A service mesh sidecar (Envoy) is a compromise: the balancing logic sits beside each client process
without living in its code. See [API Gateway, Service Discovery & Mesh](gateway-discovery.md).

## How it works under the hood

**Maglev's table population (simplified).** For each backend *i*, derive `offset` and `skip` from two
hashes of its name, so its preference list is `(offset + j × skip) mod M` for j = 0, 1, 2, … with M
prime. Round-robin over backends: each takes its next preferred slot that is still empty, until
all M slots are filled. Because the backends take turns, each ends up with ⌊M/N⌋ or ⌈M/N⌉ slots.
Because each preference list is a fixed permutation, removing one backend mostly frees only its
own slots, which are refilled by others' next preferences. A packet is routed by
`table[hash(5-tuple) mod M]`.

**Connection consistency.** An L4 balancer must send every packet of a TCP flow to the same
backend, even when the backend set changes mid-flow. Maglev keeps a local connection-tracking table
(flow → backend) and falls back to the consistent-hash table for flows it hasn't seen. If ECMP
moves a flow to a different LB node, that node's hash table likely agrees, because consistent hashing
makes the decision deterministic.

**L7 proxy internals.** An L7 proxy like Envoy runs an event loop per worker thread. Each worker
keeps its own upstream connection pools and load-balancing state, which is why per-worker P2C with
local in-flight counts works well and needs no cross-thread locking. It parses requests, applies
routing rules, picks an upstream, and enforces timeouts, retries (with budgets) and circuit breakers.
See [Concurrency & Queueing Theory](../foundations/concurrency-queueing.md) for why
event-loop proxies can hold huge numbers of connections.

## Trade-offs

| Decision | Option A | Option B | Prefer A when | Prefer B when |
|---|---|---|---|---|
| Layer | L4 | L7 | Non-HTTP protocols, max throughput, client IP preservation | Request routing, gRPC/HTTP2, retries, canaries |
| Algorithm | Round robin | P2C / least outstanding | Identical servers, uniform cheap requests | Variable latency, heterogeneous load (most real services) |
| Affinity | None (stateless) | Consistent/Maglev hashing | Stateless services (default) | Per-key caches, sharded in-memory state |
| Placement | Central proxy tier | Client-side / sidecar | Heterogeneous clients, external traffic, simple ops | Internal RPC at scale, latency-sensitive, uniform stack |
| LB HA | Active/passive VRRP | ECMP fleet / anycast | Small on-prem deployments | Anything at internet scale |
| Return path | Through LB | DSR | Need L7 or response inspection | Response-heavy traffic (video, downloads) at L4 |
| Health signal | Active probes only | Active + passive outlier detection | Very small pools | Production default |

## Numbers to remember

| Quantity | Typical value |
|---|---|
| Active health check interval × threshold | 5–30 s × 2–5 → 10–150 s to detect a dead host |
| Passive outlier detection | Seconds (e.g., 5 consecutive errors) |
| Default drain / deregistration delay | ~30–300 s (AWS: 300 s default) |
| L7 proxy per core | Roughly 10K–50K simple HTTP RPS, highly dependent on TLS and payload |
| L4 software LB per node | Millions of packets/s with XDP or kernel bypass (line rate at 10–100 Gbps) |
| Consistent hashing remap on change | ~1/N of keys |
| `mod N` hashing remap on change | ~(N−1)/N of keys |
| Max load, n requests on n servers: P2C vs random | ~ln ln n / ln 2 vs ~ln n / ln ln n (average is 1) |
| Typical HTTP/2 connection lifetime cap for rebalancing | 5–30 minutes (`max_connection_age`) |

## Failure modes and gotchas

- **Fleet-wide ejection** by deep health checks during a dependency blip. Mitigate with shallow checks
  for membership, fail-open behavior and ejection caps.
- **Slow server keeps its full share** under round robin, accumulating a queue and becoming the tail.
  Use least-request or P2C, plus outlier detection on latency.
- **New instance overload ("cold start")**: least-connections sends a burst to the empty new server
  while its caches and JIT are cold. Use slow-start ramp-up windows.
- **Long-lived connections pin load**: HTTP/2 and gRPC behind L4, WebSockets after a deploy. Use
  `max_connection_age`/`GOAWAY` and L7 balancing.
- **Retry amplification at the LB**: the LB retries, the client retries, the service retries. Allow
  retries at one layer, with budgets.
- **Uneven zone capacity**: a zone with fewer healthy hosts gets the same traffic share if balancing is
  per zone, then overloads. Use zone-aware weighting, and accept cross-zone traffic cost when needed.
- **Idle timeout mismatch**: the LB closes idle connections before the backend does, or vice versa, causing
  sporadic 502s. Keep backend keep-alive timeout > LB idle timeout.
- **LB as a hidden capacity limit**: managed LBs scale gradually. Sudden 10× events (launches) may need
  pre-warming or a capacity reservation (on AWS, an
  [LCU reservation](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/capacity-unit-reservation.html)).

## In the real world

- **Google Maglev**, a distributed software L4 balancer running on commodity Linux servers with
  ECMP and consistent hashing:
  [Maglev: A Fast and Reliable Software Network Load Balancer (NSDI 2016)](https://www.usenix.org/conference/nsdi16/technical-sessions/presentation/eisenbud).
- **Facebook Katran**, an XDP/eBPF-based L4 balancer using a Maglev-style hash:
  [Open-sourcing Katran](https://engineering.fb.com/2018/05/22/open-source/open-sourcing-katran-a-scalable-network-load-balancer/).
- **GitHub GLB Director**, a stateless L4 design with a second-chance mechanism to survive backend changes:
  [GLB: GitHub's open source load balancer](https://github.blog/2018-08-08-glb-director-open-source-load-balancer/).
- **Cloudflare Unimog**, an L4 balancer that runs on every server in every edge location:
  [Unimog](https://blog.cloudflare.com/unimog-cloudflares-edge-load-balancer/).
- **Netflix** on improving edge balancing with server-reported utilization and choice-of-two:
  [Rethinking Netflix's Edge Load Balancing](https://netflixtechblog.com/netflix-edge-load-balancing-695308b5548c).
- **Envoy** documents its balancers (including P2C least request, ring hash and Maglev) and outlier
  detection: [Load balancers](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/load_balancing/load_balancers),
  [Outlier detection](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/outlier).
- **AWS** [Application Load Balancer](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/introduction.html) (L7)
  and [Network Load Balancer](https://docs.aws.amazon.com/elasticloadbalancing/latest/network/introduction.html) (L4).
  Also **HAProxy** ([docs](https://docs.haproxy.org/)) and **NGINX**
  ([HTTP load balancing](https://docs.nginx.com/nginx/admin-guide/load-balancer/http-load-balancer/)).

!!! tip "Principal's lens"
    - **The LB's failure behavior is your availability policy.** Decide explicitly what happens
      when health checks fail en masse, when a zone loses half its hosts, when the control plane
      that pushes LB config is down. Statically stable designs keep serving with the last known
      config.
    - **Config pushes are the riskiest thing an LB does.** A bad route or a certificate pushed globally
      takes everything down in seconds. Stage LB config like code: canary a PoP or a zone, watch, then widen.
    - **Balancing is a cost lever.** Cross-zone balancing evens out load but adds per-GB inter-zone
      charges. Zone-aware routing with spillover is often the right compromise at scale.
    - **Push intelligence toward the edges, keep the middle simple.** Stateless, consistent-hash L4
      plus smart L7 or client-side balancing scales better than a few huge, stateful appliances.
    - **Know who owns it.** A shared LB tier is a platform with SLOs, change management and capacity
      planning. If nobody owns it, it will cause your next big outage.

## Interview angle

"Put a load balancer in front" is table stakes. To stand out, say *which layer* (L4 at the edge, L7
for routing), *which algorithm and why* (least-request or P2C for variable latency, consistent hashing
for cache affinity), how health checks avoid cascading ejection, how you drain during deploys, and
how the LB itself is made redundant. For real-time systems, explain why long-lived connections need
special handling.

Sample questions:

1. Why might round robin give poor tail latency even when every server is identical?
2. Explain the power of two choices. Why not always pick the least-loaded server?
3. Your gRPC service scaled from 10 to 30 pods, but the new pods get almost no traffic. Diagnose and fix.
4. How would you design health checks so a database blip doesn't take the whole fleet out of rotation?
5. Design the load-balancing layer for a global service with users on every continent and three regions.

## Check yourself

??? question "Why is 'always pick the least-loaded server' worse than power of two choices in a fleet with many load balancers?"
    Each balancer's view of load is slightly stale. If they all pick the global minimum, they all
    pick the *same* server in the same instant, and it goes from least to most loaded: herding. P2C
    has each balancer compare a different random pair, so decisions spread out, while still
    avoiding overloaded servers most of the time. That gives near-optimal balance with O(1) work and
    no global coordination.

??? question "What problem does Maglev hashing solve that a plain consistent-hash ring handles less well?"
    Maglev gives near-perfectly even load per backend and O(1) lookups via a fixed lookup table,
    while still remapping few flows when backends change. A ring needs many virtual nodes to balance
    well and does O(log V) lookups. At packet rates of millions per second per node, both properties
    matter. Maglev accepts slightly more disruption than an ideal consistent hash in exchange.

??? question "When would you deliberately make a load balancer fail open?"
    When health checks report *all* (or most) backends unhealthy. That pattern usually means the
    check itself or a shared dependency is broken, not that every server is dead. Removing them all
    guarantees a total outage, while continuing to route gives you a chance of serving most requests.
    ALB and Envoy's panic threshold both implement this.

??? question "A deploy causes a spike of 502 errors for about 10 seconds. What is the likely cause?"
    Instances are being killed before the load balancer stops sending them requests, or before
    in-flight requests finish. The fix is proper draining: fail readiness first, wait for the LB to
    deregister (longer than health interval × threshold), let in-flight requests complete, send
    `GOAWAY`/`Connection: close`, then exit. Also check that idle timeouts are ordered correctly
    (backend keep-alive > LB idle timeout).

??? question "Why does DSR increase load balancer capacity, and what do you give up?"
    The LB only handles inbound packets (small requests), while large responses go from backend to
    client directly, so LB bandwidth and packet processing drop by most of the traffic volume. You
    give up L7 features and response visibility, need VIP configuration on every backend, and
    debugging gets harder because of asymmetric paths.

??? question "Why are sticky sessions a scalability smell?"
    They make routing depend on server-local state. That causes hot spots (heavy users, NAT'd
    offices), loses user state when a server fails, and makes draining, autoscaling and deploys slow
    or disruptive. Externalize session state and keep services stateless. Use hashing for cache
    affinity only as a performance optimization that tolerates remapping.

## Further reading

- [Maglev: A Fast and Reliable Software Network Load Balancer](https://research.google/pubs/maglev-a-fast-and-reliable-software-network-load-balancer/) (Google, NSDI 2016)
- [The Power of Two Choices in Randomized Load Balancing](https://www.eecs.harvard.edu/~michaelm/postscripts/tpds2001.pdf), Michael Mitzenmacher
- [Google SRE book: Load Balancing in the Datacenter](https://sre.google/sre-book/load-balancing-datacenter/) and [Load Balancing at the Frontend](https://sre.google/sre-book/load-balancing-frontend/)
- [Amazon Builders' Library: Implementing health checks](https://aws.amazon.com/builders-library/implementing-health-checks/)
- [gRPC Load Balancing](https://grpc.io/blog/grpc-load-balancing/)
- [Envoy: Outlier detection](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/outlier)
- [Marc Brooker: The power of two random choices](https://brooker.co.za/blog/2012/01/17/two-random.html)
