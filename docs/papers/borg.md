# Borg: Cluster Management at Google

!!! abstract "Why read this"
    Borg is the system that runs nearly everything at Google: search frontends, Gmail, Bigtable
    servers, MapReduce jobs and batch pipelines, all sharing the same machines. The 2015 EuroSys paper
    describes it after more than a decade in production, and it is the direct ancestor of
    **Kubernetes**. Read it for three things: how a logically centralized scheduler scales to tens of
    thousands of machines, how mixing latency-sensitive services with batch work on the same machines
    (plus overcommit) drives utilization up, and the candid list of design mistakes that Kubernetes
    was built to avoid. If you have ever written a pod spec, set resource requests and limits, or
    picked a priority class, you have used ideas from this paper.

**Paper:** Abhishek Verma, Luis Pedrosa, Madhukar Korupolu, David Oppenheimer, Eric Tune, John Wilkes
(Google). *Large-scale cluster management at Google with Borg.* EuroSys 2015.
**Companion:** Brendan Burns, Brian Grant, David Oppenheimer, Eric Brewer, John Wilkes. *Borg, Omega,
and Kubernetes.* ACM Queue, January/February 2016.

## Context — the problem they faced

Before Borg, Google ran long-running services and batch jobs with two separate systems (the Queue
article names them Babysitter and the Global Work Queue). Two fleets meant two sets of spare capacity,
and both sat partly idle: services are provisioned for peak load plus failure headroom, so most of the
time they use well under what they reserve, while batch work would happily consume any idle CPU.

Borg's goals were to hide resource management and failure handling from developers, to operate with
very high reliability and availability, and to run workloads across tens of thousands of machines
efficiently. A Borg **cell** (a set of machines managed as one unit, usually inside a
single data center building) has a median size of about 10,000 machines, and some are much larger.
Machines are heterogeneous in CPU, RAM, disk, network, processor type and features such as flash or
an external IP address. Across Google, Borg runs hundreds of thousands of jobs from many thousands of
applications.

The workload splits into two classes, and the tension between them shapes the whole design:

- **Production (prod):** long-running, latency-sensitive services that should "never" go down, such as
  user-facing frontends and storage servers. In a representative cell, prod work was allocated about
  70% of CPU and used about 60% of it; it was allocated about 55% of memory and used about 85% of it.
- **Non-production (non-prod):** batch jobs that take seconds to days and are far less sensitive to
  short-term performance.

## Key ideas / architecture

### The user's model: jobs, tasks, allocs, priority, quota

- A **job** has a name, an owner, and a number of identical **tasks**. Each task maps to a set of Linux
  processes in a container on one machine. Jobs can carry hard or soft **constraints** (processor
  type, OS version, external IP).
- An **alloc** is a reserved slice of resources on one machine in which one or more tasks run; an
  **alloc set** is the multi-machine version. Allocs let you co-locate helpers with a main task, such
  as a web server plus a log-saver that ships its logs.
- Every job has a **priority**. Borg defines non-overlapping bands, from highest to lowest:
  monitoring, production, batch, and best effort (also called testing or free). Higher priority can
  **preempt** lower priority, but tasks in the production band may not preempt each other, which
  prevents preemption cascades.
- **Quota** decides *admission*, priority decides *placement*. Quota is a vector of resources (CPU,
  RAM, disk and so on) at a given priority for a period of time (typically months). Prod quota is
  limited to what the cell really has, so a prod job that fits its quota can expect to run. Quota is
  allocated outside Borg as part of capacity planning, and higher-priority quota costs more.

### Naming: the Borg Name Service

Tasks move when machines fail or are drained, so clients cannot hardcode addresses. Borg gives every
task a stable **BNS name** built from cell, job and task index, and writes the task's hostname and port
into [Chubby](chubby-zookeeper.md) under that name. The RPC system resolves BNS names through Chubby,
and a DNS name is derived too: task 50 of job `jfoo` owned by user `ubar` in cell `cc` is
`50.jfoo.ubar.cc.borg.google.com`. Borg also writes job size and task health into Chubby so load
balancers know where to route. This is [service discovery](../building-blocks/gateway-discovery.md)
built on a coordination service, years before the pattern had a name.

### The control plane: Borgmaster and Borglets

