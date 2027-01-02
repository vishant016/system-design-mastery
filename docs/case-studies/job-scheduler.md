# Design a Distributed Job Scheduler

!!! abstract "The problem in one minute"
    Build a multi-tenant service that runs jobs at the right time: recurring jobs defined by cron
    expressions ("every day at 02:00 UTC") and one-off delayed jobs ("send this reminder in 3 days").
    At scale this means hundreds of millions of job definitions and billions of executions a day.
    Three things are hard. First, finding the jobs that are due *now* without scanning everything.
    Second, firing each scheduled occurrence once even while schedulers crash, restart and lose network
    connectivity. Third, running the jobs on a shared worker fleet fairly, with retries, timeouts and
    clear visibility into what happened. The central insight is that a distributed system cannot
    guarantee exactly-once execution. You build **at-least-once delivery plus idempotent execution**,
    then work hard to keep duplicates rare.

## 1. Clarify the problem

Before drawing boxes, pin down which scheduler you are building. "Job scheduler" covers four very
different systems: cluster schedulers like Borg (placing containers on machines), workflow engines
like Airflow (DAGs of data tasks), durable execution engines like Temporal (code that survives
crashes), and time-based trigger services (cron as a service). The interviewer almost always means the
last one, possibly with a dash of the others.

| Question you ask | Assumed answer |
|---|---|
| Recurring (cron) jobs, one-off delayed jobs, or both? | Both. Cron for maintenance and reports, delayed jobs for product features such as reminders and retries. |
| Who runs the job's code: us or the client? | We run it. A job is either an HTTP callback to a tenant endpoint or a container/function on our worker fleet. |
| Scale? | ~100M active recurring definitions, ~1B one-off jobs created per day, ~2B executions per day. |
| Timing precision? | Jobs should start within ~1 s of their scheduled time at p99. Sub-second precision is out of scope. |
| Execution guarantee? | At-least-once. Exactly-once is not promised. Jobs get a stable idempotency key. |
| Job duration? | Seconds to hours. A small fraction are long-running batch jobs. |
| Multi-tenant? | Yes, thousands of internal teams, with quotas and isolation. |
| Dependencies between jobs? | Simple DAG support (B runs after A succeeds) is nice to have. Full Airflow is out of scope. |
| What happens to schedules missed during an outage? | Configurable per job: skip, run once, or run all missed occurrences. |

## 2. Requirements

**Functional**

- Create, update, pause, resume and delete jobs. A job has a schedule (cron expression with time zone,
  or a fixed fire time), a target (HTTP endpoint, queue, or container image), a payload, a retry policy,
  a timeout, a concurrency policy and a catch-up policy.
- Trigger a job manually ("run now") and backfill a past date range.
- Execute each scheduled occurrence at least once, close to its scheduled time.
- Retry failed executions with exponential backoff and jitter, then move them to a dead-letter state.
- Show execution history: status, attempts, start and finish times, logs link, and the worker that ran it.
- Optional: dependencies (run B when A succeeds for the same logical date).

**Non-functional**

- **Correctness:** never silently lose a scheduled occurrence. Duplicates must be rare and detectable.
- **Timeliness:** p99 start delay under 1 s in steady state. The system degrades gracefully under a thundering herd.
- **Availability:** the control API at 99.9%, the firing path at 99.99%. A scheduler outage must not
  turn into permanently missed jobs.
- **Scalability:** scale horizontally in definitions, fire rate and execution concurrency.
- **Isolation:** one tenant's flood of jobs must not delay everyone else's.
- **Operability:** every execution is traceable, and the system exposes lag, backlog and error metrics.

