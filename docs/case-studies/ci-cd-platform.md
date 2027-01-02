# Design a CI/CD Platform

!!! abstract "The problem in one minute"
    Build a hosted continuous integration and delivery service in the style of GitHub Actions or
    Buildkite. A push or pull request on a code host sends a webhook. The platform turns it into a
    **pipeline run**: a DAG of jobs read from a file in the repository at that commit. Each job runs on
    a fresh, isolated **runner** (a VM or microVM), streams its logs live, restores and saves caches,
    uploads artifacts, and may deploy to production behind approvals. It sounds like a job queue, and
    the [job scheduler](job-scheduler.md) is indeed its core. What makes it a distinct design problem is
    that **every job runs untrusted code from tens of thousands of tenants**, with secrets nearby, on a
    fleet that costs real money per idle minute. The hard parts are idempotent event ingestion, fair
    scheduling across orgs, surviving runner death without double-running deploys, sandboxing, cache
    integrity, and runner-fleet economics.

## 1. Clarify the problem

| Question you ask | Assumed answer |
|---|---|
| Hosted SaaS or an internal platform? | Hosted, multi-tenant, many organizations. Customers can also attach their own **self-hosted runners**. |
| Which code hosts? | Git hosts that send webhooks (GitHub-style). Pipeline definitions live in the repo as YAML. |
| Scale? | ~5M jobs/day, ~1M pipeline runs/day (about 5 jobs per run), ~3M webhook events/day. |
| Job shape? | Average 6 minutes on a 4 vCPU / 16 GB Linux runner. Long tail up to 6 hours. Some macOS, GPU and ARM pools. |
| Latency expectations? | Queue time (event to job start) p95 < 30 s for hosted runners when the org is under its quota. Live logs visible within ~2 s. |
| Security model? | Job code is untrusted: it may be a fork pull request from a stranger. Tenants must never see each other's code, secrets, caches or network. |
| Deployments? | Yes: environments (staging, production) with required approvals and progressive rollout. |
| Billing? | Per runner-minute, by machine size. Free tiers have concurrency caps. |

## 2. Requirements

**Functional**

- Ingest webhooks (push, pull request, tag, manual and scheduled triggers) and start the matching
  pipelines exactly once per event.
- Parse the pipeline file at the triggering commit into a DAG of jobs with `needs` dependencies,
  conditions, matrices and per-job runner labels (`linux-4core`, `gpu`, `self-hosted:prod-vpc`).
- Schedule jobs onto ephemeral runners. Support cancel, re-run (whole run or failed jobs), timeouts.
- Live log streaming to the browser, durable logs afterwards.
- Artifacts (build outputs passed between jobs and kept for download) and dependency caches.
- Encrypted secrets scoped to org, repo and environment. Short-lived cloud credentials via OIDC.
- Environments with protection rules: required reviewers, branch restrictions, one deploy at a time.
- Report status back to the code host (commit statuses / checks).

**Non-functional**

- Queue time p95 < 30 s, p99 < 2 min for hosted pools under quota.
- No lost events: a webhook that was acknowledged must produce a run (or a recorded decision not to).
- No duplicate runs per event. **No duplicate deploys** even when runners die mid-job.
- Strong isolation between tenants and between jobs of the same tenant.
- Control plane availability 99.95%. A control-plane outage must not kill running jobs.
- Fleet cost tracked per runner-minute; target > 70% runner utilization.

**Out of scope:** the code host itself, the artifact registry for container images (we integrate
with one), and the internals of test frameworks.

## 3. Back-of-the-envelope estimates

**Events and jobs.**

$$
\frac{3 \times 10^6 \text{ webhooks/day}}{10^5 \text{ s/day}} = 30/\text{s average}, \quad \approx 90/\text{s peak}
$$

$$
\frac{5 \times 10^6 \text{ jobs/day}}{10^5} = 50 \text{ jobs/s average}, \quad \approx 150 \text{ jobs/s peak (weekday working hours)}
$$

Webhook bursts are spikier than 3x: a bot that rebases 2,000 pull requests or a merge train can
produce hundreds of events in a minute, so the receiver is sized for bursts and buffers them.

