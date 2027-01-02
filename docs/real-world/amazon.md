# Amazon Builders' Library

!!! abstract "Why read this"
    The Amazon Builders' Library is a set of long-form articles by senior and principal Amazon engineers
    about running services such as EC2, DynamoDB, Lambda and Route 53. It is mostly about **failure**:
    retries that multiply load 243x, fallbacks that turn partial outages into total ones, queues that hide
    problems until it is too late. This page distills the articles that matter most for system design, plus
    the 2007 Dynamo origin story. Read it to learn the reflexes that let a design survive a bad day, not
    just the happy path.

## Context: the problem they faced

Two forces shaped the engineering culture these articles describe:

- **Failure is constant at that scale.** Werner Vogels' phrase "everything fails all the time" is quoted
  in AWS's own fault-isolation guidance ([10 lessons from 10 years of AWS](https://www.allthingsdistributed.com/2016/03/10-lessons-from-10-years-of-aws.html)).
  Servers, racks, network links and whole data centers fail, and the software must keep working.
- **Small, autonomous service teams.** AWS describes "two-pizza teams" of roughly five to ten people, each
  with single-threaded ownership of one service across its whole lifecycle, and says it prefers to split
  a team rather than grow it ([AWS Executive Insights: Amazon's two-pizza teams](https://aws.amazon.com/executive-insights/content/amazon-two-pizza-team/)).
  That ownership covers the whole lifecycle, which is why the Builders' Library reads like it was written
  by people who were paged.

The **Dynamo origin story** shows both forces at work. According to Werner Vogels, several outages at the
height of the 2004 holiday shopping season could be traced to commercial database technology being
pushed beyond its limits ([Amazon DynamoDB launch post, 2012](https://www.allthingsdistributed.com/2012/01/amazon-dynamodb.html)).
A later retrospective adds that about 70% of Amazon's database operations were simple key-value lookups
by primary key and about 20% more returned rows from a single table, so a relational database's
generality was not needed for most of the workload ([A decade of Dynamo, 2017](https://www.allthingsdistributed.com/2017/10/a-decade-of-dynamo.html)).
The result was Dynamo, an always-writeable, eventually consistent key-value store published at SOSP 2007
(see [Dynamo](../papers/dynamo.md)). The twist: Amazon engineers did not adopt Dynamo widely, because they
still had to run it themselves. They preferred managed services like SimpleDB, even with less control. That
lesson, that developers want a **service** and not **software**, led to Amazon DynamoDB in January 2012.

## Key ideas and architecture

The articles group into three themes: control the load you create, contain the blast radius, and design
so that failure does not require new action.

```mermaid
flowchart TB
    subgraph LOAD["1. Control the load you create"]
        T["Timeouts set from<br/>downstream p99.9"]
        R["Retries at one layer<br/>token-bucket budget"]
        J["Backoff with jitter"]
        LS["Load shedding<br/>protect goodput"]
    end
    subgraph BLAST["2. Contain the blast radius"]
        SS["Shuffle sharding"]
        CELL["Cells + thin router"]
        Q["Per-tenant queues<br/>sideline old work"]
    end
    subgraph STATIC["3. No new action during failure"]
        STA["Static stability<br/>pre-provisioned AZ capacity"]
        CW["Constant work"]
        NF["Avoid fallback<br/>prefer failover"]
    end
    LOAD --> GOAL["Availability under stress"]
    BLAST --> GOAL
    STATIC --> GOAL
```

*Simplified, based on public posts. The grouping is this site's, not Amazon's.*

### Timeouts, retries and backoff with jitter

Start with Marc Brooker's [Timeouts, retries, and backoff with jitter](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/).

- **Pick timeouts from data, not guesses.** Decide what false-timeout rate you can tolerate (the article
  uses 0.1%), then set the timeout at the matching percentile of downstream latency (p99.9), plus padding.
  Check what it covers: one 20 ms timeout fired after deployments because it included new TLS handshakes,
  fixed by opening connections at startup.
- **Retries are selfish**: they spend server capacity to help one request, which hurts during overload.
- **Retry at one layer only.** If five layers each retry three times, a failing database sees
  \( 3^5 = 243 \) times the load. Pick one layer (usually the edge or the client SDK) to retry.
- **Budget your retries.** The AWS SDKs since 2016 use a local token bucket: retries draw from the bucket,
  and when it is empty they continue only at a fixed low rate.
- **Only retry idempotent operations.** EC2's `RunInstances` takes a client token so a retried create does not
  launch a second fleet. Don't retry client errors (4xx).
- **Jitter everything that is periodic.** Correlated retries back off to the same instant and collide again.
  Add randomness to retry delays, timers and cron-style jobs (a consistent per-host offset keeps scheduled
  work debuggable). Jittering periodic clients of EBS and Lambda let the same work run on less capacity.

See [Resilience Patterns](../patterns/resilience.md) and the [Queueing lab](../labs/queueing.md).

### Avoiding fallback

Jacob Gabrielson's [Avoiding fallback in distributed systems](https://aws.amazon.com/builders-library/avoiding-fallback-in-distributed-systems/)
argues that a fallback (a different mechanism that runs only when the primary fails) is usually worse
than none: it is hard to test, can fail itself, and runs so rarely that its bugs hide for years.

The cautionary tale is from around 2001. The retail site showed shipping-speed estimates using a per-server
cache in front of a supply-chain database. When the cache failed, servers fell back to querying the
database directly. That worked for months, until the caches failed **at the same time**. Every web
server hit the database at once, the database fell over, the website went down, and fulfillment centers
worldwide stopped. The fallback turned a partial failure into a total one.

What Amazon does instead:

1. Make the primary path more reliable, for example by choosing a more available datastore rather than
   building fallback between two datastores.
2. Let the caller retry, using the SDK's bounded retry logic, rather than adding server-side fallback.
3. **Push data ahead of time.** IAM role credentials are pushed to EC2 instances and stay valid for hours,
   so a short outage of the push mechanism does not break anything.
4. **Convert fallback into failover.** Run both paths all the time (for example, pick randomly between two
   sources) so the "backup" path is exercised continuously.

### Static stability using Availability Zones

Mike Furr's [Static stability using Availability Zones](https://aws.amazon.com/builders-library/static-stability-using-availability-zones/)
defines a statically stable system as one that keeps working when a dependency is impaired, **without
having to make any changes**. It may miss updates, but the existing behavior persists.

- **Data plane vs control plane.** EC2's control plane launches and modifies instances. Its data plane
  keeps existing instances running (routing packets, serving EBS I/O), is simpler, and has a higher
  availability target. A control-plane impairment stops launches, not running workloads.
- **Pre-provision for an AZ loss.** Run across three AZs with enough capacity that any two can carry the
  full load. Each AZ must handle half the peak, so you provision 150% of peak in total: 50% extra, with each
  AZ running at about 66% of its tested capacity. When an AZ fails, health checks remove its instances
  and nothing needs to be launched. Relying on autoscaling instead means depending on the control plane
  exactly when it is most stressed.
- **Zonal beats regional for chained services.** If each of N regional services in a call chain can route
  to any AZ, a request avoids an impaired AZ with probability \( (2/3)^N \). Keeping the chain inside one AZ
  holds that at 2/3 regardless of depth.
- **Deploy zone by zone.** EC2's zonal deployment calendar means two AZs in a Region receive a given
  deployment on different days.

```mermaid
flowchart LR
    LB["Regional load balancer<br/>health checks"]
    subgraph AZA["AZ a"]
        A1["Fleet at ~66% of tested capacity"]
    end
    subgraph AZB["AZ b"]
        B1["Fleet at ~66% of tested capacity"]
    end
    subgraph AZC["AZ c (impaired)"]
        C1["Fleet failing health checks"]
    end
    LB -->|"50% of traffic"| A1
    LB -->|"50% of traffic"| B1
    LB -.->|"removed, no new launches"| C1
```

*Simplified, based on public posts.*

### Shuffle sharding

Colm MacCárthaigh's [Workload isolation using shuffle-sharding](https://aws.amazon.com/builders-library/workload-isolation-using-shuffle-sharding/):

- With 8 workers and **no sharding**, one bad customer (a poison request, a flood) can take down all 8: 100%
  impact.
- With **regular sharding** into 4 shards of 2 workers, the bad customer takes out one shard: 25% impact.
- With **shuffle sharding**, each customer gets a random pair of the 8 workers. There are
  \( \binom{8}{2} = 28 \) distinct pairs, so the blast radius drops to about 1/28 of customers. Any other
  customer overlaps the bad one on at most one worker and keeps working on the other, as long as the
  client retries against its second worker.

Route 53 uses this at scale: 2,048 virtual name servers, with each customer domain assigned a shuffle shard
of 4. That yields about 730 billion possible shards, and no two domains share more than two name servers,
so an attack on one domain leaves every other domain at least two unaffected name servers.

### Cells

AWS's whitepaper [Reducing the Scope of Impact with Cell-Based Architecture](https://docs.aws.amazon.com/wellarchitected/latest/reducing-scope-of-impact-with-cell-based-architecture/reducing-scope-of-impact-with-cell-based-architecture.html)
(2023) says AWS teams have used cells for more than a decade. A **cell** is a complete, independent copy of
the workload that shares no state with other cells and serves a subset of requests. With 10 cells, a
failure in one leaves 90% of requests unaffected.

- A **partition key** (customer ID, resource ID) assigns work to cells. It should match the natural grain of
  the service so that cross-cell calls are rare.
- A **cell router**, the "thinnest possible layer", maps the key to a cell and does nothing else.
- A **control plane** provisions cells and migrates customers between them.
- **Cap the cell size.** Cells should be big enough for your largest customer, small enough to load test at
  full scale, and large enough for economies of scale. Smaller cells mean a smaller blast radius and fewer
  unknown scaling cliffs. The cost is more cells to operate.

```mermaid
flowchart TB
    C["Clients"] --> RT["Cell router<br/>thinnest possible layer"]
    CP["Control plane<br/>provision, migrate"] -.-> MAP["Partition map<br/>key to cell"]
    RT --> MAP
    RT -->|"customers 1..k"| C1["Cell 1<br/>full stack + own data"]
    RT -->|"customers k+1..m"| C2["Cell 2<br/>full stack + own data"]
    RT -->|"customers m+1..n"| C3["Cell 3<br/>full stack + own data"]
```

*Simplified, based on the AWS whitepaper.* Cells combine well with shuffle sharding and with zone-by-zone,
cell-by-cell deployments. See [Multi-Region and Cell-Based Architecture](../patterns/multi-region-cells.md).

### Avoiding insurmountable queue backlogs

David Yanacek's [Avoiding insurmountable queue backlogs](https://aws.amazon.com/builders-library/avoiding-insurmountable-queue-backlogs/)
explains how queues turn an outage into a long tail of stale work: producers see success while
consumers fall behind. Recovering from a one-hour outage can take about another hour at double capacity.

The countermeasures:

- **Alarm on the age of the oldest message**, not just queue depth. AWS IoT Core even tracks the age at
  *first* delivery attempt so slow subscribers and retries do not mask a system-wide backlog.
- **Prefer freshness (LIFO-ish).** Move old or over-quota messages to a sideline or spillover queue so fresh
  work is processed first, then drain the sideline when you catch up.
- **Isolate tenants.** Lambda's asynchronous invocation uses shuffle sharding over a fixed set of queues:
  each customer hashes to a few queues and each message goes to the least-full one, so a noisy customer's
  backlog mostly stays in its own queues.
- **Drop work that is already obsolete.** If a periodic full sync (anti-entropy) will supersede queued
  deltas, discard deltas older than the last sync.
- **Heartbeat long jobs.** Past the SQS visibility timeout a message is redelivered and two workers do the
  same job. Extend the timeout as you work, like renewing a lease.

### Load shedding

Yanacek's [Using load shedding to avoid overload](https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/)
separates **throughput** (requests sent to you) from **goodput** (requests answered correctly and in time
to be useful). Past an inflection point, latency crosses the client timeout: if median latency equals the
timeout, about half of requests fail and all that work is wasted. Shedding aims for goodput that plateaus
instead of collapsing.

Key techniques:

- **Reject early and cheaply**, at the outermost layer. A stray log line can make rejection costly.
- **Prioritize.** Serve load-balancer health checks first (failing them shrinks the fleet), finish started
  work before new work, and favor humans over crawlers.
- **Propagate deadlines** down the call chain so servers drop requests whose callers have given up, and
  **bound work per request** with pagination.
- **Exclude fast failures from latency metrics.** Shedding 60% of traffic can make median latency look great
  while real users suffer.

The [Rate Limiting](../building-blocks/rate-limiting.md) page covers the admission-control side.

### Constant work

Colm MacCárthaigh's [Reliability, constant work, and a good cup of coffee](https://aws.amazon.com/builders-library/reliability-and-constant-work/)
(2021) describes systems that do the same work no matter what happens. Network Load Balancer nodes fetch
one fixed-size configuration file from S3 every few seconds, even if nothing changed. Route 53 health
checkers send fixed-size result tables padded to maximum capacity. A mass failure creates no surge of
updates, because there is no "busy mode." The cost is waste: negligible for config and health data,
prohibitive for a large web fleet.

## What was clever

- **Turning probability into architecture.** Shuffle sharding gives the same 8 workers 7x better
  isolation just by changing how customers are assigned.
- **Designing out the reactive step.** Static stability and constant work both remove the need to *do
  something* during a failure. Systems most often break in the code path that runs only during
  emergencies, so the most reliable emergency action is none at all.
- **Distrusting the rarely run path**: "how often does this code run in production?" is a sharper test
  than "do we have a backup?"
- **Measuring the right thing**: goodput instead of throughput, oldest-message age instead of depth.
- **Service, not software.** The Dynamo story shows that an excellent system nobody wants to operate loses
  to a simpler one somebody else operates.

## What they got wrong or what changed later

- **The original Dynamo was not widely adopted inside Amazon**, despite its technical success, because of
  the operational burden of running it. DynamoDB (2012) was the correction ([Vogels, 2012](https://www.allthingsdistributed.com/2012/01/amazon-dynamodb.html)).
- **The retail fallback outage (around 2001)** is Amazon's own documented mistake and the origin of its
  anti-fallback stance ([Gabrielson](https://aws.amazon.com/builders-library/avoiding-fallback-in-distributed-systems/)).
- **Skepticism of circuit breakers.** The timeouts article prefers token-bucket retry budgets, because
  breakers add modal behavior that is hard to test and slow to recover.

The two incidents below test the library's advice against AWS's own services.

### October 19–20, 2025: one empty DNS record in us-east-1

AWS's [post-event summary](https://aws.amazon.com/message/101925/) describes three failures in a chain:

1. **DynamoDB became unreachable (11:48 PM to 2:25 AM PDT).** Redundant automation workers ("DNS Enactors")
   apply DNS plans for the regional endpoint. One was delayed, and its check that its plan was newer than
   the active one had gone stale by the time it wrote. It overwrote a newer plan with an old one, and
   another worker's clean-up then deleted that old plan, leaving the endpoint with no IP addresses. The
   automation could not repair that state; people had to.
2. **EC2 launches stayed broken after DynamoDB recovered.** The system that manages physical hosts holds
   leases on them and checks in through DynamoDB. The leases had expired, and re-establishing them all at
   once took longer than the lease timeout, so work was queued again and made no progress: **congestive
   collapse**. Engineers throttled incoming work and restarted hosts selectively. Launches were fully
   normal at 1:50 PM.
3. **Network Load Balancers removed healthy capacity.** New instances came up before their network state
   had propagated, so health checks flapped and automatic AZ failover took good capacity out of service
   until engineers disabled it at 9:36 AM.

Instances that were already running were not affected, which is static stability working as described above.
AWS disabled the DNS automation worldwide until the race was fixed, added a limit on how much capacity one
load balancer may remove on health-check failure, and planned a test of the EC2 recovery path at scale and
throttling based on queue size. What to copy: check freshness **at the moment of the write** (a conditional
write or [fencing token](../building-blocks/distributed-locks.md)), load-test recovery and not just steady
state, and cap what automation can remove.

### March 2026: a regional failure that multi-AZ did not cover

Drone strikes damaged three AWS data centers in the Middle East, impairing two of the three Availability
Zones in the UAE region and a facility in Bahrain ([The Register, 2026](https://www.theregister.com/2026/03/02/amazon_outages_middle_east/)).
In September 2026 AWS told customers it could not restore data held only in one of the UAE zones or only in
the Bahrain region ([InfoQ, 2026](https://www.infoq.com/news/2026/09/aws-middle-east-data-loss/)).
Availability Zones protect against **independent** failures such as power, cooling or a bad deploy. They do
not protect against an event that hits a whole metropolitan area. Data you cannot afford to lose needs a
copy in another region, even if the service itself stays single-region (see
[Multi-Region & Cells](../patterns/multi-region-cells.md)).

## Lessons you can reuse

1. **Set every timeout from a measured percentile** (for example p99.9 of the dependency) plus padding,
   and make sure it covers connection setup, DNS and TLS.
2. **Retry at exactly one layer**, with capped exponential backoff, full jitter and a token-bucket retry
   budget. Do the 3^N amplification math whenever you add a layer.
3. **Make every mutating API idempotent** with a client-supplied token before you allow retries.
4. **Delete fallback paths, or run them all the time.** If you keep one, exercise it in production
   continuously, for example by splitting traffic between both paths.
5. **Provision N+1 at the AZ level** (150% of peak across three AZs) so losing an AZ needs no autoscaling,
   no deploys and no control-plane calls.
6. **Separate control plane from data plane** and make sure the data plane runs on cached or pushed state
   when the control plane is down.
7. **Shuffle-shard multi-tenant fleets** and let clients retry across their shard members. Compute the
   isolation with \( \binom{n}{k} \).
8. **Cellularize when one bad deploy or one bad tenant must not take down everyone.** Keep the router dumb,
   cap the cell size, and deploy one cell at a time.
9. **Alarm on oldest-message age, sideline stale or over-quota work, and drop work that is already
   obsolete.**
10. **Shed load early, cheaply and by priority, and propagate deadlines.** For config and health data,
    push the full state periodically (constant work) instead of deltas on change.

## Where it shows up in interviews

- **"What happens when the database is slow?"** Talk through percentile-based timeouts, single-layer
  retries with jitter and a budget, idempotency keys and load shedding. Naming the 3^N retry storm is a
  strong signal.
- **Multi-tenant designs** ([Notification System](../case-studies/notification-system.md),
  [Job Scheduler](../case-studies/job-scheduler.md)): raise noisy neighbors, then propose per-tenant
  quotas, shuffle sharding or cells.
- **"How do you survive an AZ failure?"** Static stability: pre-provisioned capacity and health checks, not
  "autoscaling will add instances."
- **Queues** ([Distributed Message Queue](../case-studies/distributed-message-queue.md)) and **key-value
  stores** ([Key-Value Store](../case-studies/key-value-store.md)): oldest-message age, and Dynamo's
  trade-offs.

!!! tip "Principal's lens"
    These articles describe **organizational** defaults as much as technical ones. "No fallback," "retry at
    one layer" and "every service is statically stable to an AZ loss" only work if they are written down as
    standards and checked in design reviews. Otherwise, each team rediscovers them after an outage. The
    principal's job is to turn the lesson into a paved road: an SDK with a retry budget built in, a cell
    router library, an alarm template keyed on oldest-message age.

## Check yourself

??? question "Five services call each other in a chain and each retries failed calls 3 times. The bottom service starts failing. What load does it see, and what is the fix?"
    Up to \( 3^5 = 243 \) times the original load, because each layer multiplies the attempts of the layer
    above. The fix is to retry at one layer only (usually the outermost or the SDK), with capped
    exponential backoff, jitter and a token-bucket retry budget, and to have inner layers fail fast.

??? question "Why does Amazon avoid fallback, and what does it do instead?"
    Fallback code runs rarely, so it is poorly tested and can fail or overload something else exactly when
    the system is already stressed. In the retail outage around 2001, a cache-to-database fallback sent all
    web servers to the database at once and took the site down. Amazon instead makes the primary path more
    reliable, pushes data ahead of time, relies on bounded client retries, or converts fallback into
    failover that runs continuously.

??? question "You run in three AZs. How much capacity do you need to be statically stable to losing one AZ?"
    Two AZs must carry 100% of peak, so each AZ needs 50% of peak and the total is 150% of peak: 50%
    over-provisioning, with each AZ running at about 66% of tested capacity in normal operation. You must
    not depend on launching instances during the event.

??? question "With 8 workers, how much better is shuffle sharding with shards of 2 than regular sharding into 4 shards?"
    Regular sharding gives 4 shards, so a bad tenant affects 1/4 of tenants. Shuffle sharding gives
    \( \binom{8}{2} = 28 \) possible pairs, so a bad tenant fully affects only tenants with the identical
    pair, about 1/28. Others overlap on at most one worker and survive by retrying on the other. That is
    7x better with the same hardware.

??? question "Your queue depth looks fine but customers complain that events arrive late. What metric were you missing?"
    The age of the oldest message, and ideally age at first delivery attempt. Depth can be flat while each
    message waits a long time, and retries or slow subscribers can mask a growing backlog. Alarm on age,
    and sideline old or over-quota work so fresh messages are processed first.

## Sources

The Builders' Library links below use their original aws.amazon.com addresses, which now redirect to the
AWS Builder Center.

- Marc Brooker, [Timeouts, retries, and backoff with jitter](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/), Amazon Builders' Library, 2019.
- Jacob Gabrielson, [Avoiding fallback in distributed systems](https://aws.amazon.com/builders-library/avoiding-fallback-in-distributed-systems/), Amazon Builders' Library, 2019.
- Mike Furr, [Static stability using Availability Zones](https://aws.amazon.com/builders-library/static-stability-using-availability-zones/), Amazon Builders' Library, 2019.
- Colm MacCárthaigh, [Workload isolation using shuffle-sharding](https://aws.amazon.com/builders-library/workload-isolation-using-shuffle-sharding/), Amazon Builders' Library, 2019.
- David Yanacek, [Avoiding insurmountable queue backlogs](https://aws.amazon.com/builders-library/avoiding-insurmountable-queue-backlogs/), Amazon Builders' Library, 2019.
- David Yanacek, [Using load shedding to avoid overload](https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/), Amazon Builders' Library, 2019.
- Colm MacCárthaigh, [Reliability, constant work, and a good cup of coffee](https://aws.amazon.com/builders-library/reliability-and-constant-work/), Amazon Builders' Library, 2021.
- AWS, [Reducing the Scope of Impact with Cell-Based Architecture](https://docs.aws.amazon.com/wellarchitected/latest/reducing-scope-of-impact-with-cell-based-architecture/reducing-scope-of-impact-with-cell-based-architecture.html), AWS Well-Architected whitepaper, 2023, including [What is a cell-based architecture?](https://docs.aws.amazon.com/wellarchitected/latest/reducing-scope-of-impact-with-cell-based-architecture/what-is-a-cell-based-architecture.html) and [Cell sizing](https://docs.aws.amazon.com/wellarchitected/latest/reducing-scope-of-impact-with-cell-based-architecture/cell-sizing.html).
- Werner Vogels, [Amazon DynamoDB – a fast and scalable NoSQL database service designed for Internet scale applications](https://www.allthingsdistributed.com/2012/01/amazon-dynamodb.html), All Things Distributed, January 2012.
- Werner Vogels, [A decade of Dynamo](https://www.allthingsdistributed.com/2017/10/a-decade-of-dynamo.html), All Things Distributed, October 2017.
- Werner Vogels, [10 lessons from 10 years of Amazon Web Services](https://www.allthingsdistributed.com/2016/03/10-lessons-from-10-years-of-aws.html), All Things Distributed, 2016.
- AWS, [Summary of the Amazon DynamoDB Service Disruption in the Northern Virginia (US-EAST-1) Region](https://aws.amazon.com/message/101925/), October 2025.
- The Register, [Amazon outages in the Middle East](https://www.theregister.com/2026/03/02/amazon_outages_middle_east/), March 2026, and InfoQ, [AWS Middle East data loss](https://www.infoq.com/news/2026/09/aws-middle-east-data-loss/), September 2026.
- AWS Executive Insights, [Amazon's two-pizza teams](https://aws.amazon.com/executive-insights/content/amazon-two-pizza-team/).
