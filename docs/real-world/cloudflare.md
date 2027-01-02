# Cloudflare

!!! abstract "Why read this"
    Cloudflare runs one of the largest anycast networks on the Internet, and its blog is unusually open about
    both its architecture and its failures. The architecture is a study in **uniformity**: every server in
    every edge data center runs every service, including the load balancer and the DDoS filter, and customer
    code runs in V8 isolates rather than containers. The failures are a study in **blast radius**: in July
    2019 a single regular expression, and in November and December 2025 a generated feature file and a
    configuration flag, reached every server in seconds through the same fast configuration system that makes
    the product good. Read this page for anycast and L4 load balancing, global configuration distribution, and
    the most important operational lesson of the decade: configuration is code and needs the same staged
    rollout.

## Context: the problem they faced

Cloudflare sits in front of customer websites as a reverse proxy, CDN, DNS provider, firewall and serverless
platform. In March 2020 it reported more than 14 million HTTP requests per second at peak, more than 26
million Internet properties depending on its configuration system, and hardware in 200 cities in 90 countries
([Plouviez, 2020](https://blog.cloudflare.com/introducing-quicksilver-configuration-distribution-at-internet-scale/)).
Three constraints shape everything:

- **Each data center must work alone.** The edge is designed so a data center keeps serving even if cut off
  from central control, so configuration has to live locally on every machine
  ([Plouviez, 2020](https://blog.cloudflare.com/introducing-quicksilver-configuration-distribution-at-internet-scale/)).
- **The network is under constant attack.** Volumetric floods must be dropped as early and cheaply as
  possible, before they consume resources meant for legitimate traffic
  ([Wragg, 2020](https://blog.cloudflare.com/unimog-cloudflares-edge-load-balancer/)).
- **Customers expect changes to apply globally in seconds**, whether a DNS record, a WAF rule, or a new
  Worker ([Graham-Cumming, 2019](https://blog.cloudflare.com/details-of-the-cloudflare-outage-on-july-2-2019/)).

## Key ideas and architecture

### Anycast and the life of a packet

Cloudflare's data centers all announce the same IP addresses (anycast), so Internet routing (BGP) usually
delivers a client to the nearest data center. Inside a data center, any server can handle any connection for
any service; the biggest sites have about a hundred times more servers than the smallest
([Wragg, 2020](https://blog.cloudflare.com/unimog-cloudflares-edge-load-balancer/)). A 2021 post describes the
path of a packet ([Yoachimik, 2021](https://blog.cloudflare.com/deep-dive-cloudflare-autonomous-edge-ddos-protection/)):

```mermaid
flowchart LR
    CLI["Client"] -->|"BGP anycast"| RTR["Edge router"]
    RTR -->|"ECMP"| SRV["Any server"]
    subgraph KERN["Linux kernel on every server"]
        L4D["L4Drop<br/>XDP, drops attack packets"] --> UNI["Unimog<br/>XDP, picks target server"]
        UNI --> IPT["iptables"]
    end
    SRV --> L4D
    IPT --> PRX["HTTP reverse proxy<br/>WAF, rules, cache"]
    L4D -.->|"samples"| DOSD["dosd<br/>local attack detection"]
    PRX -.->|"request samples"| DOSD
    DOSD -.->|"new mitigation rules"| L4D
```

*Simplified, based on public posts ("A deep-dive into Cloudflare's autonomous edge DDoS protection", 2021;
"Unimog", 2020). Unimog may forward the packet to another server before iptables and the proxy run.*

### DDoS mitigation: detect locally, drop early

The 2021 post describes **dosd**, a denial-of-service daemon running on every edge server. It samples packets
from L4Drop and request metadata from the HTTP proxy, detects attacks locally without waiting for central
consensus, and pushes a mitigation rule with a generated signature to the cheapest effective layer: the
proxy (block, rate limit or challenge), iptables, or eBPF programs in XDP. **Gatebot**, in the network core,
still handles large distributed attacks that need a global view. Edge sampling of HTTP requests is 10 times
more frequent than core sampling. The post reports that dosd detected 98.6% of L3/4 DDoS attacks over the
preceding months and, after its expansion, mitigated 81% of L7 attacks
([Yoachimik, 2021](https://blog.cloudflare.com/deep-dive-cloudflare-autonomous-edge-ddos-protection/)).

The design principle is to **push the drop decision as low in the stack as possible**: a packet dropped in
XDP costs a fraction of one that reaches a userspace proxy. See [Rate Limiting](../building-blocks/rate-limiting.md)
and [Security Architecture](../operations/security.md).

### Unimog: every server is a load balancer

Before Unimog, Cloudflare spread traffic across servers with router **ECMP** alone. That had three problems:
changes to the set of servers rehash and break connections across the group, routers limit ECMP group size,
and ECMP cannot shift load dynamically ([Wragg, 2020](https://blog.cloudflare.com/unimog-cloudflares-edge-load-balancer/)).

Unimog is a Layer 4 load balancer, but unlike most it has **no dedicated tier**. It runs as an XDP program on
every server: the router may send a packet to any server, and that server forwards it, encapsulated with GUE,
to the server that owns the connection. Key mechanics:

- **A forwarding table of buckets.** The connection's 4-tuple is hashed, and the low bits index a table with
  more than 100 times as many buckets as servers (tens of thousands of buckets). Every server holds the same
  table, so every server makes the same decision without coordination. Changing how many buckets point to a
  server changes its share of new connections.
- **Two slots per bucket to keep connections alive.** Following the "daisy chaining" idea from the Beamer
  paper, each bucket holds the current server and the previous one. On the first-hop server, a redirector
  keeps SYNs and packets for known sockets locally and forwards anything else to the second-hop server,
  where the existing connection lives. Under 1% of forwarded packets take the second hop. Swapping the two
  slots changes where *new* connections go without touching established ones, which is how Unimog does most
  of its balancing and how long-lived connections survive for days.
- **Dynamic load balancing.** A per-data-center **conductor** (one active, standbys elected via Consul locks)
  reads CPU utilization from Prometheus and runs a control loop that moves buckets from servers above the
  average to servers below it. Consul distributes the tables and provides health checks.
- **Cost.** Unimog uses less than 1% of processor time compared with no load balancing. The core XDP code is
  about 1,000 lines of C.

The post also describes a feedback-loop failure: in an overloaded data center, Unimog removed degraded
servers, which overloaded the rest, which then degraded while the first group recovered, so the data center
could oscillate even after demand fell. The conductor now distinguishes isolated bad servers from a data
center-wide problem ([Wragg, 2020](https://blog.cloudflare.com/unimog-cloudflares-edge-load-balancer/)). Health
checks that remove capacity under overload can make overload worse; see
[Load Balancing](../building-blocks/load-balancing.md) and [Resilience Patterns](../patterns/resilience.md).

### Quicksilver: configuration on every machine

Every request needs configuration (where to route `example.com`, which pages to cache, which rules apply),
and it must be read locally. Cloudflare first distributed it with **Kyoto Tycoon (KT)**: central services
wrote to root nodes, which replicated to a management node in each data center, which replicated to each
server ([Plouviez, 2020](https://blog.cloudflare.com/introducing-quicksilver-configuration-distribution-at-internet-scale/)).
KT worked for the first 25 cities and broke down past 100:

- **Writes hurt reads.** A lock taken while flushing to disk blocked readers. In Cloudflare's test, read p99
  rose from 9 ms with no writer to 154 ms with one writer and 701 ms with two.
- **Turning off fsync caused corruption**, and repair on large databases often never finished, so SREs
  copied databases by hand. At one point KT consumed 48 hours of SRE time per week.
- **Replication by timestamp** could silently skip garbage-collected log entries, or replay days of old
  entries after a crash.
- **No zero-downtime upgrades and no automatic failover** of the root node.

**Quicksilver** replaced it, starting in 2015. Its design choices are a compact lesson in replicated storage
([Plouviez, 2020](https://blog.cloudflare.com/introducing-quicksilver-configuration-distribution-at-internet-scale/)):

- **LMDB as the storage engine**: optimized for reads, allows consistent snapshots while running (so new
  machines bootstrap from a snapshot), lets several processes share one database (so a new version can start
  beside the old), and never writes a corrupt state to disk, so it needs no crash recovery.
- **A replication log with monotonically increasing sequence numbers.** A gap is detected immediately. Writes
  are aggregated in one data center, so a single counter is enough: the system replicates reads globally but
  does not accept writes globally.
- **Fan-out replication**: servers pull from nearby nodes, which pull from main nodes. Secondary mains keep
  longer history so a machine offline for a week can still catch up.
- **Batching**: updates within a 500 ms window are committed together, cutting disk writes.
- **Defensive checks**: database IDs in the handshake (so the DNS database cannot be fed Page Rules
  changes), a process ID to stop a node replicating from itself, per-entry CRCs and an incremental hash in
  the log.
- **Lag monitoring with heartbeats** written at the top of the tree, because a replication stall looks
  healthy until someone notices their change did not apply.

The 2020 post reports 2.5 trillion reads and 30 million writes a day across more than 90,000 database
instances, and a p99 read improvement of two orders of magnitude for DNS after moving off KT. The 2019
outage post adds that Quicksilver distributed about 350 changes per second with a p99 of 2.29 s to reach
every machine worldwide ([Graham-Cumming, 2019](https://blog.cloudflare.com/details-of-the-cloudflare-outage-on-july-2-2019/)).
That speed is a product feature, and, as the next sections show, also the outage mechanism. See
[Feature Flags & Config Service](../case-studies/feature-flags.md) and [Replication](../building-blocks/replication.md).

### Workers: isolates instead of containers

Cloudflare wanted customers to run their own code on every edge server, securely, with low overhead, in what
was then 155 data centers. Containers or VMs per customer per location were too expensive. Its 2018 post
explains the choice of **V8 isolates**, the sandboxing mechanism Chrome uses for browser tabs
([Bloom, 2018](https://blog.cloudflare.com/cloud-computing-without-containers/)):

- One process hosts thousands of isolates, each unable to read another's memory, so the runtime cost is paid
  once.
- The post reports an isolate starting in about 5 ms, against 500 ms to 10 s for a container cold start, and
  about 3 MB of memory for a basic isolate against 35 MB for a basic Node.js Lambda.
- No per-tenant process means no operating system context switch between customers.

The post names the costs: you cannot run arbitrary binaries, only JavaScript or languages compiled to
WebAssembly, and the security of the model rests on V8 plus Cloudflare's own mitigations, such as protections
against timing attacks. Quicksilver distributes Workers code to the edge. See
[Serverless & Edge Computing](../patterns/serverless-edge.md).

## What was clever

- **No special servers.** Load balancing and DDoS filtering run on the same machines as the application, so
  capacity planning is one number and there is no load balancer tier to scale or lose.
- **Coordination-free consistency.** Every server computes the same forwarding decision from the same table;
  no per-connection state is shared.
- **Read-optimized, crash-proof local storage** for configuration, with a log that detects gaps by sequence
  number.
- **Multi-tenancy at the language-runtime level**, which made per-request edge compute economically possible.
- **Publishing detailed postmortems**, including the code, the timeline and the list of everything that
  failed.

## What they got wrong or what changed later

### July 2, 2019: one regular expression, every CPU

A new WAF rule for cross-site scripting contained a regular expression whose pattern `.*(?:.*=.*)` causes
heavy backtracking. It was deployed in "simulate" mode, but simulated rules still execute. Within minutes,
CPU on every core serving HTTP and HTTPS worldwide approached 100%, and visitors to Cloudflare sites got 502
errors for 27 minutes ([Graham-Cumming, 2019](https://blog.cloudflare.com/details-of-the-cloudflare-outage-on-july-2-2019/)).
The post refuses a single root cause and lists contributing factors, including:

- A CPU-limit protection for regular expressions had been removed by mistake weeks earlier, during a
  refactor meant to reduce CPU use.
- The regex engine (PCRE in the Lua WAF) had no complexity guarantee, and the test suite did not measure CPU.
- The SOP allowed WAF rules to go global at once, unlike software, which goes through an employee-only data
  center (DOG), then non-paying traffic (PIG), then canary data centers.
- Engineers could not reach internal tools because Cloudflare Access was down, the bypass was rarely used,
  and some credentials had expired. Customers could not reach the dashboard or API, which also run through
  the edge.

The fixes: restore the CPU protection, review all 3,868 WAF rules, profile rule performance in tests, move to
a regex engine with linear-time guarantees (re2 or Rust's regex crate), stage rule rollouts like software
while keeping an emergency global path, and add a way to take the dashboard and API off the edge.

### November 18, 2025: a feature file twice the expected size

Starting at about 11:20 UTC, Cloudflare's core proxy returned 5xx errors for most traffic. A permissions change
on a ClickHouse cluster made a metadata query, which did not filter by database name, return duplicate
columns. The Bot Management **feature file** generated from it every five minutes doubled in size and was
propagated to every machine. The proxy preallocates memory for at most 200 features (about 60 were in use),
so the oversized file triggered an unhandled error, a Rust `unwrap()` on an `Err`, and the proxy failed. Because
the cluster was updated gradually, each five-minute run produced a good or bad file, so the network recovered
and failed repeatedly, and the team at first suspected a DDoS attack (the externally hosted status page
happened to go down at the same time). Core traffic was mostly restored by 14:30 and everything by 17:06. The
post calls it Cloudflare's worst outage since 2019 ([Prince, 2025](https://blog.cloudflare.com/18-november-2025-outage/)).

### December 5, 2025: a killswitch on an untested path

About 28% of HTTP traffic failed for about 25 minutes. While raising the request body buffer from 128 KB to
1 MB to protect customers from a React Server Components vulnerability (CVE-2025-55182), the team used the
global configuration system, which does not roll out gradually, to switch off an internal WAF testing tool.
Applying a killswitch to a rule with the `execute` action had never been done before, and it hit a years-old
nil-reference bug in the Lua rules module of the older FL1 proxy. The Rust replacement, FL2, did not have the
bug ([Knecht, 2025a](https://blog.cloudflare.com/5-december-2025-outage/)).

### Code Orange: Fail Small

In December 2025 Cloudflare named the common pattern: in both incidents, a configuration change reached
hundreds of cities in seconds, while software binaries already went through **health-mediated deployment**
with automatic rollback. The plan was to give configuration the same controlled rollout, define failure
behavior at every interface (a bad config file should fall back to validated defaults, not crash the
proxy), and remove circular dependencies from break-glass access
([Knecht, 2025b](https://blog.cloudflare.com/fail-small-resilience-plan/)). In May 2026 Cloudflare reported the
work complete: a new system, **Snapstone**, packages configuration units for progressive, health-monitored
rollout; services use the last known good configuration ("fail stale") and otherwise fail open or closed by
explicit choice; the Workers runtime is split into independent segments deployed free customers first; and
backup authorization paths exist for 18 key services, exercised in a drill with more than 200 engineers
([Hartman, 2026](https://blog.cloudflare.com/code-orange-fail-small-complete/)).

```mermaid
flowchart TB
    subgraph SW["Software release path, already staged in 2019"]
        S1["Employee-only data center"] --> S2["Free-tier traffic"] --> S3["Canary data centers"] --> S4["Global"]
    end
    subgraph CFG["Configuration path"]
        C0["Config change"] -->|"before Code Orange"| C1["Quicksilver<br/>every server in seconds"]
        C0 -->|"after Code Orange"| C2["Snapstone package"]
        C2 --> C3["Progressive rollout<br/>health checks, auto rollback"]
        C3 --> C4["Global"]
    end
```

*Simplified, based on public posts (2019 outage post; "Code Orange: Fail Small", 2025 and 2026).*

### February 20, 2026: a clean-up job that deleted live routes

The safety program caused an outage of its own. To replace a manual process, a new scheduled task looked for
customer IP prefixes waiting to be deleted. It called an internal API with the `pending_delete` parameter
present but empty, and the server read that as "return all prefixes". The task then began deleting them.
About 1,100 prefixes, a quarter of those customers bring to Cloudflare (BYOIP), were withdrawn from BGP, and
full recovery took just over six hours because some prefixes had also lost their service configuration
([Cloudflare, 2026](https://blog.cloudflare.com/cloudflare-outage-february-20-2026/)). The fixes are general
rules for destructive automation: validate parameters strictly instead of guessing, keep the **desired**
state customers edit separate from the **operational** state pushed to the network and roll the second out
with health checks, and add a circuit breaker that stops when deletions are unusually fast or broad.

## Lessons you can reuse

1. **Treat configuration and data files as code.** Anything that changes runtime behavior (rules, feature
   files, flags) needs staged rollout, health checks and automatic rollback; keep a separate, audited
   emergency path for real attacks.
2. **Validate internally generated input as if it were user input.** Size limits, schema checks and a
   fallback to the last known good version belong at every config consumer.
3. **Decide fail-open or fail-closed per component, in advance.** A crash is the worst of both. For a bot
   score, passing traffic unscored is better than dropping it.
4. **Use algorithms with bounded cost on untrusted input.** Linear-time regex engines, CPU budgets per rule,
   and tests that measure resource use, not just correctness.
5. **Keep break-glass access independent of the system it repairs.** Drill it, because the rarely used path
   is the one that fails.
6. **Make every node able to make the same decision from shared, versioned data.** Unimog's identical
   forwarding tables avoid per-connection coordination.
7. **Change routing for new connections without moving existing ones.** Two-slot buckets let you rebalance
   and drain without resets.
8. **Watch feedback loops in your control plane.** Removing unhealthy capacity during overload can cascade;
   distinguish one bad node from a site-wide problem.
9. **For replicated read-mostly config, use a single-writer log with sequence numbers.** Gaps become
   detectable, and lag can be monitored with heartbeats.
10. **Drop bad traffic as early as possible.** Each layer a malicious packet climbs costs more to process.

## Where it shows up in interviews

- **"Design a CDN" or "how does anycast work?"**: BGP anycast to the nearest site, L4 balancing inside the
  site, and why connection affinity matters. See [CDN & Edge](../building-blocks/cdn.md).
- **"Design a load balancer"**: consistent forwarding decisions without shared state, connection draining,
  dynamic weights from load metrics. See [Load Balancing](../building-blocks/load-balancing.md).
- **"Design a feature flag or config service"**: push vs pull, local caching, versioning, staged rollout and
  kill switches. Cloudflare's outages are the strongest available argument for staged config. See
  [Feature Flags & Config Service](../case-studies/feature-flags.md).
- **"Design a serverless platform"**: isolates vs containers vs microVMs, cold starts, density and the
  security trade-off. See [Serverless & Edge Computing](../patterns/serverless-edge.md).
- **Blast radius and deployment questions**: canaries, cells and progressive delivery. See
  [Deployment & Release Engineering](../operations/deployment.md).

## Check yourself

??? question "The 2019 rule was deployed in simulate mode. Why did it still take down the network?"
    Simulate mode only changes the action (log instead of block); the rule still runs against every request,
    so its regular expression still executed. Combined with a backtracking engine, a missing CPU limit and a
    global rollout, every HTTP-serving core was saturated.

??? question "How does Unimog keep a long-lived TCP connection alive when its bucket is reassigned to a new server?"
    Each bucket stores the new server in the first slot and the previous one in the second. The packet goes
    to the first-hop server; its redirector handles SYNs and packets for sockets it owns, and forwards
    everything else to the second-hop server, where the established connection lives. So new connections go
    to the new server while old ones finish on the old one.

??? question "Why does Quicksilver use a single write location and sequence numbers instead of multi-leader replication?"
    Configuration writes are rare relative to reads, and they come from Cloudflare's API. Aggregating writes
    in one place gives one monotonic counter, so any replica can detect a missing entry by checking that each
    entry is exactly one higher than the last. Multi-leader would add conflict resolution with no benefit for
    this workload.

??? question "In the November 2025 outage, why did the network alternate between working and failing?"
    The feature file was regenerated every five minutes by a query on a ClickHouse cluster whose permission
    change was rolling out gradually. Runs on updated nodes produced the oversized file; runs on old nodes
    produced a good one. Each new file reached every server quickly, so the whole network flipped until all
    nodes were updated and every file was bad.

??? question "What are the main costs of running tenants in V8 isolates instead of containers?"
    Only JavaScript or WebAssembly code can run, not arbitrary binaries, and all tenants share one process, so
    isolation depends on the V8 sandbox and extra defenses such as timing-attack mitigations. In return you
    get millisecond start times, far lower memory per tenant and no per-tenant process switching.

## Sources

- Bloom (2018). [Cloud Computing without Containers](https://blog.cloudflare.com/cloud-computing-without-containers/).
- Graham-Cumming (2019). [Details of the Cloudflare outage on July 2, 2019](https://blog.cloudflare.com/details-of-the-cloudflare-outage-on-july-2-2019/).
- Plouviez (2020). [Introducing Quicksilver: Configuration Distribution at Internet Scale](https://blog.cloudflare.com/introducing-quicksilver-configuration-distribution-at-internet-scale/).
- Wragg (2020). [Unimog - Cloudflare's edge load balancer](https://blog.cloudflare.com/unimog-cloudflares-edge-load-balancer/).
- Yoachimik (2021). [A deep-dive into Cloudflare's autonomous edge DDoS protection](https://blog.cloudflare.com/deep-dive-cloudflare-autonomous-edge-ddos-protection/).
- Prince (2025). [Cloudflare outage on November 18, 2025](https://blog.cloudflare.com/18-november-2025-outage/).
- Knecht (2025a). [Cloudflare outage on December 5, 2025](https://blog.cloudflare.com/5-december-2025-outage/).
- Knecht (2025b). [Code Orange: Fail Small — our resilience plan following recent incidents](https://blog.cloudflare.com/fail-small-resilience-plan/).
- Hartman (2026). [Code Orange: Fail Small is complete. The result is a stronger Cloudflare network](https://blog.cloudflare.com/code-orange-fail-small-complete/).
- Cloudflare (2026). [Cloudflare outage on February 20, 2026](https://blog.cloudflare.com/cloudflare-outage-february-20-2026/).