**Concurrent runners (Little's law).** With an average job duration of 360 s:

$$
L = \lambda W: \quad 50 \times 360 = 18{,}000 \text{ runners average}, \qquad 150 \times 360 = 54{,}000 \text{ at peak}
$$

At 4 vCPU each, the peak fleet is about **216,000 vCPUs**. See
[Concurrency & Queueing Theory](../foundations/concurrency-queueing.md) and the
[queueing lab](../labs/queueing.md).

**Runner fleet cost.** Total work is \(5 \times 10^6 \times 6 = 3 \times 10^7\) runner-minutes/day
\(= 5 \times 10^5\) runner-hours/day. Assume a placeholder price of $0.20 per runner-hour for a 4 vCPU
VM on demand, and a 65% discount for spot or preemptible capacity (real prices vary widely by provider
and region).

| Provisioning strategy | Runner-hours paid per day | Cost per day | Utilization |
|---|---|---|---|
| Ideal (pay only for busy minutes) | 500,000 | $100K | 100% |
| Static fleet sized for peak, 24 h | 54,000 × 24 = 1,296,000 | $259K | 39% |
| Autoscaled, ~25% warm and scaling overhead | 625,000 | $125K | 80% |
| Autoscaled + 60% of hours on spot, ~5% rerun waste on that part | 250,000 on demand + 393,750 spot | $50K + $27.6K ≈ $78K | ~78% |

The spot line: 60% of 625,000 = 375,000 hours, plus 5% reruns = 393,750 hours at $0.07 ≈ $27.6K; the
remaining 250,000 hours at $0.20 = $50K. The arithmetic says the scheduler's autoscaling policy is
worth roughly $180K/day versus a static fleet, more than the whole control plane costs. Cost lives in
the fleet, not in the API servers. See [Capacity, Performance & Cost](../operations/capacity-cost.md).

**Control-plane writes.** About 6 state transitions per job:
\(5 \times 10^6 \times 6 = 3 \times 10^7\) writes/day = 300/s average, ~900/s peak. Heartbeats from
54,000 runners every 15 s add \(54{,}000 / 15 = 3{,}600\) writes/s at peak. One well-indexed relational
primary handles ~5K–20K writes/s, so v1 fits on one primary, but heartbeats are the largest write
stream and the first thing to move off it.

**Logs.** Assume 2 MB of log output per job: \(5 \times 10^6 \times 2\ \text{MB} = 10\) TB/day, which
is 100 MB/s average and ~300 MB/s peak of ingest. Logs compress roughly 8x, so 1.25 TB/day stored, and
**~112 TB** at 90-day retention.

**Artifacts.** Assume 10% of jobs upload an average of 50 MB: \(5 \times 10^5 \times 50\ \text{MB} =
25\) TB/day, **~750 TB** at 30-day retention. Object storage territory (see
[Object & Blob Storage](../building-blocks/object-storage.md)).

**Caches: the hidden bandwidth giant.** Assume 70% of jobs restore a 300 MB dependency cache:

$$
3.5 \times 10^6 \times 0.3\ \text{GB} = 1.05\ \text{PB/day} \Rightarrow \frac{1.05 \times 10^{15}}{10^5} \approx 10.5\ \text{GB/s average}, \approx 30\ \text{GB/s peak}
$$

Cache reads move about 100x more bytes than log ingest. This single number dictates that caches
live in the **same region (ideally the same zone) as the runners**, are served straight from object
storage over presigned URLs rather than through API servers, and never cross a billed egress boundary.

## 4. API design

Three audiences: code hosts (webhooks), users (REST/UI) and runners (an agent protocol). Runners
**poll outbound over HTTPS**, so self-hosted runners need no inbound firewall holes. Buildkite's agent
documents exactly this model.

```http
POST /hooks/github                       # from the code host
X-GitHub-Delivery: 72d3162e-cc78-11e3-81ab-4c9367dc0958
X-Hub-Signature-256: sha256=...
→ 202 Accepted                           # after durable enqueue, well under 10 s

POST /v1/repos/{repo}/runs               # manual trigger
{ "ref": "main", "workflow": ".ci/deploy.yml", "inputs": {"version": "1.42.0"} }
Idempotency-Key: 4f1c...
→ 201 { "run_id": "run_8812", "status": "queued" }

POST /v1/runs/{run_id}/cancel
POST /v1/runs/{run_id}/rerun   { "only_failed": true }
GET  /v1/jobs/{job_id}/logs?follow=true  → text/event-stream
POST /v1/deployments/{dep_id}/reviews   { "decision": "approve", "comment": "LGTM" }
```

Runner protocol (all calls carry a runner credential; job-scoped calls also carry the **lease epoch**):

```http
POST /runner/v1/jobs:acquire   { "runner_id": "r-91", "labels": ["linux","x64","4core"] }
→ 200 { "job_id": "job_77", "epoch": 3, "lease_ttl_s": 60,
        "job_token": "<short-lived, scoped to this job>", "spec_url": "..." }
→ 204 after ~30 s long-poll if no work

POST /runner/v1/jobs/job_77:heartbeat  { "epoch": 3 }          → 200 | 409 lease lost
POST /runner/v1/jobs/job_77/logs       { "epoch": 3, "seq": 41, "lines": [...] }
POST /runner/v1/jobs/job_77:complete   { "epoch": 3, "result": "success", "outputs": {...} }
POST /runner/v1/caches:lookup          { "keys": ["npm-linux-<hash>", "npm-linux-"] }
→ 200 { "key": "npm-linux-<hash>", "download_url": "<presigned>" }
```

- `acquire` is a long poll: the dispatcher holds the request open until a job fits the labels.
- A `409` on heartbeat means another attempt owns the job. The runner must kill the job and must not
  report success.
- The `job_token` grants exactly what this job needs (read this repo at this commit, write this run's
  artifacts and caches) and dies with the lease.

## 5. Data model

```mermaid
erDiagram
    ORG ||--o{ REPO : "owns"
    REPO ||--o{ RUN : "has"
    RUN ||--o{ JOB : "contains"
    JOB ||--o{ ATTEMPT : "executes as"
    ATTEMPT ||--o{ LOG_CHUNK : "streams"
    RUN ||--o{ ARTIFACT : "produces"
    REPO ||--o{ CACHE_ENTRY : "scopes"
    REPO ||--o{ ENVIRONMENT : "defines"
    ENVIRONMENT ||--o{ DEPLOYMENT : "receives"
    JOB ||--o| DEPLOYMENT : "may perform"
    RUN {
        bigint run_id
        string trigger_key
        string commit_sha
        string state
    }
    JOB {
        bigint job_id
        string state
        int attempt
        bigint lease_epoch
        timestamp lease_expires
    }
    CACHE_ENTRY {
        string scope
        string cache_key
        string blob_digest
    }
```

| Entity | Key | Store | Access pattern |
|---|---|---|---|
| Webhook delivery | `delivery_id` | Durable log (Kafka) + dedupe table with TTL | Append, dedupe lookup |
| Run | `run_id`, unique `(repo, trigger_key, workflow_path)` | Relational, sharded by org later | By repo and branch for UI, by id |
| Job | `job_id`, index `(pool, org, state)` | Relational, same shard as its run | Dispatch, lease updates, DAG release |
| Attempt | `(job_id, attempt)` | Relational | One row per execution, keeps history of retries |
| Log chunks | `(job_id, attempt, seq)` | Hot: in-memory log service. Cold: object storage | Append, tail, range read |
| Artifact | `(run_id, name)` → digest | Metadata in relational, blob in object storage | Write once, read by later jobs and users |
| Cache entry | `(repo, scope, cache_key)` → digest | Metadata store + content-addressed blobs | Exact and prefix lookup, LRU eviction |
| Secret | `(scope, name)` | Encrypted with envelope keys (KMS) | Decrypted only at dispatch |
| Environment, deployment, review | `(repo, env)`, `dep_id` | Relational | Approval gates, audit trail |

Runs and jobs belong in a **relational database**: the DAG release step ("job B becomes queued when
all of its needs succeeded") and the lease updates are multi-row conditional updates that want
transactions. Partition by org when one primary is not enough, since all of a run's jobs live in one
org. Blobs (logs, artifacts, caches) never go in the database.

## 6. High-level design

```mermaid
flowchart LR
    Host["Code host<br/>webhooks, status API"] --> WH["Webhook receiver<br/>verify HMAC, dedupe"]
    WH --> Q[["Event log<br/>Kafka, keyed by repo"]]
    Q --> Trig["Trigger service<br/>read pipeline file at SHA"]
    Trig --> DB[("Runs and jobs DB")]
    DB --> Disp["Dispatcher<br/>fair share, leases"]
    Disp <-->|"long-poll acquire"| Pool["Hosted runner pools<br/>microVM per job"]
    Disp <-->|"long-poll acquire"| SH["Self-hosted runners<br/>customer network"]
    Auto["Fleet autoscaler<br/>warm pools, spot"] -.-> Pool
    Pool -->|"log batches"| Logs["Log service<br/>hot tail, SSE"]
    Logs --> Obj[("Object storage<br/>logs, artifacts, caches")]
    Pool -->|"presigned PUT/GET"| Obj
    Sec["Secrets and OIDC issuer"] -.->|"at dispatch"| Disp
    Disp --> Dep["Deployment controller<br/>approvals, rollout"]
    DB --> Stat["Status reporter"] --> Host
```

**Write path (event to running job).**

1. The **webhook receiver** verifies the HMAC signature, writes the raw event to a durable log, and
   returns 202. GitHub's webhook guidance asks receivers to answer within 10 seconds and to use the
   `X-GitHub-Delivery` header to recognize duplicates, so heavy work happens downstream.
2. The **trigger service** consumes events in order per repo, fetches the pipeline file **at the
   event's commit SHA** (never at the branch head, which may have moved), evaluates filters (paths,
   branches), expands matrices, and writes the run plus all its jobs in one transaction. Jobs with no
   dependencies are `queued`, the rest `blocked`.
3. The **dispatcher** hands queued jobs to runners that long-poll with matching labels, respecting
   per-org quotas and fair share (§7.2). It grants a lease, mints the job token and attaches secrets.
4. The **runner** clones at the SHA, restores caches, runs steps, streams logs, uploads artifacts,
   heartbeats every 15 s, and completes with its lease epoch.
5. Completion releases dependents (`blocked` → `queued` when all `needs` succeeded, `skipped` when one
   failed) and the **status reporter** posts check results back to the code host.

**Read path.** The UI reads runs and jobs from the database (replicas for list views), live logs from
the log service over SSE, and finished logs and artifacts from object storage through presigned URLs.

**Log streaming.** The runner batches output every ~1 s or 64 KB, whichever comes first, tagged with
`(job, attempt, seq)`. The log service keeps an in-memory append buffer per active job, partitioned
by job id, and fans new lines out to viewers. Duplicate batches (a retried POST) are dropped by `seq`.
On completion it concatenates, compresses and writes one object per attempt, then drops the hot
buffer. Viewers of a finished job read the object. Masking of secret values runs in the runner **and**
again in the log service, because a step can print a secret in a form the runner did not anticipate.
Masking is hygiene, not a security boundary: `echo $SECRET | base64` defeats it. The real control is
not giving secrets to code that should not have them (§7.3).

```mermaid
sequenceDiagram
    participant H as Code host
    participant W as Webhook receiver
    participant T as Trigger service
    participant D as Dispatcher
    participant R as Runner
    participant L as Log service
    H->>W: POST webhook, delivery id d1
    W->>W: verify signature, dedupe d1, append to Kafka
    W-->>H: 202 Accepted
    W->>T: event d1 consumed from Kafka
    T->>H: fetch pipeline file at commit SHA
    T->>T: insert run with unique trigger key, insert jobs
    R->>D: acquire(labels), long poll
    D->>D: pick org by fair share, lease job, epoch 1
    D-->>R: job spec, job token, secrets
    loop every 15 s
        R->>D: heartbeat(job, epoch 1)
    end
    R->>L: log batches with seq numbers
    R->>D: complete(job, epoch 1, success)
    D->>D: release dependents, update run
    D->>H: post commit status
```

## 7. Deep dives

### 7.1 From webhook to run: idempotency at three levels

Webhooks are **at-least-once** in the best case and **at-most-once** in the worst. The sender may
redeliver (same delivery id), your receiver may crash after enqueueing but before answering (the
sender retries or a human clicks redeliver), and some events are simply never delivered. You need
dedupe for the first two and reconciliation for the third.

| Level | Duplicate source | Dedupe key | Mechanism |
|---|---|---|---|
| Delivery | Redelivery of the same webhook | `delivery_id` | Insert into a dedupe table (unique key, 7-day TTL) atomically with the enqueue (same transaction as an outbox row), so a crash between the two cannot make a redelivery look like a duplicate; on conflict return 202 and drop |
| Event to run | Kafka replay after a consumer crash, or the reconciler finding the same push | `trigger_key = (event_type, ref, sha)`, derived from the event content, plus `workflow_path` | Unique constraint on `run(repo, trigger_key, workflow_path)`; insert run and jobs in one transaction |
| Semantic | Two different events for the same commit (a push and a tag on one SHA) | Policy, not a key | Intentionally **not** deduped: both are legitimate runs. Concurrency groups decide which survives. |

The consumer's transaction makes Kafka replays harmless: the second insert hits the unique
constraint, the consumer treats that as success and commits its offset. Do not try to make Kafka
"exactly once" here. A unique constraint on a natural key is simpler and survives every bug upstream.
See [Queues, Pub/Sub & Logs](../building-blocks/messaging.md).

**Missed events.** Code hosts do not guarantee delivery, and your receiver will have outages. Run a
**reconciler** that periodically lists recent commits on active branches and open pull requests per
repo and compares them with runs it knows about, creating runs for gaps. Because the reconciler computes the
same content-derived `trigger_key` as the webhook path, it and a late webhook cannot both create a run.
User-requested re-runs are not new triggers; they add attempts to the existing run. Rate-limit
it against the host's API quotas and prioritize recently active repos.

**Superseded commits.** Ten pushes to a pull request branch in five minutes should not run ten full
pipelines. A **concurrency group** (for example `workflow + ref`) lets a new run cancel the in-progress
one. Cancellation races with completion, so every transition is a conditional update on the current
state (`UPDATE job SET state='cancelling' WHERE job_id=? AND state IN ('queued','assigned','running')`).
Whichever write lands first wins, and the loser sees zero rows updated. Deploy jobs are the exception:
cancelling a half-finished production deploy is worse than letting it finish, so deployment
concurrency groups **queue** rather than cancel.

**DAG release** is the other place where double-processing hides, and its twin, the lost wake-up.
Two upstream jobs finishing at the same instant each check "are all my dependent's needs
satisfied?". Without care both enqueue the dependent, or, worse, under snapshot or read-committed
isolation each transaction sees the *other* upstream still running, neither enqueues, and the
dependent stays `blocked` forever (write skew). A guarded
`UPDATE ... WHERE state='blocked' AND NOT EXISTS (unfinished needs)` prevents the double enqueue but
not the lost wake-up, because the `NOT EXISTS` reads other rows. Make both completions write the
**same row** instead: keep a `pending_needs` counter on the dependent and decrement it,
`UPDATE job SET pending_needs = pending_needs - 1, state = CASE WHEN pending_needs = 1 THEN 'queued' ELSE state END WHERE job_id=:dep AND state='blocked'`.
The row lock serializes the two decrements, so exactly one of them takes the count to zero and
queues the job. Locking the run row (`SELECT ... FOR UPDATE`) before the check, or serializable
isolation with retries, also works; a periodic sweeper for long-`blocked` jobs whose needs are all
done is a cheap backstop.

```mermaid
stateDiagram-v2
    [*] --> Blocked
    [*] --> Queued
    Blocked --> Queued: all needs succeeded
    Blocked --> Skipped: a need failed or condition false
    Blocked --> WaitingApproval: needs done, protected environment
    WaitingApproval --> Queued: reviewer approved
    WaitingApproval --> Rejected: rejected or timed out
    Queued --> Assigned: runner acquired lease
    Assigned --> Running: runner started steps
    Running --> Succeeded: complete with current epoch
    Running --> Failed: step failed or timeout
    Assigned --> Lost: lease expired
    Running --> Lost: lease expired
    Lost --> Queued: retry, attempt plus 1
    Lost --> Failed: retries exhausted or not retryable
    Queued --> Cancelled: cancel requested
    Running --> Cancelling: cancel requested
    Cancelling --> Cancelled: runner confirmed or lease expired
    Succeeded --> [*]
    Failed --> [*]
    Cancelled --> [*]
```

### 7.2 Scheduling: fair share, leases and runner death

**Matching.** A job declares labels; a runner advertises labels. The dispatcher keeps one logical
queue per `(region, pool)` and, inside it, one sub-queue per org. When a runner long-polls, the
dispatcher picks the next job for that pool and responds.

**Fairness between orgs.** FIFO across all orgs lets one monorepo that fans out 3,000 matrix jobs
starve everyone else for 20 minutes. Three layers:

1. **Hard concurrency caps per org and plan** (for example 20 concurrent jobs for free, 500 for
   enterprise). Jobs beyond the cap wait in the org's own sub-queue and do not consume shared capacity.
2. **Weighted fair share among orgs under their caps.** Each org has a weight \(w_o\) (from its plan)
   and a running count \(r_o\). The dispatcher gives the next free runner to the eligible org with the
   smallest \(r_o / w_o\). This is a simple form of weighted fair queueing; with several resource types
   (GPU, macOS) apply it per pool. The [job scheduler's fairness section](job-scheduler.md) and
   [Borg](../papers/borg.md) cover quotas and priorities in more depth.
3. **Priority within an org**: deploy jobs and default-branch builds before pull request builds, so a
   flood of PR runs cannot delay a hotfix.

Caps protect the platform; fair share protects tenants from each other when the platform is
saturated; priorities protect a tenant from itself. Rate-limit the API side separately (see
[Rate Limiting](../building-blocks/rate-limiting.md)).

**Assignment without double dispatch.** The dispatcher claims a job with a conditional update that
also bumps a fencing epoch:

```sql
UPDATE job
SET state = 'assigned', runner_id = :runner, attempt_id = :attempt,
    lease_epoch = lease_epoch + 1, lease_expires = now() + interval '60 seconds'
WHERE job_id = :job AND state = 'queued'
RETURNING lease_epoch;
```

Two dispatcher replicas racing for the same job cannot both succeed: one sees zero rows. With many
dispatchers polling the same queue, `SELECT ... FOR UPDATE SKIP LOCKED` lets each grab different
candidate rows without blocking. The database clock (`now()`) is the only clock that decides lease
expiry. Runner clocks are never trusted.

**Heartbeats and the reaper.** The runner heartbeats every 15 s with its epoch; the heartbeat extends
`lease_expires` only `WHERE lease_epoch = :epoch`. A reaper scans for `lease_expires < now()` and
moves the job to `Lost`, **incrementing the epoch** in the same statement. That increment is what
makes the race safe: a late heartbeat or `complete` from the old runner carries the old epoch and is
rejected with 409. This is the same lease plus fencing-token pattern as in the
[job scheduler](job-scheduler.md) and [Failure Modes & Detection](../distributed/failure-modes.md),
applied to runners instead of scheduler shards.

**Retry policy depends on what failed.**

| Failure | Retry automatically? | Why |
|---|---|---|
| Runner lost (VM died, spot reclaimed, network partition) | Yes, up to 2 times, on a different host | Infrastructure failure, not the user's fault. Billing should not charge for the lost attempt. |
| Step exited non-zero | No (unless the user configured retries) | Usually a real test failure. Auto-retrying hides flaky tests and doubles cost. |
| Timeout | No | Same as failure. Surface it. |
| Lost during a **deploy** job | **No.** Mark failed, page a human or let the deployment controller reconcile. | The old runner may still be pushing to production. A blind retry can run two rollouts at once. |

**Zombie runners.** A network-partitioned runner does not know it lost its lease. Fencing on the
control plane stops it from reporting success, but it could still act on the outside world. Three
defenses: the **job token is revoked** when the epoch changes, so the zombie can no longer fetch
secrets, push artifacts or write caches; short-lived OIDC credentials expire within minutes; and
deploys are not performed by the runner directly but **submitted to a deployment controller** that
is the single writer to an environment and holds the environment's own lease (§7.5). A zombie
runner can at worst submit a stale request, which the controller rejects by epoch.

**Scaling the dispatcher.** At 150 assignments/s the database is not the bottleneck; the heartbeat
stream (3,600/s at peak) is. Options, in order: batch heartbeats (the dispatcher absorbs beats in
memory and flushes lease extensions as one multi-row conditional `UPDATE` per second, still guarded
by epoch), move leases to a separate store (Redis or etcd, with the epoch written to the job row
transactionally on state changes only), then shard by org.

**Autoscaling the fleet.** Queue time is the SLO, so scale on **queued jobs and their age per pool**,
not CPU. Keep a **warm pool** of booted, idle runners sized from recent demand plus a forecast of the
weekday curve, because a cold VM takes 30–90 s while a warm one starts a job in about a second. Each
warm runner costs money every idle minute: the warm pool is the explicit price of the queue-time SLO.
Spot capacity takes jobs marked retry-safe (most PR builds); deploy jobs and jobs over an hour run on
on-demand capacity, since losing them is expensive.

### 7.3 Running untrusted code: isolation and secrets

Every job is arbitrary code. A fork pull request from an anonymous account is literally an attacker
asking you to run their program next to your other customers.

| Isolation option | Boundary | Start time | Density | Fit |
|---|---|---|---|---|
| Containers on a shared host | Linux namespaces and cgroups, shared kernel | < 1 s | Highest | Single-tenant internal CI only. A kernel bug is a cross-tenant breach. |
| Containers + gVisor-style user-space kernel | Syscalls intercepted by a sandbox kernel | ~1 s | High | Better, but compatibility gaps (Docker-in-Docker, some syscalls). |
| MicroVM per job (Firecracker-class) | Hardware virtualization, minimal device model | ~1 s cold, less from snapshot | High on bare-metal hosts | **Multi-tenant hosted runners.** |
| Full cloud VM per job | Hypervisor | 30–90 s | One job per VM | Simple v1, Windows and macOS, GPU passthrough |

**Decision:** one **microVM per job**, destroyed afterwards, on bare-metal hosts for Linux pools;
full VMs for macOS, Windows and GPU pools. AWS describes Firecracker (NSDI 2020) as giving the
isolation of virtualization with container-like overhead, built for running many tenants' code on
shared hosts. Never reuse a runner across jobs, even within one tenant: a compromised job could
otherwise poison the next job's toolchain. GitHub's guidance on `pull_request_target` warns that
self-hosted runners must be restricted from internal resources and not reused across runs, for the
same reason.

**Network.** Default-deny to the platform's internal ranges and the cloud **instance metadata
endpoint** (a classic route to stealing the host's credentials). Egress to the internet goes through
NAT; enterprises that need allowlisted source IPs get dedicated egress IPs per org. Apply egress
policy and bandwidth limits so a runner cannot be used for crypto mining at scale or as a DDoS source
(abuse detection on CPU and network patterns is part of the product).

**Secrets.**

- Stored with **envelope encryption**: each secret encrypted with a data key, data keys encrypted by
  a KMS master key. The control plane decrypts only at dispatch and sends the secret over TLS directly
  to the runner that holds the lease. See [Security Architecture](../operations/security.md).
- **Scope** to org, repo and environment. Environment secrets are released only after the
  environment's protection rules (such as required reviewers) pass, the same rule GitHub documents
  for its environments.
- **Fork pull requests get no secrets** and a read-only token. First-time contributors need a
  maintainer's approval before their workflow runs at all.
- Prefer **OIDC federation** over stored cloud keys. The platform signs a short-lived JWT with claims
  such as repo, ref, workflow and environment. The customer's cloud trusts the issuer and exchanges
  the token for credentials valid for minutes, scoped by those claims (for example "only the `main`
  branch of `org/payments` deploying to `production`"). There is no long-lived key to leak. The trust
  policy on the cloud side must check the subject claims precisely; a wildcard trusts every repo.

**Supply chain.** The build platform is a high-value target: compromise it and you sign malware with
the customer's keys. Generate signed **provenance** for artifacts (which source, which pipeline,
which builder), as described by the SLSA framework, so deploy targets can verify that an image was
built by the trusted platform from a reviewed commit.

The other direction matters as much: **third-party pipeline steps** run with the job's secrets. In March 2025
an attacker repointed most version tags of the popular `tj-actions/changed-files` action to a malicious
commit that printed secrets into build logs
([CISA alert](https://www.cisa.gov/news-events/alerts/2025/03/18/supply-chain-compromise-third-party-github-action-cve-2025-30066)).
A tag is mutable, so resolve every step to a full commit SHA, or better, record all of them in a lockfile
that the platform enforces, which is GitHub's
[current advice](https://docs.github.com/en/actions/reference/security/secure-use). Let an org allowlist
which publishers its pipelines may use.

### 7.4 Caches and artifacts: content addressing and poisoning

**Dependency caches** are keyed by a hash of the inputs that determine their contents, for example
`npm-linux-` + sha256 of `package-lock.json`. A lookup tries the exact key, then **restore-key
prefixes** (`npm-linux-`) to get the most recent partial match, which is still much faster than a
cold install.

- **Content-addressed blobs.** The cache entry maps a key to the sha256 digest of a tarball; blobs are
  stored by digest. Ten branches with the same lockfile share one blob. Uploads go directly to object
  storage with presigned URLs; the runner computes the digest, and the server verifies it before
  committing the entry.
- **Immutable keys.** The first writer of a key wins; later saves to the same key are no-ops. Mutable
  keys invite races (two jobs writing different tarballs under one key) and make restores
  non-reproducible.
- **Scopes prevent poisoning.** A pull request job may **read** caches from its own branch and the
  base branch but **write** only to its own branch scope. Otherwise a malicious pull request could
  save a trojaned `node_modules` under the main branch's key and every later main build, including
  release builds with secrets, would restore it. The same applies to privileged jobs that outsiders can
  trigger: GitHub gives `pull_request_target`, `issue_comment` and `workflow_run` runs
  [read-only access](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching)
  to the default branch's cache by default.
- **Eviction.** LRU by last access with a per-repo size cap (for example 10 GB) and a 7-day idle TTL.
  At ~10% of jobs saving 300 MB, new cache data is about \(5 \times 10^5 \times 0.3\ \text{GB} = 150\)
  TB/day, so the 7-day window bounds the store at roughly 1 PB before deduplication and per-repo caps.

**Remote build caches** (Bazel-style) go further: an **action cache** maps a hash of an action's
inputs and command to the digests of its outputs in a **content-addressable store**. A hit skips the
compile entirely. The CAS is safe to share because a blob is verified by its hash; the action cache
is not, because it is a claim that "these inputs produce these outputs". Only trusted builds (the
default branch on platform runners) may write action-cache entries; untrusted jobs read only. Bazel's
remote caching documentation covers the protocol.

**Artifacts** are immutable outputs addressed by digest and linked to the run that built them, with
provenance. The deploy stage consumes the **same digest** the tests ran against: build once, deploy
many (see [Deployment & Release Engineering](../operations/deployment.md)). Retention is a policy per
org (30–90 days) implemented with object-storage lifecycle rules; release artifacts are pinned.

| Option for cache storage | Pros | Cons |
|---|---|---|
| Object storage + metadata DB (chosen) | Cheap, durable, scales to PB, presigned direct transfer | Per-object latency of tens of ms; fine for 300 MB tarballs |
| Per-host local disk caches | Fastest, zero network | Hit rate collapses with ephemeral runners and large fleets |
| Regional read-through cache tier (NVMe) in front of object storage | High throughput for hot blobs | Another tier to run; justified once cache GB/s dominates |

### 7.5 The deployment stage: approvals, locks and progressive rollout

Delivery adds things CI never needed: humans in the loop, exclusive access to shared targets, and
actions that cannot be blindly retried.

- **Environments** carry protection rules: required reviewers (one approval from a listed set, with
  an option to forbid self-approval), branch restrictions (only `main` deploys to production), wait
  timers, and custom gates (a change-freeze calendar, an open-incident check).
- A job targeting a protected environment parks in `WaitingApproval`. The review API records who
  approved, when and what commit, in an append-only audit table. Pending approvals time out so
  parked jobs do not accumulate forever, and a new commit invalidates an approval for an old one.
- **One deployment per environment at a time.** The environment has a lease with a fencing epoch.
  Later deployments queue behind it; superseded queued ones (an older commit) are dropped.
- The deploy job does not run `kubectl apply` across the fleet itself. It **submits the artifact
  digest and target to a deployment controller**, which performs the progressive rollout (canary →
  zone → region waves), runs automated canary analysis, and rolls back on regression. The runner just
  waits and streams the controller's status. This keeps rollouts alive if the runner dies, and gives
  one place to enforce "never two rollouts on one environment".

```mermaid
sequenceDiagram
    participant J as Deploy job
    participant G as Approval gate
    participant U as Reviewer
    participant C as Deployment controller
    participant P as Production
    J->>G: request environment production for digest d42
    G->>U: notify, approval required
    U->>G: approve
    G->>G: record audit entry, release env secrets
    J->>C: submit rollout(d42), env lease epoch 7
    C->>P: canary 1 percent
    C->>C: compare canary vs baseline metrics
    alt healthy
        C->>P: zone, then region waves
        C-->>J: rollout complete
    else regression
        C->>P: roll back to previous digest
        C-->>J: rollout failed, rolled back
    end
```

Progressive delivery mechanics, bake times and canary statistics are covered in
[Deployment & Release Engineering](../operations/deployment.md); config pushes deserve the same
pipeline (see the [feature flags case study](feature-flags.md)).

## 8. Scaling and evolution

| Stage | Load | Design | What breaks first |
|---|---|---|---|
| **v1** | 1K jobs/day, one company | Webhook handler writes runs to Postgres; a few long-lived runner VMs; logs to files then object storage | Shared runners leak state between jobs; one big repo saturates them; no fairness |
| **v2** | 100K jobs/day, many orgs | Durable event log + dedupe; ephemeral VM per job; autoscaled pools; per-org caps; caches in object storage; secrets with KMS | Cold VM boots dominate queue time; heartbeat writes on the primary; cache bandwidth costs |
| **v3** | 5M jobs/day | MicroVMs on bare metal with snapshot restore; warm pools + forecast scaling; spot for retry-safe jobs; leases off the primary; org-sharded job DB; log service with hot tier; deployment controller | Single-region blast radius; noisy monorepos; abuse (mining) |
| **v4** | 50M jobs/day, global | **Cells**: each cell has its own dispatcher, DB shard, log service and runner pools; orgs pinned to a home cell; region-local caches; global control plane only for identity and billing | Cross-cell moves for growing orgs; capacity planning per hardware type |

The cell move in v4 is the important one: a bad dispatcher deploy or DB failure then affects one
cell's orgs, not every customer. See [Multi-Region & Cell-Based Architecture](../patterns/multi-region-cells.md).

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Webhook receiver down | Missed pushes, no CI | Delivery failure rate at the host, gap in events | Multi-zone receivers behind a load balancer; reconciler backfills missed commits |
| Duplicate webhook or Kafka replay | Duplicate runs, double billing | Unique-constraint hits counter | Dedupe table on delivery id; unique trigger key on runs |
| Runner VM dies or spot reclaimed | Job attempt lost | Lease expiry | Reaper requeues with epoch bump; auto-retry non-deploy jobs on another host; don't bill lost attempts |
| Network-partitioned zombie runner | Stale success reports, side effects | 409s on heartbeat | Fencing epochs, job token revocation, deploys via controller only |
| Dispatcher or DB outage | No new jobs start | Queue age, error rates | Running jobs keep running (runners buffer logs and completion locally and retry); multi-AZ DB failover; cells limit blast radius |
| Monorepo fans out thousands of jobs | Other orgs starve | Per-org running share, queue age by org | Per-org caps, weighted fair share, priority lanes |
| Cache poisoning from a PR | Malicious code in main or release builds | Cache writes by scope audit | Branch-scoped writes, immutable keys, digest verification, action-cache writes only from trusted builds |
| Secret printed to logs | Credential leak | Masking hits, secret scanning on logs | Masking in runner and log service; prefer OIDC short-lived creds; rotate on detection |
| Sandbox escape | Cross-tenant compromise | Host intrusion detection, anomaly alerts | MicroVM boundary, one job per VM, metadata endpoint blocked, patch cadence, bug bounty |
| Cloud region out of capacity for a pool | Queue time explodes | Pending VM requests, queue age | Multiple instance types per pool, cross-zone and cross-region overflow for non-pinned orgs, reserved baseline |

## 10. Trade-offs and alternatives

| Decision | Option A | Option B | Guidance |
|---|---|---|---|
| Runner acquisition | Runners pull (long poll) | Control plane pushes to agents | Pull: works through NAT and firewalls, natural backpressure. Push needs inbound connectivity. |
| Isolation | Containers | MicroVM or VM per job | Containers only when all code is trusted and single-tenant |
| Runner lifetime | Reused, long-lived | Ephemeral, one job | Ephemeral for anything multi-tenant or fork-facing; reuse only for trusted, cache-heavy internal builds |
| Capacity | Static fleet | Autoscaled warm pools + spot | Autoscale; the table in §3 shows the difference is most of the bill |
| Retry on runner loss | Always | Only for retry-safe jobs | Never auto-retry deploys; route them through a controller |
| Cloud credentials | Stored secrets | OIDC federation | OIDC wherever the target supports it |

!!! tip "Principal's lens"
    - **The fleet is the product's cost structure.** API servers are rounding error; runner-minutes,
      warm pools and cache bandwidth are the bill. The scheduler and autoscaler are where an
      architect's decisions turn into margin.
    - **Assume every job is hostile.** Isolation boundary, secret scoping, cache scoping and network
      policy all follow from that one sentence. Teams that start with "our users are developers, they
      are trusted" rebuild the runner layer later at great cost.
    - **"Retry" is a product decision, not a reliability default.** Auto-retrying tests hides flakiness
      and doubles cost; auto-retrying deploys causes incidents. Make retry semantics explicit per job
      type and keep deploy side effects behind a single-writer controller.
    - **Control-plane outages must not kill running work.** Runners should finish their job, buffer
      logs and completion, and report when the control plane returns. Designing for that from day
      one is much easier than retrofitting it.

## 11. Interview follow-ups

??? question "The same webhook arrives twice, 2 seconds apart, at two different receiver instances. What happens?"
    Both verify the signature. Both try to insert `delivery_id` into the dedupe table; the unique
    constraint lets one succeed and the other gets a conflict and returns 202 without enqueueing. If
    the dedupe insert happened but the process crashed before enqueueing, the redelivery is wrongly
    dropped, so do the dedupe insert and the enqueue as one unit (transactional outbox) or dedupe at
    the run level instead, where the unique `(repo, trigger_key, workflow_path)` constraint is the
    real guarantee.

??? question "A runner stops heartbeating halfway through a 40-minute job. Walk through what happens."
    After the lease TTL (60 s) the reaper moves the job to `Lost` and bumps the epoch, revoking the
    job token. If the job is retry-safe and under its retry limit, a new attempt is queued and picked
    up by another runner. If the original runner was only partitioned, its next heartbeat or
    completion gets 409 and it kills the job. Logs from both attempts are kept separately under
    `(job, attempt, seq)`. A deploy job is not retried; it is marked failed and the deployment
    controller's own state decides what production looks like.

??? question "How do you stop one customer's 3,000-job matrix from starving everyone else?"
    A per-org concurrency cap so excess jobs wait in that org's own queue, weighted fair share across
    orgs (give the next runner to the org with the lowest running-to-weight ratio), and priorities
    within the org so its own deploys and main builds are not stuck behind its PR matrix. Measure
    queue age per org, not just overall.

??? question "Why not just run jobs in Docker containers on big shared hosts?"
    Containers share the host kernel. A kernel exploit or a misconfiguration (privileged mode, mounted
    Docker socket) gives one tenant's code access to another tenant's jobs and secrets. For untrusted
    multi-tenant code, use a hardware virtualization boundary: a microVM per job is close to container
    density and start time, and the job's VM is destroyed afterwards.

??? question "How do you size the warm pool?"
    It is a queue-time versus cost trade-off. Measure job arrival rate per pool and the cold start
    time. Keep enough warm runners to absorb arrivals during one cold-start window at the target
    percentile, for example 150 jobs/s × 60 s boot = 9,000 runners at peak if everything were cold,
    then shrink it with snapshot-based microVMs (sub-second starts) and forecast the weekday curve so
    the pool grows ahead of 9 a.m. Report warm-pool idle cost as an explicit line item.

??? question "How could a pull request poison the main branch's build, and how do you prevent it?"
    By saving a tampered dependency cache or remote action-cache entry under a key that main builds
    restore. Prevent it by scoping cache writes to the PR's own branch (read access to base branch
    caches is fine), making keys immutable, verifying blob digests, and allowing action-cache writes
    only from trusted builds. Also give fork PRs no secrets and a read-only token.

??? question "Why should deploy jobs call a deployment controller instead of deploying directly?"
    Runners are ephemeral and can die or be partitioned mid-rollout. A controller that owns the
    environment (with a lease and fencing epoch) keeps one rollout at a time, continues or rolls back
    if the runner disappears, runs canary analysis consistently across teams, and is the single place
    to audit what is in production.

## References

- GitHub Docs, [Best practices for using webhooks](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks) (respond within 10 s, `X-GitHub-Delivery` for dedupe, redelivery).
- GitHub Docs, [Managing environments for deployment](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) (required reviewers, environment secrets).
- GitHub Docs, [Securely using pull_request_target](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target).
- GitHub Docs, [Secure your work (Actions security and OIDC)](https://docs.github.com/en/actions/how-tos/secure-your-work).
- Buildkite, [Agent documentation](https://buildkite.com/docs/agent/v3) and the [open-source agent](https://github.com/buildkite/agent).
- Agache et al., [Firecracker: Lightweight Virtualization for Serverless Applications](https://www.usenix.org/conference/nsdi20/presentation/agache), NSDI 2020.
- [gVisor](https://gvisor.dev/) (user-space application kernel for container sandboxing).
- Bazel, [Remote Caching](https://bazel.build/remote/caching).
- [SLSA: Supply-chain Levels for Software Artifacts](https://slsa.dev/spec/v1.2/) (v1.2, November 2025, added a Source Track next to the Build Track).
- GitHub Docs, [Secure use reference](https://docs.github.com/en/actions/reference/security/secure-use) and [Dependency caching](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching).
- Related on this site: [Distributed Job Scheduler](job-scheduler.md), [Deployment & Release Engineering](../operations/deployment.md), [Security Architecture](../operations/security.md), [Object & Blob Storage](../building-blocks/object-storage.md), [Queues, Pub/Sub & Logs](../building-blocks/messaging.md), [Multi-Region & Cell-Based Architecture](../patterns/multi-region-cells.md), [Feature Flags & Config Service](feature-flags.md).
