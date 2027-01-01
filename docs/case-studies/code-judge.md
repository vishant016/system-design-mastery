# Design an Online Code Judge (LeetCode-like)

!!! abstract "The problem in one minute"
    Users write a solution to a programming problem, press **Submit**, and within seconds get a
    verdict: Accepted, Wrong Answer, Time Limit Exceeded, Memory Limit Exceeded, Runtime Error or
    Compilation Error. Behind that button the platform compiles and runs **arbitrary code written by
    strangers** against hidden test data, measures its CPU time and memory precisely enough that a
    verdict near the limit is fair, and does it again tens of thousands of times in the last ten
    minutes of a contest. The hard problems are: a sandbox strong enough that a kernel exploit in one
    submission does not leak every hidden test or other users' code; timing that is reproducible on a
    shared fleet; a pipeline where workers crash and messages are redelivered but every submission
    gets exactly one final verdict; test data that is cached close to the workers but never leaks; and
    a contest spike that you know is coming and must absorb without making the scoreboard unfair.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
|---|---|---|
| Practice only, or contests too? | Both: a practice archive plus weekly rated contests | Contests create the spike and the fairness requirements |
| Problem style? | Both "write a function" (harness supplied per language) and "read stdin, write stdout" | Harness generation per language; checker design |
| How many languages? | About 20 (C, C++, Java, Kotlin, Python, Go, Rust, JavaScript, C#, ...) with pinned versions | Runtime images, per-language limits |
| Registered and daily users? | 20 million registered, 1 million daily active | Load estimates |
| Submissions per day? | 4 million Submits and 6 million Runs on a normal day | Fleet size |
| Largest contest? | 50,000 participants, 90 minutes, 4 problems | Spike size and scoreboard load |
| What does the user see on failure? | Verdict, failing test number, time and memory; input and output only for sample tests | Hidden-test leakage |
| Special judges? | Yes: float tolerance, multiple correct answers, interactive problems | Checker and interactor sandboxing |
| Custom input on Run? | Yes; the platform shows the expected output for it | Runs the reference solution on user input |
| Plagiarism checks? | After each rated contest, before ratings are final | Batch job, human review |

## 2. Requirements

**Functional**

- Submit code for a problem in a supported language; receive a final verdict with time, memory and
  the first failing test.
- **Run** code on sample tests or custom input and see output, expected output and errors.
- Contests: registration, start and end times, problems hidden until start, a live scoreboard with
  ICPC-style penalty time, an optional freeze, and rejudges.
- Problem setters upload tests, a reference solution, a checker and limits; changes are versioned.
- Admins rejudge a problem, a contest or a single submission after a test or checker fix.

**Non-functional**

- **Isolation:** a submission cannot read other submissions, hidden tests it is not being judged
  on, credentials, or the network; an escape from the inner sandbox still lands in a boundary with
  nothing valuable in it.
- **Fairness:** the same code on the same tests gets the same verdict. Measured CPU time varies by
  at most ~5% between runs on judge hosts (a design target we enforce by measurement, section 7.3).
- **Verdict latency:** practice p95 under 10 s from Submit to verdict; contest p95 under 30 s even in
  the final minutes. Run p95 under 5 s.
- **Exactly one final verdict per submission per judge epoch**, despite at-least-once delivery.
- **Availability:** submission intake 99.95% during contests (a rejected submission in the last
  minute is unrecoverable for the participant); judging may lag, but never loses work.
- **Durability:** an acknowledged submission is never lost; its receipt time is the contest timestamp.

**Out of scope**

- The problem authoring IDE, editorials and discussion forums, rating algorithms (Elo-style rating
  changes), proctoring, and general-purpose notebooks or online IDEs with persistent state.

## 3. Back-of-the-envelope estimates

Using 1 day ≈ 10⁵ s and peak ≈ 3× average (see
[back-of-the-envelope estimation](../foundations/estimation.md)). All workload numbers below are
assumptions for this design, not figures from any real platform.

**Practice load.** Assume a Submit costs 3 CPU-seconds on average (compile, then run all tests until
the first failure, plus the checker) and a Run costs 1 CPU-second:

$$
4 \times 10^6 \times 3 + 6 \times 10^6 \times 1 = 1.8 \times 10^7 \text{ CPU-s/day}
\Rightarrow \frac{1.8 \times 10^7}{10^5} = 180 \text{ cores busy on average}
$$

At 3× peak that is 540 cores busy. Judging runs **one submission per physical core** (section 7.3),
and we target 60% utilization to keep queues short, so practice needs about 900 physical cores:
roughly 30 hosts with 32 physical cores each, two of which per host are reserved for housekeeping
(section 7.3).

**Contest spike.** 50,000 participants × about 6 submissions each = 3 × 10⁵ submissions in 90
minutes. Assume 20% arrive in the final 10 minutes:

$$
\frac{0.2 \times 3 \times 10^5}{600 \text{ s}} = 100 \text{ submissions/s},\quad \approx 300/\text{s in the worst seconds}
$$

Contest tests are larger; assume 4 CPU-s per submission. That is \( 300 \times 4 = 1{,}200 \) cores
busy, on top of the practice peak: about 1,740 busy cores, or ~2,900 cores at 60% utilization. The
contest roughly **triples** the fleet for two hours a week.

**The expensive tail.** A solution that runs just under a 2 s limit on each of 60 tests costs
120 CPU-s, forty times the average. A few hundred of these in the final minute (the classic
"optimize until it passes" loop) cost 3-4 × 10⁴ CPU-s, about half of the \( 300 \times 60 \times 4
\approx 7 \times 10^4 \) CPU-s the peak minute needs anyway, so the 4 CPU-s average must be measured
from past contests, tail included. A **total CPU budget per submission** (for example the sum of the
per-test limits, capped at 180 s, with TLE when it is exhausted) bounds the worst case; if the cap is
below the sum, say so on the problem page, because a program within every per-test limit can then
still fail.

**Test data.** 3,500 problems; median 5 MB of tests, p99 500 MB; with versions, about 100 GB in
total. This fits on a worker's local SSD, so workers can cache every problem. The risk is the cold
fetch: 1 GB at 1 Gbit/s takes about 8 s, too slow to do in the first seconds of a contest on 100 new
workers at once. Pre-stage before the contest starts.

**Submission storage.** \( 4 \times 10^6 \times 4 \text{ KB} \) (code plus result metadata) = 16 GB/day,
about 6 TB/year before compression. Runs are kept for 7 days only.

**Scoreboard.** 50,000 participants plus ~100,000 spectators polling every 30 s:
\( 1.5 \times 10^5 / 30 = 5{,}000 \) reads/s. Computing the full ranking from 3 × 10⁵ submissions in
memory takes well under a second, so build one snapshot every few seconds and serve it from a cache
or CDN.

!!! info "What the numbers tell you"
    Storage and request rates are small. The design pressure is **CPU in a narrow window**: a
    contest triples compute demand for two hours, on a schedule known days in advance, with a heavy
    tail of near-limit submissions. Three consequences follow. Capacity is **scheduled, not reactive**
    (pre-scale and pre-stage tests before the start). Each core can only judge one thing at a time
    if timing is to be fair, which rules out the usual trick of overcommitting CPU. And because the
    contest timestamp is the receipt time, **queueing delay is acceptable** during the spike as long
    as no submission is lost.

## 4. API design

REST for commands and queries, a WebSocket (or server-sent events) stream for verdict updates (see
[API design](../foundations/api-design.md)).

```http
POST /v1/problems/two-sum/submissions
Authorization: Bearer <token>
Idempotency-Key: 7f1c...e9

{ "language": "cpp17-gcc13", "code": "#include <bits/stdc++.h> ...", "contest_id": "weekly-412" }

202 Accepted
{ "submission_id": "sub_01JH...", "status": "QUEUED", "received_at": "2027-01-10T14:29:58.214Z",
  "queue_position_hint": 1834 }
```

```http
GET /v1/submissions/sub_01JH...

200 OK
{ "status": "FINAL", "verdict": "TIME_LIMIT_EXCEEDED", "failed_test": 17,
  "max_cpu_ms": 2000, "max_memory_kb": 48210, "judge_epoch": 1,
  "language": "cpp17-gcc13", "problem_version": 6 }
```

```http
POST /v1/problems/two-sum/runs
{ "language": "python3.12", "code": "...", "input": "4\n2 7 11 15\n9\n" }   // input optional

202 Accepted  { "run_id": "run_01JH..." }

GET /v1/runs/run_01JH...
200 OK  { "status": "FINAL", "stdout": "0 1\n", "expected": "0 1\n", "verdict": "OK",
          "cpu_ms": 41, "stderr_tail": "" }
```

```http
GET  /v1/contests/weekly-412/scoreboard?page=1&size=100     // cached snapshot, has "as_of"
GET  /v1/stream?subscribe=sub_01JH...,run_01JH...            // WebSocket: status transitions
POST /v1/admin/rejudge { "problem_id": "...", "since_version": 5, "scope": "contest:weekly-412" }
```

Design notes:

- **Submit is asynchronous.** The API durably records the submission and returns `202`; judging
  happens later. `received_at` is stamped by the server at that durable write and is the only time
  that counts for contest penalties.
- **Idempotency-Key** turns a client retry after a timeout into the same submission, not a second
  wrong attempt that costs 20 penalty minutes (see [resilience: idempotency](../patterns/resilience.md#idempotency)).
- **Languages are named with versions** (`python3.12`, not `python`). A verdict is only reproducible
  against a pinned runtime.
- **Errors never echo hidden data.** The response carries the failing test's number, not its input
  or output, unless the test is a sample.

## 5. Data model

Submissions and contest state live in a relational database (PostgreSQL in v1 and v2), partitioned
by `submission_id` later. Test data and code bodies larger than a few KB live in object storage.

```sql
CREATE TABLE problem_versions (
  problem_id        BIGINT,
  version           INT,
  test_manifest_sha CHAR(64),   -- hash of the manifest below
  checker_sha       CHAR(64),   -- trusted checker binary or standard checker id
  time_limit_ms     INT,
  memory_limit_mb   INT,
  created_at        TIMESTAMPTZ,
  PRIMARY KEY (problem_id, version)
);

-- manifest (JSON in object storage, content-addressed):
-- [{ "test": 1, "input_sha": "...", "output_sha": "...", "bytes": 1204, "sample": true }, ...]

CREATE TABLE languages (
  language_id     TEXT PRIMARY KEY,          -- 'cpp17-gcc13'
  image_digest    TEXT NOT NULL,             -- sha256 of the runtime image
  compile_cmd     TEXT,                      -- NULL for interpreted languages
  run_cmd         TEXT NOT NULL,
  time_factor     NUMERIC NOT NULL DEFAULT 1,-- only if the platform uses multipliers
  enabled         BOOLEAN NOT NULL
);

CREATE TABLE submissions (
  submission_id   TEXT PRIMARY KEY,          -- time-sortable ID
  user_id         BIGINT NOT NULL,
  problem_id      BIGINT NOT NULL,
  problem_version INT NOT NULL,              -- pinned at receipt
  language_id     TEXT NOT NULL,
  code_ref        TEXT NOT NULL,             -- inline or object key
  contest_id      TEXT,
  received_at     TIMESTAMPTZ NOT NULL,      -- penalty clock
  idempotency_key TEXT,
  status          TEXT NOT NULL,             -- QUEUED | JUDGING | FINAL
  judge_epoch     INT NOT NULL DEFAULT 1,    -- bumped by rejudge
  verdict         TEXT,                      -- AC, WA, TLE, MLE, RE, CE, OLE, SE
  failed_test     INT,
  max_cpu_ms      INT,
  max_memory_kb   INT,
  attempts        INT NOT NULL DEFAULT 0,
  UNIQUE (user_id, idempotency_key)
);

CREATE TABLE judge_results (                 -- one row per completed judging attempt
  submission_id  TEXT,
  judge_epoch    INT,
  attempt        INT,
  worker_id      TEXT,
  verdict        TEXT,
  per_test       JSONB,                      -- [{test, verdict, cpu_ms, wall_ms, mem_kb}]
  finished_at    TIMESTAMPTZ,
  PRIMARY KEY (submission_id, judge_epoch, attempt)
);

CREATE TABLE outbox (id BIGSERIAL PRIMARY KEY, topic TEXT, payload JSONB, created_at TIMESTAMPTZ);
```

Two choices matter. `problem_version` and `language_id` (with its image digest) are **pinned at
receipt**, so a later test fix does not silently change old verdicts; a rejudge is an explicit,
logged operation that bumps `judge_epoch`. And `judge_results` keeps every attempt, so when two
attempts of the same epoch disagree, the disagreement is visible (section 7.4).

## 6. High-level design

```mermaid
flowchart LR
    U["Browser / app"] --> GW["API gateway<br/>auth, rate limits"]
    GW --> SUB["Submission service"]
    GW --> SB["Scoreboard service"]
    GW --> WS["Stream gateway<br/>(WebSocket)"]
    SUB --> DB[("Submissions DB<br/>+ outbox")]
    SUB --> OBJ[("Object storage<br/>code, tests, manifests")]
    DB --> RELAY["Outbox relay"]
    RELAY --> QC["Queue: contest"]
    RELAY --> QS["Queue: practice submit"]
    RELAY --> QR["Queue: run"]
    subgraph FLEET["Judge fleet (bare-metal hosts)"]
        AG["Judge agent<br/>(per microVM)"]
        SBX["Per-submission sandbox<br/>namespaces + cgroups + seccomp"]
        CACHE[("Local SSD<br/>test cache")]
        AG --> SBX
        AG --> CACHE
    end
    QC --> AG
    QS --> AG
    QR --> AG
    CACHE -.->|"fetch by sha256"| OBJ
    REG[("Image registry<br/>pinned digests")] -.-> FLEET
    AG -->|"verdict (idempotent)"| RES["Result service"]
    RES --> DB
    RES --> EV["Verdict events"]
    EV --> SB
    EV --> WS
    EV --> PL["Plagiarism batch<br/>(after contest)"]
    SB --> SNAP[("Scoreboard snapshots<br/>cache / CDN")]
```

**Submit flow.**

1. The gateway authenticates and applies per-user limits (section 7.6). The submission service
   validates language, size (for example 64 KB of source) and contest window, then in **one
   transaction** inserts the submission row with `received_at = now()` and an outbox row. It
   uploads large code to object storage first, so the row never points at a missing object.
2. The outbox relay publishes a small message `{submission_id, judge_epoch, priority}` to the queue
   for its class. Three queues give three bulkheads: a flood of Runs cannot delay contest verdicts
   (see [bulkheads](../patterns/resilience.md#bulkheads)).
3. A judge agent with a free core pulls from the queues in priority order, takes a lease, loads the
   code, the pinned runtime image and the test manifest, fetching any missing test files into its
   SSD cache and verifying their hashes.
4. It compiles in one sandbox, then runs each test in a fresh sandbox, stopping at the first failure
   (or running all tests when the problem uses partial scoring). A trusted checker compares outputs.
5. It posts the verdict to the result service, which writes it with a conditional update and emits a
   verdict event. The stream gateway pushes it to the user; the scoreboard service folds it into the
   next snapshot.

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Submission service
    participant D as DB + outbox
    participant Q as Queue
    participant J as Judge agent
    participant R as Result service
    participant B as Scoreboard
    C->>S: POST /submissions (Idempotency-Key)
    S->>D: INSERT submission + outbox (received_at)
    S-->>C: 202 {submission_id}
    D-)Q: relay publishes {id, epoch, priority}
    J->>Q: receive (lease, visibility timeout)
    J->>J: compile, run tests in sandboxes, check
    J->>R: POST verdict {id, epoch, attempt}
    R->>D: UPDATE ... WHERE epoch = ? AND status != FINAL
    R-->>J: ok (or "already final")
    J->>Q: ack
    R-)B: verdict event
    R-)C: push via stream gateway
```

**Run flow.** Same path on the `run` queue with shorter limits and no durable verdict. If the user
supplied custom input, the agent first runs the problem's **input validator** on it, then runs the
reference solution to produce the expected output (cached by `(problem_version, input_sha)`), then
runs the user's code. Section 7.8 explains why each step exists.

**Rejudge flow.** An admin fixes a test, which creates problem version 7. For every affected
submission the rejudge job, in one transaction, bumps `judge_epoch`, sets `status = 'QUEUED'`, clears
the verdict, resets `attempts` to 0, and writes an outbox row; the relay then enqueues the submission
at a priority that depends on whether a contest is live and publishes a "pending at epoch n + 1" event
for the scoreboard. Old-epoch results that arrive late are ignored by the conditional update.

## 7. Deep dives

### 7.1 Running untrusted code: choosing the boundary

Every submission is hostile until proven otherwise. Realistic attacks, roughly in order of frequency:
fork bombs, memory bombs, infinite output, reading `/proc` or the file system for test data,
opening network connections (to exfiltrate tests or mine cryptocurrency), abusing the compiler
(`#include` of a device file, template instantiation bombs), and rarely a real kernel exploit. The
same problem appears in [CI/CD](ci-cd-platform.md#73-running-untrusted-code-isolation-and-secrets);
the difference here is that jobs are tiny, frequent and must be timed precisely.

| Option | Boundary | Start cost | Timing fidelity | Fit for a judge |
|---|---|---|---|---|
| ptrace-based supervisor on a bare process, with seccomp filtering on Linux (the DMOJ judge's approach) | Syscall filter and tracer, shared kernel | Milliseconds | Excellent | Strong filtering, but one kernel bug away from the host |
| Namespaces + cgroups sandbox (isolate, used by the CMS contest system; nsjail-style tools) | Linux namespaces and cgroups; seccomp in some tools (nsjail) | Milliseconds | Excellent | The classic contest judge; shared kernel is the weak point |
| OCI container (runc) with seccomp, no caps, read-only root | Same kernel primitives, packaged | ~100s of ms | Excellent | Convenient packaging; same kernel exposure |
| gVisor (`runsc`) | User-space application kernel (the Sentry) handles syscalls | ~100s of ms | Good for CPU-bound code; syscall-heavy code pays overhead | Much smaller host kernel surface; compatibility gaps |
| Firecracker microVM | Hardware virtualization with a minimal virtio device model, plus the jailer | Under 125 ms to boot on KVM, less from a snapshot | Good if vCPUs are pinned | Strongest practical boundary at container-like cost |

Facts behind the table: the Linux kernel's own documentation states that "system call filtering
isn't a sandbox" and must be combined with other hardening. gVisor's documentation says it
"intercepts application system calls and acts as the guest kernel", at the price of "reduced
application compatibility and higher per-system call overhead"; its default platform is `systrap`.
Firecracker's site states boot in under 125 ms, under 5 MiB of overhead per microVM and up to 150
microVMs created per second per host, on KVM; the NSDI '20 paper describes its use for AWS Lambda
and Fargate.

**Decision: defense in depth with two boundaries.**

```mermaid
flowchart TB
    subgraph HOST["Bare-metal judge host: no secrets, egress only to queue + object store"]
        subgraph VM["Firecracker microVM (one per 1-2 pinned cores, recycled)"]
            AGENT["Judge agent (trusted, unprivileged)"]
            subgraph SB1["Sandbox per compile / per test"]
                P["User process<br/>new user, PID, mount, net, IPC namespaces<br/>cgroup: cpu, memory, pids<br/>seccomp allowlist, no caps, no_new_privs<br/>read-only root, small tmpfs"]
            end
            CHK["Checker sandbox<br/>(setter code, also untrusted)"]
            AGENT --> SB1
            AGENT --> CHK
        end
        TC[("Test cache<br/>encrypted at rest")]
    end
    TC -->|"only the assigned problem,<br/>read-only mount"| VM
```

- **Inner boundary: a fresh namespace-and-cgroup sandbox per process.** It provides the resource
  limits and the timing (section 7.2) and costs milliseconds to create, so every test gets a clean
  one. Nothing the program writes survives into the next test.
- **Outer boundary: a microVM per judge slot.** A kernel exploit from the inner sandbox reaches a
  guest kernel that holds one problem's tests and one submission. The VM has no network device at
  all; the agent talks to the host over vsock, and the host agent talks to the queue.
- **Recycle the VM** after N submissions (for example 200), after 30 minutes, or immediately after
  any anomaly (a seccomp kill, a sandbox setup failure, unexpected files). New VMs come from a
  snapshot with the runtime images already loaded. Firecracker's snapshot documentation lists the
  caveats that shape this: resuming the same snapshot more than once replicates state meant to be
  unique (identifiers, cached random numbers, tokens), so the agent fetches a fresh identity and
  credentials after restore and the snapshot holds no secrets; vsock connections open at snapshot time
  are closed on restore, so the agent reconnects to the host; the guest wall clock resumes from
  snapshot time and must be corrected (timing uses the monotonic clock anyway); and a snapshot must be
  restored on the same hardware and software configuration, so each pool (one hardware generation,
  section 7.3) has its own snapshots.

**Blast radius.** Ask what an attacker gains at each layer. Inside the inner sandbox: nothing but
their own process. Inside the VM: the assigned problem's tests (which a contestant would love to
see) and the agent's lease token, which can post a verdict only for the submission it leased. On the
host: the encrypted test cache and other VMs. So the host holds **no long-lived credentials**,
contest test bundles are decrypted only into the VM assigned to judge that problem, and contest and
practice run on **separate host pools**, so a practice-pool escape cannot see contest tests. See
[multi-tenancy isolation](../operations/security.md#multi-tenancy-isolation) and
[threat modeling with STRIDE](../operations/security.md#threat-modeling-with-stride).

**Why not gVisor as the outer boundary?** It is a reasonable choice, especially on cloud VMs without
nested virtualization. The trade-off is timing: code that does heavy I/O (reading a 200 MB input
with many small reads) pays syscall overhead inside the Sentry, so limits must be calibrated on the
same runtime. MicroVMs keep the inner sandbox's syscalls on a real (guest) kernel, which makes CPU
time closer to bare metal.

### 7.2 Resource limits: the sandbox contract

Each sandbox enforces a written contract. Values are examples for a 2 s / 256 MB problem.

| Resource | Mechanism | Example limit | Verdict when exceeded |
|---|---|---|---|
| CPU time | cgroup v2 `cpu.stat` (`usage_usec`, all processes in the cgroup), polled, plus `RLIMIT_CPU` per process as a backstop | 2,000 ms × language factor | TLE |
| Wall time | Agent timer on a monotonic clock | 2 × CPU limit + 1 s | TLE (catches `sleep`, blocking reads, deadlocks) |
| Memory | `memory.max` on the cgroup; `memory.events` (`oom_kill`) and `memory.peak` read after exit | 256 MB + runtime allowance | MLE if `oom_kill` increased or the peak exceeded the problem's limit |
| Processes and threads | `pids.max` (counts threads as well as processes) | 64 (JVM and Go need threads); 1-4 for C/C++ if the problem forbids threads | RE (`fork` or `clone` fails with `EAGAIN`) |
| Output | Pipe read by the agent, counted | 64 MB stdout, 64 KB stderr kept | OLE, process killed |
| Files | Read-only root, tmpfs of 16 MB, `RLIMIT_FSIZE` | | RE |
| Network | Empty network namespace (no interfaces but loopback) | None | Connection fails |
| Syscalls | seccomp allowlist per language, `no_new_privs`, all capabilities dropped | | Killed with SIGSYS, reported as RE |
| Privilege | Unprivileged UID mapped in a user namespace | | |

The cgroup v2 interface files are documented in the kernel's admin guide: `cpu.stat` (`usage_usec`,
`user_usec` and `system_usec` for all processes in the cgroup), `memory.max` ("the main mechanism to
limit memory usage of a cgroup"; reaching it invokes the OOM killer inside the cgroup),
`memory.events` (its `oom_kill` counter is how the agent tells an OOM kill from any other `SIGKILL`),
`memory.peak` (the highest usage since the cgroup was created; Linux 5.19 and later),
`memory.oom.group` (treat the cgroup as one unit for the OOM killer, so a multi-process program is
killed together) and `pids.max` ("hard limit of number of processes", where the PIDs counted are
thread IDs, which is what stops a fork bomb). Three details cause most real bugs:

- **CPU time is summed over all threads.** A four-thread program that runs 0.6 s of wall time can use
  2.4 s of CPU time. Decide per problem whether the limit is on CPU time (fair, the default) or wall
  time (allows parallelism, and then the sandbox needs a `cpuset` of more than one core), and say so
  on the problem page.
- **Memory limits must cover how runtimes reserve memory.** The cgroup counts page cache and kernel
  memory as well as the heap, so `memory.peak` overstates what the program itself used; many judges
  report the maximum resident set size instead and keep `memory.max` as the hard stop. A JVM under an
  address-space limit (`RLIMIT_AS`, common in older judges) dies at startup because it reserves far
  more virtual memory than it touches; a container-aware JVM under `memory.max` instead picks a
  default heap of a quarter of the limit, which is usually too small. Set `-Xmx` (and the thread
  stack size) from the problem limit and count resident memory, not virtual address space. Go
  (`GOMEMLIMIT`) and V8 (`--max-old-space-size`) have similar knobs.
- **The compile step is also untrusted.** Compile in its own sandbox with its own limits (for example
  30 s wall, 1 GB memory, 64 MB output binary, 64 KB of diagnostics kept). Errors from template-heavy
  C++ can be megabytes long; truncate them.

### 7.3 Fair and reproducible timing

Users accept a TLE on a slow solution. They do not accept the same code passing on Monday and
failing on Tuesday. Time measurement has three enemies.

**1. Wall time vs CPU time.** Wall time includes waiting: for the CPU if the host is oversubscribed,
for disk, for page faults. CPU time (user + system, from the cgroup) counts only time the process
ran. Verdicts use CPU time; wall time is a generous backstop against programs that sleep or block.
Read timers from a monotonic clock, never from wall-clock time, which can jump (see
[monotonic versus wall clocks](../distributed/time-clocks.md#monotonic-versus-wall-clocks-in-code)).

**2. Noisy neighbours.** CPU time is not immune to contention. A program sharing a physical core with
an SMT sibling, or sharing last-level cache and memory bandwidth with a memory-heavy neighbour, runs
more instructions per second on a quiet host than on a busy one, so it uses more CPU time for the
same work when the host is busy. Frequency scaling (turbo) adds more variance. Judge hosts therefore:

- run **one sandbox per physical core**, pinned (`cpuset`), with the SMT sibling left idle or SMT
  disabled;
- fix the CPU frequency (no turbo, performance governor) so a cold host and a hot host agree;
- never run anything else on judge cores: the agent, logging and the VMM threads are pinned to
  housekeeping cores;
- use **one hardware generation per pool**, because a verdict near the limit on an old CPU family
  may differ on a new one.

This is expensive: it gives up roughly half the logical CPUs. It is the price of fairness.

**3. Verify the fleet, continuously.** Fairness is a measured property, not a configuration. Each
host runs a calibration benchmark at boot and every hour; a host whose result is more than a few
percent off its pool median is drained. Each problem's reference solutions are judged on every pool
when the problem is published, and the limit is set from them.

**Per-language limits.** The same algorithm in Python can be many times slower than in C++. Options:

| Approach | How | Downside |
|---|---|---|
| One limit for all languages | Problem setters check that the intended solution passes in each supported language | Some languages are effectively excluded from hard problems |
| Global multipliers | For example Java × 2 and Python × 5 applied to the base limit (illustrative values) | Multipliers are crude; they over-reward or under-reward per problem |
| Per-problem, per-language limits | Limit = factor (for example 2-3×) × the slowest reference solution in that language | Needs reference solutions in each language; most accurate |

This design uses **per-problem limits calibrated from reference solutions where they exist**, with
global multipliers as the fallback.

**Near-limit verdicts.** If a test's CPU time lands within 5% of the limit, rerun that test up to two
more times and take the minimum. The minimum is the least-noisy estimate of the program's cost,
because noise only adds time. Report the time used for the verdict.

**Rejudging for fairness.** If a host is found to have been slow (a calibration drift detected after
the fact), rejudge every TLE verdict it issued during the affected window. This needs the
`judge_results.worker_id` column and the epoch mechanism from section 5.

### 7.4 The submission pipeline: queues, leases and idempotent verdicts

The queue gives **at-least-once** delivery (see
[delivery semantics](../building-blocks/messaging.md#delivery-semantics)). A worker can die after
judging and before acknowledging; a lease can expire while a slow submission is still running. So a
submission can be judged twice. The design makes that harmless.

```mermaid
stateDiagram-v2
    [*] --> QUEUED: durable insert (received_at)
    QUEUED --> JUDGING: worker leases message
    JUDGING --> QUEUED: lease expired / worker died (attempts + 1)
    JUDGING --> FINAL: conditional write of verdict
    JUDGING --> FINAL: attempts >= 3 -> verdict SE, message to DLQ
    FINAL --> QUEUED: rejudge (judge_epoch + 1)
    FINAL --> [*]
```

**Leases.** A worker receives a message with a visibility timeout (for example 3 × the submission's
CPU budget, at least 60 s) and extends it while judging. If it dies, the message becomes visible again
and another worker takes it (see
[acknowledgments and visibility timeouts](../building-blocks/messaging.md#acknowledgments-visibility-timeouts-and-redelivery)).

**Claiming a message.** Before judging, the agent claims the submission in the database:

```sql
UPDATE submissions
   SET status = 'JUDGING', attempts = attempts + 1
 WHERE submission_id = $id AND judge_epoch = $epoch AND status <> 'FINAL'
RETURNING attempts;
```

Zero rows means the message is stale (from an older epoch, or the submission is already final): the
agent acknowledges it without spending CPU on it. Otherwise the returned value is this attempt's
number, unique per epoch because the increment is a single row update, which is what the
`judge_results` primary key needs. If it exceeds 3, the agent does not judge; it writes the `SE`
verdict described below.

**Idempotent verdict write.**

```sql
UPDATE submissions
   SET status = 'FINAL', verdict = $v, failed_test = $t, max_cpu_ms = $cpu, max_memory_kb = $mem
 WHERE submission_id = $id
   AND judge_epoch   = $epoch      -- ignore results from before a rejudge
   AND status       <> 'FINAL';    -- first final result wins
```

The result service always inserts the attempt into `judge_results` first. Two workers racing on the
same row cannot both win: in PostgreSQL the second `UPDATE` waits for the first to commit, then
re-checks its `WHERE` clause against the new row version, sees `FINAL` and changes nothing. When the
update does change a row, the same transaction inserts an outbox row for the verdict event, so the
event is published if and only if the verdict was stored; events carry `(submission_id,
judge_epoch)`, and consumers such as the scoreboard keep only the highest epoch they have seen per
submission, which makes duplicate and out-of-order events harmless. If the update changes zero
rows, the submission was already final (or rejudged): the service compares the new attempt's verdict
with the stored one for the same epoch. **Disagreement is a signal**, usually a flaky timing verdict
or a non-deterministic checker, and goes to a dashboard. It is the cheapest fairness monitor you will
ever build.

**Poison submissions.** Some submissions crash the agent or the VM (a guest kernel panic, a sandbox
bug triggered by an unusual syscall sequence). After three attempts the submission gets verdict
`SE` (system error, no penalty), the message goes to a dead-letter queue, and an engineer looks at it:
a reproducible VM crash from user code is a potential security bug (see
[poison messages and dead-letter queues](../building-blocks/messaging.md#poison-messages-and-dead-letter-queues)).

**Priority without starvation.** The contest pool serves only the contest queue, because its hosts
hold contest tests (section 7.1). In the practice pool, agents poll the practice-submit and run queues
with weights, not strict priority: for example 60/40 normally and 80/20 during a live contest, when
many contestants also practise and Runs are shed first at admission (section 7.6).
Strict priority would starve Runs whenever submit traffic is high, which is acceptable for two hours
but not as a general rule. For per-tenant fairness ideas, see the
[job scheduler's fairness section](job-scheduler.md#75-fairness-quotas-and-isolation-across-tenants).

**Why not a synchronous call?** Judging takes seconds to minutes and the load is bursty. A queue
absorbs the burst, lets the fleet run at a steady utilization and survives worker loss. The cost is a
second channel (the stream gateway) to push the result back.

### 7.5 Test data: hidden tests, caching and integrity

Hidden tests are the platform's most valuable secret during a contest. If they leak, the contest is
void. They must also be on hundreds of workers within seconds of the start.

**Content addressing.** Every test input and output file is stored by its SHA-256 in object storage.
A problem version has a manifest listing the hashes. Workers cache files by hash on local SSD (LRU,
~200 GB), so a version change re-downloads only changed files, and two problems sharing a large input
share one copy. After download the agent **verifies the hash** before use: a truncated or corrupted
file would otherwise turn into a wave of wrong Wrong Answers. The same pattern appears in
[CI/CD caches](ci-cd-platform.md#74-caches-and-artifacts-content-addressing-and-poisoning).

**Pre-staging with a key release.** Contest bundles are encrypted with a per-contest key and
distributed to every contest-pool host an hour before the start. The key is released to agents only
when the contest starts and only through the lease of a submission for that problem. This turns an
8-second cold fetch per worker at the worst possible moment into a key fetch of a few bytes.

**Least data per sandbox.** The VM mounts only the files of the problem it is judging, read-only;
the user's process sees only the current test's input on stdin. It never sees the expected output,
which is held by the checker.

**Leaks through the verdict channel.** Even a perfect sandbox leaks information through verdicts: a
program can read the input and deliberately choose TLE, WA or RE depending on one bit of it, then
binary-search the hidden test over many submissions. Mitigations: show input and output only for
sample tests, rate-limit submissions per problem (which also bounds the leak rate), keep stderr for
the user only on sample tests, and watch for users with many failing submissions whose verdicts
alternate in suspicious patterns.

**Problem versions and contests.** A test fix during a live contest creates a new version and a
rejudge of every contest submission for that problem (section 7.7 explains what that does to the
scoreboard). Outside contests, old submissions keep their epoch-1 verdict unless an admin chooses to
rejudge; the problem page shows when tests were last changed.

### 7.6 Contest spikes: warm capacity, admission control and fairness

A weekly contest is the rare spike that you can **schedule**. Use that.

**Pre-scale on a calendar, not on a metric.** Reactive autoscaling on queue depth reacts after the
spike has started; booting bare-metal capacity and VM snapshots takes minutes. Instead:

1. Two days before: compute expected peak from registrations (×6 submissions × 4 CPU-s, shaped by
   past contests' arrival curves) and reserve capacity.
2. One hour before: bring the contest pool to the planned size, restore VM snapshots with all
   runtime images, pre-stage encrypted test bundles, run calibration on every host.
3. At start: release keys. Keep a **warm pool** of idle VMs (for example 20%) for the final minutes.
4. After end: drain the queue, then re-image hosts and hand them back to the practice pool or
   release them.

Reactive autoscaling remains as a second line for surprises: scale on **queue age** (the oldest
message's wait), not queue depth, because age is what users experience.

**Admission control.** When demand exceeds capacity, decide who waits (see
[load shedding and admission control](../patterns/resilience.md#load-shedding-and-admission-control)):

| Class | Under load |
|---|---|
| Contest submissions | Always accepted (durable write is cheap); judged in order of `received_at` |
| Practice submissions | Accepted with an ETA; judged behind contest work |
| Runs | Shed first: `429` with `Retry-After`, or a "Run queue is busy" message |
| Per-user | For example 1 submission per 10 s per user and a small cap on pending contest submissions (say 3 per problem), to stop scripts from flooding the queue without blocking a participant who fixes a bug while an earlier attempt is still queued |

**Why queueing is fair here.** Penalty time is computed from `received_at`, not from the time the
verdict is produced. A submission received at 89:58 and judged at 92:10 counts as 89:58. So a
backlog never changes the time credited to a submission; it costs feedback time (participants wait
longer to learn they were wrong), which near the end can cost them the chance to fix a wrong answer.
That is what the latency SLO and the extension rule below protect. It is also why the intake path
must be the most available part of the system: it is cheap (one row, one outbox message) and is the
only step that is time-critical. Measure and publish verdict latency during
the contest; if p95 exceeds the SLO, consider extending the contest for everyone.

**Intake protection.** The submission service does only the durable write; parsing, code scanning and
anything else move to the judge. Validate payload size at the gateway. The database write rate at
300 submissions/s is small, so the intake bottleneck is usually connection handling and
authentication, which scale horizontally.

### 7.7 The live scoreboard with penalty time

ICPC-style ranking, as stated in the ICPC World Finals judging notes: teams are ranked by problems
solved, ties broken by fewest penalty minutes. Each solved problem contributes the minutes from the
contest start to its accepted submission, plus **20 penalty minutes for each incorrect submission
before the accepted one**. Unsolved problems contribute nothing, submissions after acceptance add
nothing, and a Compilation Error adds no penalty.

$$
\text{penalty} = \sum_{p \in \text{solved}} \left( t_{\text{accept}}(p) + 20 \times \text{wrong}_{\text{before accept}}(p) \right)
$$

**Compute, do not increment.** A tempting design keeps a sorted set and increments scores as
verdicts arrive. That breaks on rejudges: when test 12 is fixed and 300 Accepted verdicts become Wrong
Answer, incremental updates must be reversed in the right order. Instead, treat the scoreboard as a
**pure function of the submission log**: for each participant and problem, sort submissions by
`received_at` and fold them. At 50,000 participants and 3 × 10⁵ submissions, a full recomputation
takes well under a second, so the scoreboard service recomputes every 5 s from an in-memory copy of
the log that verdict and rejudge events keep current (highest epoch wins per submission, section
7.4), and publishes an immutable snapshot with an
`as_of` timestamp to the cache and CDN.

**Pending submissions.** A submission received but not yet judged is shown as pending (a "?" cell).
Rankings use only final verdicts. After the contest ends, the scoreboard is final only when the queue
for that contest is empty.

**Sort key.** For a sorted-set representation (useful at larger scale, see
[leaderboard ties and score encoding](leaderboard-top-k.md#71-ties-score-encoding-and-resets)), encode
`solved × 10⁷ − penalty` as the score, since penalty never reaches 10⁷ minutes. The judging notes
define no further tie-break, so the rest is a platform choice: here, the earlier last accepted
submission ranks higher, then user ID for a stable order.

**Freeze.** ICPC contests commonly freeze the public scoreboard for the final hour of a five-hour
contest (the ICPC North America Championship rules, which follow the World Finals rules, set the
default freeze one hour before the end), and the World Finals contest-system requirements describe
the frozen board showing later submissions as pending. For a 90-minute contest, freeze the last 15-30
minutes. The service keeps computing the true ranking but publishes a snapshot that shows submissions
after the freeze as pending; participants still see their own verdicts.

### 7.8 Run vs Submit, harnesses and checkers

**Run** is a development loop; **Submit** is a judgment. They share the sandbox but differ in every
other way:

| | Run | Submit |
|---|---|---|
| Tests | Samples, or the user's custom input | All hidden tests |
| Output shown | stdout, stderr, expected output | Verdict and failing test number only |
| Limits | Same per-test limits, smaller total budget | Full budget |
| Stored | 7 days | Forever, pinned to version and epoch |
| Counts for contest | No | Yes |
| Queue | `run`, shed first | `practice` or `contest` |

**Custom input needs two extra steps.** To show the expected output, the platform runs the **reference
solution** on the user's input. Before that it runs the problem's **input validator** (the program
that checks constraints such as \( 1 \le n \le 10^5 \)). Without validation, a user can feed the
reference solution an input it was never written for, get nonsense "expected output", and file a bug
report; or make it run for minutes. Cache reference output by `(problem_version, sha256(input))`,
since many users try the same edge cases.

**Function-style problems** ("implement `twoSum(nums, target)`") need a **harness** per problem per
language: driver code that parses the test input, calls the user's function, and serializes the
result. Generate harnesses from a language-neutral signature (argument types such as `int[]`,
`string`, `TreeNode`) rather than writing them by hand for 20 languages. Keep the harness and the user
code in the same sandbox (they are one program), and make the serialized output canonical so that the
checker is simple.

A common variant runs all tests in **one process** to amortize runtime startup (a JVM starting 60 times
is expensive). The trade-off: static state can leak between tests (a cache that makes test 2 faster
than it should be), and timing becomes one total instead of per test. If you do this, reset globals
between tests where the language allows, and set the limit on the total.

**Checkers.** Exact match is rarely right. The usual set:

- token comparison ignoring whitespace differences;
- floating point with absolute or relative tolerance (for example \( 10^{-6} \));
- **special judges**: a setter-written program that reads input, expected output and the user's output
  and decides (for problems with many correct answers);
- **interactive problems**: an interactor process connected to the user's process by two pipes; the
  interactor asks queries and judges answers. Both run in sandboxes, in separate cgroups, so the
  interactor's CPU time is never charged to the user (the ICPC judging notes state that time spent by
  the judge program does not count). CPU time already excludes the user's waits on the pipe; the
  wall-time backstop must allow for them.

Checkers and interactors are written by problem setters, so they are **also untrusted**: they run in
their own sandbox with limits, and a checker crash is a system error, not the user's Wrong Answer.

### 7.9 Language runtime images

Each language version is an immutable image referenced by digest, built from a reproducible recipe
and tested before release:

- **Pinned toolchain and flags.** For example `g++ 13` with `-O2 -std=c++17`, or CPython 3.12 with a
  fixed set of allowed modules. The flags are part of the language ID; changing them creates a new ID.
- **Preloaded in VM snapshots.** Images are unpacked into the snapshot each pool restores from, so no
  image pull happens on the judging path. Image size matters less than startup: the JVM and .NET
  benefit from class-data sharing or equivalent warm-start features where the runtime supports them.
- **Per-language seccomp profiles.** Go's runtime and the JVM need syscalls that a C program does not
  (threads, `mmap` patterns, signals). Maintain one allowlist per language, tested by running a suite of
  reference programs, rather than one permissive profile for all.
- **Release process.** A new language version is introduced beside the old one, with each problem's
  reference solutions run on it to check that limits still hold. Old versions are retired only after
  a deprecation period; submissions keep their original language ID for history.
- **Supply chain.** Images are built in CI from pinned base images and signed; hosts verify signatures
  before use (see [supply-chain security](../operations/security.md#supply-chain-security)).

### 7.10 Plagiarism detection, at a high level

After a rated contest, before rating changes are published, a batch job compares accepted
submissions for each problem.

1. **Normalize.** Strip comments and whitespace, tokenize, and replace identifiers and literals with
   type tokens, so renaming variables changes nothing.
2. **Fingerprint.** Hash every k-gram of tokens and keep a subset chosen by **winnowing**: in every
   window of w consecutive hashes, keep the minimum. Schleimer, Wilkerson and Aiken (SIGMOD 2003)
   show this guarantees that any shared substring of at least \( w + k - 1 \) tokens is detected,
   with an expected density of about \( 2/(w+1) \) fingerprints per hash. It is the algorithm behind
   the MOSS plagiarism service.
3. **Index, do not pair.** 20,000 accepted submissions per problem make 2 × 10⁸ pairs. Build an
   inverted index from fingerprint to submissions, **drop fingerprints that appear in many
   submissions** (the harness, common templates, standard library idioms), and score only pairs that
   share many rare fingerprints.
4. **Human review.** The output is a ranked list of suspicious pairs with aligned code, plus context
   such as submission times and network signals. A person decides; automated bans from similarity
   scores alone produce false positives on short problems where everyone writes the same ten lines.

Code generated by AI assistants is a separate, harder problem: two participants using the same tool
can produce similar code without copying from each other. Treat it as a policy question first.

## 8. Scaling and evolution

| Stage | Load | Design | What breaks next |
|---|---|---|---|
| v1 | 10K submissions/day, a few languages | One API server and PostgreSQL; a Redis or database-backed queue; judge workers on a few VMs using an isolate-style namespace sandbox; tests on local disk synced by rsync; scoreboard computed on request | A sandbox escape exposes every test; a contest saturates the few workers; timing varies between VMs |
| v2 | 1M submissions/day, weekly contests of 10K | Outbox + managed queue with three classes; dedicated bare-metal judge hosts with pinned cores; content-addressed test store with worker SSD cache; idempotent verdict writes and epochs; scoreboard snapshots on a CDN; calendar-driven pre-scaling | Kernel exploit blast radius on shared hosts; hidden tests decrypted on every host; language sprawl |
| v3 | 10M/day, contests of 50K+, several regions | MicroVM outer boundary with snapshot restore; separate contest and practice pools; encrypted pre-staged bundles with key release; per-problem per-language calibrated limits; continuous host calibration and disagreement monitoring; plagiarism batch pipeline | Cost of idle reserved capacity; cross-region contests |

**Multi-region.** Keep a contest in **one home region**: intake there and judging there, so the
timestamp order and the scoreboard have one source of truth. Users far away pay 100-200 ms more on
submit, which does not affect fairness because the timestamp is taken at the durable write. Practice
traffic can be judged in any region whose fleet has the problem cached.

## 9. Failure modes and mitigations

| Failure | Symptom | Detection | Mitigation |
|---|---|---|---|
| Sandbox escape to guest kernel | Unexpected processes, files or syscalls in VM | seccomp kill events, VM integrity checks, anomaly alerts | Outer microVM boundary; VM recycled on any anomaly; no secrets in VM beyond one problem's tests |
| Noisy or drifting judge host | Same code gets AC then TLE | Verdict disagreement between attempts; hourly calibration benchmark off the pool median | Drain host; rejudge its near-limit TLEs in the affected window |
| Worker dies mid-judging | Submission stuck in JUDGING | Lease expiry; queue age | Redelivery to another worker; idempotent conditional write |
| Poison submission crashes VM repeatedly | Same submission fails 3 times | Attempts counter, DLQ depth | Verdict SE without penalty; DLQ for investigation as a possible exploit |
| Corrupt or partial test file in cache | Burst of WA on one problem on some hosts | Hash verification failure; per-host WA rate | Verify sha256 before use; evict and refetch |
| Wrong test data published | Many correct solutions get WA | Setter or participant reports; AC rate drop vs testers | New problem version; rejudge with epoch bump; scoreboard recomputed from log |
| Contest spike exceeds capacity | Verdict latency rises | Queue age per class | Pre-scaled warm pool; shed Runs; contest intake never sheds; extend contest if SLO breached |
| Intake database unavailable at the end of a contest | Submissions rejected | Error rate on POST | Multi-AZ primary with fast failover; client retries with Idempotency-Key; announce extension if outage exceeds a threshold |
| Hidden tests leaked | Tests appear publicly; suspicious AC patterns | Monitoring, reports | Per-contest encryption and key release; separate pools; void or re-run the contest |
| Checker bug or crash | Wrong verdicts or SE on one problem | SE rate per problem | Checker runs sandboxed; checker crash yields SE, not WA; validate checker against reference and wrong solutions before publishing |
| Compiler bomb | Compile stage hangs or eats memory | Compile-stage TLE/MLE metrics | Separate compile limits; truncate diagnostics |
| Scoreboard stale | `as_of` falls behind | Snapshot age | Serve last snapshot with its `as_of`; recompute is cheap and stateless |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why |
|---|---|---|---|
| Isolation | Namespace/cgroup/seccomp sandbox inside a microVM | Sandbox only (isolate/DMOJ style) | A shared-kernel escape would expose every test on the host; microVM cost is small with snapshots |
| Outer boundary | Firecracker microVM | gVisor | Both reduce host kernel exposure; microVM keeps syscall-heavy timing closer to native; gVisor fits hosts without KVM |
| VM lifetime | Reused for N submissions, fresh sandbox per process | Fresh VM per submission | Per-process sandboxes give clean state; per-submission VMs add latency for limited extra safety |
| Timing metric | CPU time from cgroup, wall time as backstop | Wall time only | Wall time includes contention and I/O waits; unfair on a shared fleet |
| Core allocation | One sandbox per pinned physical core, SMT sibling idle | Overcommit | Overcommit saves half the CPUs but makes verdicts near the limit a lottery |
| Language limits | Per-problem calibrated, multipliers as fallback | One global limit | Fairer across languages; costs reference solutions |
| Pipeline | Async queue with leases and idempotent writes | Synchronous judge call | Absorbs spikes; survives worker loss |
| Scoreboard | Recompute from the submission log every few seconds | Incremental sorted-set updates | Rejudges are correct by construction; size is small enough |
| Contest timestamp | Server receipt time at durable write | Judge completion time | Backlogs do not change scores |
| Test distribution | Content-addressed, pre-staged, encrypted, key released at start | Fetch on demand | Avoids the cold start at the worst moment and limits leak windows |
| Plagiarism | Winnowing fingerprints with an inverted index and human review | Pairwise diff | Scales to 10⁴ submissions per problem; humans judge intent |

!!! tip "Principal's lens"
    - **Fairness is the product.** Participants forgive slow verdicts; they do not forgive
      inconsistent ones. Spend money on pinned cores and calibration, and build the disagreement
      monitor from section 7.4 on day one.
    - **Design for the escape, not against it.** Assume the inner sandbox will be broken one day.
      The question for every component is "what does an attacker holding this box get?", and the
      answer for a judge VM should be "one problem's tests and one lease".
    - **Separate intake from work.** Intake is cheap, time-critical and must never fail in the last
      minute; judging is expensive and can lag. Timestamps at intake make lag harmless.
    - **Scheduled spikes deserve scheduled capacity.** A contest calendar is a capacity plan.
      Reactive autoscaling is the safety net, not the plan.
    - **Derived state should be recomputable.** Verdicts carry epochs and the scoreboard is a function
      of the log. Rejudges, host drift and test fixes then become routine operations, not incidents.

## 11. Interview follow-ups

??? question "Why not just run submissions in Docker containers?"
    Containers use namespaces, cgroups and seccomp on the host kernel, which gives good resource
    limits and accurate timing. The weakness is the shared kernel: one exploitable kernel bug reachable
    through the allowed syscalls gives the attacker the host, with every cached hidden test and every
    concurrent submission. For a public judge, put the container-style sandbox inside a stronger
    boundary (a microVM or gVisor) that holds nothing valuable.

??? question "The same solution got AC yesterday and TLE today. How do you investigate and prevent this?"
    Look at `judge_results`: which host judged each attempt, the per-test CPU times, and how close they
    were to the limit. Check that host's calibration history. Prevention: one sandbox per pinned
    physical core, fixed frequency, uniform hardware per pool, reruns for near-limit tests taking the
    minimum, hourly calibration with automatic draining, and a dashboard of verdict disagreements.
    Rejudge affected TLEs when a host is found to have drifted.

??? question "A worker crashes after judging but before acking. What happens?"
    The lease expires and another worker judges the submission again. Its verdict write is a
    conditional update on `judge_epoch` and `status <> 'FINAL'`, so if the first worker's write
    succeeded, the second changes nothing; its attempt is still recorded, and if the verdicts differ,
    that is flagged. The user sees one verdict.

??? question "Thousands of people submit in the last two minutes. How do you keep it fair?"
    Stamp `received_at` at the durable write and use it for penalties, so queueing does not change
    scores. Keep intake minimal and highly available. Pre-scale from registrations, pre-stage encrypted
    tests and keep a warm pool. Shed Runs and delay practice work; never drop contest submissions.
    Publish verdict latency and extend the contest if the SLO is badly missed.

??? question "The setter discovers a wrong expected output in test 12 mid-contest. What do you do?"
    Publish a new problem version with the fix, bump `judge_epoch` for every contest submission on
    that problem, and enqueue them ahead of practice work. Late results from the old epoch are ignored.
    The scoreboard recomputes from the log, so rankings become correct without manual edits. Announce
    the rejudge. Submissions that failed only because of test 12 may now be Accepted, which moves the
    participant's accept time earlier and removes the penalty for attempts after it; the recomputation
    does this automatically.

??? question "How can a contestant extract hidden tests without escaping the sandbox?"
    Through the verdict channel: read the input, then deliberately produce WA, TLE or RE depending on
    bits of it, and repeat with many submissions. Limit what is shown (input and output only for
    samples), rate-limit submissions per problem, keep stderr private on hidden tests, and monitor for
    accounts with many failing submissions that look like probing.

??? question "How does the Run button show the expected output for custom input?"
    It runs the problem's input validator on the custom input first, then the reference solution to
    produce the expected output (cached by problem version and input hash), then the user's code,
    all in sandboxes. Without the validator, invalid input produces misleading expected output or makes
    the reference solution run for minutes.

??? question "How would you detect plagiarism across 20,000 accepted submissions?"
    Normalize code to tokens (renaming has no effect), fingerprint k-grams with winnowing, build an
    inverted index, drop fingerprints that are common across many submissions (templates, harness),
    and score only pairs that share many rare fingerprints. Send the top pairs to human review with
    timing context. Pairwise comparison of all 2 × 10⁸ pairs is neither necessary nor useful.

## References

- [Agache et al., Firecracker: Lightweight Virtualization for Serverless Applications (NSDI '20)](https://www.usenix.org/conference/nsdi20/presentation/agache) —
  the microVM design behind AWS Lambda and Fargate.
- [Firecracker project site](https://firecracker-microvm.github.io/) — boot time, memory overhead and
  creation rate figures, jailer; and
  [snapshot support](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/snapshot-support.md) —
  restore semantics and the uniqueness caveat.
- [gVisor documentation](https://gvisor.dev/docs/) and
  [gVisor platforms](https://gvisor.dev/docs/architecture_guide/platforms/) — the Sentry, the Gofer,
  compatibility and syscall overhead, the systrap default.
- [Linux kernel: Seccomp BPF](https://www.kernel.org/doc/html/latest/userspace-api/seccomp_filter.html) —
  filter actions, `no_new_privs`, and why filtering alone is not a sandbox.
- [Linux kernel: Control Group v2](https://docs.kernel.org/admin-guide/cgroup-v2.html) — `cpu.stat`,
  `memory.max`, `memory.events`, `memory.peak`, `memory.oom.group`, `pids.max`.
- [isolate](https://github.com/ioi/isolate) — the namespace and cgroup sandbox used by the CMS contest
  system.
- [DMOJ judge server](https://github.com/DMOJ/judge-server) — an open-source judge with its own
  ptrace-based sandbox for Linux and FreeBSD; its README notes that versions up to 3.0.2 could also
  grade "with pure ptrace without seccomp".
- [Judge0](https://github.com/judge0/judge0) — an open-source code execution system, with the paper
  *Robust and Scalable Online Code Execution System* (Došilović and Mekterović, MIPRO 2020).
- [ICPC World Finals 2026 Judging Notes](https://image.icpc.global/wf2026/doc/Judging-Notes.pdf) —
  ranking, 20 penalty minutes per incorrect submission, no penalty for compile errors, judge time
  not counted on interactive problems.
- [ICPC North America Championship 2024 rules](https://nac.icpc.global/wp-content/uploads/2024/05/NAC2024Rules.pdf)
  and [World Finals CCS requirements](https://ccs-specs.icpc.io/draft/wf_requirements) — the
  default one-hour scoreboard freeze and how a frozen board shows pending submissions.
- [Schleimer, Wilkerson and Aiken, Winnowing: Local Algorithms for Document Fingerprinting (SIGMOD 2003)](https://sschleimer.warwick.ac.uk/Maths/winnowing.html) —
  the algorithm behind MOSS.
- Related on this site: [CI/CD platform](ci-cd-platform.md), [job scheduler](job-scheduler.md),
  [leaderboard and top-K](leaderboard-top-k.md), [queues, pub/sub and logs](../building-blocks/messaging.md),
  [resilience patterns](../patterns/resilience.md), [security architecture](../operations/security.md),
  [time, clocks and ordering](../distributed/time-clocks.md).
