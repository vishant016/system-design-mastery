# API Gateway, Service Discovery & Mesh

!!! abstract "In one minute"
    Once a system is more than a handful of services, three questions appear: how does **outside**
    traffic get to the right service safely (the **API gateway**, north-south traffic), how does
    one service **find** healthy instances of another as pods come and go (**service discovery**),
    and how do you get consistent security, retries and telemetry on every **service-to-service**
    call without each team reimplementing them (the **service mesh**, east-west traffic). Each is a
    layer of indirection that buys flexibility and central policy at the cost of latency, a new
    critical dependency and operational complexity. The rule that keeps them healthy: put
    **cross-cutting, business-agnostic** concerns in the infrastructure and keep **business logic in
    services**.

## Why it matters

In a microservice architecture (see [Monoliths, Microservices & DDD](../patterns/microservices.md)),
instances are ephemeral: autoscaling, deploys and node failures change IP addresses every minute.
Clients on the internet should not know your internal topology, and every service should not
implement its own TLS, auth token validation, rate limiting, retries and metrics in slightly
different ways. Getting this layer right is what lets hundreds of teams deploy independently.
Getting it wrong produces some of the most spectacular outages in the industry: a bad gateway config
push, a discovery system that lost quorum, or a mesh-wide retry storm takes down every service at once.

## Core ideas

### North-south versus east-west traffic

```mermaid
flowchart TB
    U["Users and partners"] --> CDN["CDN and WAF"]
    CDN --> GW["API gateway<br/>north-south entry"]
    subgraph MESH["Service mesh, east-west"]
        BFF["Web BFF"] --> OS["Order service"]
        OS --> PS["Payment service"]
        OS --> IS["Inventory service"]
        PS --> FS["Fraud service"]
    end
    GW --> BFF
    GW --> OS
    CP["Mesh control plane<br/>config, certs, discovery"] -.->|"xDS config"| OS
    CP -.->|"xDS config"| PS
    REG[("Service registry<br/>endpoints and health")] -.-> CP
```

- **North-south**: traffic crossing the boundary of your system, from clients to services (and back).
  Concerns: authentication of external identities, abuse protection, API versioning, public contracts.
- **East-west**: traffic between services inside the system. It is typically 10-100x the volume of
  north-south traffic because one user request fans out to many internal calls. Concerns: service
  identity, mTLS, timeouts, retries, load balancing, discovery.

### API gateway responsibilities

| Responsibility | What it does | Why centralize it |
|---|---|---|
| Routing | Map `/v1/orders/*` to the order service, by path, host, header or version | Clients see one stable endpoint while services move and split |
| TLS termination | Terminate HTTPS, manage certificates | One place to rotate certificates and enforce modern ciphers |
| Authentication | Validate OAuth/OIDC tokens, API keys, session cookies; attach verified identity | Services receive a trusted identity instead of parsing credentials |
| Coarse authorization | Scope checks ("this key may call billing APIs") | Reject obviously unauthorized calls early |
| Rate limiting and quotas | Per key, per plan (see [Rate Limiting](rate-limiting.md)) | Consistent enforcement and headers |
| Transformation | Header injection, request/response shaping, protocol translation (REST or JSON to gRPC) | Let internal protocols evolve independently of public ones |
| Aggregation | Combine several backend calls into one response | Fewer round trips for mobile clients on high-latency links |
| Observability | Access logs, request IDs, trace context injection, RED metrics | One consistent view of every external request |
| Traffic management | Canary by percentage, blue/green, maintenance responses | Safe rollouts at the edge |
| Caching | Cache idempotent GET responses | Offload hot reads |

Products: AWS API Gateway, Google Apigee and API Gateway, Kong, Envoy-based gateways (Envoy Gateway,
kgateway, Contour), NGINX, and Netflix Zuul.