```mermaid
flowchart TB
    U["Users: borgcfg, CLI, web UI"] -->|"job RPCs"| BM
    subgraph CELL["Borg cell (about 10k machines)"]
        subgraph BMGRP["Borgmaster, replicated 5 times"]
            BM["Elected master<br/>Paxos leader and state mutator"]
            SCH["Scheduler process<br/>works on cached cell state"]
            PX[("Paxos store<br/>snapshot plus change log")]
            LS["Link shards<br/>on every replica"]
        end
        BL1["Borglet<br/>machine 1"]
        BL2["Borglet<br/>machine 2"]
        BL3["Borglet<br/>machine N"]
    end
    BM <-->|"assignments"| SCH
    BM --> PX
    BM --> LS
    LS -->|"poll every few seconds"| BL1
    LS -->|"poll"| BL2
    LS -->|"poll"| BL3
    BM -->|"master lock and BNS records"| CH["Chubby"]
```

**Borgmaster** is logically one process but physically five replicas. Each keeps most of the cell's
state in memory and records it in a Paxos-based store on local disks. One elected master is both the
Paxos leader and the only component that mutates cell state; it also takes a Chubby lock so other
systems can find it. Failover typically takes about 10 seconds, and up to a minute in a large cell
while in-memory state is rebuilt. State is checkpointed as a periodic snapshot plus a change log, which
enables **Fauxmaster**: the real Borgmaster code run against a checkpoint with stubbed Borglets, used
to replay incidents, plan capacity and sanity-check changes before they reach a live cell.

**Borglet** is the per-machine agent: it starts and restarts tasks, manages cgroup settings, rotates
logs and reports state. Two details matter for reliability:

- **The master polls the Borglets** every few seconds, rather than Borglets pushing to the master.
  The master controls the message rate, which avoids explicit flow control and prevents **recovery
  storms** when thousands of machines reconnect at once. Each replica runs a stateless **link shard**
  that talks to a subset of Borglets and forwards only diffs to the master.
- **Borglets keep running tasks if the master disappears.** If every Borgmaster replica is down,
  services stay up; you just cannot change anything. If a Borglet misses several polls, its machine is
  marked down and its tasks are rescheduled elsewhere; if it reappears, the master tells it to kill
  the duplicates.

### Scheduling: feasibility, then scoring

Submitted jobs are recorded in the Paxos store and their tasks go into a **pending queue**, scanned
from high to low priority (round-robin across users within a priority for fairness). For each task,
the scheduler runs two phases:

1. **Feasibility checking**: find machines that satisfy the task's constraints and have enough
   *available* resources, where "available" counts resources held by lower-priority tasks that could
   be evicted.
2. **Scoring**: rank the feasible machines. The score mostly reflects built-in criteria: minimize the
   number and priority of tasks that would be preempted, prefer machines that already have the task's
   packages, spread a job's tasks across power and failure domains, and pack well, including mixing
   high- and low-priority tasks on one machine so batch work can absorb load spikes.

Borg's history of scoring policies is a good illustration of a classic trade-off:

| Policy | Behavior | Cost |
| --- | --- | --- |
| E-PVM style (original) | Spreads load across all machines | Leaves headroom everywhere but fragments capacity, so large tasks become hard to place |
| Best fit | Packs machines as tightly as possible | Leaves empty machines for big tasks but punishes any underestimate of resource needs and hurts bursty batch work |
| Hybrid (current at publication) | Minimizes **stranded resources**, capacity that cannot be used because another resource on the machine is exhausted | Reported as 3 to 5% better packing efficiency than best fit |

If the chosen machine lacks room, Borg preempts lower-priority tasks, lowest first. Preempted tasks
simply go back into the pending queue; Borg does not migrate or hibernate them, which is acceptable
because applications are expected to tolerate restarts.

**Startup latency** had a median of about 25 seconds, roughly 80% of it package installation, so the
scheduler prefers machines that already cache the task's packages and distributes packages with
tree- and torrent-like protocols.

### Scaling a centralized scheduler

Borg is logically centralized, and the paper says the team kept removing limits rather than hitting
a wall: some cells saw more than 10,000 task arrivals per minute, and a busy Borgmaster used 10 to 14
cores and up to 50 GiB of RAM. The techniques: a **separate scheduler process** working on cached
cell state whose proposed assignments the master accepts unless they conflict (optimistic
concurrency, which Omega pushed further); **score caching** until a machine or task changes;
**equivalence classes**, scoring one task per group of identical tasks; and **relaxed
randomization**, examining machines in random order until enough feasible candidates are found.

### Utilization: sharing cells and reclaiming resources

