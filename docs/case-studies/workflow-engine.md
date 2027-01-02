# Design a Workflow Orchestration Engine

!!! abstract "The problem in one minute"
    Build a durable execution engine like Temporal, Cadence or AWS Step Functions. Developers write a
    business process ("reserve stock, charge the card, wait up to 3 days for shipment, then email the
    receipt, and undo everything if a step fails for good") as ordinary code or a state machine. The
    engine makes that process **survive crashes, deploys and outages lasting days**: it records every
    step in a durable **event history**, rebuilds in-flight state by **replaying** that history, retries
    failed steps on a policy, and fires timers that may be months away. The core idea is to split work
    into two kinds. **Workflow code** must be deterministic: it is re-run on every replay, but its effect
    on workflow state is exactly-once, because that state is derived from an append-only log.
    **Activities**, the side effects on the outside world, are
    at-least-once, so they must be idempotent. The main trade-offs: you accept constraints on how workflow
    code may be written, and a write-heavy, sharded persistence layer. In return, application teams stop
    hand-building state machines, retry tables, cron sweepers and outbox relays for every long process.

## 1. Clarify the problem

"Workflow engine" names at least three different products. Pin down which one you are building before
drawing boxes. The [job scheduler](job-scheduler.md) case study covers time-based triggers ("run this
at 02:00"). Airflow-style DAG schedulers run batch data pipelines. This page is about **durable
execution** of long-running business processes.

| Question you ask | Assumed answer | Why it matters |
| --- | --- | --- |
| Code-first (SDK) or declarative (JSON/YAML state machine)? | Code-first SDKs in Go, Java, Python and TypeScript, plus a thin declarative layer later | Code-first forces deterministic replay. Declarative forces a DSL interpreter. |
| Who runs the workflow code: us or the customer? | Customer-owned **worker** processes poll us for tasks. We run the service and its storage. | We never execute untrusted code. Workers scale independently. |
| Workflow duration? | Seconds (most of them) to months (subscriptions, onboarding, loan servicing) | Timers and history growth dominate the design |
| Scale? | Internal platform for a large company: ~50M workflow starts/day, ~10 activities each | Sizing the history service and the task dispatch path |
| Guarantees? | Workflow state transitions are never lost or applied twice. Activities are at-least-once, with retries. | Defines the idempotency contract for activity authors |
| Interaction with running workflows? | Signals (async input), queries (read state), updates (synchronous request/response) | Message passing must be ordered and durable |
| Search? | "Find all `OrderWorkflow`s for customer 42 stuck in `awaiting_payment`" | A separate visibility store |
| Multi-region? | Active/standby per namespace, with failover | Replication model and its data-loss window |

## 2. Requirements

**Functional**

- Start a workflow with a caller-chosen **workflow ID**. At most one open execution per ID; duplicate
  starts are rejected or return the running one, per an ID reuse policy.
- Run workflow code that schedules **activities**, starts **timers** (seconds to months), starts
  **child workflows**, waits on conditions, and receives **signals**, **queries** and **updates**.
- Retry activities with configurable policies and enforce activity timeouts and heartbeats.
- Cancel, terminate and reset workflows. Reset means rewinding to an earlier event and replaying from there.
- List and search workflows by type, status, time and custom **search attributes**.
- Let workflow code change while old executions are still running (versioning).
- Keep closed workflow histories for a retention period, then archive them to object storage.

**Non-functional**

- **Durability:** an acknowledged start, signal or activity completion is never lost (RPO = 0 within a region).
- **Exactly-once workflow state transitions**, even with worker crashes, duplicate deliveries and
  history-host failover within a region. (Cross-region failover can lose seconds of progress; section 8.)
- **Latency:** dispatching a task to a waiting worker in tens of milliseconds at p99, so that a
  10-step workflow adds well under a second of engine overhead.
- **Availability:** 99.99% for start/signal and task dispatch. Running workflows tolerate a minutes-long
  engine outage by simply pausing. Nothing is lost; timers fire late.
- **Scale:** horizontal in the number of workflows, open executions and task throughput. A single
  workflow is a serialized unit and is *not* expected to scale.
- **Isolation:** one namespace's backlog or traffic burst must not starve others.

**Out of scope:** running containers (assume a [container orchestrator](container-orchestrator.md) runs
the workers), the business logic itself, and a visual workflow designer.

## 3. Back-of-the-envelope estimates

These are illustrative assumptions for a large internal platform, not any vendor's numbers.

**Starts.**

$$
\frac{5 \times 10^7 \text{ starts/day}}{10^5 \text{ s/day}} = 500 \text{ starts/s average}, \quad \sim 1{,}500/\text{s at 3x peak}
$$

**History events.** A workflow with 10 activities, one timer and one signal writes about 70 events.
Each activity contributes 3 (`ActivityTaskScheduled`, `Started`, `Completed`). Each **workflow task**
also contributes 3 (`WorkflowTaskScheduled`, `Started`, `Completed`); a workflow task is one turn of the
workflow code, and roughly 12 of them run, one after each completion. The start, completion, timer and
signal events make up the rest.

$$
500 \times 70 = 35{,}000 \text{ events/s average}, \quad \sim 105{,}000 \text{ events/s peak}
$$

**Persistence transactions.** Events are appended in batches, one transaction per state change. Each of
the ~22 tasks below costs two: one when a worker picks it up (recording it as started) and one when it
completes. Add the start and the signal, and that is about 46 per workflow:

$$
500 \times 46 \approx 23{,}000 \text{ txn/s average}, \quad \sim 69{,}000 \text{ txn/s peak}
$$

Every transaction is conditional: append history, update the execution's mutable state, and enqueue
internal tasks, all guarded by a shard fencing token (section 7.2). That is far beyond one relational
primary (~5K–20K writes/s), so the persistence layer is sharded from day one.

**Task dispatch.** About 22 tasks per workflow (12 workflow tasks + 10 activity tasks) gives
\( 500 \times 22 = 11{,}000 \) tasks/s on average and ~33,000/s at peak through the matching tier.

**Storage.** Assume ~1 KB per event on average, since payloads dominate. At 35 MB/s that is ~3.5 TB/day
of history. Seven days of retention for closed workflows is ~25 TB; the open workflows below add ~5 TB
(75M × ~70 KB). That is ~30 TB, or ~90 TB with 3x replication. Payloads larger than a few hundred KB should be stored in object storage and passed
by reference (section 7.1 explains why history size is a hard constraint).

**Open executions** (Little's law, \( L = \lambda W \)). Most workflows finish in about a minute, but a
5% tail lasts ~30 days (\( 3 \times 10^6 \) s):

$$
L = 500 \times (0.95 \times 60 + 0.05 \times 3 \times 10^6) \approx 500 \times 150{,}000 \approx 7.5 \times 10^7 \text{ open workflows}
$$

The long tail dominates. Seventy-five million mostly idle executions, each with ~5 KB of mutable state
(~375 GB), and tens of millions of **pending durable timers**. Most open workflows are asleep, which is
why the engine must not keep them in memory.

**Long-poll connections.** Assume 5,000 worker processes with ~10 pollers each: ~50,000 concurrent,
mostly idle long-poll requests held by the frontend tier. Cheap if the frontend is asynchronous; ruinous
with a thread per request.

!!! info "The defining shape"
    Writes dominate reads, almost every write is a small conditional append to one execution, the
    number of *sleeping* executions dwarfs the number of *active* ones, and workers pull work rather than
    being pushed to. Every design choice below follows from that shape.

## 4. API design

Two surfaces: a **client API** that applications use to start and talk to workflows, and a **worker
API** that customer workers use to pull tasks and report results. Both are gRPC.

```text
// Client API
StartWorkflowExecution(namespace, workflow_id, workflow_type, task_queue, input,
                       id_reuse_policy, request_id) -> run_id
SignalWorkflowExecution(namespace, workflow_id, signal_name, input, request_id)
SignalWithStartWorkflowExecution(...)         // start if not running, then signal, atomically
QueryWorkflow(namespace, workflow_id, query_type, args) -> result     // read-only
UpdateWorkflowExecution(namespace, workflow_id, update_name, args) -> result   // sync write
RequestCancelWorkflowExecution / TerminateWorkflowExecution / ResetWorkflowExecution
ListWorkflowExecutions(namespace, query="WorkflowType='Order' AND CustomerId=42
                       AND ExecutionStatus='Running'") -> page of executions
GetWorkflowExecutionHistory(namespace, workflow_id, run_id, page_token) -> events

// Worker API
PollWorkflowTaskQueue(namespace, task_queue, identity) -> workflow task (history since last task)
RespondWorkflowTaskCompleted(task_token, commands[])   // ScheduleActivity, StartTimer, Complete...
PollActivityTaskQueue(namespace, task_queue, identity) -> activity task
RecordActivityTaskHeartbeat(task_token, details) -> cancel_requested
RespondActivityTaskCompleted / RespondActivityTaskFailed(task_token, result_or_failure)
```

Design notes:

- **`workflow_id` is the business key** (`order-88412`). Uniqueness of the open execution per ID is
  the engine's built-in idempotency for starts, so a client that retries a start after a timeout cannot
  create two orders. `request_id` deduplicates retried signals.
- **Polls are long polls**: the request is held open until a task is available or the poll times out,
  then the worker re-polls. Workers that pull give you natural backpressure; a busy worker simply stops
  polling.
- **Workflow tasks return commands, not side effects.** The worker never writes to the engine's
  storage; it proposes commands, and the history service validates them and records the resulting
  events in one transaction.
- The `task_token` identifies (shard, workflow, run, scheduled event, attempt). A completion for an old
  attempt is rejected, which handles a slow worker whose task already timed out and was retried.

What workflow code looks like (Python SDK style, simplified):

```python
@workflow.defn
class OrderWorkflow:
    def __init__(self):
        self.shipped = False

    @workflow.signal
    def mark_shipped(self, tracking_id: str):
        self.shipped = True

    @workflow.run
    async def run(self, order: Order) -> str:
        opts = dict(start_to_close_timeout=timedelta(seconds=30),
                    retry_policy=RetryPolicy(non_retryable_error_types=["CardDeclined"]))
        await workflow.execute_activity(reserve_inventory, order, **opts)
        await workflow.execute_activity(charge_card, order, **opts)
        # a durable wait: the worker can die, the engine can restart, the timer still fires
        try:
            await workflow.wait_condition(lambda: self.shipped, timeout=timedelta(days=3))
        except asyncio.TimeoutError:   # uncaught, this would fail the workflow *task* and retry forever
            await workflow.execute_activity(refund_card, order, **opts)
            return "refunded"
        await workflow.execute_activity(send_receipt, order, **opts)
        return "done"
```

## 5. Data model

The engine stores four kinds of state per shard. The history is the source of truth; everything else is
derived from it or exists to move work along.

```mermaid
erDiagram
    SHARD ||--o{ EXECUTION : "owns"
    SHARD ||--o{ TRANSFER_TASK : "queues"
    SHARD ||--o{ TIMER_TASK : "queues"
    EXECUTION ||--|{ HISTORY_BATCH : "appends"
    CURRENT_EXECUTION ||--|| EXECUTION : "points to"
    TASK_QUEUE ||--o{ QUEUED_TASK : "backlog"
    SHARD {
        int shard_id PK
        bigint range_id
        bigint transfer_ack_level
        timestamp timer_ack_level
    }
    CURRENT_EXECUTION {
        string namespace PK
        string workflow_id PK
        string run_id
        string state
    }
    EXECUTION {
        string namespace PK
        string workflow_id PK
        string run_id PK
        int shard_id
        bigint next_event_id
        string mutable_state
        bigint db_version
    }
    HISTORY_BATCH {
        string run_id PK
        bigint first_event_id PK
        bigint txn_id
        string events_blob
    }
    TRANSFER_TASK {
        int shard_id PK
        bigint task_id PK
        string kind
        string run_id
    }
    TIMER_TASK {
        int shard_id PK
        timestamp fire_at PK
        bigint task_id PK
        string kind
        string run_id
    }
    TASK_QUEUE {
        string namespace PK
        string name PK
        int partition PK
        bigint range_id
    }
    QUEUED_TASK {
        string task_queue PK
        bigint task_id PK
        string run_id
        bigint scheduled_event_id
    }
```

| Data | Access pattern | Store | Why |
| --- | --- | --- | --- |
| History batches | Append-only per run, read sequentially on replay | Wide-column (Cassandra) or sharded SQL | Sequential reads by `(run_id, event_id)`; immutable |
| Mutable state | Read-modify-write per transaction, conditional on `db_version` | Same store, same partition as the shard | Pending activities, timers, children, signals: a cache of the history fold so the service does not replay to make decisions |
| Transfer and timer tasks | Insert with the state change; scan by `(shard, task_id)` or `(shard, fire_at)` | Same store, same transaction | The engine's internal transactional outbox |
| Current execution | Point lookup by `(namespace, workflow_id)`, conditional insert | Same store | Enforces "one open run per workflow ID" |
| Task queue backlog | FIFO per partition when no worker is waiting | Matching service's store | Only used when sync handoff fails |
| Visibility records | Search by type, status, time, custom attributes | Elasticsearch/OpenSearch or SQL | Rich queries the primary store cannot serve |
| Archived histories | Rare reads for audit or debugging | Object storage | Cheap, long retention |

The key constraint is that **one transaction must cover history append + mutable state + new internal
tasks for a single execution**. Temporal's design write-up states it directly: these "updates across
multiple data sources must be transactional" ([Temporal blog](https://temporal.io/blog/workflow-engine-principles)).
So everything an execution touches lives in the same shard's partition, and the store must support
conditional writes there (lightweight transactions in Cassandra, ordinary transactions in MySQL or
PostgreSQL). Temporal's open-source server supports Cassandra, MySQL and PostgreSQL, plus SQLite for
development and testing only ([persistence](https://docs.temporal.io/temporal-service/persistence)).

## 6. High-level design

```mermaid
flowchart LR
    App["Application<br/>client SDK"] --> FE["Frontend service<br/>auth, rate limits, routing"]
    W["Customer workers<br/>workflow + activity code"] -->|"long-poll, respond"| FE
    FE --> HS["History service<br/>owns shards, applies events"]
    FE --> MS["Matching service<br/>task queues"]
    HS -->|"transfer tasks"| MS
    MS -->|"hand task to waiting poll"| FE
    HS --> DB[("Persistence<br/>history, mutable state,<br/>timer and transfer tasks")]
    MS --> TQDB[("Task queue backlog")]
    HS -->|"visibility tasks"| VIS[("Visibility store<br/>Elasticsearch or SQL")]
    FE --> VIS
    HS -->|"retention expired"| ARC[("Archive<br/>object storage")]
    HS -->|"async replication"| STBY["Standby cluster<br/>other region"]
```

Temporal's server documentation describes the same four roles: a frontend gateway "for rate limiting,
routing, authorizing", a history subsystem that "maintains data (mutable state, queues, and timers)", a
matching subsystem that "hosts Task Queues for dispatching", and an internal worker service
([Temporal Server](https://docs.temporal.io/temporal-service/temporal-server)).

**Write path: starting a workflow and running one activity.**

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant F as Frontend
    participant H as History shard owner
    participant M as Matching
    participant W as Worker
    C->>F: StartWorkflowExecution(order-88412)
    F->>H: route by hash(workflow_id) to shard
    H->>H: txn - insert current execution, append Started and WorkflowTaskScheduled, transfer task
    H-->>C: run_id
    H->>M: transfer task - add workflow task to queue "orders"
    W->>F: PollWorkflowTaskQueue("orders"), held open
    M-->>W: workflow task with history
    W->>W: run code until it blocks, produce ScheduleActivity command
    W->>F: RespondWorkflowTaskCompleted(commands)
    F->>H: apply commands
    H->>H: txn - append WorkflowTaskCompleted and ActivityTaskScheduled, transfer and timeout timer tasks
    H->>M: add activity task
    W->>F: PollActivityTaskQueue
    M-->>W: activity task (attempt 1)
    W->>W: call payment API with idempotency key
    W->>F: RespondActivityTaskCompleted(result)
    F->>H: txn - append ActivityTaskCompleted, schedule next workflow task
```

Walkthrough:

1. The frontend hashes `(namespace, workflow_id)` to a **history shard** and forwards the start to the
   history host that currently owns that shard.
2. The shard owner writes, in **one transaction**: the current-execution row (failing if one is already
   open), the first history events, the mutable state, and a **transfer task** saying "push a workflow
   task to queue `orders`".
3. A per-shard queue processor reads committed transfer tasks and calls matching. If the call fails, the
   task is still in the database and is retried. This is the [transactional outbox](../patterns/event-driven.md)
   pattern built into the engine.
4. A worker's long poll receives the workflow task, including the history it has not yet seen. The SDK
   runs the workflow code until every coroutine is blocked, then returns the **commands** it produced.
5. The history service validates the commands against mutable state and appends the resulting events,
   plus new transfer tasks (dispatch the activity) and **timer tasks** (the activity's timeout).
6. The activity runs on any worker polling that queue. Its completion appends an event and schedules
   the next workflow task, and the loop continues until the workflow returns.

**Read paths.** `GetWorkflowExecutionHistory` reads the history store. `QueryWorkflow` is routed to a
worker that runs the query handler against the workflow's in-memory state; queries "never add entries
to the" event history ([message passing](https://docs.temporal.io/encyclopedia/workflow-message-passing)).
`ListWorkflowExecutions` reads only the visibility store.

## 7. Deep dives

### 7.1 Event history, deterministic replay and its constraints

**How durable state is represented** is the central decision. Three options:

| Option | How state survives a crash | Strength | Cost | Examples |
| --- | --- | --- | --- | --- |
| Explicit state machine, checkpoint per step | The engine stores "current state + variables" after each step of a declared graph | Simple runtime; no determinism rules | Logic must fit the DSL; loops, dynamic fan-out and error handling get awkward | AWS Step Functions (Amazon States Language) |
| DAG + metadata database | Each task instance's status row is the state; tasks exchange small values or files | Natural for batch data; easy backfill | No in-memory program state, no long waits on external events, no compensation | Airflow |
| **Event-sourced history + replay** | Append every decision and result to a log; rebuild program state by re-running the code against the log | Arbitrary code: loops, branches, local variables, try/except, sleeps for months | Workflow code must be deterministic; history size is bounded | Temporal, Cadence |

**Decision: event sourcing with replay**, because the product promise is "write ordinary code". The
price is the **determinism contract**.

When a worker that does not have the workflow cached receives a workflow task, it fetches the full
history and **re-executes the workflow function from the start**. Each time the code calls
`execute_activity`, the SDK does not schedule a new activity if the history already has a matching
`ActivityTaskScheduled` event. It returns the recorded result instead, and the code races forward until
it reaches the point the history has not covered yet. Only then do new commands go to the server.

```mermaid
flowchart TB
    H["History: Started, ActivityScheduled reserve, ActivityCompleted reserve, TimerStarted 3d"] --> R["SDK replays workflow code"]
    R --> C1{"Command matches<br/>next recorded event?"}
    C1 -->|"yes"| U["Use recorded result,<br/>keep executing"]
    U --> C1
    C1 -->|"history exhausted"| N["Emit new commands<br/>to the server"]
    C1 -->|"mismatch"| E["Non-determinism error,<br/>task fails and retries"]
```

This only works if the code makes the same calls in the same order every time. Temporal's docs state
the rule: the workflow must make "the same Workflow API calls in the same sequence, given the same
input", and a mismatch produces a non-deterministic error
([Workflow definition](https://docs.temporal.io/workflow-definition)). In practice:

| Don't do this in workflow code | Why it breaks replay | Do this instead |
| --- | --- | --- |
| Read the wall clock (`datetime.now()`) | Different value on replay, so different branches | The SDK's workflow time (`workflow.now()`), taken from history |
| Generate randomness or UUIDs directly | Different value on replay | SDK-provided deterministic random and UUID helpers, or an activity |
| Call a network service, database or LLM | Result differs over time; also a side effect | An activity |
| `sleep()` on the OS clock | Not durable, and invisible to the engine | A durable timer (`workflow.sleep`, `wait_condition` with timeout) |
| Spawn OS threads or goroutines | Scheduling order is non-deterministic | The SDK's deterministic coroutines (for example `workflow.Go` in Go) |
| Iterate an unordered map to decide what to schedule | Order can change between runs (Go randomizes it) | Sort keys first |
| Read environment variables or config files | Can change between original run and replay | Pass them as workflow input, or read them in an activity |

Guardrails that make the contract livable: SDK sandboxes (the Python SDK's
[sandbox](https://docs.temporal.io/develop/python/python-sdk-sandbox) restricts known non-deterministic
library calls, though it cannot catch everything), static analysis, and above all **replay tests in CI**. Download a
sample of real production histories and replay them against the new code before deploying. A replay
failure in CI costs nothing; the same failure in production stalls every in-flight execution of that type.

**Sticky execution: avoiding replay on every step.** Replaying a long history on every workflow task
would be O(n^2) over a workflow's life. Instead, the worker that last ran a workflow keeps it in a cache,
and the next workflow task goes to that worker's own **sticky queue**. If no worker picks it up "within
five seconds by default", the service falls back to the normal queue, and some other worker replays from
history ([Sticky execution](https://docs.temporal.io/sticky-execution)). Replay becomes the recovery path,
not the common path.

**History is bounded.** Temporal limits a history to "51,200 Events or 50 MB" and warns at 10,240 events
or 10 MB ([limits](https://docs.temporal.io/workflow-execution/limits)). A workflow that loops forever (a
subscription renewing monthly, an entity workflow handling millions of signals) must periodically call
**Continue-As-New**, which checkpoints state and starts a fresh run with the same workflow ID and an
empty history ([Continue-As-New](https://docs.temporal.io/workflow-execution/continue-as-new)). The same
limit is why large payloads must go by reference: ten 5 MB results fill the budget.

### 7.2 Sharding executions onto history shards

Every execution belongs to exactly one shard: `shard = hash(namespace, workflow_id) mod N`. A shard is
the unit of ownership, caching and failover. At any time exactly one history host owns each shard.
Membership (which hosts are alive) drives a consistent-hash assignment of shards to hosts (see
[partitioning](../building-blocks/partitioning.md) and the [consistent hashing lab](../labs/consistent-hashing.md)).

**Why a fixed shard count?** Shards are the unit of the transactional boundary: an execution's events,
mutable state and internal tasks all sit in its shard's partition. Changing `N` would remap executions
across partitions, and the internal queues with them. Temporal makes this explicit: `numHistoryShards`
is set "when the Temporal Service first starts", and "You can't change this value after the first run"
([configuration reference](https://docs.temporal.io/references/service-configuration)). The consequence
for you: **pick N for the largest cluster you will ever run**, typically thousands (Temporal reports
running anywhere from 1 to 128K shards). Shards are cheap; the number of *hosts* can grow and shrink
freely as shards move between them. In our estimate, 8,192 shards give ~8.4 transactions per second and
~9,000 open executions per shard at peak. That is small, but it leaves room for growth and gives
fine-grained rebalancing.

**Fencing against zombie owners.** During a network partition or GC pause, two hosts can both believe
they own shard 17. Each shard row carries a `range_id`. A host that acquires a shard increments it with a
compare-and-set, then loads mutable state and queue ack levels from the database rather than trusting
anyone's cache. **Every** later write by that host, in the same transaction as the data, is conditional
on `range_id` being unchanged. The old owner's next write fails and it drops the shard. This is the fencing-token pattern from
[distributed locks](../building-blocks/distributed-locks.md), applied to a whole shard.

**Concurrency inside a shard.** Two events for the same execution can arrive at once (an activity
completes while a signal arrives). The shard owner serializes updates per execution with an in-memory
lock, and each write is also conditional on the execution's `db_version`. A conflict causes a reload and
a retry. This gives exactly-once state transitions: an event is appended once, at a well-defined
position, or not at all.

**The single-execution ceiling.** Because one execution is serialized, it is the wrong place for a
high-rate global counter, or for a "manager" workflow that receives a signal for every order in the
company (the [sharding and hot keys lab](../labs/sharding.md) shows the effect). Per-execution limits make this concrete: by default at most 2,000 pending activities, 2,000
pending child workflows and 2,000 pending signals per execution
([limits](https://docs.temporal.io/workflow-execution/limits)). Model **one workflow per business
entity** (one per order, per account, per subscription), and fan out with child workflows when one
workflow must coordinate thousands of tasks. The child workflow docs suggest a parent should not spawn
more than 1,000 children ([Child Workflows](https://docs.temporal.io/child-workflows)).

### 7.3 Task queues, matching and long polling

Workers never connect to history hosts. They poll **task queues**, which are "lightweight, dynamically
allocated" and need no registration ([Task Queues](https://docs.temporal.io/task-queue)). Routing work is
just choosing a queue name: `orders`, `payments-eu`, `gpu-video-encode`.

| Dispatch model | How | Pros | Cons |
| --- | --- | --- | --- |
| Push to workers | Engine tracks workers and calls them | Lowest latency | Engine must know worker capacity, liveness and network reachability; it overloads slow workers |
| Workers poll a database table | `SELECT ... FOR UPDATE SKIP LOCKED` | Simple | Polling load and latency trade off against each other |
| **Long poll on a matching service** | Worker's request parks until a task arrives | Near-push latency, pull backpressure, workers can sit behind NAT and firewalls | Many open requests to hold; matching must be partitioned |

**Decision: long poll.** The matching service holds parked polls per task-queue partition. When a
transfer task arrives and a poll is waiting, matching hands the task straight to it without persisting
it (a **sync match**, in Temporal's terms). Only when no poller is waiting does the task go to the
backlog in the queue's store, to be drained when pollers return. With enough workers and no backlog,
nearly every task is sync-matched, and dispatch costs one network hop and no extra write.

Design details that matter at scale:

- **Partition hot queues.** One queue receiving 20,000 tasks/s would be a hot spot on one matching host.
  Split it into partitions spread across hosts. Temporal gives each task queue 4 partitions by default
  and assigns each task to a random one, so ordering across partitions is not FIFO
  ([Task Queues](https://docs.temporal.io/task-queue)).
- **Backlog age is the key SLI**, not backlog size. Once a backlog builds, partitions serve it first, so
  the sync-match rate drops to nearly zero and every task pays a write and a read until it drains.
  "Schedule-to-start latency" tells you workers are under-provisioned before users notice.
- **Rate limits per queue** protect a downstream system ("at most 100 tasks/s to the legacy mainframe").
  Rate limits per namespace protect the engine ([rate limiting](../building-blocks/rate-limiting.md)).
- **No task is lost, by construction.** The history shard acknowledges a transfer task only after
  matching has either handed it to a poller (and history has recorded it as started) or written it to
  the backlog. Until then the transfer task stays in the shard and is re-sent. Once a task is started,
  its Start-To-Close or workflow task timeout covers a worker that disappears. The source of truth is
  always the history shard.

### 7.4 Activities: timeouts, retries, heartbeats and idempotency

Activities are where the outside world is touched, and the outside world does not participate in your
transactions. So the guarantee is **at-least-once**: a worker can call the payment API, succeed, and
crash before `RespondActivityTaskCompleted` reaches the engine. The engine sees a timeout and retries.

Four timeouts bound an activity ([detecting activity failures](https://docs.temporal.io/encyclopedia/detecting-activity-failures)):

| Timeout | What it bounds | Default | Set it to |
| --- | --- | --- | --- |
| Schedule-To-Start | Time from scheduling until a worker picks up the task | Infinite | Rarely set; alert on schedule-to-start latency instead, because a timeout here usually means "no workers" and retrying does not help |
| Start-To-Close | One attempt's execution | None of its own (falls back to Schedule-To-Close; with neither set, the activity is rejected) | Longer than the slowest legitimate attempt, since a timed-out attempt may still be running when the retry starts. **Always set it.** This is how a crashed worker is detected. |
| Schedule-To-Close | The whole activity, all retries included | Infinite | The business deadline ("give up on the fraud check after 2 minutes") |
| Heartbeat | Maximum gap between heartbeats | Not set (no heartbeat tracking) | For long activities: an hour-long job heartbeats every few seconds against a timeout of a minute or less, so a dead worker is detected in about a minute, not at the end of a 2-hour Start-To-Close |

Each of these is a **durable timer** in the shard's timer queue (section 7.5). A worker dying silently is
indistinguishable from a slow one, so timers are the only failure detector the engine has.

**Retry policy.** Temporal's defaults are an initial interval of 1 second, a backoff coefficient of 2.0,
a maximum interval of 100 times the initial interval, and unlimited attempts
([retry policies](https://docs.temporal.io/encyclopedia/retry-policies)). Unlimited is a deliberate
choice. For durable business processes, an outage of a downstream service should **pause** the
workflow, not fail it, and the bounded interval keeps retries from turning into a
[retry storm](../labs/retry-storm.md). Mark errors that will never succeed (card declined, validation
failed) as **non-retryable**, so they surface to the workflow code at once, which then decides what to
do (often compensation, section 7.6).

**Heartbeats carry progress.** A heartbeat can include details ("processed 40,000 of 100,000 rows"). On
retry, the next attempt reads the last heartbeat details and resumes instead of starting over. The
heartbeat response is also how cancellation reaches a running activity.

**Idempotency is the activity author's job, and the engine should make it easy.** Give every activity a
stable key. Temporal suggests `run_id + activity_id`: it is the same across retries (unlike the attempt
number) but unique across executions ([Activity idempotency](https://docs.temporal.io/activity-definition#idempotency)).
Plain `workflow_id + activity_id` is a trap, because activity IDs restart in each new run, so a later run
with the same workflow ID would reuse the keys. Conversely, a reset or Continue-As-New starts a new run, so
a step that must happen once per *business* operation ("charge order 88412") should use a business key.
Pass the key to the payment API, or use it as a unique constraint in your own database (the patterns are
in the [payment system](payment-system.md) case study). Activities
that cannot be made idempotent (send an SMS through a provider with no dedup) get `maximum_attempts=1`
(**at-most-once**) and an explicit "unknown outcome" path in the workflow.

| Part of the system | Guarantee | Why |
| --- | --- | --- |
| Workflow state transitions | Exactly-once | Conditional appends to the history, with fencing |
| Workflow code execution | Re-executed many times, but its *effects* on state are exactly-once | Replay is deterministic, and duplicate commands match existing events |
| Activity execution | At-least-once (default) or at-most-once (no retries) | The side effect and the completion record cannot be made atomic |
| Signals with a `request_id` | Exactly-once delivery into history | Deduplicated on the request id |

AWS Step Functions exposes the same trade-off as a product choice. Standard workflows offer
"Exactly-once workflow execution" and run for up to a year. Express workflows run for at most five
minutes, with at-least-once semantics when asynchronous and at-most-once when synchronous, in exchange
for higher throughput and lower cost ([choosing workflow type](https://docs.aws.amazon.com/step-functions/latest/dg/choosing-workflow-type.html)).
Exactly-once there also means a task is never run more than once *unless you configure retries*, which
brings you back to idempotent tasks.

### 7.5 Durable timers at scale

Our estimate has tens of millions of pending timers: workflow sleeps, `wait_condition` timeouts and every
activity's timeout timers. Most are far in the future; some fire in milliseconds.

**Storage.** Timer tasks live in the shard's timer table, keyed by `(shard_id, fire_at, task_id)`,
written in the same transaction as the event that created them. A timer cannot be lost without losing
the history event, and vice versa.

**Firing.** Each shard owner runs a timer queue processor:

1. Read the next window of timers (say the next 1–5 minutes) for the shard into memory, ordered by
   `fire_at`. Use a priority queue, or a [hierarchical timing wheel](https://www.confluent.io/blog/apache-kafka-purgatory-hierarchical-timing-wheels/)
   if a shard holds many near-term timers. A timer created inside the loaded window is also added to
   the in-memory queue when its transaction commits, or it would wait for the next scan.
2. When a timer is due, load the execution and check that the timer is **still pending in mutable
   state**. Timers are not deleted when cancelled or superseded (an activity completed before its
   timeout). They are checked and dropped when they fire. That is far cheaper than deleting every
   timeout row on the happy path.
3. If the timer is still pending, append `TimerFired` (or `ActivityTaskTimedOut`) and schedule a
   workflow task, in one transaction under the execution's lock and conditional on its `db_version`.
   The same append removes the timer from mutable state, so a second processing finds nothing pending.
4. Advance the shard's **timer ack level**, the time before which every timer has been processed. On
   shard failover the new owner resumes scanning from the ack level, so nothing is skipped. Some timers
   near the ack level may be processed twice, and steps 2 and 3 make that harmless: the scan is
   at-least-once, the `TimerFired` event is exactly-once.

**Thundering herds.** Human-chosen times cluster: "remind at 09:00", "renew on the 1st". Millions of
timers firing in the same second create a burst of workflow tasks. Shards spread it, since the timers
are evenly distributed across shards. Beyond that, apply per-namespace task rate limits and let tasks
queue, and encourage jitter in workflow code. Timers are a lower bound ("not before"), never a promise of
exact time; document that.

**Clock skew.** Timers are evaluated on the shard owner's clock. Use well-synchronized clocks and, after
a failover, tolerate firing a little late rather than early (see [time and clocks](../distributed/time-clocks.md)).

This is the same machinery as the [job scheduler](job-scheduler.md)'s due index, with one big
simplification: a timer belongs to exactly one execution and one shard, so there is no cross-shard
"which jobs are due" query.

### 7.6 Sagas and compensation

A business process that spans services (inventory, payments, shipping) cannot use one ACID transaction,
and two-phase commit across services that you do not control is a non-starter (see
[distributed transactions](../distributed/distributed-transactions.md)). A **saga** is a sequence of
local transactions, each paired with a compensating action that semantically undoes it. The idea dates to
Garcia-Molina and Salem's 1987 paper. A workflow engine makes **orchestrated sagas** almost trivial,
because the compensation stack is just a local variable that survives crashes:

```python
@workflow.run
async def run(self, trip: Trip) -> str:
    undo = []
    try:
        # register the compensation *before* the step: a step that times out may still have
        # succeeded, so its compensation must run, and must cope with "nothing to cancel"
        undo.append(cancel_flight)
        await workflow.execute_activity(book_flight, trip, **opts)
        undo.append(cancel_hotel)
        await workflow.execute_activity(book_hotel, trip, **opts)
        await workflow.execute_activity(charge_card, trip, **opts)   # the pivot step
        return "confirmed"
    except ActivityError:
        for step in reversed(undo):
            # compensations retry with no attempt limit: they must eventually succeed
            await workflow.execute_activity(step, trip, start_to_close_timeout=timedelta(minutes=1),
                                            retry_policy=RetryPolicy(maximum_interval=timedelta(minutes=10)))
        raise
```

| Style | Coordination | Strength | Weakness |
| --- | --- | --- | --- |
| Choreography | Each service reacts to events from the others | No central component, loose coupling | The process exists only implicitly; hard to see, change or time out; cyclic event chains |
| **Orchestration (workflow engine)** | One workflow tells each service what to do | The process is readable code with one place for timeouts, retries and compensation | The orchestrator is a dependency; services must expose idempotent commands |

The [microservices.io saga page](https://microservices.io/patterns/data/saga.html) describes both
styles. Rules that matter in practice:

- **Compensations must be idempotent and retried until they succeed.** A compensation that gives up
  leaves money or inventory in limbo, so it pages a human rather than failing silently.
- **Order steps around a pivot.** Do the reversible steps first and the hard-to-reverse step (capture
  payment, ship the box) last. Steps after the pivot must be retryable to success, because you can no
  longer compensate.
- **Sagas are not isolated.** Other transactions can see the intermediate state (a hotel room held but
  not paid). Use semantic locks ("status: pending") and design reads accordingly. The
  [digital wallet](digital-wallet.md) case study compares saga and 2PC for cross-partition transfers.

### 7.7 Changing code while workflows are running

A deploy replaces workflow code while millions of executions are mid-flight. If the new code schedules a
different activity at a point where old histories recorded another, replay fails with a
non-determinism error. Three strategies, often combined:

| Strategy | How | Good for | Cost |
| --- | --- | --- | --- |
| **Patching** | Branch in code on a marker recorded in history: `if workflow.patched("add-fraud-check"): ...`. Old executions replay the old branch; new ones record the marker and take the new branch. Go and Java call it `GetVersion`. | Small changes to long-running workflows | Branches accumulate; remove them once old executions have closed |
| **Worker versioning** | Each worker deployment version has a build ID. Workflow types are **Pinned** (an execution stays on the version it started on) or **Auto-Upgrade** (moves to the latest version). | Short workflows: drain old versions instead of patching | Must keep old workers running until their executions finish |
| **New workflow type or Continue-As-New** | Start a new type for new executions, or migrate at a Continue-As-New boundary | Big rewrites; infinite workflows | Two code paths during migration |

See [Patching](https://docs.temporal.io/patching) and [Worker Versioning](https://docs.temporal.io/worker-versioning).
The principle is the one you apply to schema changes in [deployment](../operations/deployment.md):
expand, migrate, contract. Gate every deploy on replay tests against recent production histories.

### 7.8 Signals, queries, updates and visibility

| Message | Direction | Durable? | Typical use |
| --- | --- | --- | --- |
| Signal | Async write into the workflow | Yes: recorded as `WorkflowExecutionSignaled` in history ([events reference](https://docs.temporal.io/references/events)) | "Payment received", "user approved", "cancel" |
| Query | Synchronous read of workflow state | No: never added to history | "What step is this order on?" |
| Update | Synchronous, tracked write with a result | Yes, once accepted | "Add item to cart and return the new total" |

Signals are ordered per execution, because they go through the shard's serialized write path. A signal to
a workflow whose worker is down is still durably accepted and delivered when a worker returns, which is
the decoupling you want. **Signal-with-start** atomically starts the workflow if it is not running, then
signals it. That is the standard way to build "one workflow per entity" without a race between two
starters.

**Visibility.** Listing and searching need secondary indexes over all executions, which the
shard-partitioned primary store cannot serve. History hosts emit **visibility tasks** (through the same
outbox mechanism) to a separate store. Temporal supports Elasticsearch, OpenSearch and SQL databases
(MySQL 8.0.17+, PostgreSQL 12+) for visibility, queried with a SQL-like List Filter over system and
custom **search attributes** ([Visibility](https://docs.temporal.io/visibility)). Two consequences:

- Visibility is **eventually consistent**. A workflow started a moment ago may not appear in a list
  query. Never use visibility for correctness decisions such as "is there already an order workflow?".
  That is what the workflow ID uniqueness check is for.
- Visibility writes are a second write stream (~3 per workflow), so size the search cluster for write
  throughput and set retention to match history retention (see [search](../building-blocks/search.md)).

## 8. Scaling and evolution

| Stage | Load | Design | What breaks first |
| --- | --- | --- | --- |
| v1: library on a database | ~10 starts/s | A table of workflow state + a retry/outbox table, polled by app servers; steps as explicit states | Every team re-implements timers, retries and versioning; long waits are cron sweepers; nobody can see where a process is stuck |
| v2: single-cluster engine | ~100–1,000 starts/s | Frontend, history (hundreds to thousands of shards), matching, SQL or Cassandra persistence, SQL visibility | History write throughput on one database; visibility queries competing with the primary store; one noisy namespace |
| v3: large multi-tenant cluster | ~1,000–10,000 starts/s | Cassandra (or sharded SQL) persistence, thousands of shards, partitioned task queues, Elasticsearch visibility, archival to object storage, per-namespace quotas | Hot executions (a workflow per *company* instead of per order); large payloads; worker fleets under-provisioned for the peak |
| v4: multi-cluster | Multiple regions | Global namespaces replicated asynchronously to a standby cluster; failover per namespace; cells for blast radius | Failover semantics: lost progress, re-run activities, operational complexity |

**Multi-cluster replication.** Temporal replicates namespace and history events "asynchronously for high
throughput" to other clusters ([Multi-Cluster Replication](https://docs.temporal.io/temporal-service/multi-cluster-replication)).
Each namespace is active in one cluster at a time. Conflicts after a failover are resolved by
**version**: the history branch with the highest failover version becomes the source of truth, not
last-writer-wins on individual events. The docs are frank about the cost: failing over can lose "some
progress made by the Workflow Execution in the previous active Cluster", and activities may be dispatched
again, so they must be idempotent. (Temporal labels this feature experimental.) In practice:

- **RPO is the replication lag**, typically seconds. Writes acknowledged in the failed region but not yet
  replicated are lost unless that region comes back. Synchronous cross-region replication would add a
  cross-region round trip (~70–150 ms) to every one of the ~69,000 peak transactions per second.
- **Activities re-run after failover.** Idempotency keys are what make this safe; there is no other
  mechanism.
- **Fail over by namespace, not by cluster**, so a regional incident for one tenant does not force
  everyone to move. See [multi-region and cells](../patterns/multi-region-cells.md).

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
| --- | --- | --- | --- |
| Worker crashes mid-activity | Attempt lost; side effect may have happened | Start-To-Close or heartbeat timeout fires | Retry with backoff; idempotency key `run_id + activity_id` (or a business key) |
| Worker crashes mid-workflow-task | Workflow task lost | Workflow task timeout | Reschedule on the normal queue; another worker replays history |
| All workers for a queue down or deployed badly | Workflows stall; backlog grows | Schedule-to-start latency, backlog age per queue | Workflows pause and resume when workers return; alert per queue; autoscale workers on backlog |
| Non-deterministic deploy | Every in-flight execution of that type fails its workflow tasks | Non-determinism error rate, per workflow type and build ID | Replay tests in CI; patching or worker versioning; roll back the worker and tasks retry |
| History host dies | Its shards stop briefly | Membership change, shard ownership lag | Shards move to other hosts within seconds; new owners reload from the DB, timer and transfer ack levels |
| Zombie shard owner (GC pause, partition) | Two writers for one shard | Conditional-write failures on `range_id` | Fencing: the stale owner's writes fail and it releases the shard |
| Persistence store slow or partially down | All shards on affected partitions stall | Persistence latency, error rate | Engine backpressure (rate-limit starts and polls); workflows pause rather than fail; never accept writes you cannot persist |
| Matching host loses in-memory tasks | Tasks not dispatched | Gap between scheduled and started | History acks a transfer task only after a recorded start or a durable backlog write, so unacked tasks are re-sent; started tasks time out and retry |
| Visibility store lags or is down | List/search stale or failing; execution unaffected | Visibility task backlog | Decoupled through an outbox; rebuild indexes from history if needed |
| Workflow history hits the limit | Workflow is terminated | Warnings at 10,240 events / 10 MB | Continue-As-New in long-lived loops; payloads by reference |
| Hot execution (signal-heavy entity) | High latency for that workflow, pending limits hit | Per-execution event rate, pending counts | Redesign to one workflow per entity; batch signals; child workflows for fan-out |
| Timer burst at a round time | Task spike, schedule-to-start latency jumps | Timer fire rate | Even distribution across shards, rate limits per namespace, jitter in code |
| Region loss | Namespaces in that region unavailable | Health checks | Fail namespaces over to the standby cluster; accept seconds of lost progress; idempotent activities re-run |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | When to switch |
| --- | --- | --- | --- |
| Programming model | Code-first SDK with deterministic replay | Declarative state machine (Step Functions ASL) | Simple, short flows mostly calling managed cloud services; teams that want no determinism rules |
| Where it runs | Separate engine plus worker fleet | Checkpoint and replay inside a serverless platform, such as [AWS Lambda durable functions](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html) (December 2025; runs up to one year) | Single-cloud teams with moderate volume; the determinism rules still apply, because the handler is replayed |
| Durable state | Event history + mutable state cache | Checkpoint the state after each step | When history replay costs more than it buys (tiny, fixed-shape flows) |
| Dispatch | Long-poll task queues | Push to registered workers | Very low-latency, trusted, homogeneous fleets |
| Activity guarantee | At-least-once + idempotency keys | At-most-once (no retries) | Side effects that cannot be deduplicated, with a manual "unknown outcome" path |
| Persistence | Sharded wide-column or SQL with per-shard transactions | One relational database | Up to a few hundred starts/s, where one Postgres primary is simpler and good enough |
| Cross-region | Async replication, namespace failover | Synchronous replication | Only if losing seconds of progress is unacceptable *and* you accept cross-region latency on every step |
| Batch data pipelines | Use Airflow (or similar) | Write them as durable workflows | Durable workflows fit event-driven business processes; DAG schedulers fit time-partitioned data with backfill and many operators |

**Workflow engine vs DAG scheduler vs job scheduler.**

| | Durable execution (Temporal, Cadence) | DAG scheduler (Airflow) | Job scheduler ([case study](job-scheduler.md)) |
| --- | --- | --- | --- |
| Unit | A workflow execution of arbitrary code | A DAG run per schedule tick or data interval | One job occurrence |
| Triggered by | API start, signal, schedule | Schedule, data interval or an upstream data asset, plus manual backfill | Cron expression or delay |
| Waits on external events for days | Yes, durably | Sensors that poll, or [deferrable operators](https://airflow.apache.org/docs/apache-airflow/stable/authoring-and-scheduling/deferring.html) that free the worker slot; awkward | No |
| Passing data between steps | Values in history (bounded size) | XComs are "only designed for small amounts of data" ([Airflow XComs](https://airflow.apache.org/docs/apache-airflow/stable/core-concepts/xcoms.html)); real data goes in storage | Not applicable |
| Compensation and sagas | Native in code | Manual | No |
| Backfill of past dates | Possible but not the model | First-class | Catch-up policies |
| Scale shape | Millions of concurrent executions | Thousands of DAGs, many tasks per run | Hundreds of millions of definitions |

!!! tip "Principal's lens"
    - **You are selling a contract, not a service.** "Workflow code is replayed; activities run at least
      once; timers fire no earlier than requested; histories are bounded." Teams that internalize the
      contract ship correct systems quickly. Teams that don't, file incidents about duplicate charges and
      non-determinism errors. Invest in SDK guardrails, replay testing and documentation before features.
    - **Pick the shard count once, and pick it big.** It is the one irreversible number in the system.
      Under-sharding shows up years later, when the only fix is a new cluster and a migration of every
      namespace.
    - **Entity granularity is the scaling decision users actually make.** One workflow per order scales
      to billions. One workflow per *merchant* that receives a signal per order is a hot shard waiting to
      happen. Review new workflow designs for this, the way you would review a partition key.
    - **Build vs adopt.** Durable execution engines are hard to build correctly (fencing, timers,
      replication, SDKs in four languages). Adopt Temporal or Cadence, or use Step Functions in AWS-heavy
      shops, unless operating the engine *is* your product. Spend your engineering on worker platforms,
      tenancy and observability around it.
    - **The engine centralizes failure.** When it is down, every long-running process in the company
      pauses. That is better than processes silently failing, but it means the engine needs the
      availability posture of a database: cells, per-namespace quotas and staged rollouts of the engine
      itself.

## 11. Interview follow-ups

??? question "A worker charges the card, then crashes before reporting completion. What happens?"
    The activity's Start-To-Close (or heartbeat) timer fires in the history shard, the engine records the
    timeout and schedules a retry under the retry policy. The retry calls the payment API again with the
    same idempotency key (`run_id + activity_id`), and the payment provider returns the original
    result instead of charging twice. The engine cannot make this exactly-once by itself. The
    activity's idempotency key does.

??? question "Why must workflow code be deterministic, and how do you enforce it?"
    Because state is rebuilt by re-running the code against the recorded history. If the code takes a
    different branch on replay (wall clock, randomness, an unordered map, a changed deploy), its commands
    no longer match the history and the SDK raises a non-determinism error. Enforce it with SDK APIs for
    time, random and sleep, sandboxes or static checks that block forbidden calls, and replay tests in CI
    against real production histories.

??? question "How do you support a workflow that sleeps for 6 months?"
    The sleep is a durable timer: a `TimerStarted` event plus a timer task row in the shard, keyed by
    fire time. No worker or memory is held while the workflow sleeps. When the timer queue processor
    reaches that time, it appends `TimerFired` and schedules a workflow task; any worker replays (or uses
    its cache) and continues. The code deployed by then must still replay the old history, which is what
    versioning is for.

??? question "Why can't you change the number of history shards?"
    The shard is the transactional boundary: an execution's history, mutable state and internal timer and
    transfer tasks all live in its shard's partition, and `hash(workflow_id) mod N` decides where. Changing
    N moves executions and their queues across partitions, which would require a coordinated migration of
    live state. So you size N for the largest future cluster and scale hosts, not shards.

??? question "A customer wants one workflow that tracks all orders of a merchant, with a signal per order. Problems?"
    A single execution is serialized and has bounded history and pending-signal limits, so at hundreds of
    orders per second it becomes a hot spot and hits the history limit quickly. Model one workflow per
    order, and if merchant-level aggregation is needed, compute it in a stream or database. If a
    long-lived entity workflow is genuinely needed, batch signals and Continue-As-New regularly.

??? question "How would you implement a saga for booking a trip with a workflow engine?"
    Write it as workflow code: push `cancel_flight` onto a compensation list and book the flight, push
    `cancel_hotel` and book the hotel, then charge (the pivot). Registering each compensation before its
    step covers a step that timed out but actually succeeded. On a non-retryable failure, run
    compensations in reverse with unlimited retries. All of it is durable because the history records every step. Make
    each booking and cancellation idempotent, and remember sagas are not isolated, so intermediate states
    are visible.

??? question "What is lost if a region fails and you fail over to the standby cluster?"
    Replication is asynchronous, so events written in the failed region but not yet replicated (typically
    seconds of progress) are missing in the standby. Workflows resume from their last replicated event,
    so some activities run again, which idempotency keys make safe. If the old region returns, conflicting
    branches are resolved by failover version, not by merging. If that RPO is unacceptable for a
    namespace, you pay for synchronous replication with cross-region latency on every transaction.

??? question "When would you choose Airflow or Step Functions instead?"
    Airflow for scheduled batch data pipelines: data intervals, backfills, a large library of operators,
    with data moving through storage rather than between tasks. Step Functions Standard for AWS-native
    orchestration of managed services, when you prefer a declarative state machine and no determinism
    rules. Express for high-volume, short (five minutes or less) event processing where at-least-once is
    fine. Temporal or Cadence when processes are long-running, event-driven, need compensation, and are
    best expressed as code.

## References

- Temporal docs: [Workflow definition and determinism](https://docs.temporal.io/workflow-definition), [Workflow Execution limits](https://docs.temporal.io/workflow-execution/limits), [Continue-As-New](https://docs.temporal.io/workflow-execution/continue-as-new), [Child Workflows](https://docs.temporal.io/child-workflows).
- Temporal docs: [Detecting Activity failures (timeouts and heartbeats)](https://docs.temporal.io/encyclopedia/detecting-activity-failures) and [Retry Policies](https://docs.temporal.io/encyclopedia/retry-policies).
- Temporal docs: [Task Queues](https://docs.temporal.io/task-queue), [Sticky execution](https://docs.temporal.io/sticky-execution), [Temporal Server architecture](https://docs.temporal.io/temporal-service/temporal-server), [Service configuration (numHistoryShards)](https://docs.temporal.io/references/service-configuration), [Persistence](https://docs.temporal.io/temporal-service/persistence), [Activity idempotency](https://docs.temporal.io/activity-definition#idempotency), [Python SDK sandbox](https://docs.temporal.io/develop/python/python-sdk-sandbox).
- Temporal docs: [Patching](https://docs.temporal.io/patching), [Worker Versioning](https://docs.temporal.io/worker-versioning), [Workflow message passing](https://docs.temporal.io/encyclopedia/workflow-message-passing), [Events reference](https://docs.temporal.io/references/events), [Visibility](https://docs.temporal.io/visibility), [Multi-Cluster Replication](https://docs.temporal.io/temporal-service/multi-cluster-replication).
- Temporal blog: [Designing a Workflow engine from first principles](https://temporal.io/blog/workflow-engine-principles) (sharding, transactional task queues, lineage from AWS SWF and Cadence).
- Uber Engineering: [Announcing Cadence 1.0](https://www.uber.com/blog/announcing-cadence/), 2023.
- AWS: [Choosing workflow type in Step Functions (Standard vs Express)](https://docs.aws.amazon.com/step-functions/latest/dg/choosing-workflow-type.html).
- Apache Airflow: [Dags](https://airflow.apache.org/docs/apache-airflow/stable/core-concepts/dags.html) and [XComs](https://airflow.apache.org/docs/apache-airflow/stable/core-concepts/xcoms.html).
- H. Garcia-Molina and K. Salem, [Sagas](https://dl.acm.org/doi/10.1145/38713.38742), SIGMOD 1987; Chris Richardson, [Saga pattern](https://microservices.io/patterns/data/saga.html).
- Confluent: [Apache Kafka, Purgatory, and Hierarchical Timing Wheels](https://www.confluent.io/blog/apache-kafka-purgatory-hierarchical-timing-wheels/).
- Related on this site: [Distributed job scheduler](job-scheduler.md), [Payment system](payment-system.md), [Digital wallet](digital-wallet.md), [Event-driven, CQRS and event sourcing](../patterns/event-driven.md), [Distributed transactions](../distributed/distributed-transactions.md), [Partitioning](../building-blocks/partitioning.md), [Distributed locks](../building-blocks/distributed-locks.md), [Resilience patterns](../patterns/resilience.md), [Multi-region and cells](../patterns/multi-region-cells.md), [Container orchestrator](container-orchestrator.md).