**On Kubernetes, build new work on the Gateway API, not Ingress.** The older `Ingress` API still works
but is frozen, and the project
[recommends Gateway](https://kubernetes.io/docs/concepts/services-networking/ingress/) instead. The
[Gateway API](https://gateway-api.sigs.k8s.io/docs/) expresses header matching, weighted traffic splits
and cross-namespace routes as typed fields rather than vendor annotations, and it separates the platform
team's `Gateway` from each service team's `HTTPRoute`. The widely used community **ingress-nginx**
controller was [retired in March 2026](https://kubernetes.io/blog/2025/11/11/ingress-nginx-retirement/)
and gets no more security fixes, so a cluster still running it needs a migration plan.

### Gateway anti-patterns

- **Business logic in the gateway.** "If the customer is premium and the cart exceeds $500, call the
  discount service" in gateway config or plugins couples every release to the platform team, is
  rarely tested like application code, and turns the gateway into the old enterprise service bus.
  Keep the gateway business-agnostic.
- **One shared gateway owned by one team for all APIs.** Every change queues behind that team.
  Prefer a gateway platform with **self-service, per-team route configuration**, reviewed and
  deployed like code.
- **Heavy aggregation chains.** A gateway that calls six services sequentially to build a response
  inherits all their latencies and failure modes. Do composition in a BFF or a dedicated service
  that owns that logic and its tests.
- **Gateway as the only security layer.** If services trust anything that reaches them, any internal
  compromise or misrouted request bypasses auth. Services should still verify identity (mTLS and signed
  tokens) and enforce fine-grained authorization: zero trust, defense in depth.
- **Unbounded timeouts and retries** at the gateway, which amplify backend overload into a retry storm.

### Backend for Frontend (BFF)

Different clients want different APIs: a TV app wants one coarse call per screen, a mobile app on a
cellular link wants minimal payloads, a web app wants richer data. A single general-purpose API tends
toward either chatty clients or bloated responses. The **BFF pattern** gives each client experience its
own thin backend, **owned by the team that owns the client**, which aggregates and shapes calls to
downstream services.

| | Single general-purpose API | BFF per client | GraphQL gateway / federation |
|---|---|---|---|
| Client-specific shaping | Poor | Excellent | Clients choose fields |
| Ownership | Backend or platform team | Frontend team owns its BFF | Schema owners per domain, platform runs the router |
| Duplication | None | Some logic duplicated across BFFs | Low |
| Risk | Lowest-common-denominator API | BFFs accumulate business logic | Expensive queries, complex caching, N+1 fan-out |

A BFF should stay thin: orchestration and presentation shaping. When two BFFs need the same business
rule, it belongs in a downstream domain service.

## How it works under the hood

### Service discovery

Discovery maps a logical name (`payments`) to a current list of healthy instances
(`10.4.2.17:8443`, ...). Two topologies:

```mermaid
flowchart LR
    subgraph CS["Client-side discovery"]
        C1["Order service<br/>with LB library"] -->|"1 lookup"| R1[("Registry")]
        C1 -->|"2 direct call"| P1["Payments pod A"]
        C1 -.-> P2["Payments pod B"]
    end
    subgraph SS["Server-side discovery"]
        C2["Order service"] -->|"call payments VIP"| LB["Load balancer or proxy"]
        LB -->|"lookup"| R2[("Registry")]
        LB --> P3["Payments pod A"]
        LB --> P4["Payments pod B"]
    end
```

| | Client-side discovery | Server-side discovery |
|---|---|---|
| How | Client queries registry, caches endpoints, load-balances itself | Client calls a stable address; a load balancer or proxy resolves and forwards |
| Hops | Direct, no extra hop | Extra hop through the LB (unless the proxy is a local sidecar) |
| Smart load balancing | Yes: client sees all endpoints (least-request, zone-aware) | Done by the LB |
| Language burden | A client library per language (the main drawback) | None: any HTTP client works |
| Examples | Netflix Eureka with client-side load balancing, gRPC with xDS | AWS ALB/NLB, Kubernetes Service ClusterIP, a sidecar proxy |

A service mesh is effectively **client-side discovery implemented out-of-process**: the local sidecar
holds the endpoint list and load-balances, so applications get the benefits without a library.

**DNS-based discovery** is the most universal: `payments.prod.svc.cluster.local` resolves to IPs (A
records) or to host and port (SRV records). It works with any client, but DNS was built for slowly
changing data: TTLs delay updates, many clients and resolvers cache beyond the TTL (some JVM
configurations cache successful lookups for a long time), DNS returns no health or load information,
and round-robin DNS gives poor load balance with long-lived connections. Use short TTLs and connection
lifetimes, or prefer a richer API for high-churn environments.

### Registries

| | ZooKeeper | etcd | Consul | Eureka |
|---|---|---|---|---|
| Consistency | CP (ZAB consensus) | CP (Raft) | CP catalog (Raft) + gossip for membership | AP (peer replication, eventual) |
| Liveness mechanism | Ephemeral znodes tied to session | Leases with TTL | Agent health checks + gossip failure detection | Client heartbeats, lease expiry |
| Change notification | Watches (one-shot; persistent watches since 3.6) | Watch streams | Blocking queries, DNS | Clients poll every 30 s by default |
| Behavior in a network partition | Minority side cannot write; clients may lose sessions | Minority side cannot write | Servers need quorum; agents keep serving local cache | Keeps serving possibly stale data; "self-preservation" stops mass eviction |
| Typical use | Hadoop/Kafka (legacy) ecosystems, coordination | Kubernetes backing store | Multi-platform service discovery, KV, mesh | Spring Cloud / Netflix OSS stacks |

The CP-versus-AP choice matters more for discovery than people expect. A **stale endpoint list is
usually better than no endpoint list**: if the registry loses quorum, clients should keep using their
last known endpoints (and rely on health checking and outlier ejection to skip dead ones), not fail
every call. Netflix designed Eureka as AP for exactly this reason. Whatever the registry, clients must
**cache** and **survive registry outages**.

### Kubernetes Services and EndpointSlices

In Kubernetes, discovery is built in:

1. A **Service** selects pods by label and gets a stable virtual IP (ClusterIP) and DNS name.
2. The endpoint controller tracks **ready** pods matching the selector and writes them to
   **EndpointSlices**, each holding up to 100 endpoints by default. Slices replaced the single
   Endpoints object because updating one huge object for a 5,000-pod service on every pod change
   generated enormous API-server and network traffic.
3. **kube-proxy** on every node watches slices and programs iptables or nftables rules (or a
   replacement such as Cilium does the same with eBPF) so that traffic to the ClusterIP is
   load-balanced to a pod IP: server-side discovery without an actual proxy hop. The older IPVS mode
   is [deprecated since Kubernetes 1.35](https://kubernetes.io/docs/reference/networking/virtual-ips/);
   nftables is its replacement for large clusters.
4. **Headless Services** (`clusterIP: None`) return pod IPs directly from DNS, for client-side load
   balancing and stateful sets.

Kubernetes load-balances **connections**, not requests. With long-lived HTTP/2 or gRPC connections, a
client may pin all its requests to a few pods; you need client-side (or mesh) request-level load
balancing to spread them.

### Health and registration lifecycle

```mermaid
stateDiagram-v2
    [*] --> Starting: process launched
    Starting --> Ready: readiness probe passes
    Ready --> NotReady: readiness fails or dependency down
    NotReady --> Ready: probe passes again
    Ready --> Draining: SIGTERM received
    Draining --> Terminated: in-flight requests done or grace period ends
    Terminated --> [*]
```

- **Registration**: either the instance registers itself (self-registration: Eureka clients, Consul
  agents) or the platform registers it (third-party registration: Kubernetes adds ready pods to
  EndpointSlices). Platform registration is more reliable because a crashed process cannot forget to
  deregister.
- **Readiness versus liveness**: readiness decides whether to send traffic; liveness decides whether to
  restart. Never fail liveness because a downstream dependency is down, or a database blip restarts
  your entire fleet. Be careful even with readiness: if every instance marks itself not-ready when the
  database is slow, you remove all capacity at once.
- **Graceful shutdown**: endpoint removal propagates asynchronously to every node and proxy, which takes
  a few seconds. If a pod exits immediately on SIGTERM, callers still send it requests and get
  connection errors. The standard fix: on SIGTERM, fail readiness, keep serving for a few seconds
  (often a `preStop` sleep of 5-15 s), stop accepting new connections, finish in-flight requests, then
  exit.
- **Stale entries**: TTL-based registries keep dead instances until the TTL expires. Clients should
  combine registry data with their own **outlier detection** (eject an endpoint after N consecutive
  errors) and retries to another instance for idempotent calls.

### Service mesh

A mesh moves networking concerns out of application code into a **data plane** of proxies, configured
by a **control plane**.

```mermaid
flowchart LR
    subgraph PA["Pod: order service"]
        A["App container"] <-->|"localhost"| SA["Sidecar proxy<br/>Envoy"]
    end
    subgraph PB["Pod: payment service"]
        SB["Sidecar proxy<br/>Envoy"] <-->|"localhost"| B["App container"]
    end
    SA -->|"mTLS, retries, LB"| SB
    CPL["Control plane<br/>istiod"] -.->|"routes, endpoints, certs via xDS"| SA
    CPL -.->|"routes, endpoints, certs via xDS"| SB
```

- **Data plane**: a proxy next to every workload intercepts all inbound and outbound traffic (usually
  via iptables redirection). Envoy is the dominant proxy; Linkerd uses its own lightweight Rust proxy.
- **Control plane**: watches the service registry and policy resources, computes per-proxy
  configuration and streams it (Envoy's xDS APIs), and acts as a certificate authority issuing
  short-lived workload certificates (SPIFFE identities).

What the mesh gives you, uniformly and without code changes:

| Capability | Example |
|---|---|
| **mTLS everywhere** | Encrypted, mutually authenticated service-to-service traffic with automatic certificate rotation |
| **Identity-based authorization** | "Only `orders` may call `payments` on `POST /charges`" |
| **Resilience** | Timeouts, retries with budgets, outlier ejection, circuit breaking |
| **Traffic shifting** | Send 1% of traffic to v2, mirror traffic for testing, fault injection |
| **Request-level load balancing** | Least-request and zone-aware balancing across long-lived HTTP/2 connections |
| **Telemetry** | Golden metrics (rate, errors, duration) and trace spans for every hop |

What it costs:

- **Latency**: every call traverses two extra proxies (client-side and server-side). Each hop typically
  adds well under a millisecond at the median, more at the tail and under CPU contention; in deep call
  graphs, that adds up.
- **Resources**: a sidecar per pod. With thousands of pods, sidecar CPU and memory can be a meaningful
  fraction of cluster cost, and large meshes push large configurations to every proxy unless scoped.
- **Complexity**: another distributed system to upgrade, debug and secure. "Is it my app or the mesh?"
  becomes a common incident question; misconfigured policies cause outages that look like network
  failures.
- **Double retries**: if the application and the mesh each make up to 3 attempts, a failing call
  becomes 9 backend attempts (16 if each layer makes 1 try plus 3 retries, and more across further
  layers). Decide which layer owns retries.

**Sidecarless designs** reduce these costs. **Istio ambient mode** splits the data plane: a per-node
**ztunnel** (written in Rust) handles L4 concerns (mTLS, identity, L4 authorization, telemetry) for all
pods on the node, and optional per-service **waypoint proxies** (Envoy) are added only where L7
features are needed. **Cilium** implements much of the mesh in eBPF in the kernel with per-node proxies
for L7. Fewer proxies mean less resource overhead and simpler upgrades (no restarting every pod to
update a sidecar), at the cost of shared per-node components and a newer model. Ambient mode has been
generally available [since Istio 1.24](https://istio.io/latest/news/releases/1.24.x/announcing-1.24/)
(November 2024). Managed meshes can also disappear: AWS ended App Mesh on 30 September 2026, so weigh
how portable your mesh configuration is.

| | No mesh (libraries) | Sidecar mesh (Istio, Linkerd) | Sidecarless / ambient |
|---|---|---|---|
| Consistency across languages | Low: one library per language | High | High |
| Per-call overhead | Lowest | Two proxy hops | Lower for L4; L7 via waypoint hop |
| Resource cost | Lowest | Highest (proxy per pod) | Lower (per node) |
| Upgrade model | Rebuild every service | Restart pods to update sidecars | Upgrade node components |
| Maturity | Very mature | Mature | Newer (Istio ambient GA since late 2024) |
| Choose when | Few languages, small fleet, strong platform libraries (gRPC xDS) | Many languages, strict mTLS/zero-trust requirements | Large fleets where sidecar cost hurts |

### Configuration management and dynamic config

Gateways, meshes and services all consume configuration, and **configuration changes are a leading
cause of outages** because they often bypass the safety nets that code goes through.

- **Static config** (baked into the image or a ConfigMap read at startup): reproducible and reviewable,
  but changing it requires a rollout.
- **Dynamic config** (feature flags, routing weights, rate limits, kill switches) pushed from a config
  service (Consul KV, etcd, AWS AppConfig, LaunchDarkly, in-house systems) and applied without restart:
  fast incident response, but a bad value reaches the whole fleet in seconds.

Treat config like code: version control, code review, schema validation and automated tests, then
**canary** the change to a small slice of servers and watch health metrics before global rollout, with
one-click rollback. Facebook's Configerator, described in
[Holistic Configuration Management at Facebook](https://dl.acm.org/doi/10.1145/2815400.2815401), is the
canonical public description of this discipline at scale. Clients of dynamic config must also handle
the config service being unavailable: keep the last known good config locally and start from it.

## Trade-offs

| Decision | Option A | Option B | Guidance |
|---|---|---|---|
| Edge entry | One central gateway | Gateway per domain or BFF per client | Central platform, per-team config; BFFs when client needs diverge |
| Discovery style | Client-side | Server-side | Client-side (or mesh) for request-level LB and no extra hop; server-side for simplicity and polyglot clients |
| Registry consistency | CP | AP | Discovery tolerates staleness; prefer availability plus client-side health checks |
| Mesh | Adopt | Libraries only | Adopt when many languages and zero-trust needs justify the platform cost |
| Config | Static | Dynamic | Static by default; dynamic for things you must change during incidents, with canaries |

## Numbers to remember

- East-west traffic is often **10-100x** north-south for a microservice architecture.
- Sidecar mesh: **two** extra proxy hops per call; typically sub-millisecond each at p50.
- Kubernetes EndpointSlice: up to **100 endpoints per slice** by default.
- Eureka client registry refresh: **30 s** by default, so discovery can lag by tens of seconds.
- Graceful shutdown: allow roughly **5-15 s** for endpoint removal to propagate before closing listeners.
- Workload certificates in meshes are short-lived (hours to a day) and rotated automatically.

## Failure modes and gotchas

- **Gateway as single point of failure**: run it multi-zone, autoscaled, with capacity headroom; a gateway
  outage is a total outage.
- **Global config push gone wrong**: a single bad route or regex deployed everywhere at once. Canary config.
- **Registry outage**: clients without local caches fail every call. Cache, and fail static.
- **Thundering herd on restart**: thousands of instances re-registering and re-fetching the full registry
  simultaneously after a control plane recovers; use jittered backoff and incremental (delta) updates.
- **Connection pinning** with HTTP/2 and gRPC behind connection-level load balancing; use request-level LB.
- **Retry amplification** across gateway, mesh and application layers.
- **Health checks that lie**: an endpoint that returns 200 while its dependencies are broken, or one that
  fails when a shared dependency blips and drains the whole fleet.
- **mTLS certificate expiry** when the control plane's CA rotation breaks: every call fails at once.
  Monitor certificate lifetimes.

## In the real world

- **Envoy**, created at Lyft, is the data plane behind Istio, many gateways and ambient waypoints:
  [What is Envoy](https://www.envoyproxy.io/docs/envoy/latest/intro/what_is_envoy).
- **Istio ambient mode** documentation: [Ambient mode overview](https://istio.io/latest/docs/ambient/overview/).
- **Linkerd**: [Linkerd documentation](https://linkerd.io/2/overview/).
- **Netflix** open-sourced [Eureka](https://github.com/Netflix/eureka) for AP service discovery and
  [Zuul](https://github.com/Netflix/zuul) as its edge gateway.
- **Kubernetes**: [EndpointSlices](https://kubernetes.io/docs/concepts/services-networking/endpoint-slices/)
  and [Services](https://kubernetes.io/docs/concepts/services-networking/service/).
- **Sam Newman's** description of the [Backends For Frontends pattern](https://samnewman.io/patterns/architectural/bff/).
- **Facebook**: [Holistic Configuration Management at Facebook (SOSP 2015)](https://dl.acm.org/doi/10.1145/2815400.2815401).

!!! tip "Principal's lens"
    These layers are **organizational infrastructure** as much as technical infrastructure. The gateway
    and mesh encode who may call whom, how fast and with what guarantees, so the real design question is
    ownership: a platform team owns the machinery, product teams own their routes and policies as code,
    and the review process decides how a change reaches production. Adopt a mesh for a concrete need
    (mandatory mTLS, polyglot fleets, traffic shifting for safe deploys), not because it is fashionable;
    measure its CPU and latency tax and budget a team to operate it. Most importantly, design every one of
    these components to **fail static**: if the control plane, registry or config service dies, the data
    plane keeps running on its last known good state. A control plane outage should block changes, never
    traffic.

## Interview angle

These components appear as the "front door" in every high-level design and as follow-ups ("how do
services find each other?", "how would you secure internal traffic?"). Strong answers:

- Place a gateway with clear responsibilities, and say what does **not** belong there.
- Explain how discovery works on the platform you choose (Kubernetes Services, or a registry) and what
  happens when an instance dies or the registry is unavailable.
- Mention graceful shutdown and readiness when discussing zero-downtime deploys.
- If proposing a mesh, state the benefits (mTLS, retries, traffic shifting, telemetry) **and** the costs.

Sample questions:

1. Design the edge layer for a public API serving web, mobile and partner clients.
2. How do services discover each other in your design, and what happens during a registry outage?
3. Why do some gRPC services see uneven load on Kubernetes, and how do you fix it?
4. When would you not adopt a service mesh?
5. How would you roll out a configuration change to 10,000 servers safely?

## Check yourself

??? question "Why should a discovery system usually prefer availability over consistency?"
    A slightly stale list of endpoints still routes most traffic correctly, and client-side health
    checks and retries handle the few dead entries. An unavailable registry, if clients depend on it per
    request, fails everything. So registries should be consumed through local caches, and clients should
    keep using the last known list when the registry is unreachable.

??? question "A pod is deleted during a deploy and callers see a burst of connection-refused errors. Why?"
    Endpoint removal propagates asynchronously to kube-proxy, sidecars and client caches, while the pod
    exited immediately on SIGTERM. Fix with graceful shutdown: fail readiness, keep serving during a
    `preStop` delay long enough for propagation, drain in-flight requests, then exit; and have callers
    retry idempotent requests on another endpoint.

??? question "What is wrong with putting discount calculation logic in the API gateway?"
    It puts business logic in shared infrastructure owned by another team, outside the domain service's
    tests and release cycle, couples all gateway deploys to that rule, and makes the gateway a
    bottleneck and a distributed monolith. Business rules belong in a domain service; the gateway should
    only route, authenticate, limit and observe.

??? question "Your app makes up to 3 attempts and the mesh makes up to 3 attempts. What happens when a backend fails?"
    Each user request can produce up to 3 x 3 = 9 backend attempts (more if the gateway also retries), multiplying
    load on a backend that is already failing and turning a partial failure into a full outage. Pick one
    layer to own retries, use retry budgets (for example at most 10% extra load), and only retry idempotent
    operations.

??? question "What does Istio ambient mode change compared with sidecars?"
    It replaces per-pod sidecars with a per-node ztunnel for L4 (mTLS, identity, L4 policy, telemetry) and
    adds optional Envoy waypoint proxies only for services needing L7 features. This reduces per-pod
    resource cost and avoids restarting workloads to upgrade the mesh, at the cost of shared node-level
    components and a newer operational model.

## Further reading

- [Envoy: What is Envoy](https://www.envoyproxy.io/docs/envoy/latest/intro/what_is_envoy)
- [Istio: Ambient mode overview](https://istio.io/latest/docs/ambient/overview/)
- [Kubernetes: EndpointSlices](https://kubernetes.io/docs/concepts/services-networking/endpoint-slices/)
- [Sam Newman: Backends For Frontends](https://samnewman.io/patterns/architectural/bff/)
- [Consul documentation](https://developer.hashicorp.com/consul/docs)
- [Holistic Configuration Management at Facebook (SOSP 2015)](https://dl.acm.org/doi/10.1145/2815400.2815401)
- Related: [Load Balancing](load-balancing.md), [Chubby & ZooKeeper](../papers/chubby-zookeeper.md),
  [Resilience Patterns](../patterns/resilience.md), [Deployment & Release Engineering](../operations/deployment.md),
  [Security Architecture](../operations/security.md)