The paper's headline economic result comes from experiments in Fauxmaster using **cell compaction**:
shrink a simulated cell by removing machines until the workload no longer fits, and compare policies
by the smallest cell each needs. Two findings matter most.

**Sharing beats segregation.** Nearly all machines run both prod and non-prod work (98% of machines in
shared cells). Splitting prod and non-prod into separate cells would need 20 to 30% more machines in
the median cell, because prod jobs reserve capacity for spikes that batch work can use the rest of the
time.

**Overcommit via resource reclamation.** Each task declares a **limit**, the upper bound of resources
it can use, which is checked against quota and used for placement. Most tasks use far less. The
Borgmaster computes a **reservation** for each task every few seconds from fine-grained usage data:
it starts equal to the limit, then after 300 seconds decays toward actual usage plus a safety margin,
and jumps back up quickly if usage rises. Prod tasks are placed using limits, so they never depend on
reclaimed resources. Non-prod tasks are placed using the *reservations* of existing tasks, so they
fill the gap between what was requested and what is used. In a median cell, about 20% of the workload
ran in reclaimed resources.

When reservations prove wrong at runtime, Borg distinguishes resource types:

- **Compressible** (CPU, disk I/O bandwidth): throttle lower-priority and batch tasks; latency-sensitive
  tasks are favored.
- **Non-compressible** (memory, disk space): kill tasks, lowest priority first, until reservations fit.
  A task that exceeds its own memory limit is first in line regardless of priority.

```mermaid
flowchart LR
    L["Limit<br/>what the task asked for"] --> R["Reservation<br/>usage plus safety margin"]
    R --> U["Actual usage"]
    L -.->|"gap reclaimed for"| B["Non-prod and batch tasks"]
    R -.->|"if usage spikes"| A["Throttle CPU or kill<br/>lowest priority first"]
```

An experiment with more aggressive reservations on a live cell brought reservations closer to usage
at the cost of slightly more out-of-memory events: the overcommit dial every platform team must set.

## What was clever

1. **One fleet, two workload classes.** Mixing services and batch, with priority and preemption
   deciding who yields, turns the headroom that services must keep into batch capacity. This is the
   single biggest utilization lever in the paper.
2. **Separating admission (quota) from placement (priority).** Quota answers "are you allowed to run
   this much?" and is tied to capacity planning and cost; priority answers "who wins when the cell is
   full?" Conflating them is a common mistake in homegrown schedulers.
3. **Declarative desired state with idempotent operations.** A client that crashes can resubmit its
   request harmlessly, and reconciliation loops drive the actual state toward the desired state. This
   is the pattern that Kubernetes controllers made universal.
4. **Designing the control plane to fail safe.** Running tasks do not depend on the master; the master
   polls to avoid recovery storms; Borg rate-limits rescheduling from unreachable machines because it
   cannot tell a large machine failure from a [network partition](../distributed/failure-modes.md);
   and it avoids repeating task-to-machine pairings that previously crashed.
5. **Simulation and introspection.** Fauxmaster runs real master code on real checkpoints, and a
   "why pending?" annotation tells users why a job is not scheduled and how to reshape it. Scale is
   only tolerable when operators and users can debug themselves.

## What they got wrong or what changed later

The final section of the paper lists lessons from a decade in production and how they shaped
Kubernetes. The Queue article expands them into "things to avoid."

**Jobs were the only grouping mechanism.** A job is a fixed vector of identical tasks numbered from
zero. There was no first-class way to manage a multi-job service, or to tag canary versus production
tasks, so people encoded topology in job names and parsed them with regular expressions. Rolling
updates that restart tasks in index order interacted badly with applications that sharded data by
task index, taking down adjacent shards together. **Kubernetes replaced jobs with labels**: arbitrary
key/value pairs on any object, with operations targeting a label selector. Groups can overlap and be
redefined at any time. A misbehaving pod can be pulled out of a service by removing a label, and
debugged in place while its controller starts a replacement.

**One IP address per machine.** All tasks on a Borg machine shared the host IP, so Borg had to
schedule ports as a resource, tasks had to be told their ports at start, and naming and RPC had to
carry ports as well as addresses. Ordinary tools that assume "an IP is a service" did not work.
**Kubernetes gives every pod its own IP**, which lets applications use well-known ports and standard
networking tools.

