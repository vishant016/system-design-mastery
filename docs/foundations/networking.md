# Networking for Architects

!!! abstract "In one minute"
    Most latency in a distributed system goes to round trips, not CPU. Every new connection
    pays for DNS, the TCP handshake, the TLS handshake and TCP slow start before useful data moves
    at full speed, and each of those costs one or more round trips. Architects win by **removing
    round trips**: putting termination points close to users, reusing connections, choosing the
    right HTTP version and real-time transport, and knowing what DNS, NAT and load balancers do to
    long-lived connections. The main trade-off is control against reach. Lower-level choices (UDP,
    QUIC, custom protocols) buy latency but cost you middlebox compatibility, tooling and
    operational familiarity.

## Why it matters

A design review that says "the service responds in 5 ms" while users wait 900 ms has measured
the wrong thing. If a user in Mumbai talks to a server in Virginia, the round-trip time (RTT) is
roughly 180–220 ms. A cold HTTPS request over TCP + TLS 1.3 needs about three round trips before
the first response byte comes back, so the user waits 600 ms or more before your 5 ms handler matters
at all. Nothing in your code changes that; only topology and protocol choices do.

Networking also sets limits that look like application bugs: ephemeral port exhaustion that
shows up as random `connect()` failures, load imbalance because gRPC pins one TCP connection to
one backend, WebSockets dropping every 350 seconds behind a NAT gateway, a DNS failover that takes 40
minutes because clients ignored your 60-second TTL. A principal engineer predicts these from first
principles before they turn into incidents.

## Core ideas

### The life of a request

Here is a cold request from a browser to a backend behind a CDN and a regional load balancer.
Every arrow that crosses a long distance costs time.

```mermaid
sequenceDiagram
    participant B as Browser
    participant R as Recursive resolver
    participant E as Edge PoP (CDN / L7 proxy)
    participant L as Regional load balancer
    participant S as App server
    B->>R: DNS query api.example.com
    R-->>B: A/AAAA record (anycast or GeoDNS answer)
    B->>E: TCP SYN
    E-->>B: SYN-ACK
    B->>E: ACK + TLS ClientHello
    E-->>B: ServerHello, cert, Finished
    B->>E: HTTP request (encrypted)
    Note over E: cache lookup, WAF, routing
    E->>L: reuse warm pooled connection
    L->>S: forward to healthy backend
    S-->>L: response
    L-->>E: response
    E-->>B: response bytes (slow start ramps the window)
```

The key point is in the middle: the edge terminates TCP and TLS **near the user** (one short RTT
per handshake) and forwards over a **pre-warmed, long-lived** connection to the origin. Those
expensive handshakes then cross 5–20 ms of distance instead of 150 ms. That one change is the main reason
CDNs speed up uncacheable API traffic. See [CDN & Edge](../building-blocks/cdn.md).

Cold request cost, counted in round trips:

| Step | Round trips | At 20 ms RTT (edge nearby) | At 150 ms RTT (cross-continent) |
|---|---|---|---|
| DNS (resolver cache miss) | 1 to the resolver + the resolver's own upstream lookups | 20–100 ms | 20–100 ms (resolver is usually nearby) |
| TCP handshake | 1 | 20 ms | 150 ms |
| TLS 1.3 handshake | 1 | 20 ms | 150 ms |
| TLS 1.2 handshake (for comparison) | 2 | 40 ms | 300 ms |
| HTTP request/response | 1 + server time | 20 ms | 150 ms |
| **Total, TCP + TLS 1.3, warm DNS** | **3** | **60 ms** | **450 ms** |
| **Same request on a reused connection** | **1** | **20 ms** | **150 ms** |

