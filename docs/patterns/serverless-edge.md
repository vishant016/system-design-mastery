# Serverless & Edge Computing

!!! abstract "In one minute"
    Serverless (functions as a service) runs your code in response to events on infrastructure you
    never see. It scales from zero to thousands of instances automatically, and you pay per request
    and per millisecond of execution instead of per provisioned server. The price is **cold starts**,
    hard limits on duration, memory and concurrency, statelessness, and a per-unit cost that becomes
    expensive at steady high load. Edge computing pushes small functions into CDN locations close to
    users, often in lightweight isolates instead of containers. That cuts latency for logic that needs
    no central data, and adds little for logic that must talk to a database on another continent.
    Use serverless for spiky, event-driven and low-to-moderate traffic workloads; use containers for
    steady, high-throughput or long-running services; use the edge for request shaping, not for
    business logic that needs strong consistency.

## Why it matters

Serverless changes the unit of deployment, scaling and billing from "a server" to "an invocation".
For many workloads this is a large win: an image-processing pipeline that is idle 20 hours a day costs
nothing while idle, a webhook endpoint absorbs a 50× burst without anyone being paged, and a small
team ships features without operating a fleet. For other workloads it is a trap: a steady 2,000 RPS
API can cost several times more than the equivalent containers, a function that calls a slow
dependency can exhaust the account's concurrency, and a design that spreads one transaction across
fifteen functions becomes very hard to debug.

Edge computing has a similar split personality. Running authentication checks, redirects, A/B
assignment or HTML personalization in a point of presence 10 ms from the user removes a cross-ocean
round trip of 70–150 ms. Running a handler there that makes three sequential queries to a database in
Virginia adds three cross-ocean round trips instead of removing one.

Principal engineers are asked to make these calls with numbers: where the break-even is, what limits
will bite, and how much the convenience costs in lock-in.

## Core ideas

### The function-as-a-service model

A function is a handler plus configuration (runtime, memory, timeout, permissions, triggers). The
platform:

1. Receives an **event**: an HTTP request through an API gateway, a new object in a bucket, a message
   on a queue, a record on a stream, a schedule, a database change.
2. Finds a **warm execution environment** for that function version, or creates one: a cold start.
3. Invokes the handler with the event, one event at a time per environment (for AWS Lambda's
   standard model; the variants below relax this).
4. Keeps the environment around for a while for reuse, then reclaims it. Idle functions **scale to
   zero** and cost nothing.