**Optimizing for power users.** Borg's job specification language exposed around 230 parameters,
which suited Google's largest consumers but made life hard for casual users. Google responded with
automation layered on top that chose settings experimentally. Kubernetes aims for simpler defaults.

**What worked and carried forward:**

- **Allocs became pods.** A pod is a resource envelope for one or more containers always scheduled on
  the same machine, sharing resources. Sidecar containers are the alloc helper-task pattern.
- **Cluster management is more than task management.** Applications needed naming and load balancing;
  Kubernetes built them in as the **Service** abstraction, a stable name plus a label selector over
  pods, load-balanced automatically.
- **The master is the kernel of a distributed system.** Borgmaster started as a monolith that knew
  every operation's semantics. Omega went the other way: a passive Paxos-based store accessed by
  independent components using optimistic concurrency. Kubernetes took the middle road: a shared
  store ([etcd](chubby-zookeeper.md)) accessed only through an **API server** that validates, defaults
  and versions objects, with all cluster logic in small controllers that watch the API and reconcile.

**What both systems learned later:**

- **People are bad at setting resource limits.** Google's **Autopilot** (EuroSys 2020) sets Borg limits
  from observed usage. It reports about 23% slack for managed jobs against 46% for manually managed
  ones. Kubernetes has the Vertical Pod Autoscaler, and since 1.35 a running container's CPU and memory
  can be resized in place, without a restart.
- **Batch and accelerators came back.** Borg always mixed batch and services; early Kubernetes scheduled
  one pod at a time. AI training needs all workers of a job placed together on specific devices, so
  Kubernetes added Dynamic Resource Allocation (stable in 1.34) and workload-level gang scheduling (beta
  as of 1.37, August 2026).
- **The store is the scaling limit.** Google's 130,000-node experimental GKE cluster (2025) replaced etcd
  with a Spanner-based store behind the same API. Keeping the store hidden behind the API server is what
  made that swap possible.

**Open problems the authors admit.** Configuration languages tend to grow into Turing-complete DSLs
worse than real programming languages (the Queue article recommends data-only JSON or YAML generated
by real code), and dependency management between services remains unsolved.

## Lessons you can reuse

1. **Run mixed workloads on shared infrastructure with explicit priority classes.** Put
   latency-sensitive services and preemptible batch work on the same nodes, and let batch absorb the
   headroom. Estimate the win the same way Borg did: compare the capacity each policy needs, not
   average utilization.
2. **Separate requests from limits, and overcommit only what is safe.** Schedule guaranteed work on
   requests or limits, schedule best-effort work on observed usage, throttle compressible resources and
   evict on non-compressible ones. Watch out-of-memory rates as the cost signal.
3. **Gate admission with quota tied to cost.** Quota must be bounded by real capacity at the top
   priority, and higher priority must cost more, or everyone will request the highest priority.
4. **Make the data plane survive control-plane loss.** Workloads should keep running and serving if
   the scheduler or API server is down. Design agents to fail static.
5. **Use reconciliation loops with declarative desired state.** Make every mutating API idempotent,
   store desired state durably, and have controllers converge actual state toward it.
6. **Group things by labels, not by fixed structure.** Slice fleets (by version, team, canary status)
   with queryable metadata rather than naming conventions.

!!! tip "Principal's lens"
    Borg's real product is utilization, which is money: for a hypothetical 100,000-machine fleet, the
    20 to 30% that segregation would add is 20,000 to 30,000 servers. The savings are paid for by
    application teams, who must tolerate preemption, set sensible limits and handle restarts. Design
    the incentives (quota pricing, priority costs, "why pending?" tooling, automated limit tuning) as
    carefully as the scheduler. The paper notes that before strong isolation, some users inflated
    their requests to keep neighbors away, which defeats utilization.

## Where it shows up in interviews

- **Design a distributed job scheduler** maps almost directly to Borg's pending queue, feasibility and
  scoring, priority and preemption, and master election. See the
  [job scheduler case study](../case-studies/job-scheduler.md).
- **Capacity and cost questions:** "how would you raise fleet utilization?" Strong answers mention
  co-locating batch with services, priority-based preemption, requests versus limits, and measuring
  savings in machines. See [capacity, performance and cost](../operations/capacity-cost.md).
- **Control-plane reliability:** "what happens if the scheduler is down?" Good answers separate data
  plane from control plane, describe leader election with a replicated store
  ([consensus](../distributed/consensus.md)), and explain why agents keep tasks running.