That bottom row explains why [connection reuse](#connection-pooling-and-reuse) is
the most valuable networking optimization you control.

### DNS: the first dependency of every request

**Recursive resolution.** A client asks a *stub resolver* (the OS), which asks a *recursive
resolver* (ISP, corporate, or public: 8.8.8.8, 1.1.1.1). On a cache miss the recursive resolver
walks the tree: root servers → TLD servers (`.com`) → the domain's *authoritative* servers, and
caches each answer for its TTL.

```mermaid
flowchart LR
    C["Client stub resolver"] -->|"1. query"| RR["Recursive resolver<br/>(caches by TTL)"]
    RR -->|"2. who serves .com?"| ROOT["Root servers"]
    RR -->|"3. who serves example.com?"| TLD[".com TLD servers"]
    RR -->|"4. api.example.com?"| AUTH["Authoritative servers<br/>(GeoDNS / weighted / health-checked)"]
    AUTH -->|"5. answer + TTL"| RR
    RR -->|"6. cached answer"| C
```

**TTLs are a trade-off you choose deliberately:**

| TTL | Good for | Cost |
|---|---|---|
| 30–60 s | Fast failover, traffic shifting, blue/green at the DNS layer | Many more queries to authoritative servers (more cost and load), more cache misses so more user-visible lookups, and heavy dependence on resolvers honoring TTL |
| 5–60 min | Stable endpoints behind anycast or a load balancer | Changes take minutes to an hour to propagate |
| Hours–days | NS records, rarely changing infrastructure | Effectively immutable. Mistakes stick around for a long time |

**GeoDNS** returns different answers based on where the query appears to come from. The catch: the
authoritative server sees the *resolver's* IP, not the user's. A user in Singapore using a US-based
corporate resolver gets sent to the US. EDNS Client Subnet (ECS) passes a truncated client prefix to
fix this, but it splits resolver caches (lower hit rates) and leaks some privacy. Some public
resolvers do not send it.

**Anycast** announces the *same* IP prefix from many locations via BGP. Routers deliver packets to
the "nearest" announcement by BGP path selection, which reflects routing policy and AS-path length,
not measured latency. DNS itself is the classic anycast workload (root and public resolvers are
anycast), because UDP queries are tiny and stateless.

**DNS as a failover mechanism, and why it disappoints:**

- **TTL is advisory.** Some resolvers enforce minimum TTLs. Older JVM configurations cached
  lookups for the life of the process. Long-lived connection pools never re-resolve at all, because
  a connection opened before the change stays pinned to the old IP until it closes.
- **Negative caching**: if a name briefly returned NXDOMAIN, resolvers cache that failure for the
  SOA's negative TTL.
- **Health checks happen in one place, failure happens in another.** Your DNS provider may see the
  region as healthy while users' paths to it are broken.
- **Blast radius**: DNS is a global, shared dependency. Several large outages across the industry
  have been DNS configuration pushes or DNS provider failures. In October 2025 a race in AWS's own
  DNS automation left the regional DynamoDB endpoint in us-east-1
  [with an empty record](https://aws.amazon.com/message/101925/), and every service that depended on it failed.

So use DNS for *coarse* steering (region selection, weighted migration). Use anycast or a load
balancer layer, whose changes take effect in seconds, for *fast* failover. And make clients
re-resolve: cap connection lifetime (for example, recycle pooled connections every 5–30 minutes) so
DNS changes eventually take effect.

### TCP: reliability costs round trips

**Three-way handshake.** SYN → SYN-ACK → ACK costs 1 RTT before the client can send data. TCP Fast
Open (RFC 7413) allows data in the SYN on repeat connections, but middlebox interference and replay
concerns limited its deployment. QUIC took over that role.

**Slow start.** A new connection does not know the path capacity, so it starts with a small
*congestion window* (cwnd) and roughly doubles it every RTT until loss or a threshold. Linux's
initial window is 10 segments ≈ 10 × 1,460 B ≈ **14.6 KB**. To deliver 1 MB on a fresh connection,
with no loss:

$$
14.6\,\text{KB} \times (2^k - 1) \ge 1000\,\text{KB} \Rightarrow 2^k \ge 69.5 \Rightarrow k = 7 \text{ RTTs}
$$

At 150 ms RTT that is about 1 second spent mostly waiting on round trips, even on a 1 Gbps link. Two
lessons follow: keep connections warm (cwnd survives on a reused connection, subject to idle
resets), and keep critical responses small. The first ~14 KB of an HTML page is what arrives in the
first round trip.

**Congestion control: CUBIC vs BBR.**

- **CUBIC** (the Linux default, standardized in [RFC 9438](https://www.rfc-editor.org/rfc/rfc9438)) is *loss-based*. It grows the window along a cubic curve
  and cuts it on packet loss. On deep-buffered paths it fills buffers before loss occurs, which
  inflates latency (bufferbloat). On lossy paths it backs off for losses that are not congestion
  (for example, Wi-Fi corruption).
- **BBR** (Google, 2016) is *model-based*. It continuously estimates bottleneck bandwidth and
  minimum RTT and paces sending at about that rate, keeping roughly one bandwidth-delay product in flight.
  It holds high throughput on long, lossy paths and keeps queues short. The costs: early versions
  could be unfair to CUBIC flows sharing a bottleneck, and its behavior is harder to reason about.
  BBRv3 addresses much of that, but it lives in [Google's own tree](https://github.com/google/bbr/blob/v3/README.md);
  check which version your kernel ships before you enable `bbr`.
  Google reported large throughput and latency gains on YouTube and its WAN when it deployed BBR
  (see Further reading).

Why loss-based control struggles at distance: the well-known Mathis approximation bounds
loss-based TCP throughput at

$$
\text{throughput} \lesssim \frac{MSS}{RTT} \cdot \frac{1.22}{\sqrt{p}}
$$

With MSS = 1,460 B, RTT = 100 ms and loss \( p = 0.01\% = 10^{-4} \):
\( (1460 \times 8 / 0.1) \times 1.22 / 0.01 \approx 117\,\text{Kbps} \times 122 \approx 14\,\text{Mbps} \),
no matter how fat the pipe is. Halve the RTT and you double the ceiling. That is another argument
for terminating connections at the edge.

**Head-of-line (HOL) blocking.** TCP delivers a single ordered byte stream. If segment 5 is lost,
segments 6–50 sit in the receiver's buffer until 5 is retransmitted, *even if they belong to
unrelated HTTP/2 streams*. This is the core reason HTTP/3 moved to QUIC.

**TIME_WAIT and ephemeral port exhaustion.** The side that closes first holds the connection in
TIME_WAIT for 2×MSL (60 s on Linux) so stray packets from the old connection cannot corrupt a new one
with the same 4-tuple. A client connecting to *one* destination IP:port can use only its ephemeral
port range. On Linux the default is 32768–60999, about 28,000 ports. So:

$$
\frac{28{,}232 \text{ ports}}{60 \text{ s}} \approx 470 \text{ new connections/s per (source IP, destination IP:port)}
$$

A service that opens a fresh connection per request to a single upstream VIP hits this wall at a few
hundred RPS. Symptoms: `EADDRNOTAVAIL` / "cannot assign requested address". Fixes, best first:
**pool and reuse connections**; enable `net.ipv4.tcp_tw_reuse` for outgoing connections; widen the
port range; add source IPs or destination ports. (`tcp_tw_recycle` was dangerous behind NAT and
has been removed from Linux.) Proxies such as a NAT gateway or a sidecar hit this at fleet scale,
because they concentrate many clients onto few source IPs.

**Keepalive.** TCP keepalive probes an idle connection to detect a dead peer and to keep NAT and
firewall state alive. Linux's default first probe is after **2 hours**, far longer than most NAT
and load balancer idle timeouts. Set application-level pings (HTTP/2 PING, WebSocket ping frames,
gRPC keepalive) or lower the socket keepalive to something shorter than the smallest idle timeout on the path.

**Nagle's algorithm** coalesces small writes while an ACK is outstanding. Combined with the
receiver's *delayed ACK* (tens of milliseconds), a write-write-read pattern can stall for about 40 ms per
request. Latency-sensitive RPC stacks set `TCP_NODELAY`. Most modern HTTP and gRPC libraries already do.

### UDP

UDP gives you datagrams: no handshake, no ordering, no retransmission, no congestion control. You
use it when stale data is worthless (voice, video calls, game state), when a single packet is the
whole exchange (DNS), or when you want to build your own reliability in user space (QUIC). The costs:
you must implement congestion control yourself (or you harm everyone else on the path), some
enterprise networks block or rate-limit UDP, and NAT bindings for UDP often expire faster than TCP
ones.

### TLS 1.3

TLS 1.3 (RFC 8446 in 2018, reissued as [RFC 9846](https://www.rfc-editor.org/rfc/rfc9846) in 2026 with
clarifications and the same wire version) cut the full handshake from 2 RTTs to **1 RTT**. The client sends its key share
in the first message, guessing the group the server will accept. It also removed legacy
ciphers and makes forward secrecy mandatory.

**0-RTT (early data)** lets a resuming client send application data in its first flight using a
pre-shared key from a previous session. The catch: **early data can be replayed.** An attacker who
captures the first flight can resend it, and the server cannot fully distinguish the copy. So:

- Accept 0-RTT only for **idempotent, safe** requests (`GET` without side effects).
- Servers and CDNs typically reject or defer non-idempotent early data and can signal the origin
  with the `Early-Data: 1` header (RFC 8470), so the origin can answer `425 Too Early`.

TLS costs CPU as well as latency. With AES-NI and ECDHE, a modern core handles thousands of full
handshakes per second and bulk encryption at gigabytes per second, so handshake rate, not throughput,
is what you size for. Session resumption makes repeat handshakes cheap.

Three TLS changes affect architecture in 2027:

- **Post-quantum key exchange is mainstream.** The hybrid group X25519MLKEM768
  ([RFC 10024](https://www.rfc-editor.org/rfc/rfc10024)) protects recorded traffic against a future
  quantum computer. Cloudflare reported it on
  [about 73% of human HTTPS connections](https://blog.cloudflare.com/radar-2026-year-in-review/) in
  2026. It adds no round trip, but its key share is over 1 KB, so the ClientHello no longer fits in
  one packet. Some old middleboxes that assume it does drop the connection: test them.
- **Certificates expire faster.** Public certificates are limited to 200 days since March 2026, 100
  days from March 2027 and 47 days from March 2029
  ([CA/Browser Forum ballot SC-081v3](https://cabforum.org/2025/04/11/ballot-sc081v3-introduce-schedule-of-reducing-validity-and-data-reuse-periods/)).
  Manual renewal becomes an outage schedule; automate issuance (ACME) and alert on days remaining.
- **The server name can be hidden.** Encrypted Client Hello
  ([RFC 9849](https://www.rfc-editor.org/rfc/rfc9849)) encrypts the SNI, so network devices that filter
  or route on it stop working for clients that use ECH.

### HTTP/1.1 vs HTTP/2 vs HTTP/3

| | HTTP/1.1 | HTTP/2 | HTTP/3 |
|---|---|---|---|
| Transport | TCP | TCP | QUIC over UDP |
| Concurrency per connection | 1 request at a time (pipelining effectively unused) | Many multiplexed streams | Many independent streams |
| Typical browser connections per origin | ~6 in parallel | 1 | 1 |
| Header encoding | Text, repeated per request | HPACK (compressed, stateful) | QPACK (HPACK adapted for out-of-order streams) |
| HOL blocking | Per connection (application level) | Removed at HTTP level, **still present at TCP level** | Removed. Loss on one stream doesn't stall others |
| Handshake on new connection | TCP + TLS: 2 RTT (TLS 1.3) | Same as 1.1 | 1 RTT, 0-RTT on resumption |
| Connection migration (Wi-Fi → cellular) | No (new 4-tuple = new connection) | No | Yes, via connection IDs |
| Visibility to middleboxes | Full TCP headers | Full TCP headers | Mostly encrypted. Harder to debug and to load balance at L4 |
| Where it shines | Simplicity, debugging, legacy | Many small requests on decent networks. Server-to-server (gRPC) | Lossy/mobile networks, long RTTs, users who switch networks |

On a clean datacenter network, HTTP/2 over TCP is excellent and HTTP/3 brings little. On a
congested mobile network with 1–2% loss, HTTP/2's single TCP connection can do *worse* than
HTTP/1.1's six connections, because one loss stalls every stream. HTTP/3 fixes exactly that case.

**How a client finds HTTP/3.** A browser cannot assume UDP works, so the first visit often uses HTTP/2
and learns about HTTP/3 from the `Alt-Svc` response header. Publishing a DNS HTTPS record
([RFC 9460](https://www.rfc-editor.org/rfc/rfc9460)) advertises it during the lookup, so even the first
connection can use QUIC. Always keep HTTP/2 enabled: networks that block UDP need the fallback.

### Connection pooling and reuse

A connection pool keeps established, TLS-negotiated, slow-start-warmed connections ready. It removes
1–3 RTTs per request, avoids TIME_WAIT churn and saves the server handshake CPU. Get these right:

- **Pool size per upstream.** Use [Little's Law](concurrency-queueing.md): connections needed ≈
  request rate × time each request holds a connection. 2,000 RPS × 25 ms = 50 concurrent
  connections for HTTP/1.1. With HTTP/2, a handful of connections each carry ~100 concurrent streams.
- **Max lifetime and idle timeout.** Recycle connections so DNS changes and load balancer
  rebalancing take effect. Keep the client idle timeout *shorter* than the server's or load
  balancer's, or you will send requests on connections the server just closed (a classic source of
  intermittent `ECONNRESET` / 502s).
- **Warm-up.** A newly deployed instance with an empty pool sends a burst of handshakes to
  upstreams at the same moment. Pre-connect during startup and before taking traffic.
- **Fairness.** Pools pin traffic. If 10 clients each hold 5 long-lived connections to a 100-node
  fleet, at most 50 nodes get traffic. See [load balancing](../building-blocks/load-balancing.md).

### Real-time transports

| | Short polling | Long polling | Server-Sent Events | WebSockets |
|---|---|---|---|---|
| Direction | Client pulls | Client pulls, server holds until data | Server → client stream | Full duplex |
| Protocol | Plain HTTP | Plain HTTP | HTTP response with `text/event-stream` | HTTP Upgrade, then framed protocol |
| Latency to deliver an event | Up to the poll interval | ~1 RTT after the event | Immediate | Immediate |
| Server cost | Requests even when idle (mostly empty answers) | One held request per client + reconnect churn | One open connection per client | One open connection per client + per-connection state |
| Reconnect / resume | N/A | Client re-issues | Built in (`Last-Event-ID`, `retry`) | You build it (sequence numbers, resume tokens) |
| Proxies / CDNs | Trivial | Need long idle timeouts | Works through most HTTP infrastructure, multiplexes on HTTP/2 | Needs Upgrade support. Bypasses HTTP caching |
| Best for | Infrequent updates, simplicity | Legacy clients, low event rates | Feeds, notifications, LLM token streaming, dashboards | Chat, collaboration, games, anything bidirectional and chatty |

**WebTransport** is the newer option: multiple independent streams plus unreliable datagrams over HTTP/3,
without TCP head-of-line blocking. All major browsers have supported it
[since March 2026](https://web.dev/blog/baseline-digest-mar-2026), but older clients and UDP-blocking
networks still need a WebSocket fallback. Consider it for games and live media, not for chat.

The hard part of WebSockets is not the protocol but the **fleet**: millions of stateful
connections, deploys that disconnect everyone (drain slowly and spread reconnects with jitter), a
routing layer to find which gateway holds a user's socket, and backpressure for slow consumers.
The [chat system](../case-studies/chat-system.md) and
[notification system](../case-studies/notification-system.md) case studies work through this.

### gRPC over HTTP/2

gRPC uses HTTP/2 streams, Protocol Buffers and four call types (unary, server streaming, client
streaming, bidirectional). Architectural consequences:

- **Long-lived multiplexed connections defeat L4 load balancing.** An L4 balancer picks a backend
  per TCP connection. If each client holds one connection, all of that client's RPCs go to one server.
  Use an L7 proxy (Envoy) that balances per request, or client-side load balancing with a
  look-aside resolver.
- **Per-connection stream limits** (`MAX_CONCURRENT_STREAMS`, commonly 100) cap concurrency on one
  connection. High-throughput clients open several connections.
- **Deadlines propagate.** gRPC deadlines travel with the call, which is exactly what you want for
  [timeouts and retries](../patterns/resilience.md).
- **Browser support** needs gRPC-Web or a translating proxy.

### NAT and long-lived connections

Network address translation maps many private (IP, port) pairs onto few public ones and keeps state
for each flow. When a flow goes idle longer than the NAT's timeout, the mapping is silently deleted.
Neither endpoint is told, and the next packet is dropped or answered with a RST. Idle timeouts vary
widely: AWS documents a 350-second idle timeout for its NAT gateway, cloud L7 load balancers often
default to around 60 seconds, carrier-grade NATs on mobile networks can be shorter, and UDP mappings
are commonly as short as 30 seconds. Design rules:

- Send heartbeats more often than the **smallest** idle timeout on the path (25–30 s is a common
  safe value for WebSockets and QUIC).
- Treat reconnects as normal. Make them cheap (session resumption, resume tokens) and jittered.
- Remember that NAT gateways also have **port limits per destination**. AWS's supports
  [55,000 simultaneous connections](https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateway-basics.html)
  per IP address to each unique destination; add IP addresses or use private endpoints beyond that.
- On mobile, heartbeats cost battery. Push providers (APNs, FCM) exist partly so each app does not
  keep its own socket alive.

### Bandwidth-delay product

The bandwidth-delay product (BDP) is how many bytes must be "in flight" to fill a path:

$$
\text{BDP} = \text{bandwidth} \times \text{RTT}
$$

A 10 Gbps cross-continent link at 100 ms has a BDP of \( 10^{10} \times 0.1 = 10^9 \) bits ≈
**125 MB**. If the TCP window (bounded by socket buffers) is only 4 MB, maximum throughput is
\( 4\,\text{MB} / 0.1\,\text{s} = 40\,\text{MB/s} \approx 320\,\text{Mbps} \): 3% of the link. Without window scaling
(64 KB max window) you would get about 5 Mbps. This is why bulk inter-region replication uses tuned
buffers, many parallel streams, or BBR, and why "we have a 10G link" does not mean a single copy
runs at 10G.

### C10K to C10M

- **C10K** (Dan Kegel, 1999) asked how one server could handle 10,000 concurrent clients. The answer
  was to stop using a thread per connection and use readiness notification (`epoll`, `kqueue`) with
  event loops. See [Concurrency & Queueing Theory](concurrency-queueing.md).
- **Millions of connections per box** became routine for mostly idle connections (chat, push).
  WhatsApp publicly described running over 2 million TCP connections on a single server in 2012.
  The limits become memory per connection (kernel socket buffers plus your per-connection state;
  budget roughly 10–50 KB each) and file-descriptor limits, not CPU.
- **C10M** pushes further with *kernel bypass* (DPDK, XDP/eBPF), poll-mode drivers, and
  per-core sharding with no shared state. The kernel's per-packet overhead becomes the bottleneck at
  millions of packets per second. Google's Maglev and Facebook's Katran load balancers live here.

Rough memory check for 1M idle WebSockets: at 20 KB each that is 20 GB, which fits on a
64 GB box. At the default 8 MB thread stack per connection it would be 8 TB of virtual address space,
which is why thread-per-connection does not work here.

### Anycast and BGP basics

The internet is roughly 80,000 autonomous systems (ASes, [early 2027](https://bgp.potaroo.net/as6447/)) exchanging reachability over BGP. An AS
announces "I can reach 203.0.113.0/24". Neighbors pick among routes by policy (business
relationships first), then AS-path length and other tie-breakers. Latency is not part of the decision.

**Anycast** means announcing the same prefix from many PoPs. Benefits: users reach a nearby PoP
without DNS tricks, a PoP can be drained by withdrawing its announcement (failover in seconds to
minutes, as fast as BGP converges), and DDoS traffic is spread across every PoP instead of
concentrating on one. Costs: "nearest" by BGP is sometimes far by latency, route changes can move a
TCP flow mid-connection to a PoP that has no state for it (rare in practice, and mitigated with
consistent hashing and connection tracking), and debugging needs BGP visibility.

## How it works under the hood

**Inside the kernel for one HTTP request on Linux:** the NIC DMA-writes packets into a ring buffer
and raises an interrupt (or is polled under NAPI). The kernel runs IP and TCP processing, places
bytes into the socket's receive buffer, and wakes any process waiting in `epoll_wait`. The
application `read()`s (one copy from kernel to user space), parses HTTP, does its work, and
`write()`s into the send buffer. TCP segments the data, respecting cwnd and the receiver's window,
and the NIC transmits it, often with segmentation offload (TSO/GSO) so the kernel hands it 64 KB
chunks. At 10+ Gbps, every one of those steps is tuned: RSS spreads flows across cores, busy-polling
cuts wakeup latency, `sendfile`/zero-copy skips the user-space copy for static files.

**QUIC moves the transport into user space.** Encryption, loss recovery and congestion control run
in the application process over UDP sockets. That let Google and others iterate on transport
behavior at application release speed instead of kernel release speed. The cost is CPU: early QUIC
deployments used noticeably more CPU per byte than kernel TCP with offloads, which has since been
narrowed with UDP GSO/GRO and batching.

**Load balancers and the 4-tuple.** An L4 load balancer hashes the 5-tuple (protocol, source and
destination IP and port) to pick a backend, so all packets of a TCP flow land on the same server.
QUIC uses a **connection ID** in the packet header instead, so it can survive the client's IP
changing, but your L4 load balancer must route by connection ID (QUIC-aware LBs encode a server
identifier in it) or migrated connections land on the wrong host.

## Trade-offs

| Decision | Option A | Option B | Choose A when | Choose B when |
|---|---|---|---|---|
| Failover mechanism | DNS (weighted/health-checked records) | Anycast or a global load balancer | Coarse region steering, low budget, minutes of RTO acceptable | You need failover in seconds and can't trust client TTL behavior |
| Termination point | Origin terminates TLS | Edge terminates TLS, then a warm pool to origin | Single region, users nearby, strict end-to-end requirements | Global users. Every handshake saved is about 1 long RTT |
| Transport for internal RPC | HTTP/1.1 + JSON | HTTP/2 + gRPC | Polyglot, public, cache-friendly, easy debugging | High QPS, streaming, strict schemas, deadline propagation |
| Public web transport | HTTP/2 only | HTTP/2 + HTTP/3 | Mostly desktop/wired users, limited ops capacity for UDP | Mobile-heavy, high-loss or high-RTT users |
| Real-time push | SSE | WebSockets | Server → client only, want HTTP semantics and simple reconnect | Truly bidirectional, high-frequency client messages |
| Congestion control (servers you own) | CUBIC | BBR | Short flows inside a datacenter, conservative fairness | Long-haul, lossy or high-BDP paths, video and bulk transfer |

## Numbers to remember

| Quantity | Value |
|---|---|
| Same-datacenter RTT | ~0.5 ms |
| Same-region, cross-zone RTT | ~0.5–2 ms |
| US coast-to-coast RTT | ~60–80 ms |
| Cross-continent / transoceanic RTT | ~70–150 ms (200+ ms for, e.g., India ↔ US East) |
| Speed of light in fiber | ~200,000 km/s → ~1 ms RTT per 100 km of fiber path |
| Cold HTTPS (TCP + TLS 1.3) before first response byte | 3 RTTs; HTTP/3: 2 RTTs; HTTP/3 with 0-RTT resumption: 1 RTT |
| TLS 1.2 full handshake | 2 RTTs (vs 1 for TLS 1.3) |
| Linux TCP initial cwnd | 10 segments ≈ 14.6 KB |
| Linux TIME_WAIT | 60 s |
| Linux default ephemeral ports | 32768–60999 (~28K) → ~470 new conns/s to one destination |
| Linux default TCP keepalive | 2 hours before the first probe |
| Typical idle timeouts | Cloud L7 LB ~60 s, NAT gateways minutes, UDP NAT bindings ~30 s+ |
| HTTP/2 default concurrent streams | Commonly 100 per connection |
| Memory per idle connection | ~10–50 KB including app state → ~1M per 64 GB box |
| BDP at 10 Gbps × 100 ms | 125 MB in flight |

## Failure modes and gotchas

- **Stale DNS after failover.** Clients keep connecting to the dead region for the life of their
  connection pools or caches. Mitigation: connection max-lifetime, anycast or a global LB for fast moves.
- **Ephemeral port / NAT port exhaustion.** Intermittent connect failures under load, often only from
  one AZ (the one behind the busiest NAT). Mitigation: pooling, more NAT IPs, VPC endpoints for cloud APIs.
- **Idle-timeout mismatch.** The client reuses a connection the load balancer already closed → 502 or reset on
  the first request after idle. Mitigation: on every hop the caller must give up on an idle connection
  before the callee does, so client idle timeout < LB idle timeout < backend keep-alive timeout, plus
  retrying idempotent requests on connection-reset errors.
- **Retry storms through layers.** A client, a proxy and a service each retry 3× → 27× amplification
  at the bottom. Retry at one layer, with budgets. See [Resilience Patterns](../patterns/resilience.md).
- **MTU black holes.** A path with a smaller MTU drops large packets, and ICMP "fragmentation needed"
  messages are blocked by a firewall. Small requests work, large responses hang. Common with VPNs and
  tunnels (VXLAN, IPsec). Mitigation: MSS clamping, PLPMTUD.
- **Reconnect thundering herd.** A gateway deploy or network blip disconnects 2M WebSockets, and they all
  reconnect within a second, overloading auth and session stores. Mitigation: randomized backoff,
  server-advertised reconnect delays, slow connection draining during deploys.
- **gRPC imbalance.** New backends get no traffic because clients hold existing connections. Mitigation:
  `MAX_CONNECTION_AGE` on servers, L7 or client-side balancing.
- **0-RTT replay.** A non-idempotent request accepted as early data executes twice. Mitigation: allow only
  safe methods in early data. Require [idempotency keys](api-design.md) for writes regardless.

## In the real world

- **Google's QUIC** was developed and deployed at internet scale before IETF standardization. The
  SIGCOMM 2017 paper reports its design and the latency improvements for Search and YouTube:
  [The QUIC Transport Protocol](https://dl.acm.org/doi/10.1145/3098822.3098842).
- **BBR** was introduced in ACM Queue with results from Google's B4 WAN and YouTube:
  [BBR: Congestion-Based Congestion Control](https://queue.acm.org/detail.cfm?id=3022184).
- **Cloudflare** describes how HTTP/3 and QUIC evolved and the operational lessons of rolling them out on an
  anycast network: [HTTP/3: the past, the present, and the future](https://blog.cloudflare.com/http3-the-past-present-and-future/),
  and explains anycast as used across its network: [What is Anycast?](https://www.cloudflare.com/learning/cdn/glossary/anycast-network/).
- **WhatsApp** described serving more than 2 million concurrent TCP connections per server on FreeBSD
  and Erlang: [1 million is so 2011](https://blog.whatsapp.com/1-million-is-so-2011).
- **Dan Kegel's C10K page** is the historical document that shaped event-driven server design:
  [The C10K problem](http://www.kegel.com/c10k.html).

!!! tip "Principal's lens"
    - **Count round trips, not milliseconds of CPU.** On any user-facing design, draw the RTTs.
      Moving one handshake from a 150 ms path to a 10 ms path beats a quarter of profiling work.
    - **Protocol choices are hard to reverse.** Once you ship a mobile client that speaks
      WebSockets with a custom framing protocol, you support it for years, because old app
      versions never fully disappear. Choose protocols that can be versioned and negotiated.
    - **Long-lived connections turn networking into fleet management.** Deploys, autoscaling,
      load balancing and failover all behave differently when clients hold connections for hours.
      Budget for draining, rebalancing (max connection age) and reconnect storms on day one.
    - **Shared network components are hidden single points of failure.** A NAT gateway, an egress
      proxy, a DNS provider or a service-mesh control plane can take down many services at once,
      without any of them being "down". Map them and give them their own SLOs.
    - **Egress costs money.** Cross-zone and cross-region bytes are billed in most clouds. Chatty
      cross-AZ RPC can be a top-5 line item. Topology-aware routing is a cost tool as much as a
      latency tool. See [Capacity, Performance & Cost](../operations/capacity-cost.md).

## Interview angle

Networking shows up indirectly: "why is the app slow for users in Asia?", "how do you push messages
to a million connected clients?", "how does failover work?". Strong answers count round trips,
place termination near users, name the transport they would use and why, and spot connection-level
traps (stickiness, timeouts, stale DNS) without being prompted.

Sample questions:

1. Walk me through everything that happens when a user types a URL and presses Enter. Where would you cut latency?
2. Your API is fast in-region but slow for Australian users. What do you change, in order?
3. Polling, SSE or WebSockets for a live sports score app with 5M concurrent viewers? Defend the choice.
4. After a regional failover via DNS, 15% of traffic still goes to the dead region an hour later. Why?
5. A service intermittently fails to connect to its database at high load, from only some hosts. What do you suspect?

## Check yourself

??? question "Why does HTTP/2 sometimes perform worse than HTTP/1.1 on lossy mobile networks?"
    HTTP/2 multiplexes all streams over a single TCP connection. TCP delivers bytes in order, so one
    lost segment stalls every stream until it is retransmitted (TCP-level head-of-line blocking),
    and the single connection's congestion window is cut. HTTP/1.1 browsers use ~6 connections, so a
    loss stalls only one of them and the aggregate window is larger. HTTP/3 over QUIC fixes this by
    recovering loss per stream.

??? question "A cold request from Sydney to a us-east origin takes ~700 ms before the first byte. Explain the number and fix it."
    Sydney ↔ us-east RTT is roughly 200 ms. TCP (1 RTT) + TLS 1.3 (1 RTT) + the request itself
    (1 RTT) is about 600 ms, plus DNS and server time. Fixes: terminate TCP and TLS at an edge PoP in
    Sydney (handshakes now cost ~10 ms each) and forward on a warm pooled connection to the origin
    (one long RTT left), cache what you can at the edge, enable HTTP/3 and session resumption, and
    eventually serve from a closer region if the data model allows.

??? question "Your service makes 2,000 outbound HTTPS calls/s to one partner API without connection reuse. What breaks first?"
    Ephemeral ports to that single destination IP:port. Each closed connection sits in TIME_WAIT for
    60 s, and ~28K ports / 60 s ≈ 470 new connections/s. At 2,000/s you exhaust ports within
    seconds and see `EADDRNOTAVAIL`. Behind a NAT gateway the shared NAT port pool fails even
    sooner. You also pay a TCP + TLS handshake per call. Fix: a keep-alive connection pool (and
    HTTP/2 if the partner supports it).

??? question "Why is TLS 1.3 0-RTT unsafe for a 'place order' request?"
    Early data is sent before the handshake completes and is encrypted with a resumption key, so a
    network attacker can capture and replay it. The server cannot reliably detect the copy across
    its fleet. A replayed "place order" could create a duplicate order. Allow 0-RTT only for safe,
    idempotent requests, and protect writes with idempotency keys anyway.

??? question "How many bytes must be in flight to saturate a 1 Gbps path with 80 ms RTT, and why does it matter?"
    BDP = 10⁹ bits/s × 0.08 s = 8 × 10⁷ bits = 10 MB. If socket buffers cap the window at, say,
    2 MB, one flow reaches at most 2 MB / 0.08 s = 25 MB/s = 200 Mbps. Bulk transfers across regions
    need larger buffers, parallel streams or BBR to use the link.

??? question "Why does a gRPC service behind an L4 load balancer end up with one hot backend after scaling out?"
    The L4 LB balances per TCP connection, and gRPC clients keep a long-lived HTTP/2 connection
    multiplexing all RPCs. Existing clients stay pinned to the backends they connected to first,
    and new backends get only new clients. Fix with an L7 proxy that balances per request,
    client-side load balancing across resolved endpoints, and a server-side max connection age so
    clients periodically reconnect and redistribute.

## Further reading

- [High Performance Browser Networking](https://hpbn.co/) by Ilya Grigorik: TCP, TLS, HTTP/2, WebSockets and mobile networks from a latency perspective. Free online.
- [RFC 9000: QUIC](https://www.rfc-editor.org/rfc/rfc9000) and [RFC 9114: HTTP/3](https://www.rfc-editor.org/rfc/rfc9114)
- [RFC 9846: TLS 1.3](https://www.rfc-editor.org/rfc/rfc9846) (obsoletes RFC 8446): section 8 covers 0-RTT replay.
- [RFC 9113: HTTP/2](https://www.rfc-editor.org/rfc/rfc9113)
- [BBR: Congestion-Based Congestion Control](https://queue.acm.org/detail.cfm?id=3022184) (ACM Queue)
- [The C10K problem](http://www.kegel.com/c10k.html), Dan Kegel
- [Google SRE book: Load Balancing at the Frontend](https://sre.google/sre-book/load-balancing-frontend/): DNS and anycast at Google scale.
- [gRPC Load Balancing](https://grpc.io/blog/grpc-load-balancing/), official gRPC blog
