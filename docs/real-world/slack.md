# Slack

!!! abstract "Why read this"
    Slack's engineering blog documents a company growing out of a classic LAMP stack in public. Four stories
    are worth studying: the **migration from hand-sharded MySQL to Vitess** (2017 to 2020), the
    **real-time messaging tier** of channel servers and gateway servers built on consistent hashing, the
    **job queue redesign** that put Kafka in front of Redis instead of replacing it, and the
    **cellular architecture** migration triggered by an Availability Zone gray failure in 2021. Each one is a
    pattern you can reuse: change the shard key without changing the database, keep stateful servers cheap to
    replace, add a durable buffer before rewriting a system, and make "drain this zone" a one-step operation.

## Context: the problem they faced

Slack began as a LAMP application (Linux, Apache, MySQL, PHP, later Hack). Its original data model had a
simple and powerful assumption: **all of a workspace's data lives on one MySQL shard**
([Slack Engineering, 2020](https://slack.engineering/scaling-datastores-at-slack-with-vitess/)). That
assumption made early growth easy and later growth hard:

- The largest customers outgrew the biggest hardware available for a single shard.
- Load was uneven: a few hot shards next to a mostly underused fleet.
- Products such as Enterprise Grid and Slack Connect share data **across** workspaces, which breaks "one
  workspace, one shard."
- A shard outage took down every workspace on that shard.

At the same time, Slack is real-time. Messages and events must reach every connected member of a channel
across the world quickly, and traffic is shaped by the workday, with peaks around 11am and 2pm local time
and spikes at the top of each hour from reminders and scheduled messages
([Thangudu, 2023](https://slack.engineering/real-time-messaging/)). Slack also commits to a 99.99%
availability SLA, which leaves less than an hour of downtime per year
([Bethea, 2023](https://slack.engineering/slacks-migration-to-a-cellular-architecture/)).

## Key ideas and architecture

### MySQL to Vitess: change the shard key, keep the database

The legacy setup had three MySQL cluster types: workspace-sharded clusters, a metadata cluster mapping
workspace IDs to shards, and a "kitchen sink" cluster for everything else. Each shard had at least two
MySQL instances in different data centers with asynchronous, active-active replication, and the
application did its own routing.

Slack considered building smarter sharding into the application, but storage logic was too tangled with
business logic. It chose **Vitess**, the open-source MySQL sharding system that YouTube originally built,
because Vitess keeps MySQL compatibility while adding a routing layer, resharding workflows, and automated
failover and backups. The migration began in 2017. By December 2020 Vitess served 99% of Slack's MySQL
traffic, at a peak of 2.3 million QPS (about 2M reads and 300K writes), with a median query latency of
2 ms and p99 of 11 ms ([Slack Engineering, 2020](https://slack.engineering/scaling-datastores-at-slack-with-vitess/)).

How they moved tables safely:

1. **Double-write** from the application to both legacy MySQL and Vitess.
2. **Backfill** existing rows with a generic backfill system.
3. **Double-read and diff** in parallel to prove the Vitess tables matched legacy behavior.
4. **Cut over** reads, then writes, one table at a time.

The big win was not Vitess itself but **choosing the shard key per keyspace**. For example, messages could
be sharded by channel instead of by workspace, which removed workspace-level hot spots. When query rates
rose 50% in one week in March 2020, Slack scaled a busy keyspace by resharding it with Vitess's built-in
workflows, which would have been far harder with the old application-managed shards.

```mermaid
flowchart LR
    APP["Webapp<br/>Hack"] --> VTG["VTGate<br/>query routing"]
    VTG -->|"keyspace: by channel"| KS1["Message shards"]
    VTG -->|"keyspace: by user"| KS2["User shards"]
    VTG -->|"keyspace: by workspace"| KS3["Workspace shards"]
    subgraph LEGACY["Legacy, during migration"]
        OLD["Workspace-sharded MySQL<br/>active-active pairs"]
    end
    APP -.->|"double-write, diff reads"| OLD
```

*Simplified, based on public posts. Keyspace names are illustrative; the post gives "by channel for messages"
as its example.*

### Real-time messaging: channel servers and gateway servers

Sameera Thangudu's [Real-time Messaging](https://slack.engineering/real-time-messaging/) (2023) describes
the servers that move messages and events to clients:

- **Channel Servers (CS)** are stateful and in-memory. Each holds recent history for a subset of channels,
  assigned by **consistent hashing** on the channel ID. At peak, a CS host serves about 16 million channels.
- **Gateway Servers (GS)** are stateful and in-memory. They hold each connected client's WebSocket and
  channel subscriptions, and run in multiple regions so clients connect to a nearby one.
- **Admin Servers (AS)** are stateless and connect the Hack webapp backend to the channel servers.
- **Presence Servers (PS)** track who is online. Users are hashed to PS hosts, and clients get presence
  updates only for users visible on screen.
- **CHARMs** manage the consistent hash ring and replace an unhealthy CS in under 20 seconds. **Consul**
  handles service discovery, and **Envoy** at the edge terminates TLS and forwards WebSockets to gateways.

```mermaid
sequenceDiagram
    participant C1 as Sender client
    participant W as Webapp API
    participant AS as Admin server
    participant CS as Channel server
    participant GS as Gateway servers
    participant C2 as Member clients
    C1->>W: Post message
    W->>AS: Forward message
    AS->>CS: Route by hash of channel ID
    CS->>GS: Fan out to every subscribed gateway, all regions
    GS->>C2: Push over WebSocket
```

*Simplified, based on public posts.*

Transient events such as typing indicators are not persisted and take a shorter path: client to gateway to
channel server to gateways to clients. Slack reports global delivery in about
500 ms. If a CS dies, only the channels hashed to it see extra latency, for less than 20 seconds while
CHARMs swap in a replacement. A regional problem is handled by draining gateways so users reconnect to the
nearest healthy region.

The design keeps **state where it is cheap to rebuild**: channel servers hold recent, reconstructable state
and can be replaced quickly. The durable copy lives in the database.

### Job queue: put Kafka in front of Redis

Slack runs a lot of work asynchronously: message posting side effects, push notifications, billing and
more. On peak days in 2017 the job queue handled over 1.4 billion jobs, peaking at 33,000 jobs per second
([Yadav et al., 2017](https://slack.engineering/scaling-slacks-job-queue/)).

The original queue was Redis. The webapp hashed each job to a Redis host, and workers polled Redis, moved
jobs to an in-flight list, and ran them. An outage exposed the flaw: database contention slowed job
execution, the queue grew until **Redis ran out of memory**, and because dequeuing also needs free memory,
the queue stayed jammed even after the database recovered. Other problems: dequeue cost grew with queue
length, adding workers added polling load to an already struggling Redis, and every client connected to
every Redis instance.

Instead of replacing Redis, Slack added **Kafka in front of it**:

- **Kafkagate**, a stateless Go service, accepts jobs over HTTP and writes them to Kafka. It waits only for
  the partition leader's acknowledgment, favoring availability, and prefers brokers in its own AZ.
- **JQRelay**, a stateless Go service, reads each topic and writes jobs into the matching Redis cluster,
  advancing Kafka offsets only after Redis accepts them. Rate limits stored in Consul let operators slow the
  relay during incidents.
- Kafka buffers producers during a backlog, so Redis can never be flooded beyond what the relay lets
  through.

```mermaid
flowchart LR
    WEB["Webapp<br/>enqueue"] -->|"HTTP"| KG["Kafkagate<br/>Go, stateless"]
    KG --> KF["Kafka<br/>16 brokers, 32 partitions per topic"]
    KF --> JR["JQRelay<br/>one per topic, rate limited"]
    JR --> RD["Redis job queues<br/>unchanged"]
    RD --> WK["Worker pools<br/>unchanged"]
```

*Simplified, based on public posts.*

The rollout was cautious: double-write jobs to old and new paths with the relay in shadow mode, count jobs
at each hop, send heartbeat canaries to every partition every minute, run internally for weeks, then move
job types one at a time. Failure tests covered broker kills, AZ failures, unclean leader elections and full
cluster restarts.

### Cellular architecture: drain an AZ in minutes

On June 30, 2021, a network link between one us-east-1 AZ and the others began failing intermittently.
Slack's servers disagreed about which backends were healthy, a **gray failure**, and users saw errors even
though the fault was confined to one AZ ([Bethea, 2023](https://slack.engineering/slacks-migration-to-a-cellular-architecture/)).
The response was a roughly 1.5-year migration of the most critical user-facing services to a cellular
design:

- **Each AZ is a cell.** Services are **siloed**: a siloed service receives traffic only from its own AZ and
  calls only backends in its own AZ. In effect, each service becomes one virtual service per AZ.
- **Drain at the edge.** Edge load balancers run Envoy, configured by Slack's own xDS control plane. Setting
  an AZ's weight to zero sends new requests to other AZs while in-flight requests finish. With no new
  traffic, the AZ's internal services go quiet.
- **Design goals for drains**: remove most traffic within **5 minutes** (to fit the 99.99% SLA), cause no
  user-visible errors, allow changes in steps as small as **1%**, and depend on nothing inside the AZ being
  drained.
- **Why siloing instead of smarter clients?** Slack's services are written in Hack, Go, Java and C++.
  Teaching every client library in four languages to detect and avoid a bad AZ would have been slow and
  inconsistent, so they made the decision once, at the edge.

```mermaid
flowchart TB
    EDGE["Edge Envoy<br/>per-AZ weights"]
    subgraph AZ1["AZ 1 cell"]
        W1["Webapp"] --> B1["Backends"]
    end
    subgraph AZ2["AZ 2 cell"]
        W2["Webapp"] --> B2["Backends"]
    end
    subgraph AZ3["AZ 3 cell (drained)"]
        W3["Webapp"] --> B3["Backends"]
    end
    EDGE -->|"50%"| W1
    EDGE -->|"50%"| W2
    EDGE -.->|"0%"| W3
    DB["Vitess<br/>one primary per shard, cross-AZ"]
    B1 --> DB
    B2 --> DB
```

*Simplified, based on public posts.* Not everything can be siloed. The post notes that Vitess, Slack's main
datastore, needs a single available primary per shard to stay strongly consistent, so a shard's primary
serves requests from every AZ. Slack deferred the details of non-siloed services to a later post.

## What was clever

- **Decoupling the shard key from the tenant.** Vitess let Slack shard each keyspace by its natural access
  key (channel, user) instead of forcing everything into "one workspace, one shard."
- **Proving equivalence before cutover.** Double-writes plus parallel double-read diffing turn a database
  migration into a measurable process instead of a leap of faith.
- **Additive, not replacement, redesign.** Putting Kafka in front of Redis fixed the failure mode (unbounded
  memory growth) while leaving the enqueue API, Redis queues and workers untouched.
- **Consistent hashing for stateful real-time servers**, with fast automated replacement, so a node failure
  is a short, partial latency bump instead of an outage.
- **A generic mitigation.** An AZ drain works before you understand the root cause, which is exactly when
  gray failures hurt most. The post notes that human judgment can detect gray failures faster than
  automation, so the drain must be easy for a person to trigger.

## What they got wrong or what changed later

- **"All of a workspace on one shard" did not survive large customers or cross-workspace products.** It took
  about three years (2017 to 2020) to move to Vitess ([Slack Engineering, 2020](https://slack.engineering/scaling-datastores-at-slack-with-vitess/)).
- **A Redis-only job queue had no protection against memory exhaustion.** One database slowdown jammed the
  queue until operators intervened ([Yadav et al., 2017](https://slack.engineering/scaling-slacks-job-queue/)).
  Even the fix had sharp edges: Go and PHP JSON encoders escaped characters differently, so the same job
  could serialize differently in the two runtimes.
- **Multi-AZ was not the same as AZ-fault-tolerant.** In June 2021 a fault confined to one AZ still caused
  user-facing errors. The post describes components disagreeing about which backends were healthy; our
  reading (not stated in the post) is that requests could still traverse AZs, so a sick AZ touched
  everyone. Cells and edge drains were the correction ([Bethea, 2023](https://slack.engineering/slacks-migration-to-a-cellular-architecture/)).

## Lessons you can reuse

1. **Pick shard keys per table or keyspace from access patterns**, not one tenant key for everything, once
   cross-tenant features appear.
2. **Migrate datastores with double-write, backfill, diffed double-reads, then cutover**, one table at a
   time, with the old path still available.
3. **Prefer a sharding layer that can reshard online** (Vitess, or an equivalent) over hand-rolled
   application routing.
4. **Keep real-time servers stateful but disposable**: in-memory state that can be rebuilt, consistent
   hashing for placement, and an automated replacer with a time target (Slack's is under 20 seconds).
5. **Bound every queue's memory with a durable buffer and a rate-limited relay** so a slow consumer causes
   delay, not data loss or a jam.
6. **Change systems additively.** Put the new component in front of the old one, run it in shadow mode,
   count items at every hop, and migrate traffic by type.
7. **Treat each AZ as a cell**: keep request paths inside one AZ, control traffic at the edge with weights,
   and make "drain this AZ" a fast, partial, reversible operation that needs nothing from the AZ being
   drained.
8. **Derive drain targets from your SLA.** 99.99% means under an hour a year, so mitigation must work in
   minutes.

## Where it shows up in interviews

- **"Design Slack / a chat system"**: describe gateway servers holding WebSockets, channel servers chosen by
  consistent hashing of channel ID, fan-out to subscribed gateways across regions, and presence that updates
  only visible users. See [Chat System](../case-studies/chat-system.md) and
  [Partitioning and Consistent Hashing](../building-blocks/partitioning.md).
- **"Your database is at its limit"**: Vitess-style resharding, choosing keys per access pattern, and the
  double-write/diff migration path. See [Relational Databases](../building-blocks/databases-relational.md).
- **Queues and backpressure**: Kafka as a durable buffer in front of a fast but memory-bound store. See
  [Queues, Pub/Sub and Logs](../building-blocks/messaging.md) and
  [Distributed Job Scheduler](../case-studies/job-scheduler.md).
- **"How do you handle an AZ failure?"**: siloed cells, edge traffic weights and drain targets tied to the
  SLA. See [Multi-Region and Cell-Based Architecture](../patterns/multi-region-cells.md) and
  [Failure Modes and Detection](../distributed/failure-modes.md) for gray failures.

!!! tip "Principal's lens"
    None of Slack's big changes were rewrites. Vitess kept MySQL, the job queue kept Redis and its workers,
    and the cellular migration kept the services and changed how traffic reaches them. Each project found
    the **smallest change that removes the failure mode** and made it measurable with diffs, hop counts or
    drain graphs. In a design review, ask "what is the minimum change that makes this failure impossible or
    containable?" before asking "what would we build from scratch?"

## Check yourself

??? question "Why did 'all of a workspace's data on one shard' stop working for Slack?"
    The largest workspaces outgrew the biggest available hardware, load concentrated on hot shards while
    others sat idle, a shard outage took down every workspace on it, and products like Enterprise Grid and
    Slack Connect needed data shared across workspaces. Vitess let Slack shard each keyspace by a better key,
    such as channel ID for messages.

??? question "How did Slack verify that Vitess tables behaved like the legacy ones before cutting over?"
    The application double-wrote to both systems, a backfill system copied existing rows, and parallel
    double-reads compared results from legacy MySQL and Vitess so differences could be found and fixed
    before switching traffic.

??? question "In Slack's real-time tier, what happens when a channel server dies?"
    Only the channels hashed to that server are affected. CHARMs, which manage the consistent hash ring,
    replace the unhealthy host with one ready to serve in under 20 seconds. During that window those
    channels see higher delivery latency.

??? question "Why did Slack put Kafka in front of Redis instead of replacing Redis?"
    The failure mode was Redis running out of memory during a backlog, which jammed both enqueue and
    dequeue. A durable Kafka buffer with a rate-limited relay bounds what reaches Redis, while keeping the
    existing enqueue interface, Redis queues and workers unchanged. That is lower risk than a rewrite and
    a one-way migration.

??? question "What are the requirements for Slack's AZ drain, and why does it happen at the edge?"
    Remove most traffic within 5 minutes, cause no user-visible errors, allow 1% steps, and depend on
    nothing inside the drained AZ. Doing it at the edge with Envoy weights, combined with siloed services
    that only call backends in their own AZ, avoids changing client libraries in four languages and lets
    the AZ's internal services go quiet once new requests stop.

## Sources

- Arka Ganguli, Guido Iaquinti, Maggie Zhou and Rafael Chacón, [Scaling Datastores at Slack with Vitess](https://slack.engineering/scaling-datastores-at-slack-with-vitess/), Slack Engineering, December 2020.
- Sameera Thangudu, [Real-time Messaging](https://slack.engineering/real-time-messaging/), Slack Engineering, April 2023.
- Saroj Yadav, Matthew Smillie, Mike Demmer and Tyler Johnson, [Scaling Slack's Job Queue](https://slack.engineering/scaling-slacks-job-queue/), Slack Engineering, December 2017.
- Cooper Bethea, [Slack's Migration to a Cellular Architecture](https://slack.engineering/slacks-migration-to-a-cellular-architecture/), Slack Engineering, August 2023.
- [Vitess documentation](https://vitess.io/docs/), for VTGate, keyspaces and resharding concepts.