The isolation underneath matters. AWS Lambda runs each execution environment in a
**Firecracker microVM**, a minimal virtual machine monitor built to start lightweight VMs quickly with
strong isolation between customers
([Firecracker, NSDI '20](https://www.usenix.org/conference/nsdi20/presentation/agache)). Edge platforms
such as Cloudflare Workers instead run many tenants' code as **V8 isolates** inside one process,
trading some isolation strength for much faster startup and lower memory per tenant (more below).

**One request per environment is no longer the only model.** Google Cloud Run has long let one instance
serve many requests at once, and AWS now has two options beside standard Lambda.
[Managed Instances](https://docs.aws.amazon.com/lambda/latest/dg/lambda-managed-instances.html) run
functions on EC2 instances in your account, at EC2 prices plus a 15% fee.
[Web Functions](https://docs.aws.amazon.com/lambda/latest/dg/web-functions.html) (October 2026) run a
normal HTTP server that scales to zero and bills CPU only while it is active, plus memory for as long as
the environment exists. Both serve concurrent requests per environment. The rest of this page describes
standard Lambda unless it says otherwise.

### Limits that shape designs

Serverless platforms have hard limits. These are AWS Lambda's, from the
[Lambda quotas page](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html) as of
December 2026; always check the current page before you design around them:

| Limit | AWS Lambda value | Design consequence |
|---|---|---|
| Maximum timeout | 1,800 s (30 min) since [November 2026](https://aws.amazon.com/blogs/compute/announcing-30-minute-timeout-for-on-demand-aws-lambda-event-functions/), 900 s before that; 90 min for asynchronous work on Managed Instances | Long jobs must be chunked or moved to workflows or containers |
| Memory | 128 MB to 10,240 MB; about 1 vCPU at 1,769 MB | CPU scales with memory, so CPU-bound code may need more memory |
| Concurrent executions | 1,000 per Region by default, raisable | Shared across all functions in the account and Region |
| Scaling rate | 1,000 new execution environments every 10 s per function | A burst from 0 to 10,000 concurrent takes on the order of 100 s |
| Synchronous payload | 6 MB request and 6 MB response (200 MB if streamed) | Pass references (object keys), not large payloads |
| Asynchronous payload | 1 MB | Same |
| `/tmp` storage | 512 MB to 10,240 MB | Scratch space only; not shared, not durable |
| Deployment package | 50 MB zipped, 250 MB unzipped; container images up to 10 GB | Large ML models push you to images or external storage |

Two of these deserve emphasis.

**Concurrency is the real capacity limit.** By Little's law
([Concurrency & Queueing](../foundations/concurrency-queueing.md)), concurrency equals arrival rate
times duration:

$$
\text{concurrency} = \text{RPS} \times \text{duration}
$$

At 100 ms per request, 1,000 concurrent environments serve \(1{,}000 / 0.1 = 10{,}000\) RPS. If a
downstream dependency slows to 2 s, the same 1,000 environments serve only 500 RPS, and everything
above that is throttled. Worse, the limit is shared across the account's functions in a Region, so one
function's slowdown can throttle unrelated functions. Set **reserved concurrency** on critical
functions and cap noisy ones.

**Every environment is a separate client.** A function scaled to 1,000 environments opens up to 1,000
database connections, enough to exhaust most relational primaries. Use a connection proxy (for
example RDS Proxy), HTTP-based data APIs, or cap the function's concurrency below the database's
connection budget.

### Cold starts and mitigations

A cold start happens when no warm environment is available: the first request after idle time, a
burst beyond the current warm pool, or a new deployment.

```mermaid
sequenceDiagram
    participant C as Client
    participant P as Platform router
    participant E as New environment
    participant D as Dependencies
    C->>P: request
    P->>P: no warm environment for this version
    P->>E: create microVM, download code
    E->>E: start runtime (JVM, Node, Python)
    E->>D: init code: load config, SDK clients, connections
    E->>E: handler runs
    E-->>C: response, first request pays all of the above
    Note over P,E: environment stays warm for reuse, later requests skip init
```

How long it takes depends mostly on what *you* load. A small function in an interpreted runtime may
start in a couple of hundred milliseconds. A large JVM application with a dependency-injection
framework can take several seconds. Since August 2025, AWS also bills the initialization phase for
all function configurations
([AWS Compute Blog](https://aws.amazon.com/blogs/compute/aws-lambda-standardizes-billing-for-init-phase/)),
so slow init now costs money as well as latency.

Mitigations, from cheapest to most expensive:

1. **Do less at init.** Trim dependencies, lazy-load rarely used clients, avoid scanning the
   classpath, prefer lighter frameworks. This is usually the biggest win.
2. **Choose the runtime deliberately.** Go, Rust, Node and Python start faster than a default JVM.
   Ahead-of-time compilation (GraalVM native image) narrows the gap for Java.
3. **Snapshot-based start.** Lambda **SnapStart** initializes the function when you publish a version,
   snapshots the initialized microVM, and resumes new environments from the snapshot. It supports Java
   11+, Python 3.12+ and .NET 8+ as of December 2026, and requires care with anything that must be
   unique per environment (random seeds, IDs, credentials) because the snapshot is shared
   ([SnapStart docs](https://docs.aws.amazon.com/lambda/latest/dg/snapstart.html)).
4. **Provisioned concurrency.** Keep N environments initialized at all times. Cold starts disappear
   up to N, and you pay for the reserved capacity whether or not it is used.
5. **Keep-warm pings** (scheduled invocations) are a hack: they keep one environment warm, not the N
   you need during a burst.

**The cost of provisioned concurrency.** At the US East price of $0.0000041667 per GB-second
provisioned ([Lambda pricing](https://aws.amazon.com/lambda/pricing/)), 100 environments of 1 GB kept
warm for a month cost
\(100 \times 1 \times 2.5 \times 10^{6} \times 0.0000041667 \approx \$1{,}040\), before any invocation
charges. That is comparable to running a small always-on container fleet, which is the point: buying
away cold starts buys back the always-on cost model.

### When serverless wins and loses on cost

Lambda bills per request and per GB-second of wall-clock duration. In US East (x86), that is $0.20
per million requests and $0.0000166667 per GB-second as of December 2026
([Lambda pricing](https://aws.amazon.com/lambda/pricing/)). Take a typical API handler with 512 MB
memory and a 100 ms average duration:

$$
0.5\ \text{GB} \times 0.1\ \text{s} \times \$0.0000166667 = \$0.00000083\ \text{per request}
$$

Adding the request fee gives about **$1.03 per million requests**. Fronting it with an API Gateway
HTTP API adds about $1.00 per million ([API Gateway pricing](https://aws.amazon.com/api-gateway/pricing/)),
so roughly **$2.03 per million** end to end.

Now compare an always-on alternative. Suppose two small container instances plus a load balancer cost
about $150 per month all-in and can comfortably serve 400 RPS (two for availability, sized with
headroom). Using 1 month ≈ \(2.5 \times 10^{6}\) s:

| Average load | Requests per month | Lambda + HTTP API | Containers | Cheaper |
|---|---|---|---|---|
| 1 RPS | 2.5M | ≈ $5 | $150 | Serverless, by 30× |
| 10 RPS | 25M | ≈ $51 | $150 | Serverless |
| 30 RPS | 75M | ≈ $152 | $150 | Break-even |
| 100 RPS | 250M | ≈ $508 | $150 | Containers, by 3× |
| 400 RPS | 1,000M | ≈ $2,030 | $150 (at capacity) | Containers, by 13× |

The break-even here is about \(150 / 2.03 \approx 74\) million requests per month, or **about 30 RPS
average**. Your numbers will differ, but the shape does not:

- **Serverless wins** for low average load, high peak-to-average ratios, long idle periods, and
  event-driven glue that runs occasionally. It also wins on engineering time: no patching, capacity
  planning or autoscaling configuration. At small scale, saved engineering hours usually dominate the
  bill.
- **Containers win** for steady load above a few tens of RPS per service, I/O-heavy handlers (Lambda
  bills wall-clock time while you wait on a database, whereas a container serves hundreds of
  concurrent requests while waiting), and anything long-running. Concurrent serverless options (Cloud
  Run, Lambda Web Functions or Managed Instances) sit in between and narrow this gap.
- **Memory tuning changes the math.** CPU scales with memory, so a CPU-bound function at 1,769 MB may
  finish many times faster than at 128 MB for a similar total cost. Measure duration at several
  memory sizes before deciding.

Treat cost as part of the architecture review. [Capacity, Performance & Cost](../operations/capacity-cost.md)
covers the general method.

### State: functions are stateless, systems are not

An environment may be reused, so in-memory caches and connections survive between invocations
opportunistically. But you can never rely on it: the next invocation may land on a fresh environment,
and concurrent invocations land on different ones. All durable state lives outside the function:

- **Databases and key-value stores** for entities. Prefer stores that scale connection-free (DynamoDB,
  HTTP data APIs) or put a proxy in front of relational databases.
- **Object storage** for large payloads, passing keys rather than bytes through events.
- **Queues and streams** for work in progress, with dead-letter queues for poison messages. See
  [Queues, Pub/Sub & Logs](../building-blocks/messaging.md).
- **Workflow engines** for long-running, multi-step processes.

**Durable workflows** solve the "fifteen functions calling each other" problem. Instead of chaining
functions through queues and hoping every hop handles retries and partial failure, an orchestrator
records each step's result and resumes after failures:

- **AWS Step Functions** defines workflows as state machines; Standard workflows can run for up to a
  year, with each step's input and output persisted.
- **Azure Durable Functions** let you write orchestrations as ordinary code; the framework replays
  the orchestrator from its event history, which is why orchestrator code must be deterministic
  ([Durable Functions overview](https://learn.microsoft.com/en-us/azure/azure-functions/durable/durable-functions-overview)).
- **[Lambda durable functions](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html)**
  apply the same replay model inside Lambda, for executions of up to a year.
- **Temporal** and similar engines provide it on any infrastructure.

Use a workflow engine whenever a process has more than two or three steps, needs compensation on
failure (a saga), waits for humans or external callbacks, or runs longer than a function's timeout.
The patterns are covered in [Event-Driven, CQRS & Event Sourcing](event-driven.md).

### Event-driven serverless architectures

Serverless fits event-driven designs naturally, because each event source scales the function
independently:

```mermaid
flowchart LR
    U["User uploads photo"] --> S3["Object storage<br/>raw bucket"]
    S3 -->|"object created"| Q["Queue<br/>buffer + retries"]
    Q --> F1["Function: resize<br/>idempotent by object key"]
    F1 --> S3B["Object storage<br/>thumbnails"]
    F1 --> BUS["Event bus<br/>photo.processed"]
    BUS --> F2["Function: update index"]
    BUS --> F3["Function: notify followers"]
    Q -.->|"after 5 failures"| DLQ["Dead-letter queue<br/>alarm + replay"]
```

Rules that keep these systems sane:

- **Assume at-least-once delivery.** Every trigger can deliver an event twice. Make handlers
  idempotent with natural keys (object key plus version) or an idempotency table.
- **Put a queue between producers and functions** when the producer can outrun the consumer or the
  downstream has limited capacity. The queue absorbs bursts; the function's concurrency cap protects
  the database.
- **Set a dead-letter destination** on every asynchronous path and alarm on it. Without one, failed
  events disappear after retries.
- **Avoid recursive triggers.** A function that writes to the same bucket that triggers it can loop
  and run up a large bill. Write outputs to a different bucket or prefix.
- **Mind retry amplification.** Platform retries, SDK retries and your own retries multiply. A
  throttled downstream plus three layers of retries is a retry storm; see
  [Resilience Patterns](resilience.md).

## How it works under the hood

### Edge computing: isolates vs containers

CDNs started running customer code at their points of presence for request shaping, and the model has
grown into general-purpose edge platforms: Cloudflare Workers, Fastly Compute, AWS Lambda@Edge and
CloudFront Functions, and Netlify Edge Functions. Not every provider stayed on this path:
[Vercel now recommends](https://vercel.com/docs/functions/runtimes/edge) moving from its edge runtime to
Node.js functions. The key design difference is the isolation unit:

| | Containers or microVMs (regional FaaS) | V8 isolates (Workers-style edge) |
|---|---|---|
| Startup | Tens of ms (microVM) to seconds (runtime and code init) | Milliseconds; Cloudflare says roughly 100× faster than starting a Node process in a container |
| Memory per tenant | Tens to hundreds of MB | Much smaller; Cloudflare says an order of magnitude less |
| Tenants per machine | Hundreds to low thousands of microVMs | Thousands of isolates in one process |
| Languages | Any (custom runtimes, containers) | JavaScript, TypeScript, Python, and Rust or others through WebAssembly ([Workers](https://developers.cloudflare.com/workers/languages/)) |
| Limits | Long durations, large memory | Tight CPU time per request, 128 MB memory per isolate (Workers) |
| Isolation | Hardware virtualization boundary | Language-runtime sandbox, plus platform hardening |

Figures from Cloudflare's [How Workers works](https://developers.cloudflare.com/workers/reference/how-workers-works/)
and [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) pages. Because an
isolate is so cheap, an edge platform can keep code for many customers resident in every location,
which is how cold starts become nearly invisible. The cost is a constrained runtime: no arbitrary
native binaries, limited CPU per request (Workers allows 10 ms on the free plan; paid plans default to
30 s and can be raised to 5 minutes), and limited memory. See [CDN & Edge](../building-blocks/cdn.md) for how the CDN
around these functions works, and [Cloudflare](../real-world/cloudflare.md) for its architecture.

### Data at the edge and its consistency limits

Compute at the edge is easy; **data** at the edge is the hard part. Physics puts a floor on
consistency: a write in Sydney cannot be visible in Frankfurt faster than a round trip allows, and
strong consistency requires coordination across that distance.

```mermaid
flowchart TB
    USER["User in Sydney"] -->|"~10 ms"| EDGE["Edge function<br/>Sydney PoP"]
    EDGE -->|"read, eventually consistent"| KV[("Edge KV replica<br/>seconds to a minute stale")]
    EDGE -->|"strong, per object"| DO["Single-home object<br/>lives in one location"]
    EDGE -->|"~150+ ms round trip"| ORIGIN[("Primary database<br/>us-east")]
    ORIGIN -.->|"async replication"| KV
```

The options form a spectrum:

- **Edge key-value stores with eventual consistency.** Workers KV caches values at the edge; writes may
  take up to 60 seconds or more to become visible in other locations
  ([How KV works](https://developers.cloudflare.com/kv/concepts/how-kv-works/)). Excellent for
  configuration, feature flags, redirect tables and rendered fragments. Wrong for balances, inventory
  or anything read-after-write.
- **Single-homed stateful objects.** Cloudflare **Durable Objects** give each object a globally unique
  name and colocated storage, with the object living in one location
  ([Durable Objects](https://developers.cloudflare.com/durable-objects/)). All requests for that object
  route to it, giving strong consistency per object at the cost of latency for distant users. That is
  ideal for per-document collaboration rooms, per-user rate limiters and per-game sessions.
- **Read replicas near users** with writes sent to a primary region, accepting replication lag on
  reads. See [Replication](../building-blocks/replication.md).
- **Origin calls.** Keep the source of truth in one region and call it. Then the edge function adds
  value only if it avoids origin calls for most requests.

**Count the round trips.** If an edge function in Sydney makes three sequential queries to a database
in Virginia at about 150 ms each, the request takes at least 450 ms. Running the same handler next to
the database costs one 150 ms user-to-region round trip plus three queries of about 1 ms each, about
150 ms. **Put compute next to its data**, and put at the edge only the logic that needs no
central data or can tolerate stale data: authentication token verification, redirects and rewrites,
geolocation-based routing, A/B bucketing, bot filtering, cache key normalization, and assembling
cached fragments.

### Observability and debugging

Serverless systems are distributed systems with more, smaller pieces and less access to the machines:

- **Structured logs with correlation ids** propagated through every event, queue message and
  workflow step. Without them, a single user action spread over eight functions cannot be traced.
- **Distributed tracing** (OpenTelemetry or the platform's tracer) across functions, queues and
  managed services, so you can see where time goes, including cold-start init.
- **Platform metrics** per function: invocations, errors, throttles, duration percentiles,
  concurrency, iterator age for stream consumers, and dead-letter queue depth. Throttles and iterator
  age are the early warnings that matter most.
- **Cost per function** as a metric. A runaway recursive trigger shows up in the bill before it shows
  up anywhere else, so alert on spend anomalies.
- **Local reproduction** is harder because triggers, IAM and managed services are part of the
  behavior. Keep business logic in plain modules testable without the platform, and run integration
  tests against real cloud resources in an ephemeral environment.

General practice is in [Observability](../operations/observability.md).

### Vendor lock-in

The lock-in in serverless is rarely the handler code, which is ordinary code with a thin entry point.
It is everything around it: event source wiring, IAM policies, managed triggers, proprietary workflow
definitions, platform-specific data stores, and the operational knowledge of their limits. Practical
mitigations:

- **Hexagonal structure.** Keep the handler a thin adapter that translates the platform event into a
  call on a platform-independent core. Moving platforms then means rewriting adapters, not logic.
- **Infrastructure as code** for every trigger and permission, so the wiring is at least visible and
  reviewable.
- **Portable standards where they are cheap**: OpenTelemetry for telemetry, CloudEvents for event
  envelopes, container images as the packaging format.
- **Accept lock-in deliberately** where the managed service is the value. Rebuilding a durable workflow
  engine to stay portable is rarely worth it. Decide which dependencies are strategic, and write down
  the exit cost.

## Trade-offs

| Dimension | Serverless functions | Containers (Kubernetes, ECS, Cloud Run) | Edge isolates |
|---|---|---|---|
| Scaling | Automatic, to zero, per request | Autoscaling with lag; minimum replicas | Automatic, global |
| Cold start | 100s of ms to seconds; mitigations cost money | None once running | Near zero |
| Cost at low or spiky load | Lowest | Pays for idle | Lowest |
| Cost at steady high load | Highest | Lowest | Low for light work, but CPU-limited |
| Long-running work | Capped (30 min on standard Lambda) | Unlimited | Very limited CPU time |
| State and connections | External only; connection storms | Pools, in-memory caches | External or edge stores |
| Latency to users | Regional | Regional | Lowest, near users |
| Latency to data | Regional, near DB | Regional, near DB | High if data is central |
| Operational burden | Lowest | Medium to high | Lowest |
| Lock-in | High (event wiring, IAM) | Low (portable images) | High (runtime APIs, edge stores) |

## Numbers to remember

- AWS Lambda: 30 min maximum timeout (15 min until November 2026), 128 MB–10 GB memory, about
  1 vCPU at 1,769 MB, 1,000 concurrent executions per Region by default, +1,000 environments per 10 s
  per function, 6 MB synchronous payload.
- Lambda price (US East, x86): $0.20 per million requests + $0.0000166667 per GB-second;
  512 MB × 100 ms ≈ $1.03 per million requests, about $2 per million with an HTTP API in front.
- Break-even versus a small always-on fleet: on the order of tens of RPS average per service.
- Concurrency = RPS × duration: 1,000 environments at 100 ms = 10,000 RPS; at 2 s = 500 RPS.
- Provisioned concurrency: 100 × 1 GB warm for a month ≈ $1,040 before invocations.
- Cloudflare Workers: 128 MB per isolate; CPU time 10 ms (free) to 5 min (paid maximum); Workers KV
  cross-location visibility up to 60 s or more.
- Cross-continent round trip 70–150 ms: three sequential origin calls from the edge cost more than
  serving from the origin region.

## Failure modes and gotchas

- **Concurrency exhaustion.** A slow dependency multiplies concurrency until the account limit
  throttles every function in the Region. Use reserved concurrency for critical paths and timeouts
  shorter than the function timeout on every downstream call.
- **Database connection storms.** A burst scales a function to hundreds of environments, each opening
  connections, and the database falls over. Use connection proxies and cap concurrency.
- **Recursive invocation loops.** A function triggered by a bucket writes back into the same bucket.
  It can run thousands of times per second until someone notices the bill.
- **Silent loss on async paths.** Asynchronous invocations that fail after retries are dropped unless
  a dead-letter queue or failure destination is configured.
- **Timeout mismatch.** An API gateway that times out at 29–30 s (the Amazon API Gateway default) in front of a function that runs for
  60 s leaves the function doing work nobody waits for, then the client retries and doubles it. Align
  timeouts from the outside in.
- **Snapshot uniqueness bugs.** With SnapStart-style snapshots, random seeds and unique IDs generated
  during init are identical across environments. Regenerate after restore.
- **Stale edge data treated as truth.** An edge KV read used for an authorization or inventory
  decision acts on data up to a minute old. Keep authoritative decisions next to the source of truth,
  or use a strongly consistent per-object store.
- **Function sprawl.** Hundreds of tiny functions with copy-pasted configuration and unclear
  ownership. Group functions by bounded context, share libraries, and treat a "service" as the unit of
  ownership even if it deploys as several functions.

## In the real world

- **AWS Lambda** limits and pricing are documented in the
  [quotas page](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html) and
  [pricing page](https://aws.amazon.com/lambda/pricing/); its isolation layer is described in the
  [Firecracker paper](https://www.usenix.org/conference/nsdi20/presentation/agache). See
  [Amazon Builders' Library](../real-world/amazon.md).
- **Cloudflare Workers** run on V8 isolates across its network:
  [How Workers works](https://developers.cloudflare.com/workers/reference/how-workers-works/). See
  [Cloudflare](../real-world/cloudflare.md).
- **Cloudflare Durable Objects** provide single-homed, strongly consistent state at the edge:
  [docs](https://developers.cloudflare.com/durable-objects/).
- **Azure Durable Functions** bring workflow orchestration to functions:
  [overview](https://learn.microsoft.com/en-us/azure/azure-functions/durable/durable-functions-overview).
- The research view: Berkeley's
  [Cloud Programming Simplified: A Berkeley View on Serverless Computing](https://arxiv.org/abs/1902.03383)
  argues serverless will dominate cloud programming, while
  [Serverless Computing: One Step Forward, Two Steps Back](https://arxiv.org/abs/1812.03651) critiques
  its limits for data-intensive and distributed workloads. Reading both gives a balanced picture.

!!! tip "Principal's lens"
    - **Price the steady state, not the launch.** Serverless is almost always cheapest on day one.
      Model the cost at the traffic you expect in two years, include API gateway and data transfer
      fees, and write down the RPS at which you would move a service to containers. Make that move
      cheap by keeping the core logic platform-independent.
    - **Concurrency is a shared budget.** In one account, every function competes for the same
      concurrency pool. Treat it like a shared database: reserve for critical paths, cap the rest,
      and separate critical workloads into their own accounts.
    - **Orchestrate, don't chain.** Business processes built from functions calling functions through
      queues become invisible and unrecoverable. Put multi-step processes in a workflow engine where
      state, retries and compensation are explicit.
    - **The edge is for shaping, the region is for deciding.** Push stateless or staleness-tolerant
      logic outward; keep decisions that need the source of truth next to it.
    - **Count engineering time.** A team of four running 30 services on containers spends real time
      on patching, scaling and on-call. Serverless that costs $2,000 more per month but saves half an
      engineer is cheaper.

## Interview angle

Serverless and edge come up as "how would you build this cheaply?", "how does this scale to zero?",
"how do you reduce latency for global users?", and in event-driven pipelines (image processing,
notifications, webhooks, ETL). Strong answers:

- Match the compute model to the **traffic shape**: spiky and low average favors functions, steady
  and high favors containers. Show a rough break-even.
- Name the **limits** (timeout, concurrency, payload, cold start) and how the design respects them.
- Keep state external and handlers **idempotent**; use queues for buffering and DLQs for failures.
- For global latency, separate **edge-safe** logic from logic that must talk to the source of truth,
  and count round trips.
- Mention **workflow engines** for multi-step processes and **observability** across functions.

Sample questions:

1. Design an image thumbnail pipeline for 10M uploads/day. Functions or containers?
2. Your Lambda-based API sees 3-second p99 spikes in the morning. Diagnose and fix.
3. At what traffic level would you move a serverless API to containers? Show the math.
4. What can you safely run at the edge for a global e-commerce site, and what must stay in the region?
5. A function processing a queue is overwhelming your Postgres primary. What do you change?

## Check yourself

??? question "A function averages 200 ms and receives 4,000 RPS at peak. How much concurrency does it need, and what happens if a dependency slows the function to 1 s?"
    By Little's law, concurrency = 4,000 × 0.2 = 800, within the default 1,000 limit but with little
    headroom across the account. At 1 s, it needs 4,000 concurrent environments: requests beyond the
    limit are throttled, and other functions in the account start being throttled too. Use reserved
    concurrency, aggressive downstream timeouts and a circuit breaker on the dependency.

??? question "Why does a function that spends 90 ms of a 100 ms request waiting on a database cost more on Lambda than in a container, relative to the work done?"
    Standard Lambda bills wall-clock duration per environment, and each environment handles one request
    at a time, so you pay for the 90 ms of waiting. A container serving many concurrent requests overlaps
    those waits and uses the CPU for other requests in the meantime. I/O-bound, steady workloads are
    where containers' cost advantage is largest, and where serverless options that serve concurrent
    requests and bill only active CPU help most.

??? question "What does provisioned concurrency buy, and why is it a partial return to the server model?"
    It keeps N environments initialized so the first N concurrent requests never see a cold start.
    You pay for those environments whether or not they are used, which is the always-on cost model of
    servers. Size it to the predictable baseline (or schedule it for known peaks) and let on-demand
    scaling handle the rest.

??? question "An edge function reads a user's account balance from an edge KV store to approve a purchase. What is wrong?"
    Edge KV is eventually consistent, and writes can take up to a minute or more to reach other
    locations, so the function can approve a purchase against a stale balance. Authoritative,
    read-after-write decisions must go to the source of truth, or to a strongly consistent store
    such as a single-homed per-account object. Use edge KV for configuration and cacheable data.

??? question "Using the page's example (about $2.03 per million requests serverless versus $150/month for containers), what is the break-even average RPS?"
    \(150 / 2.03 \approx 74\) million requests per month. Divided by \(2.5 \times 10^{6}\) seconds per
    month, that is about 30 RPS average. Below that, serverless is cheaper; above it, containers are,
    before accounting for engineering time.

??? question "Why should a multi-step order process not be built as functions that invoke each other directly?"
    Each hop must handle retries, timeouts, partial failure and compensation by itself, state is
    scattered across logs, and a failure in step 6 of 8 has no clear recovery point. A workflow
    engine persists each step's result, retries steps independently, runs compensations, and shows
    the state of every execution, which makes the process observable and recoverable.

## Further reading

- [AWS Lambda quotas](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html)
- [AWS Lambda pricing](https://aws.amazon.com/lambda/pricing/)
- [Firecracker: Lightweight Virtualization for Serverless Applications — NSDI '20](https://www.usenix.org/conference/nsdi20/presentation/agache)
- [Improving startup performance with Lambda SnapStart](https://docs.aws.amazon.com/lambda/latest/dg/snapstart.html)
- [How Workers works — Cloudflare](https://developers.cloudflare.com/workers/reference/how-workers-works/)
- [Cloud Programming Simplified: A Berkeley View on Serverless Computing](https://arxiv.org/abs/1902.03383)
- [Serverless Computing: One Step Forward, Two Steps Back — Hellerstein et al., CIDR 2019](https://arxiv.org/abs/1812.03651)
- [Durable Functions overview — Microsoft](https://learn.microsoft.com/en-us/azure/azure-functions/durable/durable-functions-overview)
