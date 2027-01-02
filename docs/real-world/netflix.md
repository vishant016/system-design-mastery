# Netflix

!!! abstract "Why read this"
    Netflix is the reference case for running a large consumer service on a public cloud, and for treating
    failure as a normal input rather than an exception. In seven years it moved from its own data centers
    to AWS, replaced a monolith with hundreds of microservices, and built the tools that made that safe:
    a programmable edge gateway (Zuul), latency and fault isolation libraries (Hystrix, later adaptive
    concurrency limits), a region-replicated cache (EVCache) and the practice of chaos engineering
    (Chaos Monkey, Chaos Kong, ChAP). Video bytes, though, never come from the cloud: they come from
    Netflix's own CDN, Open Connect, placed inside ISP networks. Read this page for the split between a
    cloud **control plane** and a purpose-built **data plane**, and for how a company turns "everything
    fails" into an engineering discipline.

## Context: the problem they faced

**The trigger was an outage, not cost.** In August 2008 a major database corruption left Netflix unable
to ship DVDs for three days. The lesson Netflix drew was that vertically scaled, single points of failure
in its own data centers were the wrong foundation, and it chose AWS for horizontal scale and breadth of
services ([Izrailevsky, Vlaovic and Meshenberg, 2016](https://about.netflix.com/en/news/completing-the-netflix-cloud-migration)).

**The migration took about seven years.** Netflix finished it in early January 2016, when it shut down the
last data center pieces used by streaming. Over those years it had eight times as many streaming members
as in 2008, and overall viewing grew by roughly three orders of magnitude. Netflix stated that cost was
not the main reason for the move; elasticity, global reach and availability were
([same source](https://about.netflix.com/en/news/completing-the-netflix-cloud-migration)).

**The move was a rewrite, not a lift-and-shift.** Netflix rebuilt the monolith as hundreds of
microservices, denormalized its data model onto NoSQL stores, and shifted from centrally coordinated
releases to independent teams deploying continuously. Its stated internal availability goal at the time
was 99.99% ([Meshenberg, Gopalani and Kosewski, 2013](https://netflixtechblog.com/active-active-for-multi-regional-resiliency-c47719f6685b)).

Three constraints shape everything below:

- **Scale and change rate together.** Netflix's own framing is that failure rate is a function of both
  scale and velocity of change. At high scale and high velocity, "things will break all the time"
  ([Meshenberg et al., 2013](https://netflixtechblog.com/active-active-for-multi-regional-resiliency-c47719f6685b)).
- **Two very different workloads.** Browsing, sign-in, recommendations and playback authorization are
  request/response traffic that fits a cloud. Video delivery is enormous, predictable bulk bandwidth
  that does not.
- **Culture.** Netflix's "freedom and responsibility" culture means a central team cannot force every
  service owner to code a certain way. Tooling has to create alignment instead
  ([Hochstein and Rosenthal, 2016](https://netflixtechblog.com/netflix-chaos-monkey-upgraded-1d679429be5d)).

## Key ideas and architecture

The diagram below shows the shape of the system that the public posts describe. It is a composite: not
every box existed at the same time.

```mermaid
flowchart LR
    Dev["Devices and browsers"]
    subgraph AWSR["AWS region (one of several, active-active)"]
        Zuul["Zuul edge gateway<br/>routing, auth, shedding"]
        API["API / aggregation layer"]
        MS["Mid-tier microservices<br/>(hundreds, stateless)"]
        EVC["EVCache<br/>memcached + sidecar"]
        CAS["Cassandra<br/>multi-region replication"]
        KS["Keystone pipeline<br/>Kafka + Flink"]
        OCCP["Open Connect control plane<br/>steering + fill"]
    end
    OCA["Open Connect Appliances<br/>in ISPs and IXPs"]
    Dev -->|"API calls"| Zuul
    Zuul --> API
    API --> MS
    MS --> EVC
    MS --> CAS
    MS -->|"events"| KS
    MS -->|"playback start"| OCCP
    OCCP -->|"OCA URLs"| Dev
    OCA -->|"health, routes, files"| OCCP
    Dev -->|"video bytes over HTTP"| OCA
```

*Simplified, based on public posts by Netflix (2011–2020).*

### The edge: Zuul

Every request from a device into Netflix's cloud passes through **Zuul**, Netflix's gateway. Zuul does
routing, authentication, request decoration, logging, DDoS protection and the ability to send traffic to
another AWS region when one is in trouble
([Netflix, 2016](https://netflixtechblog.com/zuul-2-the-netflix-journey-to-asynchronous-non-blocking-systems-45947377fb5c)).
Its logic lives in **filters**: inbound filters run before proxying (auth, routing), endpoint filters
either answer directly or proxy to an "origin", and outbound filters run on the response (compression,
metrics, headers). Because behavior is just a set of filters, the same core can be deployed for different
jobs. Netflix later used a stripped-down Zuul for internal traffic too
([Netflix, 2018](https://netflixtechblog.com/open-sourcing-zuul-2-82ea476cb2b3)).

**Zuul 1 → Zuul 2 is the most honest async-versus-threads write-up you will find.** Zuul 1 ran on the
Servlet model, one thread per connection. When backends slowed or devices retried, threads piled up and
nodes could enter a "death spiral", which Netflix contained with throttling and Hystrix. Zuul 2 moved to
Netty with an event loop per core, which makes a connection cost about a file descriptor instead of a
thread. The results, as published in 2016:

| Zuul cluster | Work per request | Effect of async Zuul 2 |
|---|---|---|
| In front of the API (decrypts, compresses, computes metrics) | CPU-heavy | No measurable efficiency gain; both degrade at about the same throughput per node |
| In front of logging (large requests, small unencrypted responses) | Light | About 25% more throughput with about 25% less CPU |
| All clusters | — | Large gain in **connection scaling**, enabling persistent connections and push to devices |

The cost was real: callback-driven code is harder to debug, and much of Netflix's library ecosystem
assumed blocking I/O and thread-local context, all of which had to be found and refactored
([Netflix, 2016](https://netflixtechblog.com/zuul-2-the-netflix-journey-to-asynchronous-non-blocking-systems-45947377fb5c)).
By 2018 the Cloud Gateway team ran more than 80 Zuul 2 clusters in front of about 100 backend clusters,
at more than 1 million requests per second, and open-sourced features such as adaptive retries and
per-origin concurrency protection ([Netflix, 2018](https://netflixtechblog.com/open-sourcing-zuul-2-82ea476cb2b3)).

### Resilience: Hystrix, then adaptive limits

With hundreds of services, any request depends on many others, and one slow dependency can tie up every
caller's threads. **Hystrix**, which grew out of the Netflix API team's resilience work from 2011,
wrapped each dependency call with isolation (a dedicated thread pool or semaphore per dependency, a form of
bulkhead), timeouts, circuit breakers and fallbacks. By late 2012 Netflix ran tens of billions of
thread-isolated and hundreds of billions of semaphore-isolated calls through it per day
([Christensen, 2012](https://netflixtechblog.com/introducing-hystrix-for-resilience-engineering-13531c1ab362)).
See [Resilience Patterns](../patterns/resilience.md) for the mechanics.

**Hystrix is now in maintenance mode.** Netflix's README states it is no longer in active development,
that 1.5.18 is the final release, and that Netflix's focus moved to "more adaptive implementations" that
react to real-time performance; for new projects it points to resilience4j
([Netflix Hystrix README](https://github.com/Netflix/Hystrix)).

The adaptive successor is **concurrency limits** (2018). Static limits, measured by load testing, go stale
as soon as autoscaling, partial outages or a new deploy change latency. Netflix borrowed from TCP
congestion control: track the minimum latency seen (no queueing) against current sampled latency, and
treat their ratio as a gradient. When latency rises, a queue is forming, so shrink the allowed in-flight
request count; when it is flat, probe upward. The result is a limit that is discovered continuously with
no central coordination ([Landau, Thurston and Bozarth, 2018](https://netflixtechblog.com/performance-under-load-3e6fa9a60581)).
This is [Little's law](../foundations/concurrency-queueing.md) applied as a control loop.

### Multi-region active-active

In 2013 Netflix went active-active across two US regions. The requirements were blunt: services must be
stateless; every resource must be accessed in-region; no cross-region calls on the user's call path; all
replication asynchronous in the data tier. Users were geo-DNS routed to the nearest region (roughly
50/50), with tooling to override DNS and move everyone to one region during an outage. Zuul gained the
ability to detect "mis-routed" requests so a device session did not span regions
([Meshenberg et al., 2013](https://netflixtechblog.com/active-active-for-multi-regional-resiliency-c47719f6685b)).

The data tier was **Cassandra**, whose multi-datacenter asynchronous replication made this possible.
Before trusting it, the team wrote 1 million records in one region and read them from the other 500 ms
later, under production-level load; all reads succeeded. For caches, rather than build multi-leader
memcached replication, they added remote invalidation to the EVCache client: a write in one region sent
an invalidation message (via SQS) to the other region
([same source](https://netflixtechblog.com/active-active-for-multi-regional-resiliency-c47719f6685b)).
For the general pattern, see [Multi-Region & Cell-Based Architecture](../patterns/multi-region-cells.md).

### EVCache: a cache that is allowed to be wrong

**EVCache** (Ephemeral Volatile Cache) is memcached plus a Java sidecar, with a client library that
shards keys across nodes using Ketama consistent hashing. A cache "app" is replicated as one copy per
availability zone: reads go to the local zone, writes go to all zones, and a miss can fall back to another
zone's copy before hitting the database. If one zone loses instances, that zone can be set to write-only
while reads go elsewhere ([Madappa, 2013](https://netflixtechblog.com/announcing-evcache-distributed-in-memory-datastore-for-cloud-c26a698c27f7)).

In 2016 Netflix described peak traffic of more than 30 million requests per second, hundreds of billions
of objects across tens of thousands of memcached instances, and just under 2 trillion requests per day.
After the January 2016 global launch, caches were replicated across three regions so that a region
failover would not hit cold caches and stampede the databases
([Netflix, 2016](https://netflixtechblog.com/caching-for-a-global-netflix-7bcc457012f1)).

```mermaid
sequenceDiagram
    participant App as Service in region A
    participant CA as EVCache region A
    participant K as Kafka region A
    participant R as Replication relay
    participant P as Replication proxy region B
    participant CB as EVCache region B
    App->>CA: SET key value
    App->>K: metadata only (key, no value)
    R->>K: consume message
    R->>CA: read current value for key
    R->>P: SET key value (cross-region)
    P->>CB: SET key value
    Note over R,P: Only hop that crosses regions. Async, may drop under disaster
```

*Simplified, based on "Caching for a Global Netflix" (2016).*

Two choices in that design are worth copying. Strong global consistency was an explicit **non-requirement**,
which removed locking, quorums and rollback from the design. And the Kafka message carries the key, not the
value: the relay reads the latest value at replication time, so messages stay small and a burst of writes to
one key ships the current value rather than every intermediate one. If a target region is down long enough,
Kafka retention runs out and replication messages are dropped; services using replicated caches are designed
to tolerate that ([Netflix, 2016](https://netflixtechblog.com/caching-for-a-global-netflix-7bcc457012f1)).

### Chaos engineering

**Chaos Monkey** randomly terminates production instances during business hours. The point was cultural as
much as technical: because Netflix could not mandate how teams wrote code, it made instance loss frequent
and visible, so that redundancy and automation became the obvious choice
([Hochstein and Rosenthal, 2016](https://netflixtechblog.com/netflix-chaos-monkey-upgraded-1d679429be5d)).
The 2011 **Simian Army** post widened the idea: Latency Monkey injected delays, Conformity Monkey shut down
instances outside auto-scaling groups, Doctor Monkey removed unhealthy instances, Janitor Monkey cleaned up
unused resources, Security Monkey flagged misconfigurations, and **Chaos Gorilla** simulated losing an
availability zone ([Izrailevsky and Tseitlin, 2011](https://netflixtechblog.com/the-netflix-simian-army-16e57fbab116)).
**Chaos Kong** went further and evacuated an entire region; in the 2013 exercise Netflix kept most US traffic
in one region for over 24 hours ([Meshenberg et al., 2013](https://netflixtechblog.com/active-active-for-multi-regional-resiliency-c47719f6685b)).

The tools then narrowed in on precision. Chaos Monkey 2.0 (2016) was rewritten around Spinnaker, scheduled by
mean time between terminations, and deliberately reduced to **termination only**
([Hochstein and Rosenthal, 2016](https://netflixtechblog.com/netflix-chaos-monkey-upgraded-1d679429be5d)).
**ChAP**, the Chaos Automation Platform (2017), fixed the weaknesses of injecting faults into general traffic:

- **Control versus experiment.** ChAP launches a control cluster and an experiment cluster for the target
  service, routes a small slice of traffic to each, injects the failure only into the experiment, and
  compares KPIs between the two populations. A small effect stands out against a matched control far better
  than against whole-system noise.
- **Concentration.** Spreading failures thinly across the fleet lets spare headroom absorb them, so thread
  pool exhaustion, expensive fallbacks and retry storms never show up. In Netflix's example, a 0.5%
  experiment on a 200-instance service runs on one experiment and one control instance, so 100% of the
  experiment instance's calls to the failed dependency are affected.
- **Automatic stop.** Experiments end themselves when they exceed a predefined error budget, and run
  continuously through Spinnaker so fixed weaknesses cannot quietly regress.

ChAP found mistuned retry policies, CPU-heavy fallbacks and bad interactions between circuit breakers and
load balancers ([Netflix, 2017](https://netflixtechblog.com/chap-chaos-automation-platform-53e6d528371f)).

### Open Connect: the data plane Netflix built itself

Netflix began **Open Connect** in 2011 to deliver video from purpose-built cache appliances (OCAs) rather
than general-purpose CDNs. OCAs are placed at internet exchange points, and are also given free of charge to
qualifying ISPs to install inside their networks; the ISP provides power, space and connectivity
([Open Connect Overview](https://openconnect.netflix.com/Open-Connect-Overview.pdf);
[openconnect.netflix.com](https://openconnect.netflix.com/en/)). In 2016 Netflix said OCAs sat in close to
1,000 locations and close to 90% of its traffic was delivered over direct connections with residential ISPs
([Florance, 2016](https://about.netflix.com/en/news/how-netflix-works-with-isps-around-the-globe-to-deliver-a-great-viewing-experience)).

The split of responsibilities is the important part:

- **OCAs are deliberately dumb.** They store no member data. They report health, the BGP routes they
  learn and the files on disk to a control plane in AWS, and they serve files over HTTP(S).
- **The control plane is in AWS.** When a member presses play, playback services check authorization and
  pick the files, and a steering service picks OCAs based on file availability, health and network
  proximity, then returns URLs to the device
  ([Open Connect Overview](https://openconnect.netflix.com/Open-Connect-Overview.pdf)).
- **Caching is proactive, not on-demand.** Because Netflix can predict what will be watched where, most
  content is pushed during off-peak **fill windows**, avoiding read/write contention on disks during peak.
  OCAs ask the control plane for a manifest of what they should hold and get a ranked list of fill sources,
  chosen through a tiered, least-cost route rather than everyone pulling from S3
  ([Costello and Livengood, 2016](https://netflixtechblog.com/netflix-and-fill-c43a32b490c0)).

Compare this with the general [CDN & Edge](../building-blocks/cdn.md) page: a pull CDN learns popularity
from misses; Netflix knows the catalog and the demand forecast in advance, so it can push.

### Data platform highlights

Every microservice emits events into **Keystone**, Netflix's stream processing platform. In 2018 it
processed trillions of events and petabytes of data per day, using Kafka for messaging and Apache Flink for
both a self-service routing service (filter, project, deliver to sinks such as Elasticsearch or Hive, with
at-least-once delivery) and stream processing as a service, with one isolated Flink cluster per job. A
separate engine, Mantis, targets operational use cases; ChAP's per-population KPIs are computed by a Mantis
job ([Netflix, 2018](https://netflixtechblog.com/keystone-real-time-stream-processing-platform-a3ee651812a);
[Netflix, 2017](https://netflixtechblog.com/chap-chaos-automation-platform-53e6d528371f)). See
[Data Pipelines](../patterns/data-pipelines.md).

## What was clever

- **Splitting control plane from data plane by economics.** The interactive, bursty, fast-changing part
  runs on elastic cloud capacity. The bandwidth-heavy, predictable part runs on owned appliances placed
  where the bytes are consumed. Each half uses the infrastructure that fits its cost curve.
- **Making failure routine so it stops being special.** Terminating instances on purpose in business
  hours means the recovery path is exercised daily, while engineers are awake, instead of first at 3 a.m.
- **Explicit non-requirements.** EVCache replication and active-active both state up front what they do
  not guarantee (global consistency, zero loss under prolonged region failure). That turned hard
  distributed-systems problems into tractable ones.
- **Measuring instead of believing.** The Zuul 2 post reports that async gave no efficiency gain for the
  CPU-bound API cluster. The Cassandra cross-region test was a simple, direct experiment before a
  high-stakes bet.
- **Experiment design applied to reliability.** ChAP brings control groups, small blast radius and
  automatic abort, the methods of A/B testing, to fault injection.

## What they got wrong or what changed later

- **Hystrix's static configuration aged badly.** Hand-tuned thread pools and timeouts drift out of date as
  systems change. Netflix moved to adaptive concurrency limits and put Hystrix into maintenance mode
  ([Landau et al., 2018](https://netflixtechblog.com/performance-under-load-3e6fa9a60581);
  [Hystrix README](https://github.com/Netflix/Hystrix)).
- **Async was not a free lunch.** Zuul 2 delivered connection scaling but not the broad efficiency some
  expected, at a large cost in debuggability and library rework
  ([Netflix, 2016](https://netflixtechblog.com/zuul-2-the-netflix-journey-to-asynchronous-non-blocking-systems-45947377fb5c)).
- **Broad chaos became targeted chaos.** Chaos Monkey 2.0 dropped CPU-burning and disk-killing modes, and
  FIT's diffuse experiments were replaced by ChAP's concentrated, controlled ones
  ([Netflix, 2017](https://netflixtechblog.com/chap-chaos-automation-platform-53e6d528371f)).
- **The aggregation layer became a bottleneck.** By 2020 a single API aggregation layer was slowing teams
  down; for its studio domain Netflix moved to **federated GraphQL**, where domain teams own Domain Graph
  Services, a schema registry validates composition, and a gateway plans and fans out queries
  ([Netflix, 2020](https://netflixtechblog.com/how-netflix-scales-its-api-with-graphql-federation-part-1-ae3557c187e2)).
  The same post notes that materialized copies of other teams' data caused inconsistency that was the top
  studio support issue in 2018.
- **Live streaming broke the "fill it in advance" assumption.** A live segment cannot be pushed overnight;
  it exists for seconds before millions of devices want it. Netflix built a **Live Origin** between its
  cloud encoding pipelines and Open Connect. Redundant pipelines each produce every segment and the origin
  serves a valid copy, so a defect in one pipeline is hidden. Its storage moved from S3 to a replicated
  key-value store with a cache in front, because a late write is as bad as a lost one
  ([Netflix, 2025](https://netflixtechblog.com/netflix-live-origin-41f1b0ad5371)).

## Lessons you can reuse

1. **Separate the control plane from the data plane and place each where its cost curve is best.** Put
   decisions (auth, steering, configuration) in elastic infrastructure; put bulk bytes on the cheapest,
   closest path.
2. **Design services to be stateless and push state into replicated data tiers.** That is the precondition
   for moving traffic between zones and regions in minutes.
3. **Write down non-requirements.** "Not globally consistent" and "may drop replication during a
   prolonged outage" each remove a class of complexity. Get product owners to agree in writing.
4. **Prefer adaptive limits over hand-tuned ones.** Limit in-flight requests based on observed latency, and
   shed load early, instead of trusting thread pool sizes chosen during a load test months ago.
5. **Exercise failure paths continuously, with a small blast radius and an automatic stop.** A fallback
   that has never run in production is a hypothesis, not a feature.
6. **Concentrate fault injection to find threshold effects.** Diffuse failures hide thread pool exhaustion
   and retry storms; route a small population entirely through the failing path.
7. **Choose async I/O for connection count, not for vague efficiency.** It pays off for connection-heavy,
   light-work services (gateways, push), much less for CPU-bound ones.
8. **When demand is predictable, push instead of pull.** Pre-position content during off-peak windows to
   avoid cache-miss storms and read/write contention at peak.

## Where it shows up in interviews

- **"Design Netflix / YouTube / a video platform"**: the Open Connect split (cloud control plane, edge data
  plane), proactive fill, and steering by availability, health and proximity are exactly what strong answers
  include. See [Video Streaming Platform](../case-studies/video-streaming.md).
- **API gateway questions**: filters, per-origin concurrency protection, retries at the edge and region
  failover. See [API Gateway, Service Discovery & Mesh](../building-blocks/gateway-discovery.md).
- **Resilience follow-ups**: "a downstream service gets slow; what happens to you?" Talk bulkheads,
  timeouts, circuit breakers, fallbacks and adaptive concurrency limits, and mention that retries need a
  budget.
- **Multi-region**: active-active requirements (stateless, in-region access, async replication), and the
  cold-cache stampede you get on failover unless caches are replicated.
- **Caching**: when stale data is acceptable, and why replicating the key (and re-reading the value) can
  beat replicating every value. See [Caching](../building-blocks/caching.md).

## Check yourself

??? question "Why does Netflix run its control plane in AWS but serve video from Open Connect?"
    The two workloads have opposite shapes. API traffic is bursty, changes daily and benefits from elastic
    capacity and managed services. Video is huge, predictable bulk bandwidth, which is cheapest and fastest
    when served from appliances close to members, often inside the ISP. The control plane in AWS steers
    clients to OCAs and schedules fills; the OCAs only report status and serve files.

??? question "Zuul 2 moved to non-blocking I/O. Why didn't the API-facing cluster get more efficient?"
    That cluster is CPU-bound: it decrypts, compresses and computes metrics per request. Async I/O saves the
    cost of idle threads waiting on the network, not CPU spent doing real work. The logging cluster, which
    does little per request, saw about 25% more throughput. The big win for all clusters was cheap
    connections, which enables persistent connections and push.

??? question "What problem does ChAP's control-versus-experiment design solve?"
    When faults are injected into a slice of general traffic, their effect is mixed into whole-system
    metrics, so experiments had to be large and long to be visible. ChAP compares the experiment population
    to a matched control population, so a small experiment shows a clear divergence. Running the experiment
    on dedicated instances also concentrates the failure, exposing threshold effects like thread pool
    exhaustion.

??? question "EVCache cross-region replication puts only the key on Kafka. Why?"
    The relay re-reads the current value from the local cache and ships it. Messages stay small, Kafka
    stores less, and repeated writes to the same key replicate the latest value rather than every version.
    The cost is an extra local read per replicated mutation, and replication is eventually consistent.

??? question "Why did Netflix move away from Hystrix?"
    Hystrix relied on statically configured thread pools, timeouts and thresholds that went stale as
    topology, autoscaling and code changed. Netflix moved toward adaptive mechanisms such as concurrency
    limits that infer a service's capacity from latency in real time, and put Hystrix in maintenance mode.

## Sources

- Izrailevsky, Vlaovic, Meshenberg (2016). [Completing the Netflix Cloud Migration](https://about.netflix.com/en/news/completing-the-netflix-cloud-migration).
- Meshenberg, Gopalani, Kosewski (2013). [Active-Active for Multi-Regional Resiliency](https://netflixtechblog.com/active-active-for-multi-regional-resiliency-c47719f6685b).
- Netflix (2016). [Zuul 2: The Netflix Journey to Asynchronous, Non-Blocking Systems](https://netflixtechblog.com/zuul-2-the-netflix-journey-to-asynchronous-non-blocking-systems-45947377fb5c).
- Netflix (2018). [Open Sourcing Zuul 2](https://netflixtechblog.com/open-sourcing-zuul-2-82ea476cb2b3).
- Christensen (2012). [Introducing Hystrix for Resilience Engineering](https://netflixtechblog.com/introducing-hystrix-for-resilience-engineering-13531c1ab362).
- Netflix. [Hystrix README, "Hystrix Status"](https://github.com/Netflix/Hystrix).
- Landau, Thurston, Bozarth (2018). [Performance Under Load (adaptive concurrency limits)](https://netflixtechblog.com/performance-under-load-3e6fa9a60581).
- Madappa (2013). [Announcing EVCache: Distributed in-memory datastore for Cloud](https://netflixtechblog.com/announcing-evcache-distributed-in-memory-datastore-for-cloud-c26a698c27f7).
- Netflix (2016). [Caching for a Global Netflix](https://netflixtechblog.com/caching-for-a-global-netflix-7bcc457012f1).
- Izrailevsky, Tseitlin (2011). [The Netflix Simian Army](https://netflixtechblog.com/the-netflix-simian-army-16e57fbab116).
- Hochstein, Rosenthal (2016). [Netflix Chaos Monkey Upgraded](https://netflixtechblog.com/netflix-chaos-monkey-upgraded-1d679429be5d).
- Netflix (2017). [ChAP: Chaos Automation Platform](https://netflixtechblog.com/chap-chaos-automation-platform-53e6d528371f).
- Netflix. [Open Connect Overview (PDF)](https://openconnect.netflix.com/Open-Connect-Overview.pdf) and [openconnect.netflix.com](https://openconnect.netflix.com/en/).
- Florance (2016). [How Netflix Works With ISPs Around the Globe](https://about.netflix.com/en/news/how-netflix-works-with-isps-around-the-globe-to-deliver-a-great-viewing-experience).
- Costello, Livengood (2016). [Netflix and Fill](https://netflixtechblog.com/netflix-and-fill-c43a32b490c0).
- Netflix (2018). [Keystone Real-time Stream Processing Platform](https://netflixtechblog.com/keystone-real-time-stream-processing-platform-a3ee651812a).
- Netflix (2020). [How Netflix Scales its API with GraphQL Federation (Part 1)](https://netflixtechblog.com/how-netflix-scales-its-api-with-graphql-federation-part-1-ae3557c187e2).
- Netflix (2025). [Netflix Live Origin](https://netflixtechblog.com/netflix-live-origin-41f1b0ad5371).