**Out of scope:** placing containers on machines (assume a cluster manager such as Kubernetes or Borg
does that, see [Borg](../papers/borg.md)), sub-second timers, and arbitrary workflow code (that is
Temporal's niche).

## 3. Back-of-the-envelope estimates

Use the site's constants: 1 day ≈ \(10^5\) s.

**Fire rate**

$$
\text{executions/s} = \frac{2 \times 10^9}{10^5} = 2 \times 10^4 \text{ per second (average)}
$$

Average is misleading here, because cron traffic is extremely bursty. Humans write `0 * * * *` and
`0 0 * * *`. Assume 20% of the 100M recurring jobs are hourly and half of those fire on minute 0:

$$
\frac{100\text{M} \times 0.2 \times 0.5}{1 \text{ s}} = 10^7 \text{ jobs due in the same second}
$$

No sane system starts 10M jobs in one second. This one number drives a major design decision:
**spread the load**, either by adding deterministic jitter to cron jobs that don't need exact
alignment or by accepting that "due at 00:00:00" means "started between 00:00:00 and 00:00:30". Plan
for peaks of roughly 20–50x the average, about 400K–1M fires/s for short bursts, and a dispatch path
that absorbs bursts into a queue.

**Storage**

- Job definitions: 100M recurring + ~3B pending one-off jobs at any time (1B/day × ~3-day average delay).
  At ~1 KB each, that is 100 GB + 3 TB. Definitions belong in a sharded, replicated store, not in one
  database.
- Execution records: 2B/day × ~300 B ≈ 600 GB/day. With 30-day retention, that is ~18 TB, written
  once and rarely updated after completion. This is time-series data: partition it by day and drop old
  partitions instead of deleting rows.

**Schedule index in memory.** A scheduler that keeps the next 5 minutes of due work in memory holds
\(2 \times 10^4 \times 300 \approx 6\text{M}\) entries at the average rate, or more at the hourly spike.
At ~100 B per entry (job id, fire time, shard, priority), that is 0.6 GB plus spike headroom. Spread
across 100 scheduler partitions, it is trivial per process.

**Workers.** If the average job runs 10 s, Little's law gives the concurrency
\(L = \lambda W = 2 \times 10^4 \times 10 = 2 \times 10^5\) jobs running at once. At ~50 concurrent jobs
per worker host (I/O-bound callbacks), that is about 4,000 worker hosts, plus headroom for peaks. See
[Concurrency & Queueing Theory](../foundations/concurrency-queueing.md) and try the numbers in the
[queueing lab](../labs/queueing.md).

## 4. API design

A resource-oriented control API, plus a small worker protocol. See [API Design](../foundations/api-design.md).

```http
POST /v1/jobs
Idempotency-Key: 7f9c...            # client retries must not create two jobs
{
  "name": "nightly-invoice-rollup",
  "schedule": {"cron": "0 2 * * *", "timezone": "America/New_York", "jitter_seconds": 300},
  "target": {"type": "http", "url": "https://billing.internal/rollup", "method": "POST"},
  "payload": {"region": "us"},
  "timeout_seconds": 1800,
  "retry": {"max_attempts": 5, "initial_backoff_s": 30, "max_backoff_s": 1800},
  "concurrency_policy": "FORBID",     # ALLOW | FORBID | REPLACE
  "catchup_policy": "LATEST_ONLY",    # SKIP | LATEST_ONLY | ALL (bounded)
  "priority": "NORMAL"
}
-> 201 {"job_id": "job_01HZX...", "next_fire_times": ["2026-12-27T07:00:00Z", "..."]}

POST /v1/jobs/{job_id}:pause          POST /v1/jobs/{job_id}:resume
POST /v1/jobs/{job_id}:trigger        # run now, outside the schedule
POST /v1/jobs/{job_id}:backfill       {"from": "2026-12-01", "to": "2026-12-07"}
GET  /v1/jobs/{job_id}/executions?status=FAILED&limit=50
```

One-off delayed jobs use the same resource with `"schedule": {"at": "2026-12-29T09:00:00Z"}`. Returning
the next few fire times at creation is cheap and catches time zone mistakes early.

The worker protocol is lease-based (gRPC):

```text
Claim(worker_id, capabilities, max_tasks)   -> [Task{execution_id, attempt, lease_expiry, fencing_token, payload}]
Heartbeat(execution_id, fencing_token)      -> {lease_expiry, cancel_requested}
Complete(execution_id, fencing_token, status, result_ref)
```

Every task carries an idempotency key `job_id + ":" + scheduled_time`. Tenants should pass it to their
downstream systems so that a duplicate execution has no extra effect.

## 5. Data model

```mermaid
erDiagram
    JOB ||--o{ EXECUTION : "produces"
    JOB ||--o| DUE_ENTRY : "next occurrence"
    EXECUTION ||--o{ ATTEMPT : "retried as"
    TENANT ||--o{ JOB : "owns"
    JOB {
        string job_id
        string tenant_id
        string schedule
        string target
        string policies
        bigint version
        string state
    }
    DUE_ENTRY {
        bigint bucket
        int shard
        timestamp fire_time
        string job_id
        bigint job_version
    }
    EXECUTION {
        string execution_id
        string job_id
        timestamp scheduled_time
        string status
        int attempt
    }
    ATTEMPT {
        string execution_id
        int attempt
        string worker_id
        bigint fencing_token
        timestamp started_at
        string outcome
    }
    TENANT {
        string tenant_id
        int max_concurrency
        int fire_rate_quota
    }
```

| Entity | Key | Access pattern | Store |
|---|---|---|---|
| Job definition | `job_id` (hash-partitioned) | CRUD by id, list by tenant (secondary index) | Sharded relational DB or a NewSQL store (Spanner/CockroachDB-style) for transactional updates |
| Due entry (schedule index) | `(bucket, shard, fire_time, job_id)` | "give me everything in shard S due in minute M" range scan | Same store as definitions, so firing and next-occurrence writes can be one transaction |
| Execution | `(job_id, scheduled_time)` unique | insert on fire, update on status, list by job | Wide-column or time-partitioned SQL. The unique key gives deduplication. |
| Attempt | `(execution_id, attempt)` | append on each claim | Same as execution, TTL 30 days |

The key choice is the **due-entry table, partitioned by time bucket and shard**. A bucket is a minute
(epoch minutes). The shard is `hash(job_id) mod S` with S around 1,024. A scheduler that owns shard 17
reads `bucket = 29,512,345 AND shard = 17`, which is a narrow range scan that never touches jobs due next
week. This is the same trick as time-partitioned tables in [time-series systems](metrics-monitoring.md).
Without the bucket, "find due jobs" becomes `WHERE next_run_at <= now()` on one global index: a hot
index tail that every scheduler fights over.

Why keep the definition and the due entry in the same transactional store? When a cron job fires you
must atomically (a) record the execution, (b) delete this due entry and (c) insert the next one. If
(c) is lost, the job silently stops recurring, which is the worst bug a scheduler can have. See
[Relational Databases](../building-blocks/databases-relational.md) and
[Distributed Transactions](../distributed/distributed-transactions.md).

## 6. High-level design

```mermaid
flowchart LR
    Client["Tenants<br/>API, CLI, UI"] --> API["Job API service<br/>stateless"]
    API --> DefDB[("Job store<br/>definitions + due index")]
    Coord[("Coordination<br/>etcd or ZooKeeper")] -.->|"partition leases"| Sched
    Sched["Scheduler partitions<br/>leader per shard range"] -->|"scan next buckets"| DefDB
    Sched -->|"fire: enqueue task"| Queue[["Dispatch queues<br/>per priority and tenant class"]]
    Queue --> Disp["Dispatcher<br/>fair share and quotas"]
    Disp -->|"lease task"| Workers["Worker pool<br/>heartbeats"]
    Workers -->|"HTTP callback or container"| Targets["Tenant endpoints"]
    Workers -->|"complete or fail"| ExecDB[("Execution store<br/>time-partitioned")]
    Reaper["Lease reaper<br/>retry scheduler"] --> ExecDB
    Reaper -->|"re-enqueue"| Queue
    ExecDB --> Obs["Metrics, logs, traces"]
    Sched --> Obs
```

**Write path (create job).** The API validates the cron expression and time zone, computes the first
fire time, and inserts the definition and its first due entry in one transaction. With the
`Idempotency-Key` header, a client retry returns the same `job_id` (the idempotent-POST pattern from
[API Design](../foundations/api-design.md)).

**Firing path.**

1. A scheduler process holds leases on a range of shards (for example 0–15 of 1,024). Every few
   seconds it reads the due entries for the current and next bucket of its shards into an in-memory
   timer structure: a hierarchical timing wheel or a min-heap.
2. When an entry comes due, the scheduler runs one transaction: insert `EXECUTION(job_id,
   scheduled_time)` (the unique key makes a duplicate fire a no-op), delete the due entry, and for cron
   jobs insert the next due entry. The transaction includes a fencing check (see §7.2).
3. After the commit, it publishes a task message to the dispatch queue. If the publish fails, a
   sweeper later finds executions in `SCHEDULED` state with no enqueue acknowledgment and republishes
   them. That is the transactional outbox pattern (see [Event-Driven, CQRS](../patterns/event-driven.md)).

**Execution path.**

1. The dispatcher pulls from the queues, applies per-tenant concurrency limits and fair sharing, and
   hands tasks to workers that call `Claim`.
2. A worker gets a lease (for example 60 s) and a fencing token, runs the job, heartbeats every 20 s,
   and calls `Complete`.
3. If heartbeats stop (the worker crashed or was partitioned), the lease expires. The reaper marks the
   attempt `LOST` and schedules a retry with backoff, subject to `max_attempts`.

```mermaid
sequenceDiagram
    participant S as Scheduler shard owner
    participant DB as Job store
    participant Q as Dispatch queue
    participant W as Worker
    participant T as Tenant endpoint
    S->>DB: scan bucket M for owned shards
    DB-->>S: due entries
    Note over S: timer wheel fires at 02:00:00
    S->>DB: txn insert execution, delete due, insert next due (fencing epoch 42)
    DB-->>S: committed
    S->>Q: publish task(job, scheduled_time)
    W->>Q: claim
    Q-->>W: task, lease 60s, token 7
    W->>T: POST with Idempotency-Key job:2026-12-27T07:00Z
    loop every 20s while running
        W->>DB: heartbeat(token 7)
    end
    T-->>W: 200 OK
    W->>DB: complete(SUCCEEDED, token 7)
    alt worker dies before completing
        Note over DB: lease expires at T+60s
        DB->>Q: reaper re-enqueues attempt 2 after backoff
    end
```

## 7. Deep dives

### 7.1 Finding due jobs: four options

=== "DB polling with SKIP LOCKED"
    One table with an index on `next_run_at`. Each scheduler runs
    `SELECT ... WHERE next_run_at <= now() ORDER BY next_run_at LIMIT 500 FOR UPDATE SKIP LOCKED`,
    fires the rows and updates `next_run_at`. It is simple and transactional, and many job libraries
    for Postgres work this way. Airflow's HA scheduler also coordinates through database row locks
    (`SELECT ... FOR UPDATE`). **Breaks at:** a few thousand fires per second on one primary, because
    every scheduler contends on the same hot index tail and vacuum or lock pressure grows.

=== "Redis sorted set"
    `ZADD due <fire_ts> <job_id>`. Schedulers call `ZRANGEBYSCORE due -inf now LIMIT 0 500` and claim
    items atomically with a Lua script that removes and returns them. `ZADD` is O(log N); a range read
    of M items is O(log N + M) and removing them is O(M log N), so latency stays excellent for small
    batches. **Costs:** durability depends on AOF and replication settings, so an
    asynchronous failover can lose recent ZADDs or resurrect claimed items. One sorted set is also one
    hot key, so you shard into `due:{shard}` keys. Use it as a cache of the near horizon, not as the
    system of record.

=== "Time-bucketed partitioned table"
    Due entries keyed `(minute_bucket, shard)`. Scheduler partitions own shard ranges and read only the
    current bucket. Writes spread across buckets and shards, reads are narrow range scans, and old
    buckets are dropped whole. **Costs:** bucket granularity limits precision (you need an in-memory
    timer inside the bucket), and you must handle entries written into a bucket that was already
    scanned (a job created 5 s before it is due).

=== "Hierarchical timing wheel"
    An in-memory structure: an array of slots per tick (for example 1 s), with coarser wheels for
    minutes and hours. Insert and expire are O(1). Kafka uses hierarchical timing wheels for its request
    purgatory. **Costs:** it is memory-only, so it must be rebuilt from durable storage after a
    restart. It is a component, not a whole design.

**Decision:** use the time-bucketed table as the durable source of truth and a timing wheel for the
near horizon (the current bucket plus one). The scheduler loads bucket M+1 about 30 s before it
starts, so storage latency never shows up as firing latency. For jobs created inside the loaded
window, the API writes the due entry and also sends a best-effort "late insert" notification to the
owning scheduler, which adds it to its wheel. As a safety net, the scheduler re-scans the current
bucket every few seconds. Correctness comes from the table. The notification and the wheel only
provide speed.

| Approach | Fire throughput | Precision | Durability | Operational cost |
|---|---|---|---|---|
| DB polling + SKIP LOCKED | ~1K–5K/s per primary | poll interval (1–5 s) | strong | lowest |
| Redis sorted sets | 100K+/s per shard | ~ms | depends on persistence | medium |
| Bucketed table + timing wheel | scales with shards | ~ms within the loaded window | strong | higher (lease management) |
| Per-job durable timers (Temporal-style) | scales with history shards | ~ms to s | strong | run a whole platform |

### 7.2 Firing each occurrence once: leases, fencing and dedupe keys

There are three layers. Each one catches what the previous layer misses.

**Layer 1: one owner per shard.** A coordination service (etcd or ZooKeeper, see
[Chubby & ZooKeeper](../papers/chubby-zookeeper.md) and [Consensus](../distributed/consensus.md))
grants each scheduler a lease on a set of shard ranges. The lease has a TTL (for example 10 s) and is
renewed every 3 s. Rebalancing on membership change works like Kafka consumer groups. The
[Raft lab](../labs/raft.md) shows why the lease holder must be decided by a majority.

But a lease is a promise about time, and clocks and processes are unreliable. A scheduler can stall in
a 15-second GC pause, lose its lease and wake up still believing it owns shard 17. Meanwhile a new
owner has started firing the same jobs. See [Failure Modes](../distributed/failure-modes.md) and
[Time, Clocks & Ordering](../distributed/time-clocks.md).

**Layer 2: fencing tokens.** Every lease grant increments an epoch (etcd's revision or ZooKeeper's
zxid works). The scheduler writes its epoch into the firing transaction, and the job store rejects the
write when a higher epoch has already been seen for that shard. In practice you keep a `shard_owner`
row `(shard, epoch)` and the transaction does `UPDATE shard_owner SET epoch = :e WHERE shard = :s AND
epoch <= :e` and aborts unless exactly one row was updated. The zombie's write fails and it learns that
it lost ownership. The new owner writes its epoch as soon as it acquires the lease. Because every fire
in a shard touches that one row, fire due entries **in batches** (hundreds per transaction) so the row
lock does not cap a shard at a few hundred fires per second during the :00 spike.

**Layer 3: a natural idempotency key.** `EXECUTION(job_id, scheduled_time)` has a unique constraint.
Even if two schedulers race past the first two layers, only one insert succeeds. This layer cannot be
bypassed, because it encodes what "once" means for this domain: one execution per scheduled occurrence.

On the execution side the same pattern repeats. Workers hold a lease per attempt with a fencing
token. `Complete` and `Heartbeat` are rejected for stale tokens. A worker that loses its lease must
stop and must not report success, because the retry may already be running.

!!! warning "Exactly-once execution is not on the menu"
    If a worker calls a tenant's endpoint and crashes before recording success, the scheduler cannot
    know whether the side effect happened. It must retry, so the effect may happen twice. You can
    guarantee exactly-once **recording** of the outcome. You cannot guarantee exactly-once **side
    effects** unless the target participates through an idempotency key or a transactional handoff.
    Kubernetes' own CronJob documentation tells you that a CronJob may create two Jobs or none for a
    schedule and that your Jobs should be idempotent. State this early in the interview.

### 7.3 Retries, timeouts and poison jobs

- **Timeouts at two levels.** The job's own `timeout_seconds` (kill and mark `TIMED_OUT`) and the lease
  (detect dead workers). Keep the lease short (tens of seconds) and renew it by heartbeat. Do not make
  the lease as long as the job, or a crashed worker blocks a 2-hour job for 2 hours.
- **Backoff with jitter.** `delay = min(max_backoff, initial × 2^attempt) × random(0.5, 1.0)`. Without
  jitter, an outage of a downstream dependency turns into synchronized retry waves that knock it over
  again. See [Resilience Patterns](../patterns/resilience.md).
- **Retry budget per tenant.** If 30% of a tenant's executions are failing, retries can multiply load
  on an already struggling dependency. Cap retries as a fraction of first attempts (for example 20%)
  and pause the job after a sustained failure streak.
- **Poison jobs.** A job that crashes the worker (OOM, segfault) is retried and crashes the next
  worker too. Count crashes per job across attempts. After N crashes, quarantine the job to a
  dead-letter state with its last error, and alert the owner.
- **Retriable vs fatal.** HTTP 4xx (except 408 and 429) is usually fatal, while 5xx and timeouts are
  retriable. Let the target return an explicit `Retry-After`.

### 7.4 Missed schedules, catch-up and the thundering herd

Suppose the scheduler fleet was down for 3 hours (a bad deploy, a regional outage). When it comes back,
what should happen to an hourly job that missed 3 runs, or a job that runs every minute and missed 180?

| Catch-up policy | Behavior | Good for | Real-world equivalent |
|---|---|---|---|
| `SKIP` | Drop missed occurrences and resume at the next future time | Heartbeat or health jobs, cache warmers | Kubernetes `startingDeadlineSeconds` exceeded |
| `LATEST_ONLY` | Run once for the most recent missed occurrence | Report refresh, sync-to-latest jobs | Kubernetes CronJob's default: after missed schedules it starts one Job for the most recent one (and records a warning if more than 100 were missed). Airflow with `catchup=False` (the default for new DAGs since [Airflow 3.0](https://airflow.apache.org/docs/apache-airflow/3.0.0/release_notes.html); Airflow 2 defaulted to `True`). |
| `ALL` (bounded) | Run every missed occurrence, oldest first, up to a cap or window | Data pipelines where each interval's data must be processed | Airflow `catchup=True`, Temporal schedule catchup window |
| Deadline | Run only if still within X of the scheduled time | "Backup at 02:00, useless after 10:00" | Kubernetes `startingDeadlineSeconds` |

Because the definitions persist, recovery is just "scan buckets from the last checkpoint to now". The
policy decides what to do with each found entry. Record a `MISSED` execution row for skipped
occurrences so that "did my 02:00 job run?" always has an answer.

The bigger danger is the **recovery thundering herd**: 3 hours of backlog plus the current load, all
"due now". Mitigations:

1. Recovery fires are rate-limited and run at lower priority than on-time fires, so current work stays
   on time and the backlog drains behind it.
2. `ALL` catch-up is capped (for example at most 50 occurrences and a maximum window of 7 days). This
   matches Kubernetes' idea that more than 100 missed schedules signals a misconfiguration.
3. Deterministic jitter for jobs created with `jitter_seconds`: fire at
   `scheduled_time + hash(job_id) mod jitter`. This spreads the minute-0 spike across the window and
   stays stable from run to run, which matters for tenants who reason about timing.

!!! note "Time zones and DST are correctness bugs, not UI details"
    A job scheduled at 02:30 `America/New_York` does not exist on the spring-forward day and happens
    twice on the fall-back day. Pick a documented rule (for example, run once at the first valid
    instant), store the IANA zone name rather than an offset, and compute next fire times with a
    tested library. Store fire times in UTC in the due index.

### 7.5 Fairness, quotas and isolation across tenants

Thousands of tenants share the queues and workers. Without controls, one tenant who schedules 5M jobs
at 09:00 delays everyone.

- **Admission quotas** at the API: maximum definitions per tenant and maximum one-off jobs created per
  second (a token bucket, see [Rate Limiting](../building-blocks/rate-limiting.md) and the
  [rate-limiter lab](../labs/rate-limiter.md)).
- **Fire-rate quotas** at dispatch: each tenant gets a share of dispatch capacity. Use weighted fair
  queuing (deficit round robin over per-tenant sub-queues) so that a tenant's burst waits behind its
  own share, not behind everyone else's work.
- **Concurrency caps:** maximum running executions per tenant and per job (the
  `concurrency_policy`, see below).
- **Priority classes:** critical (billing, security), normal and batch, with separate queues and
  reserved worker capacity for critical work. Batch work can be preempted.
- **Bulkheads:** large or risky tenants get dedicated worker pools (cells). Dropbox's async task
  framework gives each job type dedicated worker clusters, queues and quotas. See
  [Multi-Region & Cell-Based Architecture](../patterns/multi-region-cells.md).

**Concurrency policy for recurring jobs** (borrowed from Kubernetes CronJob, whose names are worth
knowing): `Allow` lets runs overlap. `Forbid` skips a new run while the previous one is still
running. `Replace` cancels the running one and starts the new one. Temporal schedules offer a richer
set of overlap policies: skip, buffer one, buffer all, cancel other, terminate other, and allow all.

### 7.6 DAG dependencies, briefly

Airflow models a pipeline as a DAG of tasks, run once per *logical date*. Task B for date D becomes runnable
when its upstream tasks for date D have succeeded. (Since Airflow 3, a plain cron schedule only marks the
trigger time; a run that must cover a window, such as a full day, has to ask for
[CronDataIntervalTimetable](https://airflow.apache.org/docs/apache-airflow/stable/core-concepts/dag-run.html).)
To support simple dependencies in our scheduler:

- Store edges `(upstream_job, downstream_job)` and give each execution a **logical date**.
- When an execution succeeds, emit an event. A dependency resolver checks whether all upstream
  executions for that logical date have succeeded and, if so, creates the downstream execution.
- Detect cycles at definition time (topological sort). Expose "waiting on upstream" as an explicit
  state so users don't think the scheduler is broken.

If customers need loops, human approval steps, compensation or hours-long workflows, stop
reinventing and point them at a durable execution engine like Temporal, which persists every
workflow step as event history and replays it after crashes. A time-based trigger service and a
workflow engine are different products. Building one inside the other is a classic scope trap.

## 8. Scaling and evolution

| Stage | Load | Design | What breaks first |
|---|---|---|---|
| **v1** | ~10K jobs, ~10 fires/s | One Postgres, one active scheduler with leader election, `SKIP LOCKED` polling, workers pull from the same table | The single scheduler is a SPOF, so add a hot standby with leader election. Polling load on the primary grows. |
| **v2** | ~10M jobs, ~2K fires/s | Separate dispatch queue (Kafka or SQS-like), executions in their own table, several scheduler instances with row locking | The hot index on `next_run_at`, and the execution table growing without bound. The hourly spike causes p99 start-delay blowups. |
| **v3** | ~100M+ jobs, 20K avg / 500K+ peak fires/s | Time-bucketed sharded due index, shard leases with fencing, in-memory timing wheels, fair-share dispatcher, time-partitioned execution store, cells per tenant group | Coordination churn during rebalances, and hot tenants. Watch cross-cell capacity planning. |
| **v4** | Multi-region | Each job has a home region. Due index replicated with a consensus-based store (Spanner-like) or asynchronously replicated with regional failover and explicit catch-up policy | Failover without double-firing: rely on fencing epochs and the execution unique key, and accept duplicates for jobs marked as safe to repeat |

The first real wall is almost never "too many jobs stored". It is **the minute-0 spike** and **the
lack of isolation** between tenants. Invest there early.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Scheduler process crashes | Its shards stop firing until the lease expires (~10 s) | Lease expiry, fire-lag metric per shard | Fast lease takeover. The new owner rescans from its last checkpoint bucket. |
| Scheduler GC pause or network partition (zombie) | Two owners fire the same shard | Fencing rejects, duplicate-insert counter | Fencing epochs plus the unique `(job_id, scheduled_time)` key |
| Next-occurrence write lost | Recurring job silently stops forever | Audit job: every active recurring job must have exactly one future due entry | Same-transaction fire + reschedule. Nightly reconciler re-creates missing entries. |
| Job store primary failover | Firing pauses for seconds, and asynchronous replicas may lose recent writes | DB health checks, fire lag | Synchronous replication for the due index (see [Replication](../building-blocks/replication.md)). Catch-up scan after failover. |
| Dispatch queue outage | Executions are recorded but not delivered | Outbox age metric | Outbox sweeper republishes. Workers deduplicate by execution id. |
| Worker crash mid-job | Attempt lost, side effect may have happened | Heartbeat timeout | Lease expiry leads to a retry with the same idempotency key |
| Downstream endpoint down | Wave of failures and retries | Per-target error rate | Backoff with jitter, per-target circuit breaker, retry budget |
| Hourly thundering herd | p99 start delay jumps to minutes | Start-delay histogram by second-of-minute | Jitter, priority classes, autoscaled workers that pre-scale before :00 |
| Tenant floods scheduler | Other tenants delayed | Per-tenant backlog and share metrics | Admission quotas, fair queuing, cells |
| Clock skew on scheduler hosts | Jobs fire early or late | NTP offset alerts | Fire based on store/coordination time bounds. Never fire *early* by more than the skew bound. |
| Bad deploy of the scheduler | All shards misbehave together | Canary fire-lag and error SLOs | Shard-by-shard progressive rollout (see [Deployment](../operations/deployment.md)) |

**Observability.** The SLIs that matter are **start delay** (actual start minus scheduled time,
p50/p99), **fire success rate**, **missed-occurrence count**, **duplicate-execution rate**, **queue
backlog age per priority and tenant**, and **lease churn**. Emit a trace per execution that spans fire,
enqueue, claim and complete, so "why did my job start 4 minutes late?" can be answered from the
trace. See [Observability](../operations/observability.md) and [SRE Practices](../operations/sre.md).

## 10. Trade-offs and alternatives

| Decision | Option A | Option B | Choose A when | Choose B when |
|---|---|---|---|---|
| Due index | Relational/NewSQL bucketed table | Redis sorted sets | Durability and transactional reschedule matter (the default) | Short-lived delays where loss is tolerable, or as a cache in front of A |
| Ownership | Leader per shard via leases | Competing consumers with row locks | Scale beyond one DB primary, and in-memory timers needed | Small scale. Simplest correct design. |
| Delivery | Push to workers | Workers pull and claim | Very low latency to a small trusted fleet | Heterogeneous workers, natural backpressure (the default) |
| Guarantee | At-least-once + idempotency | At-most-once | Most business jobs | Jobs where a duplicate is worse than a miss (rare, for example "charge a card" without an idempotency key, which you should fix instead) |
| Build vs adopt | Custom service | Kubernetes CronJob, Airflow, Temporal, cloud schedulers | You need 100M+ definitions with multi-tenant fairness | Almost always for a single team or company-internal scale |

Real systems map onto this space as follows. **Kubernetes CronJob** is a controller that creates Job
objects from cron schedules. It is fine for thousands of schedules, not for product-scale delayed jobs.
**Airflow** is a DAG workflow scheduler backed by a metadata database. **Temporal**
offers durable timers and workflows that persist event history in a sharded persistence layer, and its
Schedules feature handles overlap and catch-up. **Dropbox ATF** is a published example of exactly this
case study: a task store polled into queues, claimed with timeouts and heartbeats, and at-least-once
execution.

!!! tip "Principal's lens"
    - **The contract is the product.** Write down the guarantees: at-least-once, start delay SLO, the
      catch-up semantics, the idempotency key format and the DST rule. Most scheduler incidents are
      contract misunderstandings ("I assumed it wouldn't overlap"), not code bugs.
    - **Silent non-execution is worse than duplicate execution.** Duplicates show up in the duplicate
      metric and idempotency keys absorb them. A missing next-occurrence row is invisible for weeks.
      Build the reconciler that proves every active job has a future fire time.
    - **Cron syntax is a load generator controlled by humans.** Default to jitter, show users the
      spike they are joining, and price or quota top-of-hour slots if needed.
    - **Don't become Airflow or Temporal by accident.** Each "small" feature (conditional branches,
      waits for signals, per-step retries) pulls you toward a workflow engine. Decide that boundary
      explicitly and integrate instead of reinventing.
    - **Ownership and cost.** At 4,000 worker hosts, idle capacity held for the :00 spike is real
      money. Batch-priority preemption and predictive pre-scaling usually pay for themselves. See
      [Capacity, Performance & Cost](../operations/capacity-cost.md).

## 11. Interview follow-ups

??? question "How do you guarantee a job runs exactly once?"
    You can't, in general. A worker can perform the side effect and crash before recording success, so
    the system must retry. Promise at-least-once execution, make duplicates rare with shard leases,
    fencing tokens and a unique `(job_id, scheduled_time)` execution key, and give every execution a
    stable idempotency key that the job passes to downstream systems. Exactly-once *effect* is then
    achieved end to end by the target deduplicating on that key.

??? question "A scheduler node pauses for 30 seconds in GC. Walk through what happens."
    Its lease (10 s TTL) expires, and the coordinator grants the shards to another node with a higher
    epoch. The new owner rescans the current bucket and fires due jobs. The old node wakes up and tries
    to commit fires with the old epoch. The store rejects them because a higher epoch is recorded for
    the shard, and even if one slipped through, the unique execution key would reject the duplicate.
    The old node then sees that its lease is gone and drops its in-memory wheel.

??? question "How do you handle 10 million jobs all scheduled for midnight?"
    Separate *firing* from *executing*. Firing is cheap (a DB write and an enqueue), and sharding
    spreads it across hundreds of schedulers. Execution is absorbed by the queue: workers drain it at
    their capacity, fair-share dispatch keeps tenants isolated, and critical classes get reserved
    capacity. Then reduce the spike at the source: default jitter windows, pre-scaling workers before
    the hour, and nudging users toward `H`-style hashed minute fields (as Jenkins does) instead of `0`.

??? question "How would you support 'run this in 30 days' for a billion jobs without keeping them in memory?"
    Keep only the near horizon in memory. One-off jobs are durable due entries in the bucket for their
    fire minute. Schedulers load buckets just before they start. A billion future jobs cost only disk,
    roughly 1 KB each, about 1 TB in a sharded store. Memory scales with the fire rate times the
    look-ahead window, not with the total number of pending jobs.

??? question "What if the job store region goes down?"
    With a multi-region consensus store, another region's schedulers take over the shard leases and
    continue, with a short pause equal to the lease timeout. With asynchronous replication you may
    lose the last seconds of writes. On failover, run catch-up scans from the last replicated checkpoint
    and apply each job's catch-up policy. Some recently fired jobs may fire again, which idempotency
    keys must absorb. State the RPO and RTO explicitly (see [Availability & SLOs](../foundations/availability-slos.md)).

??? question "How is this different from a message queue with delayed delivery?"
    Delayed delivery (for example a visibility timeout or a delay queue) covers short, one-off delays
    and often has a maximum delay. A scheduler adds recurring schedules, time zones, pause and resume,
    catch-up semantics, concurrency policies, history and per-tenant quotas. Internally the scheduler
    *uses* a queue for dispatch. Compare with the [distributed message queue](distributed-message-queue.md) case study.

??? question "How do you test that the scheduler never misses a run?"
    Use property-based and simulation tests with a fake clock: random crashes, pauses and lease
    expiries, then assert that every occurrence has exactly one `EXECUTION` row (fired or `MISSED` by
    policy). In production, run canary jobs per shard every minute and alert on the start-delay SLO and
    on missing canary executions. A nightly reconciler checks that every active recurring job has
    exactly one future due entry.

## References

- [Kubernetes CronJob documentation](https://kubernetes.io/docs/concepts/workloads/controllers/cron-jobs/): concurrency policy, `startingDeadlineSeconds`, the missed-schedules rule and the idempotency warning.
- [Apache Airflow: Scheduler](https://airflow.apache.org/docs/apache-airflow/stable/administration-and-deployment/scheduler.html): HA schedulers coordinated through database row-level locks.
- [Apache Airflow: DAG Runs](https://airflow.apache.org/docs/apache-airflow/stable/core-concepts/dag-run.html): data intervals, catchup and backfill.
- [Temporal: Schedules](https://docs.temporal.io/schedule): overlap policies, catchup window, backfill and pause.
- [How we designed Dropbox ATF: an async task framework](https://dropbox.tech/infrastructure/asynchronous-task-scheduling-at-dropbox): a production delayed-task system with at-least-once execution, claims and heartbeats.
- [Apache Kafka, Purgatory, and Hierarchical Timing Wheels](https://www.confluent.io/blog/apache-kafka-purgatory-hierarchical-timing-wheels/): timing wheels in a production system.
- [Scaling Slack's Job Queue](https://slack.engineering/scaling-slacks-job-queue/): adding Kafka as a durable buffer in front of a Redis-based job queue.
- Related on this site: [Queues, Pub/Sub & Logs](../building-blocks/messaging.md), [Partitioning](../building-blocks/partitioning.md), [Consensus](../distributed/consensus.md), [Resilience Patterns](../patterns/resilience.md), [Borg](../papers/borg.md).
