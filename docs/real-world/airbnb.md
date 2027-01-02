# Airbnb

!!! abstract "Why read this"
    Airbnb's engineering blog documents a full move from a Ruby on Rails monolith ("Monorail") to a
    service-oriented architecture (SOA) with more than 1,000 services, and it is unusually specific about
    *how* it moved: shadow traffic, comparison of old and new results, generated service clients, and a
    payments team that chose to redesign rather than port. The most reusable artifact is **Orpheus**, a small
    idempotency library that keeps a distributed payments system from charging a guest twice. The data side
    adds two tools now used across the industry: **Airflow**, which made pipelines code, and **Minerva**, a
    metrics layer built because different teams were reporting different numbers for the same question. Read
    this page for migration technique, idempotent workflows over unreliable networks, and why "one definition
    of each metric" is an architecture problem.

## Context: the problem they faced

**A monolith that stopped scaling with headcount.** At QCon San Francisco 2018, Jessica Tai described
Monorail and why Airbnb left it: engineering grew from about 200 engineers in 2015 to about 1,000, deploys
became harder to coordinate, and engineers were blocked from deploying an average of 15 hours a week because
of reverts and rollbacks ([InfoQ, 2019](https://www.infoq.com/news/2019/02/airbnb-monolith-migration-soa/)).
The bottleneck was not CPU; it was the shared deploy train.

**Services need plumbing before they need features.** Airbnb's 2013 SmartStack post lays out the first
problem every SOA hits: with many small server pools, how does traffic find healthy backends, and how do you
take a backend out without breaking callers ([Serebryany and Rhoads, 2013](https://medium.com/airbnb-engineering/smartstack-service-discovery-in-the-cloud-4b8a080de619))?
By 2017, a second problem had appeared: writing a new Java service meant hand-writing Ruby and Java clients,
metrics, retries and context propagation, so "under time pressure", engineers and managers avoided creating
services at all ([Guo et al., 2017](https://medium.com/airbnb-engineering/building-services-at-airbnb-part-1-c4c1d8fa811b)).

**Money moves across many services.** Once payments were split into services that call each other and
external processors, every user action became a distributed transaction. The 2019 payments post states the
requirement plainly: if a request to move money is sent many times, money must move at most once, because the
alternative is double payouts to hosts or double charges to guests
([Chew and Khisti, 2019](https://medium.com/airbnb-engineering/avoiding-double-payments-in-a-distributed-payments-system-2981f6b070bb)).

## Key ideas and architecture

### SmartStack: service discovery out of the application

Before SmartStack, Airbnb's Java services registered themselves in ZooKeeper using Twitter Commons, and
Ruby clients needed a hand-written ZooKeeper pool that, in the post's words, was not well hardened and caused
outages when ZooKeeper was down. The post also rejects plain DNS (polling, propagation delay, clients that
cache resolution at startup) and a central load balancer tier (a single point of failure that itself has to
be discovered) ([Serebryany and Rhoads, 2013](https://medium.com/airbnb-engineering/smartstack-service-discovery-in-the-cloud-4b8a080de619)).

SmartStack moved discovery into two sidecar processes on every machine:

- **Nerve** runs health checks for the local service (every HTTP app exposes `/health`) and registers or
  removes an ephemeral node in ZooKeeper.
- **Synapse** watches ZooKeeper and writes the config of a **local HAProxy**. Applications talk to
  `localhost`; HAProxy picks the backend, with its own health checks, retries, timeouts and queueing.

```mermaid
flowchart LR
    subgraph HOSTA["Host running service A"]
        A["Service A"] -->|"localhost"| HP["HAProxy"]
        SY["Synapse"] -->|"writes config"| HP
    end
    ZK["ZooKeeper"] -->|"watch"| SY
    subgraph HOSTB["Host running service B"]
        NV["Nerve<br/>health checks"] -->|"ephemeral node"| ZK
        B["Service B"]
        NV -.->|"checks /health"| B
    end
    HP -->|"request"| B
```

*Simplified, based on public posts ("SmartStack: Service Discovery in the Cloud", 2013).*

The important property: if Synapse dies, HAProxy keeps routing with its last config; if ZooKeeper is
unreachable, existing routes keep working. Discovery is on the control path, not the request path. This is
the same split that service meshes later formalized (see
[API Gateway, Service Discovery & Mesh](../building-blocks/gateway-discovery.md)).

### SOA tenets and how the monolith was taken apart

Tai's talk lists four tenets Airbnb set before migrating ([InfoQ, 2019](https://www.infoq.com/news/2019/02/airbnb-monolith-migration-soa/)):

1. A service owns both reads and writes to its data; others go through its API.
2. A service addresses one specific concern, without becoming a "distributed monolith".
3. Shared functionality lives in shared services and libraries, not duplicated.
4. Data mutations are published as standard events.

The migration technique matters more than the tenets. Reads were moved by sending a small share of traffic
(starting at 1%) to the new service, comparing its responses with Monorail's, and raising the share until the
comparison was clean at 100%. Writes went to a **shadow database** first, and the team compared production
and shadow data. A custom ActiveRecord adapter redirected database calls to services so product code did not
change, and production traffic was replayed against staging with Diffy. Tai reported less rollback downtime
and page loads up to 10x faster ([InfoQ, 2019](https://www.infoq.com/news/2019/02/airbnb-monolith-migration-soa/)).

### Making services cheap: a Thrift service IDL

The 2017 "Building Services" post describes the fix for "services are too expensive to write". Rather than
replace the Dropwizard HTTP stack with gRPC or raw Thrift, which the team judged too disruptive, Airbnb added
a **Thrift IDL** to Dropwizard and switched the wire format from JSON-over-HTTP to Thrift-over-HTTP (JSON
still accepted for older callers and debugging). From one `.thrift` file the build generates server
boilerplate and Java and Ruby **RPC clients** with standard metrics, request-context propagation, mTLS,
retries, timeouts and circuit breakers. Airbnb estimated this saved 2 to 3 weeks of engineering time per Java
service, with some new services going from inception to production traffic in three weeks
([Guo et al., 2017](https://medium.com/airbnb-engineering/building-services-at-airbnb-part-1-c4c1d8fa811b)).

The lesson is general: the cost of a microservice is mostly the cross-cutting plumbing. If the platform
generates it, teams will split along domain lines; if not, they will keep adding to the monolith. See
[Monoliths, Microservices & DDD](../patterns/microservices.md).

### Orpheus: idempotency for payments

Orpheus is a library, not a service. The authors rejected a standalone idempotency service because it would
add latency and "suffer from the same problems it was originally intended to solve"
([Chew and Khisti, 2019](https://medium.com/airbnb-engineering/avoiding-double-payments-in-a-distributed-payments-system-2981f6b070bb)).
Its design has five parts:

**1. Three phases, with a strict rule about mixing I/O.** Every request is split into:

- **Pre-RPC**: record the request details in the database.
- **RPC**: call the downstream service or payment processor over the network.
- **Post-RPC**: record the result, including whether a failure is retryable.

Two ground rules: no network calls in the Pre-RPC and Post-RPC phases, and no database work in the RPC phase.
Pre-RPC and Post-RPC each run in a single database transaction that combines the library's bookkeeping with
the application's writes (composed with Java lambdas). The post says network calls inside transactions had
caused connection pool exhaustion and degraded performance.

**2. A lease per idempotency key.** Each request takes a row-level lock on its key, which acts as a lease
with an expiry. A duplicate (double click, aggressive retry) cannot proceed while the lease is held. The
rule of thumb is a lease longer than the RPC timeout, so a slow call cannot be retried while still in flight.

**3. Retryable vs non-retryable errors.** Network and infrastructure failures (5xx) are retryable;
validation errors (4xx, such as refunding a refund) are not. Getting this wrong cuts both ways: a transient
error marked non-retryable fails a payment forever, and a non-retryable error marked retryable can cause a
double payment.

**4. Recorded responses.** When a request reaches a final state, the response is stored, so a retry gets the
same answer without re-executing. The table grows with traffic, and deleting rows too early weakens the
guarantee.

**5. Idempotency data only on the primary.** The post walks through the failure: the payment succeeds, the
client misses the response and retries, the retry reads a lagging replica, finds no record, and charges
again. So Orpheus reads and writes idempotency data only on the primary, and scales by **sharding the
primary by idempotency key**, which has high cardinality and even distribution.

```mermaid
sequenceDiagram
    participant C as Client service
    participant S as Payments service with Orpheus
    participant DB as Sharded primary DB
    participant P as Payment processor
    C->>S: charge, idempotency key K
    S->>DB: take lease on K, record request (one transaction)
    S->>P: RPC, no DB transaction open
    P-->>S: success
    S->>DB: record response, release lease (one transaction)
    S--xC: response lost in network
    C->>S: retry charge, same key K
    S->>DB: read K on primary
    DB-->>S: final response already recorded
    S-->>C: same success, no second charge
```

*Simplified, based on public posts ("Avoiding Double Payments in a Distributed Payments System", 2019).*

The client has duties too: generate a unique key per new request and reuse it on retries, persist the key
before calling, never change the payload between retries, and retry with exponential backoff and jitter. Key
choice sets the semantics. A random UUID gives **request-level** idempotency; a deterministic key such as
`payment-1234-refund` gives **entity-level** idempotency, so a given refund can happen only once however many
requests arrive. Airbnb reported five nines (99.999%) of payment consistency while annual payment volume
doubled ([Chew and Khisti, 2019](https://medium.com/airbnb-engineering/avoiding-double-payments-in-a-distributed-payments-system-2981f6b070bb)).
Compare with Stripe's public idempotency-key design on the [Stripe](stripe.md) page and the
[Payment System](../case-studies/payment-system.md) case study.

### Payment orchestration: redesign, not port

The 2022 orchestration post describes what the payments organization built on top of Orpheus
([Ross et al., 2022](https://medium.com/airbnb-engineering/rebuilding-payment-orchestration-at-airbnb-341d194a781b)):

- **Workflows as DAGs of idempotent steps.** Each major workflow is a directed acyclic graph of retryable
  steps, which keeps orchestration eventually consistent with the payment gateway and product fulfillment.
- **At-least-once delivery made exactly-once.** Services exchange events over a Kafka-based bus; consumers
  use the idempotency framework, so redelivered events have no extra effect.
- **Product-agnostic models.** The old models were tied to stays; the new orchestration is built around a
  generic *bill*, so Experiences and new products reuse the same flows.
- **Immutability.** Events are append-only, and a change to a booking (say, an extra night) creates a new
  *version* of the payment plan rather than editing the old one, which gives a complete audit history.

The migration ran in four phases (Pricing, Payouts, Bookings, Data Migration). Stay bookings alone were split
into more than 30 milestones. New bookings went to the new system when eligible; existing bookings finished
their lifecycle in the monolith until the final phase, so **two payment systems ran in parallel** for almost
the whole migration. A translation layer gave clients one data model regardless of which system held the
data, and asynchronous "matchup" jobs compared old and new results.

```mermaid
flowchart LR
    NB["New booking"] --> EL{"Eligible for<br/>new system?"}
    EL -->|"yes"| SOA["New payment orchestration<br/>DAG of idempotent steps"]
    EL -->|"no"| MONO["Legacy monolith payments"]
    SOA --> TL["Translation layer<br/>one unified data model"]
    MONO --> TL
    TL --> CL["Client services"]
    SOA -.-> MJ["Matchup jobs<br/>compare old and new"]
    MONO -.-> MJ
```

*Simplified, based on public posts ("Rebuilding Payment Orchestration at Airbnb", 2022).*

### Airflow and Minerva: pipelines as code, metrics as a platform

**Airflow** was announced as open source in June 2015. Its premise: batch jobs with schedules and
dependencies form a DAG, internal schedulers grow reactively and lag a generation behind, and the people
writing pipelines are often not software engineers. Pipelines are authored in Python ("configuration as
code"), with a scheduler that starts ready tasks, workers that run them through pluggable executors (Celery
among them), a metadata database (MySQL or Postgres) holding task state, a CLI for backfills and a web UI
([Beauchemin, 2015](https://medium.com/airbnb-engineering/airflow-a-workflow-management-platform-46318b977fd8)).
See [Distributed Job Scheduler](../case-studies/job-scheduler.md).

**Minerva** came from a trust problem. Airbnb built a set of `core_data` tables, then derived tables
multiplied on top of them with no way to tell whether a similar table existed, lineage became impossible to
track, and fixes upstream did not reliably reach downstream jobs. When the CEO asked a question such as which
city had the most bookings last week, Data Science and Finance sometimes gave different answers
([Chang et al., 2021](https://medium.com/airbnb-engineering/how-airbnb-achieved-metric-consistency-at-scale-f23cc53dea70)).
Minerva's answer is "define metrics once, use them everywhere":

- Metric and dimension definitions live in one Git repository, with code review, static validation and test
  runs.
- Minerva joins certified fact and dimension tables, computes aggregates, and serves them through one API to
  dashboards (Superset), the experimentation framework and executive reporting.
- Definitions are version-controlled, and major changes trigger automatic **backfills**.
- It runs on Airflow for orchestration, Hive and Spark for compute, and Presto and Druid for consumption.

By 2021 it held more than 12,000 metrics and 4,000 dimensions from more than 200 data producers
([Chang et al., 2021](https://medium.com/airbnb-engineering/how-airbnb-achieved-metric-consistency-at-scale-f23cc53dea70)).
See [Data Pipelines](../patterns/data-pipelines.md).

## What was clever

- **Comparing before switching.** Percentage rollouts with response comparison, shadow writes and traffic
  replay turned a risky rewrite into a measurable one.
- **Discovery off the request path.** A local HAProxy kept routing even when the registry or the sidecar was
  down.
- **Generating the boring parts.** One IDL produced clients with retries, mTLS and metrics, which made the
  right architecture the cheap one.
- **Splitting work around I/O.** Orpheus's "no network inside a transaction, no database during the network
  call" rule makes every failure point recoverable.
- **Treating metric definitions as code.** Review, versioning and automatic backfills applied to business
  definitions, not just pipelines.

## What they got wrong or what changed later

- **SmartStack gave way to a service mesh.** In 2019 Airbnb began moving to **AirMesh**, built on Istio, after
  SmartStack hit scaling limits; by early 2023 over 90% of production traffic had moved
  ([Zhu, 2023](https://airbnb.tech/?p=284)). In 2025 the mesh covered tens of thousands of pods plus
  thousands of VMs and tens of millions of requests per second at peak. Upgrades run old and new control
  planes side by side and shift workloads by percentage
  ([Panchal, 2025](https://airbnb.tech/uncategorized/seamless-istio-upgrades-at-scale/)). The sidecar idea
  survived; the homegrown control plane did not.
- **The first discovery approach.** In-app ZooKeeper registration was language-specific, hard to debug, and
  caused outages when ZooKeeper failed ([Serebryany and Rhoads, 2013](https://medium.com/airbnb-engineering/smartstack-service-discovery-in-the-cloud-4b8a080de619)).
- **Services were initially too expensive to build.** Untyped JSON APIs, hand-written clients and missing
  contract checks had caused production incidents before the service IDL
  ([Guo et al., 2017](https://medium.com/airbnb-engineering/building-services-at-airbnb-part-1-c4c1d8fa811b)).
- **Payment models were tied to one product.** Coupling to stays made Experiences and new features
  expensive. The redesign fixed that, but the authors state that it made the migration take longer than a
  one-to-one port, that teams often had to build features twice, and that long parallel operation slowed
  iteration ([Ross et al., 2022](https://medium.com/airbnb-engineering/rebuilding-payment-orchestration-at-airbnb-341d194a781b)).
- **Orpheus has known costs.** Developers must split calls into three phases, classify every exception
  correctly, and manage a response table that grows with traffic. The post lists improvements still wanted,
  such as request-payload matching on retries ([Chew and Khisti, 2019](https://medium.com/airbnb-engineering/avoiding-double-payments-in-a-distributed-payments-system-2981f6b070bb)).
- **The data warehouse grew without governance** until `core_data` derivatives eroded trust, which led to
  Minerva ([Chang et al., 2021](https://medium.com/airbnb-engineering/how-airbnb-achieved-metric-consistency-at-scale-f23cc53dea70)).
- **Deployment tooling built for the monolith did not fit SOA.** By 2022 Airbnb had 1,000+ services and
  replaced its in-house Deployboard with Spinnaker, partly for automated canary analysis, and worried
  explicitly about a "long tail" of services stuck on the old system
  ([Vanderhaeghe and Maheshwari, 2022](https://medium.com/airbnb-engineering/continuous-delivery-at-airbnb-6ac042bc7876)).

## Lessons you can reuse

1. **Migrate reads by comparison and writes by shadowing.** Send a small share of traffic to the new path,
   diff the results automatically, and increase only when the diff is clean.
2. **Make the platform generate clients, metrics and resilience policies.** If every team writes its own
   retries and timeouts, some will be wrong.
3. **Keep service discovery out of the request path.** A local proxy with last-known-good config survives
   registry outages.
4. **Never hold a database transaction open across a network call.** Record intent, call, record outcome:
   three steps, each recoverable.
5. **Store idempotency state where reads are strongly consistent.** A replica read can turn a retry into a
   duplicate charge. Shard by idempotency key to scale.
6. **Classify errors as retryable or not, on purpose, and default to non-retryable for money.** Then retry
   with backoff and jitter on the client.
7. **Choose request-level or entity-level idempotency deliberately.** A deterministic key can make a business
   action happen at most once, not just a request.
8. **Plan the cost of running two systems.** Phases with small milestones, a translation layer for clients,
   and matchup jobs shorten and de-risk the parallel period.
9. **Give each business metric exactly one owned, versioned definition.** Consistency of numbers is a
   platform property, not a discipline problem.

## Where it shows up in interviews

- **"Design a payment system"**: idempotency keys, leases, recorded responses, retryable errors, and why
  idempotency data cannot live on a replica. See [Payment System](../case-studies/payment-system.md) and
  [Digital Wallet](../case-studies/digital-wallet.md).
- **"How would you split this monolith?"**: ownership tenets, strangler-style routing, shadow traffic and
  comparison, and the cost of dual systems. See [Monoliths, Microservices & DDD](../patterns/microservices.md).
- **"Design a workflow or job scheduler"**: DAGs, a metadata database, executors, backfills. See
  [Distributed Job Scheduler](../case-studies/job-scheduler.md).
- **Exactly-once questions**: the strong answer is at-least-once delivery plus idempotent consumers, which is
  exactly what Airbnb's payment events do.
- **Service discovery**: client-side vs server-side discovery and sidecars. See
  [API Gateway, Service Discovery & Mesh](../building-blocks/gateway-discovery.md).

## Check yourself

??? question "Why does Orpheus forbid network calls inside the Pre-RPC and Post-RPC database transactions?"
    A network call can take seconds or hang, holding a database connection and locks the whole time; under
    load that exhausts the connection pool. It also makes failures ambiguous: if the process dies mid
    transaction after the remote side acted, you cannot tell what happened. Keeping I/O separate means each
    database step either commits or does not, and the network step is safe to retry because it is idempotent.

??? question "A payment succeeded, the client timed out and retried, and the guest was charged twice. Idempotency keys were used. What is a likely cause?"
    The retry read idempotency state from a lagging replica, did not see the recorded result, and executed
    again. Airbnb avoids this by reading and writing idempotency data only on the primary. Other causes: the
    client generated a new key for the retry, or the lease expired before the first RPC finished (lease
    shorter than the RPC timeout).

??? question "When would you use a deterministic idempotency key instead of a random UUID?"
    When the business rule is "this action may happen once per entity", not "this request may happen once".
    For example, `payment-1234-refund` guarantees one refund for payment 1234 even if two different requests
    ask for it. A random UUID would allow two refunds from two separate requests.

??? question "Why did SmartStack use a local HAProxy instead of a central load balancer?"
    A central tier is a single point of failure and must itself be discovered, often via DNS, which brings
    back the problems it was meant to solve. A local proxy is always at localhost, keeps working with its last
    config if the registry or Synapse fails, and gives per-host logs and health checks.

??? question "What problem did Minerva solve that a better data warehouse schema alone would not?"
    Different teams computed the same metric from different tables with different logic, so answers
    diverged. A schema does not prevent that; a single reviewed, versioned definition per metric, computed
    once and served to every tool through one API, does. Versioning plus automatic backfills keeps history
    consistent when a definition changes.

## Sources

- Serebryany and Rhoads (2013). [SmartStack: Service Discovery in the Cloud](https://medium.com/airbnb-engineering/smartstack-service-discovery-in-the-cloud-4b8a080de619).
- Beauchemin (2015). [Airflow: a workflow management platform](https://medium.com/airbnb-engineering/airflow-a-workflow-management-platform-46318b977fd8).
- Guo, Lin and Guan (2017). [Building Services at Airbnb, Part 1](https://medium.com/airbnb-engineering/building-services-at-airbnb-part-1-c4c1d8fa811b).
- InfoQ (2019). [Airbnb's Migration from Monolith to Services](https://www.infoq.com/news/2019/02/airbnb-monolith-migration-soa/), reporting Jessica Tai's QCon San Francisco 2018 talk; the talk itself: [The Great Migration: from Monolith to Service-Oriented](https://www.infoq.com/presentations/airbnb-soa-migration/).
- Chew and Khisti (2019). [Avoiding Double Payments in a Distributed Payments System](https://medium.com/airbnb-engineering/avoiding-double-payments-in-a-distributed-payments-system-2981f6b070bb).
- Chang et al. (2021). [How Airbnb Achieved Metric Consistency at Scale](https://medium.com/airbnb-engineering/how-airbnb-achieved-metric-consistency-at-scale-f23cc53dea70).
- Ross et al. (2022). [Rebuilding Payment Orchestration at Airbnb](https://medium.com/airbnb-engineering/rebuilding-payment-orchestration-at-airbnb-341d194a781b).
- Vanderhaeghe and Maheshwari (2022). [Continuous Delivery at Airbnb](https://medium.com/airbnb-engineering/continuous-delivery-at-airbnb-6ac042bc7876).
- Zhu (2023). [Improving Istio Propagation Delay](https://airbnb.tech/?p=284).
- Panchal (2025). [Seamless Istio Upgrades at Scale](https://airbnb.tech/uncategorized/seamless-istio-upgrades-at-scale/).