- **Kubernetes-flavored design:** pods, labels, services, controllers, requests and limits all trace
  back here. Knowing *why* they exist lets you defend design choices instead of reciting features.
  The idea of a cell as a bounded unit of failure and management reappears in
  [multi-region and cell-based architecture](../patterns/multi-region-cells.md).

## Check yourself

??? question "Why does Borg place prod tasks using limits but non-prod tasks using reservations?"
    Prod tasks must never be starved by overcommitment, so they are placed as if every task will use
    its full limit. Non-prod tasks can tolerate being throttled or killed, so they are placed into the
    gap between limits and the predicted usage (reservations) of tasks already on the machine. That is
    how about 20% of a median cell's workload ran on reclaimed resources without risking prod SLOs.

??? question "What is the difference between quota and priority in Borg?"
    Quota controls admission: whether a user may submit a job needing this much CPU, RAM and disk at
    this priority over a period of months; it is tied to capacity planning and priced. Priority
    controls contention on the machines: which task wins and which gets preempted when resources are
    short. A job can be admitted by quota and still wait or be preempted because of priority.

??? question "Borg rate-limits rescheduling tasks off unreachable machines. Why not reschedule immediately?"
    From the master's view, a large number of unreachable machines could be a real mass failure or a
    network partition between the master and healthy machines. Rescheduling everything immediately in
    the partition case would create a flood of duplicate tasks and could overload the remaining
    capacity. Rate-limiting bounds the damage while the situation becomes clear, and duplicates are
    killed when connectivity returns.

??? question "Name two Borg design decisions that Kubernetes deliberately reversed, and why."
    Jobs as fixed, index-numbered task vectors were replaced by labels and selectors, because operators
    needed flexible, overlapping groupings (canary, tier, version) and index-based behavior caused
    incidents. A single IP per machine with scheduled ports was replaced by an IP per pod, because port
    scheduling leaked into naming, RPC and tooling. A third: the monolithic master gave way to an API
    server with independent controllers, following Omega's componentized approach.

??? question "Your company runs separate clusters for online services and batch analytics. Make the case for merging them, including the risks."
    The case: services hold idle headroom for peaks and failures; batch can use it, so a merged fleet
    needs fewer machines (Borg measured 20 to 30% more machines needed when segregated). The risks:
    interference on shared caches, memory bandwidth and disks hurting service tail latency; preemption
    causing batch churn; and blast radius when one scheduler or node pool fails. Mitigations: priority
    classes with preemption, CPU isolation for latency-sensitive tasks, strict memory limits, eviction
    order by priority, and monitoring service p99 latency as the guardrail during rollout.

## Sources

- Verma, Pedrosa, Korupolu, Oppenheimer, Tune, Wilkes. [Large-scale cluster management at Google with Borg](https://research.google/pubs/large-scale-cluster-management-at-google-with-borg/), EuroSys 2015 ([PDF](https://research.google.com/pubs/archive/43438.pdf)).
- Burns, Grant, Oppenheimer, Brewer, Wilkes. [Borg, Omega, and Kubernetes](https://queue.acm.org/detail.cfm?id=2898444), ACM Queue 14(1), 2016 ([Google Research page](https://research.google/pubs/borg-omega-and-kubernetes/)).
- Schwarzkopf, Konwinski, Abd-El-Malek, Wilkes. [Omega: flexible, scalable schedulers for large compute clusters](https://research.google/pubs/omega-flexible-scalable-schedulers-for-large-compute-clusters/), EuroSys 2013.
- Tirmazi et al. [Borg: the Next Generation](https://research.google/pubs/borg-the-next-generation/), EuroSys 2020 (analysis of the 2019 Borg cluster traces).
- Rzadca et al. [Autopilot: Workload Autoscaling at Google Scale](https://research.google/pubs/autopilot-workload-autoscaling-at-google-scale/), EuroSys 2020.
- Google Cloud. [How we built a 130,000-node GKE cluster](https://cloud.google.com/blog/products/containers-kubernetes/how-we-built-a-130000-node-gke-cluster/).
- Kubernetes blog. [Kubernetes v1.37 release](https://kubernetes.io/blog/2026/08/26/kubernetes-v1-37-release/), 2026.
- Kubernetes blog. [Borg: The Predecessor to Kubernetes](https://kubernetes.io/blog/2015/04/borg-predecessor-to-kubernetes/), 2015.
- [Kubernetes overview](https://kubernetes.io/docs/concepts/overview/) (official documentation).
