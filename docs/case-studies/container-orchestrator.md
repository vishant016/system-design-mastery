# Design a Container Orchestrator

!!! abstract "The problem in one minute"
    Build the system that runs a company's containers on a fleet of machines, as Kubernetes and Google's
    Borg do. Users declare **desired state** ("run 40 replicas of this image, each with 2 CPUs and 4 GiB,
    spread across zones, reachable as `checkout`"), and the orchestrator continuously makes reality match:
    it places containers on machines, restarts them when they crash, replaces them when machines die,
    rolls out new versions without downtime, scales with load, and routes traffic to whatever is healthy
    right now. The core design is a **strongly consistent store of desired and observed state** (etcd
    behind an API server) plus many small, independent **reconciliation loops** (controllers, the
    scheduler, node agents) that watch the store and act. The main trade-offs: level-triggered
    reconciliation buys robustness at the cost of eventual (seconds-scale) convergence, and a single
    consistent control plane caps cluster size, so large fleets run many clusters.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
| --- | --- | --- |
| Which workloads? | Long-running services (most capacity) plus batch jobs and cron jobs | Mixed workloads need priorities and preemption |
| How big is one cluster? | Up to the documented Kubernetes envelope: 5,000 nodes, 150,000 pods | The control plane's consistency model caps it; beyond that, more clusters |
| How many clusters? | Tens, across 3 regions, each cluster within one region spanning 3 zones | Fleet management, failure domains, multi-cluster routing |
| Tenants? | Hundreds of internal teams, trusted but fallible; no hostile tenants | Soft multi-tenancy: namespaces, quotas, RBAC, network policy |
| Node shape? | 32–96 cores, 128–768 GiB RAM, local SSD | Bin packing, pods per node |
| Stateful workloads? | Some (queues, caches); most databases run outside the cluster | StatefulSet semantics and node-failure handling |
| Self-healing target? | A dead node's service pods replaced within minutes; traffic shifted away within about a minute | Failure detection timeouts |
| Autoscaling? | Pods on load; nodes on pending pods | Two-level autoscaling chain |

## 2. Requirements

**Functional**

- Declarative API for workloads (replicated services, stateful sets, batch jobs, daemons on every
  node), configuration, secrets, and network services. Create, update and delete with optimistic
  concurrency.
- **Scheduling** of pods onto nodes honoring resource requests, node selectors, affinity and
  anti-affinity, topology spread, taints and tolerations, and priorities with preemption.
- **Self-healing:** restart failed containers, replace pods on failed nodes, and stop sending traffic
  to unhealthy pods.
- **Rolling updates** and rollbacks with bounded unavailability.
- **Service discovery and load balancing:** stable virtual IPs and DNS names over changing pod sets.
- **Autoscaling** of replicas (on metrics) and of nodes (on unschedulable pods).
- **Multi-tenancy:** namespaces, per-namespace quotas, access control, and fair API access.

**Non-functional**

- **Running workloads must not depend on the control plane.** If every control-plane component dies,
  existing containers keep running and serving.
- **Control-plane responsiveness** (from the Kubernetes SIG Scalability SLOs): p99 latency of mutating
  API calls ≤ 1 s, single-object reads ≤ 1 s, and namespace- or cluster-scoped lists ≤ 30 s; p99
  stateless pod startup ≤ 5 s, excluding image pulls and init containers
  ([SLOs](https://github.com/kubernetes/community/blob/main/sig-scalability/slos/slos.md)).
- **Consistency:** the store of record is linearizable; every component converges to it.
- **Availability:** control plane 99.95% or better, with no single point of failure across zones.
- **Extensibility:** teams can add new resource types and controllers without forking the core.

**Out of scope:** building the container runtime, the CI/CD system ([CI/CD platform](ci-cd-platform.md)),
and the service mesh beyond basic L4 load balancing.

## 3. Back-of-the-envelope estimates

Assume one cluster at the documented limits. Kubernetes v1.38 "supports clusters with up to 5,000
nodes" and is designed for no more than 110 pods per node, 150,000 total pods and 300,000 total
containers ([Considerations for large clusters](https://kubernetes.io/docs/setup/best-practices/cluster-large/)).
So 150,000 pods / 5,000 nodes = **30 pods per node** on average.

**Heartbeats.** Each kubelet renews a Lease object every 10 seconds
([node status](https://kubernetes.io/docs/reference/node/node-status/)):

$$
\frac{5{,}000 \text{ nodes}}{10 \text{ s}} = 500 \text{ lease writes/s, around the clock}
$$

Full node-status updates default to every 5 minutes unless something changes, so ~17/s. Leases exist
precisely because heartbeating by rewriting the large Node object every few seconds was too expensive.

**Pod churn** (illustrative). Say 30% of pods are batch with a 10-minute average life:
\( 45{,}000 / 600 \text{ s} = 75 \) creations/s, plus service rollouts that come in bursts. Plan for
~200 pod creations/s at peak. Each pod lifecycle causes roughly 8 writes (create, bind, several status
transitions, readiness, deletion, EndpointSlice updates):

$$
200 \times 8 + 500 \approx 2{,}100 \text{ writes/s at peak through the API servers into etcd}
$$

That is comfortable for a well-provisioned etcd on fast SSDs. The real pressure is on the read and watch side.

**Watch fan-out** (illustrative sizes). Every node runs a proxy (kube-proxy or an eBPF agent) that
watches all Services and EndpointSlices. Take a Service with 1,000 backends (four times the 250 that
SIG Scalability tests, section 7.6, and exactly the case that hurts). EndpointSlices hold at most
100 endpoints each by default ([EndpointSlices](https://kubernetes.io/docs/concepts/services-networking/endpoint-slices/)),
so 10 slices. When one pod becomes ready, one slice of ~10 KB changes and is sent to 5,000 watchers:

$$
5{,}000 \times 10 \text{ KB} = 50 \text{ MB per pod readiness change}
$$

With a single object listing all 1,000 endpoints (~100 KB), it would be 500 MB per change. A rolling
update of all 1,000 pods (2,000+ readiness flips) then moves 100 GB with slices versus 1 TB without.
This arithmetic is why the API was sliced.

**etcd size.** 150,000 pods at ~5–10 KB each (spec, status and managed-fields metadata) is 0.75–1.5 GB
before Deployments, ReplicaSets, ConfigMaps, Secrets and leases. etcd's default storage quota is 2 GB,
and "8GB is a suggested maximum size for normal environments" ([etcd FAQ](https://etcd.io/docs/v3.7/faq/));
any single request is capped at 1.5 MiB by default ([etcd limits](https://etcd.io/docs/v3.7/dev-guide/limit/)).
The state of a 5,000-node cluster fits in etcd, but not with much room to spare. That, not CPU, is one
reason clusters stop at a few thousand nodes.

**Scheduling.** At 200 pods/s, the scheduler has ~5 ms per pod. Scoring all 5,000 nodes for every pod
does not fit that budget, so by default the scheduler stops looking once it has found enough feasible
nodes: the default percentage falls linearly from 50% at 100 nodes to 10% at 5,000, never below 5%
([scheduler performance tuning](https://kubernetes.io/docs/concepts/scheduling-eviction/scheduler-perf-tuning/)).

**Big LISTs.** An unpaginated `list pods` across the cluster returns ~150,000 objects, close to a
gigabyte. A few misbehaving clients that re-list in a loop can take down an API server, which is why
reads come from an in-memory watch cache and requests are subject to priority and fairness limits
(section 7.6).

## 4. API design

Everything is a **resource** with the same shape (`apiVersion`, `kind`, `metadata`, `spec`, `status`)
served by a uniform REST API. Users write `spec`; controllers write `status`.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: checkout
  namespace: payments
  labels: {app: checkout}
spec:
  replicas: 40
  selector: {matchLabels: {app: checkout}}
  strategy: {type: RollingUpdate, rollingUpdate: {maxSurge: 25%, maxUnavailable: 0}}
  template:
    metadata: {labels: {app: checkout}}
    spec:
      priorityClassName: tier1-service
      topologySpreadConstraints:
        - {maxSkew: 1, topologyKey: topology.kubernetes.io/zone,
           whenUnsatisfiable: DoNotSchedule, labelSelector: {matchLabels: {app: checkout}}}
      containers:
        - name: app
          image: registry.internal/checkout@sha256:9f1c...
          resources: {requests: {cpu: "2", memory: 4Gi}, limits: {memory: 4Gi}}
          readinessProbe: {httpGet: {path: /ready, port: 8080}, periodSeconds: 5}
          livenessProbe: {httpGet: {path: /healthz, port: 8080}, periodSeconds: 10, failureThreshold: 3}
```

The HTTP verbs that the whole system is built on:

```http
GET    /apis/apps/v1/namespaces/payments/deployments/checkout
PUT    /apis/apps/v1/namespaces/payments/deployments/checkout      (body carries metadata.resourceVersion)
  -> 200 OK | 409 Conflict if someone else wrote first
PATCH  /apis/apps/v1/namespaces/payments/deployments/checkout?fieldManager=ci   (server-side apply)
GET    /api/v1/pods?watch=1&resourceVersion=10245                  (stream of ADDED/MODIFIED/DELETED)
  -> 410 Gone if 10245 is older than the retained history: re-list, then watch again
POST   /api/v1/namespaces/payments/pods/checkout-7d9f-abcde/binding   (scheduler assigns a node)
PUT    /api/v1/namespaces/payments/pods/checkout-7d9f-abcde/status    (kubelet reports status)
```

Design notes:

- **`resourceVersion` is optimistic concurrency.** An update carries the version it read; a stale
  update gets `409 Conflict` ([API concepts](https://kubernetes.io/docs/reference/using-api/api-concepts/)).
  There are no locks in the API.
- **Watch is the primary read path for components.** List once, then stream changes from that
  `resourceVersion`. By default a cluster keeps about 5 minutes of change history; a watcher that falls
  further behind gets `410 Gone` and must re-list.
- **Subresources split ownership:** the scheduler only writes `binding`, the kubelet only writes
  `status`, users only write `spec`. That makes RBAC precise and avoids write conflicts between them.
- **Custom resources** extend the API with new kinds, served and stored the same way. Paired with a
  custom controller, this is the **operator pattern**, which turns the orchestrator into a platform for
  building other platforms.

## 5. Data model

```mermaid
erDiagram
    NAMESPACE ||--o{ DEPLOYMENT : "contains"
    NAMESPACE ||--o{ SERVICE : "contains"
    NAMESPACE ||--o{ RESOURCE_QUOTA : "limits"
    DEPLOYMENT ||--o{ REPLICASET : "owns, one per template"
    REPLICASET ||--o{ POD : "owns"
    NODE ||--o{ POD : "runs"
    SERVICE ||--o{ ENDPOINTSLICE : "owns"
    ENDPOINTSLICE }o--o{ POD : "lists ready IPs of"
    NODE ||--|| LEASE : "heartbeats via"
    POD {
        string uid PK
        string namespace
        string name
        string labels
        string node_name
        string phase
        string resource_version
        string owner_uid
    }
    NODE {
        string name PK
        string labels
        string taints
        string allocatable
        string conditions
    }
    DEPLOYMENT {
        string uid PK
        int replicas
        string selector
        bigint generation
        bigint observed_generation
    }
    SERVICE {
        string uid PK
        string selector
        string cluster_ip
        string ports
    }
```

| Data | Key | Store | Why |
| --- | --- | --- | --- |
| All API objects | `/registry/<resource>/<namespace>/<name>` | etcd (Raft-replicated KV) | Linearizable writes, multi-version history, efficient watch by revision |
| Events (`kind: Event`) | Same layout | A separate etcd cluster at scale | High-volume, low-value, short TTL; keep it from crowding out real state (the large-cluster guide suggests this) |
| In-memory watch cache | Per resource type in each API server | RAM | Serves most lists and all watches without touching etcd |
| Informer caches | Per controller process | RAM | Controllers read local caches, never the API, in their hot loops |
| Container images | Content-addressed layers | Registry backed by object storage | Large, immutable, cached per node |
| Metrics | Time series | Metrics pipeline (not etcd) | Autoscaling and observability; never store metrics as API objects |

Key metadata fields that make reconciliation work:

- **`generation` / `observedGeneration`**: `generation` increments on every spec change; a controller
  sets `status.observedGeneration` once it has acted on it. "Has my rollout been processed?" is
  `observedGeneration == generation`.
- **`ownerReferences`**: Deployment → ReplicaSet → Pod. A garbage collector deletes dependents when
  the owner is deleted, so cleanup is also a reconciliation loop, not a cascade inside one transaction.
- **`finalizers`**: a list of strings that blocks deletion until each responsible controller has done
  its cleanup (release a cloud load balancer, detach a volume) and removed its entry.
- **Labels and selectors** are the only grouping mechanism: a Service, a ReplicaSet or a disruption
  budget selects pods by labels. The [Borg paper page](../papers/borg.md) explains why this replaced
  Borg's rigid job/task indices.

## 6. High-level design

```mermaid
flowchart TB
    subgraph CP["Control plane, 3 zones"]
        API["API servers<br/>stateless, watch cache"]
        ETCD[("etcd<br/>5 members, Raft")]
        SCH["Scheduler<br/>leader-elected"]
        CM["Controller manager<br/>deployment, replicaset,<br/>node lifecycle, endpointslice"]
        AS["Autoscalers<br/>HPA, cluster autoscaler"]
    end
    subgraph N1["Worker node"]
        KL["kubelet<br/>node agent"]
        CRI["Container runtime<br/>via CRI"]
        PX["Service proxy<br/>iptables, nftables or eBPF"]
        PODS["Pods<br/>one IP each"]
    end
    USER["kubectl, CI/CD, GitOps"] --> API
    API <--> ETCD
    SCH -->|"watch pending pods, bind"| API
    CM -->|"watch, reconcile"| API
    AS -->|"watch metrics and pending pods"| API
    KL -->|"watch own pods, report status, lease"| API
    KL --> CRI
    CRI --> PODS
    PX -->|"watch Services, EndpointSlices"| API
    DNS["Cluster DNS"] -->|"watch Services"| API
    PODS -->|"name lookup"| DNS
```

Everything talks to the API server; nothing talks to etcd directly, and components hardly ever talk to
each other. Each component is a loop that watches some objects and writes others. Kubernetes describes
controllers in exactly these terms: control loops that "watch the state of your cluster, then make or
request changes where needed", each trying "to move the current cluster state closer to the desired
state" ([Controllers](https://kubernetes.io/docs/concepts/architecture/controller/)).

**Write path: a new Deployment becoming live traffic.**

```mermaid
sequenceDiagram
    autonumber
    participant U as User or CI
    participant A as API server and etcd
    participant D as Deployment controller
    participant R as ReplicaSet controller
    participant S as Scheduler
    participant K as kubelet on node-17
    participant E as EndpointSlice controller
    participant P as Proxies on all nodes
    U->>A: apply Deployment checkout, replicas 40
    A-->>D: watch event - Deployment added
    D->>A: create ReplicaSet checkout-7d9f, replicas 40
    A-->>R: watch event - ReplicaSet added
    R->>A: create 40 Pods with no nodeName
    A-->>S: watch event - 40 unscheduled Pods
    S->>S: filter, score, assume in cache
    S->>A: POST binding pod to node-17
    A-->>K: watch event - Pod bound to me
    K->>K: pull image, start containers via CRI
    K->>A: status Running, then Ready after readiness probe
    A-->>E: watch event - Pod ready
    E->>A: update EndpointSlice for Service checkout
    A-->>P: watch event - slice changed
    P->>P: program forwarding rules for the new backend
```

Notice there is no orchestration code that says "create a ReplicaSet, then pods, then bind them". Each
controller only knows its own small job. The pipeline emerges from objects changing in the store. That
is what makes the system extensible (add a controller, get a new behavior) and robust (any component can
crash and restart, re-list, and pick up where the state says it is).

**Read paths.** Users read through API servers, served mostly from the watch cache: Kubernetes v1.38
serves "most recent" list requests from it ([API concepts](https://kubernetes.io/docs/reference/using-api/api-concepts/)).
Controllers read their informer caches. Applications never read the API on their request path; they
use DNS and the proxy rules derived from it.

## 7. Deep dives

### 7.1 Declarative state and reconciliation loops

The fundamental choice is between **edge-triggered** orchestration (react to each event: "pod died →
start one") and **level-triggered** reconciliation (look at the whole state: "desired 40, observed 39 →
start one").

| Property | Edge-triggered (imperative commands) | Level-triggered (reconciliation) |
| --- | --- | --- |
| Missed event | State drifts forever | Next resync or event fixes it |
| Duplicate event | Double action (two pods started) | Harmless: the diff is already zero |
| Controller crash mid-operation | Needs a transaction log to resume | Restart, re-list, recompute the diff |
| Concurrent writers | Lost updates unless locked | Optimistic concurrency; losers re-read and retry |
| Convergence time | Immediate if nothing fails | Seconds; some actions happen a loop later |
| Reasoning | "What did I do?" | "What should be true?" |

**Decision: level-triggered everywhere**, with events used only as a hint to reconcile *now* rather
than at the next periodic resync. The standard controller structure:

```go
// Informer: list once, then watch; keeps a local cache and calls handlers on change.
informer.OnAddUpdateDelete(func(obj Object) { queue.Add(keyOf(owner(obj))) })

for key := range queue.Get() {                 // work queue dedupes keys and rate-limits retries
    desired, _ := deploymentCache.Get(key)     // read from the local cache, not the API
    actual  := replicaSetCache.ListOwnedBy(key)
    if err := reconcile(desired, actual); err != nil {
        queue.AddRateLimited(key)              // exponential backoff per key
        continue
    }
    queue.Forget(key)
}

func reconcile(d Deployment, rs []ReplicaSet) error {
    // compute the diff from scratch every time: idempotent by construction
    want := replicaSetFor(d.Spec.Template)
    if !exists(rs, want) { return api.Create(want) }      // 409/AlreadyExists is fine: re-queue
    return scaleOldAndNew(d, rs)                           // respects maxSurge / maxUnavailable
}
```

Properties worth naming:

- **The work queue holds keys, not events.** Ten changes to one Deployment collapse into one reconcile.
  This bounds work under bursts and makes ordering irrelevant.
- **Updates are conditional on `resourceVersion`.** Two controller replicas, or a controller and a human,
  cannot silently overwrite each other. Controllers still run **leader-elected** (a Lease object in the
  API acts as the lock) so that two instances do not fight; see [distributed locks](../building-blocks/distributed-locks.md).
- **Watches are a cache-coherence protocol**: list + watch + re-list on `410 Gone`. Bookmarks let a
  quiet watcher advance its `resourceVersion` so that it does not fall off the history window.
- **Expectations.** Right after creating 10 pods, a ReplicaSet controller's cache may not show them yet,
  and a naive loop would create 10 more. The built-in controllers record "I expect 10 creations" and
  make no further creates or deletes for that key until the informer has observed them or the
  expectation expires after 5 minutes
  ([`ControllerExpectations`](https://github.com/kubernetes/kubernetes/blob/master/pkg/controller/controller_utils.go)).

### 7.2 The scheduler: filter, score, bind

The scheduler watches pods with no `nodeName` and, for each, "selects a node for the pod in a 2-step
operation: 1. Filtering 2. Scoring" ([kube-scheduler](https://kubernetes.io/docs/concepts/scheduling-eviction/kube-scheduler/)).

```mermaid
flowchart LR
    Q["Scheduling queue<br/>sorted by priority"] --> PF["PreFilter<br/>precompute pod constraints"]
    PF --> F["Filter<br/>resources fit, taints,<br/>affinity, volumes, ports"]
    F -->|"no feasible node"| PO["PostFilter<br/>try preemption"]
    F -->|"feasible nodes"| SC["Score<br/>packing, spreading,<br/>affinity, image locality"]
    SC --> RS["Reserve<br/>assume in cache"]
    RS --> PM["Permit<br/>wait, approve, deny"]
    PM --> B["Bind<br/>async POST binding"]
    PO -->|"victims evicted"| Q
```

These stages are the extension points of the scheduling framework (PreFilter, Filter, PostFilter,
PreScore, Score, Reserve, Permit, PreBind, Bind and others), so new policies are plugins rather than
forks ([scheduling framework](https://kubernetes.io/docs/concepts/scheduling-eviction/scheduling-framework/)).
"Scheduling cycles are run serially, while binding cycles may run concurrently". The scheduler
**assumes** the pod is placed in its own cache and moves on to the next pod while the bind call is in
flight. That optimistic step is how a single scheduler gets throughput without waiting for a round trip
per pod. Races are caught downstream rather than prevented: if the bind fails, the scheduler unreserves
the pod and requeues it; the API server refuses to bind a pod that already has a node; and the kubelet
re-checks resources when it admits a pod, rejecting it (`OutOfcpu`, `OutOfmemory`) if a stale cache or
a second scheduler overcommitted the node. The pod's controller then creates a replacement.

**Filters (hard constraints):** the node has enough *allocatable* CPU, memory and other resources for
the pod's **requests** (not its actual usage); node selectors and required node affinity match; the
pod tolerates the node's taints; volume topology fits (a zonal disk only in its zone); host ports are free.

**Scores (soft preferences), combined by weight:**

| Goal | Mechanism | Trade-off |
| --- | --- | --- |
| Bin packing | Prefer the most-allocated nodes | Frees whole nodes for big pods and for scale-down; hurts if requests underestimate usage |
| Spreading | Prefer the least-allocated nodes | Headroom for bursts everywhere; fragments capacity |
| Availability | Topology spread constraints across zones and nodes; pod anti-affinity between replicas | Can make pods unschedulable when a zone is full |
| Locality | Pod affinity (place near a cache), image locality | Correlated failure if overused |
| Dedicated hardware | Taints on GPU nodes; only tolerating pods land there | Must be paired with affinity, or tolerating pods may land elsewhere |

Borg's experience with these policies (spreading fragments capacity, best fit punishes underestimates,
a hybrid that minimizes *stranded* resources packs better) is summarized on the
[Borg page](../papers/borg.md). Do not re-derive it in an interview; cite it.

**Priority and preemption.** When no node fits a high-priority pod, the scheduler looks for a node where
evicting lower-priority pods would make room, sets the pod's `nominatedNodeName`, and the victims get
their graceful termination period. PodDisruptionBudgets are honored only on a best-effort basis: "lower
priority Pods will be removed despite their PDBs being violated" if necessary. The built-in
`system-cluster-critical` and `system-node-critical` classes (values around two billion) sit above any
user class, which is capped at one billion ([priority and preemption](https://kubernetes.io/docs/concepts/scheduling-eviction/pod-priority-preemption/)).
Design the priority ladder deliberately: production services > batch with deadlines > best-effort
batch. Remember that preemption converts a capacity shortage into **batch churn**, which batch jobs must
tolerate with checkpointing.

**Scheduler architectures compared.**

| Architecture | How | Strength | Weakness | Example |
| --- | --- | --- | --- | --- |
| Monolithic, centralized | One scheduler, full cluster view | Global policies (priority, packing) are simple | Throughput limited by one process | kube-scheduler, Borg |
| Shared-state, optimistic | Several schedulers on a shared copy of state; conflicts detected at commit | Specialized schedulers in parallel | Conflict retries under contention | [Omega](https://research.google/pubs/omega-flexible-scalable-schedulers-for-large-compute-clusters/) |
| Two-level | A resource manager offers resources to framework schedulers | Frameworks own their logic | No global view; hoarding | Apache Mesos |
| Gang / batch queueing layer | Admit a whole job only when all its pods fit, then hand to the scheduler | Avoids deadlock for distributed training | Extra layer, queueing delay | Kueue or Volcano on Kubernetes; kube-scheduler's own gang scheduling (Workload and PodGroup APIs) is [beta and opt-in](https://kubernetes.io/blog/2026/12/16/kubernetes-v1-38-release/) as of v1.38 |

**Decision:** one centralized, pluggable scheduler per cluster, with a batch admission layer for gang
workloads. Its throughput is enough for a 5,000-node cluster at our churn, and global priority and
preemption are much simpler with one decision-maker.

### 7.3 Node agents, health checks and node failure

The **kubelet** on each node watches pods bound to it, drives the container runtime through the
Container Runtime Interface (CRI), runs probes, enforces resource limits through cgroups, and reports
status. It is also the reason the control plane can die without taking workloads down: the kubelet
keeps running the pods it knows about and restarts crashed containers locally.

**Three probes, three different questions** ([probes](https://kubernetes.io/docs/concepts/workloads/pods/probes/)):

| Probe | Question | On failure | Common mistake |
| --- | --- | --- | --- |
| Startup | "Has the app finished starting?" | Container killed and restarted; liveness and readiness wait until it succeeds | Omitting it and giving liveness a huge initial delay instead |
| Readiness | "Should this pod receive traffic now?" | Removed from EndpointSlices; not restarted | Checking downstream dependencies, so a database blip marks *every* pod unready at once |
| Liveness | "Is the process wedged beyond recovery?" | Container restarted | Same check as readiness, or too-aggressive thresholds, causing restart storms under load |

Readiness should check the pod's own ability to serve; liveness should check only for deadlock. A
liveness probe that fails under load kills the slowest pods exactly when capacity is scarcest, a
cascading failure in miniature (see [resilience patterns](../patterns/resilience.md)).

**Resource enforcement and QoS.** Requests are what the scheduler reserves; limits are what the kernel
enforces. CPU is compressible (throttled at the limit); memory is not (the container is OOM-killed at
the limit). Pods fall into QoS classes: Guaranteed (requests equal limits), Burstable and BestEffort.
Under node memory pressure, the kubelet evicts BestEffort first, then Burstable, then Guaranteed, and
only pods using more than their requests are candidates ([QoS](https://kubernetes.io/docs/concepts/workloads/pods/pod-qos/)).
Tier-1 services should be Guaranteed for memory; batch can be Burstable and soak up slack, which is the
overcommit Borg used to raise utilization.

**Node failure: the timeline.** A machine loses power at t = 0.

| Time | What happens | Mechanism |
| --- | --- | --- |
| 0 s | Lease renewals stop | kubelet renews every 10 s |
| ~50 s | Node condition becomes `Unknown`; it is tainted `node.kubernetes.io/unreachable:NoExecute`; its pods are marked not ready and drop out of EndpointSlices | `--node-monitor-grace-period` defaults to 50 s since v1.32 (40 s before; [changelog](https://github.com/kubernetes/kubernetes/blob/master/CHANGELOG/CHANGELOG-1.32.md)), counted from the last renewal; the controller checks every 5 s and [marks the node's pods not ready](https://github.com/kubernetes/kubernetes/blob/master/pkg/controller/nodelifecycle/node_lifecycle_controller.go) |
| ~5 min | Pods are evicted: the API server marks them for deletion. With the kubelet unreachable they stay `Terminating` | Kubernetes automatically adds a toleration for `unreachable` and `not-ready` with `tolerationSeconds=300` ([taints](https://kubernetes.io/docs/concepts/scheduling-eviction/taint-and-toleration/)) |
| ~5 min + seconds | ReplicaSet controllers create replacements; the scheduler places them | A ReplicaSet does not count pods that are being deleted |

Compare this centralized, lease-based detection with peer-to-peer detection in the
[gossip lab](../labs/gossip.md). Two things in that timeline are deliberate:

1. **Traffic moves in under a minute, but replacement takes about five.** Pulling traffic away is cheap
   and reversible; evicting is not. A node that is merely partitioned from the control plane may still
   be serving, and its pods would come back. Tune `tolerationSeconds` per workload if five minutes of
   reduced capacity is too long.
2. **Evictions are rate-limited by design.** The node controller evicts at `--node-eviction-rate` 0.1
   per second (at most one node every 10 seconds). When at least 55% of a zone's nodes are unhealthy,
   it slows to 0.01 per second, or stops entirely if the zone has 50 nodes or fewer. A zone that is
   *entirely* unhealthy is treated as down and drained at the normal rate, so its workloads move to the
   healthy zones. If every zone looks unhealthy, it evicts nothing
   ([nodes](https://kubernetes.io/docs/concepts/architecture/nodes/)). The reasoning: when many nodes
   "fail" at once, the likelier cause is a control-plane or network problem, and mass eviction would
   turn a monitoring blip into a real outage. This is the same instinct as Borg's rate-limited
   rescheduling. The cost: at one node per 10 seconds, draining a dead 1,000-node zone takes almost
   3 hours, so the other zones need the spare capacity *before* the outage.

**Stateful pods are different.** A StatefulSet guarantees at most one pod per identity (`kafka-2`), so
it will not create a new `kafka-2` while the old pod object still exists. The old pod is evicted after
five minutes like any other, but it stays `Terminating`, because the old process might still be running
and writing to the same volume and no kubelet can confirm otherwise. It is removed only when the kubelet
comes back, the node object is deleted, someone force-deletes the pod, or an operator applies the
`node.kubernetes.io/out-of-service` taint, which force-deletes the pods and detaches their volumes
([force-deleting StatefulSet pods](https://kubernetes.io/docs/tasks/run-application/force-delete-stateful-set-pod/),
[non-graceful node shutdown](https://kubernetes.io/docs/concepts/cluster-administration/node-shutdown/)).
The node object is deleted automatically only when a cloud provider confirms the VM is gone; otherwise
each of these is a deliberate human decision to risk split-brain. Fencing, as usual, is the price of
safety ([failure modes](../distributed/failure-modes.md)).

### 7.4 Service discovery and networking

**The network model:** every pod gets its own IP address, and any pod can reach any other pod without
NAT. A CNI plugin implements it (overlay, routed, or cloud-native VPC addresses). This was a direct
lesson from Borg, where tasks shared the host IP and ports had to be scheduled as a resource.

**Services** give a stable identity to a changing set of pods:

- A **ClusterIP** is a virtual IP that no interface owns. On every node, the proxy rewrites packets to
  that IP toward one of the ready backends listed in the Service's EndpointSlices.
- **DNS** maps `my-svc.my-namespace.svc.cluster.local` (with the default cluster domain) to the
  ClusterIP. Headless Services resolve straight to the set of pod IPs, which suits client-side load
  balancing and StatefulSets ([DNS for Services and Pods](https://kubernetes.io/docs/concepts/services-networking/dns-pod-service/)).

**How the proxy programs the data path** ([virtual IPs and proxy modes](https://kubernetes.io/docs/reference/networking/virtual-ips/)):

| Mode | How | Scaling behavior | Status (v1.38 docs) |
| --- | --- | --- | --- |
| iptables | NAT rules per Service and endpoint | Rule sets grow with Services × endpoints; updates rewrite large tables | Default on Linux, "but a future version of Kubernetes will change the default to nftables" |
| IPVS | Kernel load balancer with hash tables | Faster lookups than iptables | Deprecated since v1.35; off by default from v1.40, removed in v1.43 |
| nftables | Verdict maps in the newer kernel framework | Described as "a replacement for both the iptables and ipvs modes, with better performance than either"; needs kernel 5.13+ | Recommended replacement for IPVS |
| eBPF (kube-proxy replacement) | Programs attached in the kernel datapath, hash-map lookups | Avoids large rule chains; can also do socket-level load balancing | Third-party, for example [Cilium](https://docs.cilium.io/en/stable/network/kubernetes/kubeproxy-free/) |

Gotchas that come up in production:

- **Connection-level balancing.** A ClusterIP balances *connections*, not requests. Long-lived HTTP/2
  or gRPC connections pin to one backend, and new pods get no traffic until clients reconnect. Use
  client-side balancing over a headless Service or a proxy/mesh for L7 balancing (see
  [load balancing](../building-blocks/load-balancing.md) and the [load balancer lab](../labs/load-balancer.md)).
- **DNS amplification.** The default pod resolver config uses `ndots:5` with several search domains, so
  a lookup of an external name like `api.example.com` first tries each cluster search suffix. That can
  multiply DNS queries several-fold. Use fully qualified names (trailing dot), node-local DNS caches,
  and watch DNS latency as an SLI.
- **Convergence lag.** A pod that stops being ready is removed from slices within seconds, but every
  node's proxy must also hear about it. During that window some nodes still send traffic to it. Pods
  should keep serving for a few seconds after receiving SIGTERM (a `preStop` delay) so in-flight
  routing converges before the process exits.

For north-south traffic, Services of type LoadBalancer and Ingress or Gateway resources hand off to L7
proxies. That is [gateway and discovery](../building-blocks/gateway-discovery.md) territory.

### 7.5 Rolling updates and autoscaling

**Rolling updates.** A Deployment rollout creates a new ReplicaSet and shifts replicas from the old one
to the new one, bounded by `maxSurge` (extra pods allowed above `replicas`, default 25%, rounded up) and
`maxUnavailable` (pods allowed below, default 25%, rounded down). If no progress is made for
`progressDeadlineSeconds` (default 600), the rollout is marked failed; 10 old ReplicaSets are kept for
rollback ([Deployments](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/)).

For a 40-replica tier-1 service, choose `maxUnavailable: 0, maxSurge: 25%`: capacity never drops, and
10 new pods come up at a time, gated on **readiness**. Readiness is what turns a rollout from "restart
everything" into a safe progressive deploy. The orchestrator's rollout is mechanical; *analysis*
(error rates, latency against a baseline) belongs in a progressive-delivery layer
([deployment](../operations/deployment.md)). Voluntary disruptions such as node drains for upgrades are
limited by **PodDisruptionBudgets**, which cap how many of an application's pods can be down at once
from voluntary causes ([disruptions](https://kubernetes.io/docs/concepts/workloads/pods/disruptions/)).

**Horizontal pod autoscaling.** Every 15 seconds the HPA computes

$$
\text{desiredReplicas} = \left\lceil \text{currentReplicas} \times \frac{\text{currentMetricValue}}{\text{desiredMetricValue}} \right\rceil
$$

and does nothing if the ratio is within a tolerance of 0.1. Scale-down uses a 300-second stabilization
window by default; scale-up by default may add the larger of 100% or 4 pods per 15 seconds
([HPA](https://kubernetes.io/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/)). Example: 10
replicas at 90% average CPU with a 60% target gives \( \lceil 10 \times 90/60 \rceil = 15 \). The
asymmetry (fast up, slow down) prevents flapping, at the cost of carrying extra capacity for five
minutes after a spike.

**Node autoscaling.** Cluster Autoscaler and Karpenter "provision new Nodes for unschedulable Pods" and
"consolidate the Nodes that are no longer optimally utilized", and both decide on **requests, not real
usage** ([node autoscaling](https://kubernetes.io/docs/concepts/cluster-administration/node-autoscaling/)).

**The chain latency is the real problem.** Load spike → metrics catch up → HPA acts (15 s loop) → new
pods are Pending → node autoscaler provisions a VM (typically minutes) → image pull → startup and
readiness. That can easily be 3–5 minutes from spike to capacity; the [autoscaling lab](../labs/autoscaling.md)
lets you watch these delays interact. Mitigations, from cheapest:

1. Keep headroom: run the target utilization at 50–60%, not 80%.
2. **Overprovision with placeholder pods**: low-priority pods that reserve spare nodes and are preempted
   instantly when real pods need room, which then triggers a new node in the background.
3. Pre-pull images on nodes and keep images small.
4. Scale on a leading signal (queue depth, request rate) rather than CPU, and scale on schedule for
   known peaks.

Bad requests break everything here: the scheduler, the HPA's utilization math and the node autoscaler
all trust them. Right-sizing requests (from observed usage) is the highest-leverage cost and reliability
work on most clusters ([capacity and cost](../operations/capacity-cost.md)).

### 7.6 Multi-tenancy and control-plane limits

**Soft multi-tenancy inside a cluster** (trusted teams):

| Concern | Mechanism |
| --- | --- |
| Naming and ownership | One namespace (or a few) per team and environment |
| Who can do what | RBAC roles bound per namespace |
| How much capacity | `ResourceQuota` caps aggregate requests, limits and object counts per namespace; `LimitRange` sets per-pod defaults and bounds ([quotas](https://kubernetes.io/docs/concepts/policy/resource-quotas/)) |
| Who can talk to whom | NetworkPolicy (default-deny per namespace, explicit allows) |
| What pods may do | Pod security admission (no privileged pods, no host networking) |
| Fair use of the API | API Priority and Fairness |

**API Priority and Fairness (APF)** protects the API servers from their own clients. Requests are
classified into priority levels with separate concurrency limits, so levels "cannot starve each other".
Within a level, flows are assigned to queues by shuffle sharding and served with fair queuing, "so that,
for example, a poorly-behaved controller need not starve others" ([flow control](https://kubernetes.io/docs/concepts/cluster-administration/flow-control/)).
Without APF, one tenant's buggy operator re-listing every pod in a loop is a cluster-wide outage. This is
[rate limiting](../building-blocks/rate-limiting.md) and [multi-tenancy](../patterns/multi-tenancy.md)
applied to a control plane.

**Hard multi-tenancy** (untrusted code, customer workloads) does not fit inside one shared kernel and
one shared API. Use sandboxed runtimes (microVMs or user-space kernels) at minimum, and usually a
**cluster per tenant** or per trust boundary.

**Control-plane scaling limits.** SIG Scalability publishes the envelope inside which the SLOs are
tested ([thresholds](https://github.com/kubernetes/community/blob/main/sig-scalability/configs-and-limits/thresholds.md)).
These are not hard limits; past them, performance degrades:

| Dimension | Threshold |
| --- | --- |
| Nodes per cluster | 5,000 |
| Pods per cluster | 150,000 |
| Pods per node | min(110, 10 × cores) |
| Pods per namespace | 3,000 |
| Namespaces | 10,000 |
| Services per cluster / per namespace | 10,000 / 5,000 |
| Endpoints per Service | 250 |
| Objects per resource type (non-Event) | 150,000 |
| Size per object | 1.5 MB |

What actually limits a cluster, in rough order of who hits it first:

1. **etcd size and write latency.** One Raft group, one leader, every write fsynced on a majority (see
   [consensus](../distributed/consensus.md) and the [Raft lab](../labs/raft.md)). It scales vertically
   only. Run five members in production ("A five-member cluster is recommended in production"), never
   autoscaled, with Events in a separate etcd ([operating etcd](https://kubernetes.io/docs/tasks/administer-cluster/configure-upgrade-etcd/)).
   Quorum is 3 of 5, so five members tolerate two failures; placed 2 + 2 + 1 across three zones, they
   keep quorum through the loss of any one zone. (Three members, one per zone, also survive a zone loss
   but then have no margin left; four members tolerate only one failure, like three.)
2. **Watch fan-out and LIST cost** on API servers: section 3's arithmetic. API servers scale out
   horizontally, but each one holds a full watch cache.
3. **Controller throughput**: a single leader-elected controller processes all objects of its kinds.
4. **Proxy rule programming** on every node as Services and endpoints grow.

**Decision:** keep clusters well inside the envelope (say ≤ 2,000–3,000 nodes) and scale the *fleet*
by adding clusters, grouped into cells by region and blast radius
([multi-region and cells](../patterns/multi-region-cells.md)). That moves the hard problems to fleet
management: placing workloads across clusters, cross-cluster service discovery, and upgrading tens of
control planes safely.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks first |
| --- | --- | --- | --- |
| v1 | 1 cluster, ~50 nodes, a few teams | Managed control plane, default scheduler, HPA, one namespace per team, iptables proxy | Missing requests and limits (noisy neighbors, OOM kills); liveness probes causing restart storms |
| v2 | ~5 clusters, ~500–1,000 nodes each | Quotas and LimitRanges, priority classes, PDBs, node autoscaling, GitOps for cluster config, separate prod and non-prod clusters | Autoscaling chain latency; DNS load; upgrades take weeks of manual drains |
| v3 | Tens of clusters, ~2,000–3,000 nodes each, 3 regions | Cells per region, fleet-level placement and failover, Events in their own etcd, APF tuning, nftables or eBPF proxy, automated node and control-plane upgrades | etcd size and LIST storms from operators; cross-cluster discovery; one bad cluster-wide config push |
| v4 | Hundreds of clusters | Clusters as cattle: created and destroyed by automation, workloads multi-cluster by default, a fleet control plane on top | Organizational: who owns cluster versions, add-ons and policy across hundreds of control planes |

The step from v2 to v3 is usually forced by **blast radius**, not raw limits: a single cluster-wide
misconfiguration, a bad admission webhook or an etcd incident takes down everything in that cluster.
Many medium clusters trade efficiency (more control planes, more fragmentation) for smaller failures.
That is the same lesson as Borg cells.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
| --- | --- | --- | --- |
| Node dies | Its pods are gone; traffic to them fails briefly | Lease stops; node becomes `Unknown` after ~50 s | Pods marked not ready, then evicted after 300 s and replaced (StatefulSet pods wait for fencing); spread replicas across nodes and zones; tune `tolerationSeconds` |
| Zone outage | A third of capacity is gone | All nodes unhealthy in one zone | Topology spread keeps two-thirds of replicas running; overprovision ~50% so the other two zones can carry the load, because draining the dead zone at one node per 10 s takes hours |
| Network partition between nodes and control plane | Control plane thinks nodes are dead; their pods keep running | Many nodes unhealthy at once | Partially unhealthy zones evict slowly or not at all, and nothing is evicted if every zone is affected; a fully cut-off zone is drained at the normal rate, so its pods run twice until it rejoins (StatefulSets excepted) |
| etcd loses a member | None, if quorum remains | Member health | Replace the member; five members tolerate two failures |
| etcd loses quorum | No writes: nothing can be created, scaled, rescheduled or healed; running pods keep serving | API write errors, etcd health | Restore from snapshot, which starts a new logical etcd cluster and loses changes since the snapshot ([etcd recovery](https://etcd.io/docs/v3.7/op-guide/recovery/)); restore with `--bump-revision` and `--mark-compacted` so that every watcher gets `410 Gone` and re-lists instead of keeping a cache that is ahead of the store; controllers then reconcile; take frequent, tested snapshots |
| etcd database full (quota) | Writes rejected cluster-wide | Database size vs quota | Compaction and defragmentation, Events in a separate etcd, object count quotas, alert at 70–80% |
| API server overload (LIST storm, buggy operator) | Control-plane latency spikes; controllers lag | APF rejection metrics, API latency SLO | APF per tenant, paginated lists, informers instead of polling, quotas on custom resource counts |
| Scheduler or controller manager down | No new placement or reconciliation; running workloads unaffected | Leader-election lease not renewed | Multiple replicas with leader election; failover in seconds |
| Bad rollout (crash-looping image) | New pods never ready; rollout stalls | Progress deadline exceeded, readiness failures | `maxUnavailable: 0` keeps old pods serving; automated rollback; progressive delivery |
| Liveness probe too aggressive | Restart storms under load | Restart counts rising with latency | Separate readiness and liveness; generous thresholds; startup probes |
| Bad admission webhook | All pod creates fail, including system pods | API error rate on create | Webhook timeouts and `failurePolicy` chosen per webhook; exclude system namespaces; canary webhooks |
| Image registry outage | New pods cannot start; rollouts and autoscaling stall | Image pull errors | Regional registry mirrors, pre-pulled base images, digests pinned |
| Cluster DNS overloaded | Service-to-service failures that look random | DNS latency and errors | Node-local DNS caches, `ndots` tuning, autoscaled DNS replicas |
| Certificate expiry | Components cannot authenticate; cluster appears dead | Expiry monitoring | Automated rotation, alerts at 30 days, game days |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | When to switch |
| --- | --- | --- | --- |
| Control model | Declarative desired state + level-triggered controllers | Imperative orchestration (a workflow that issues commands) | Rarely; imperative workflows suit one-off procedures *on top of* the orchestrator (see [workflow engine](workflow-engine.md)) |
| Store | One strongly consistent store (etcd) behind an API server | Eventually consistent store | Never for desired state: two controllers acting on divergent views fight each other |
| Scheduler | Centralized, pluggable, optimistic bind | Shared-state optimistic (Omega) or two-level (Mesos) | Very high batch throughput with many specialized schedulers |
| Cluster size | Many medium clusters | One giant cluster per region | When cross-cluster scheduling overhead exceeds the blast-radius benefit (rare above a few thousand nodes) |
| Service proxy | nftables or eBPF | iptables | Small clusters where defaults are fine |
| Tenancy | Soft, namespace-based | Cluster per team | Untrusted workloads, strict compliance, or teams that need cluster-scoped add-ons |
| Build vs buy | Managed Kubernetes control planes | Self-hosted control planes, or a home-grown orchestrator | Self-host for very large fleets or special hardware; build your own almost never (Borg predates Kubernetes) |
| Stateful workloads | Managed databases outside the cluster; StatefulSets for caches and queues | All state in-cluster with operators | When the team has deep operator and storage expertise and wants one platform |

!!! tip "Principal's lens"
    - **The API is the product; the controllers are replaceable.** The lasting value of Kubernetes is
      the uniform resource model with watch, optimistic concurrency and extensibility. Design internal
      platforms the same way: declarative resources with status, reconciled by small controllers, not
      RPC services with bespoke state machines.
    - **Static stability is the most important property.** Workloads must keep running and serving when
      the control plane is down, partitioned or wrong. Review every new add-on (webhooks, operators,
      sidecar injectors) for whether it puts the control plane back on the data path.
    - **Most outages are self-inflicted at the control plane:** a mass eviction, a webhook that rejects
      everything, a config pushed to every cluster at once, an etcd that filled up. Rate-limit
      destructive actions, roll out cluster changes cluster by cluster, and treat cluster upgrades as
      deployments with canaries.
    - **Requests are a contract that drives cost.** Utilization problems are usually request problems:
      inflated requests waste money, missing ones cause noisy neighbors. Own a feedback loop from
      observed usage to requests, and show teams their cost.
    - **Plan for many clusters from the start.** Naming, identity, service discovery, observability and
      policy that assume one cluster become a migration project later. Make the fleet the unit and the
      cluster an implementation detail.

## 11. Interview follow-ups

??? question "Why is reconciliation level-triggered instead of event-driven?"
    Because events get lost, duplicated and reordered across crashes and network blips. A controller
    that compares desired and observed state each time is idempotent: a duplicate trigger finds nothing
    to do, a missed one is corrected at the next event or resync, and a crashed controller simply
    re-lists and recomputes. Events are only hints to reconcile sooner. The cost is eventual
    convergence and some redundant work.

??? question "A node becomes unreachable. Walk me through what happens to its pods."
    The kubelet stops renewing its Lease. After the grace period (50 s by default since v1.32, 40 s
    before) the node lifecycle controller marks the node `Unknown`, taints it `unreachable:NoExecute`, and
    marks its pods not ready, so they leave EndpointSlices and traffic shifts. Pods tolerate that taint
    for 300 s by default; then they are evicted. They stay `Terminating` because no kubelet confirms,
    but ReplicaSets ignore terminating pods and create replacements, which the scheduler places
    elsewhere. A StatefulSet does not: it waits until the old pod object is really gone (kubelet back,
    node deleted, force delete or the out-of-service taint), to keep at most one pod per identity. If
    many nodes in a zone go unhealthy at once, evictions slow or stop.

??? question "What happens if etcd loses quorum?"
    Writes stop, so nothing can be created, scaled, rescheduled or healed, and API calls that need etcd
    fail. Running pods keep running because kubelets and proxies act on their last known state. Recovery
    means restoring a snapshot into a new logical etcd cluster, which loses changes made after the
    snapshot. Restore with a revision bump and mark the old revisions compacted. Otherwise revisions go
    backwards and informers keep caches that are newer than the store; with them, every watch gets
    `410 Gone` and re-lists. Controllers then reconcile the world toward the restored desired state. That is why you snapshot frequently,
    test restores, and run five members across three zones.

??? question "How does the scheduler pick a node quickly in a 5,000-node cluster?"
    It filters for feasibility and scores only a sample of feasible nodes (by default it stops after
    about 10% of nodes at 5,000 nodes, never below 5%), assumes the placement in its own cache, and binds
    asynchronously, so scheduling cycles run back to back while binds are in flight. Plugins precompute
    per-pod data in PreFilter so per-node checks are cheap.

??? question "Why do clusters stop at around 5,000 nodes, and how do you run 50,000 machines?"
    The control plane is one consistent store (one Raft group in etcd) plus watch fan-out to every node.
    etcd scales vertically and has a storage ceiling of a few GB, and every Service or endpoint change
    must reach every node's proxy. Past the tested envelope, API latency and convergence degrade. You run
    50,000 machines as many clusters grouped into cells, with fleet-level placement, discovery and
    upgrades. That is also better for blast radius.

??? question "Your service scales on CPU but users see errors for 4 minutes during spikes. Why?"
    The autoscaling chain: the HPA acts on a 15-second loop with lagging metrics, new pods are Pending
    until the node autoscaler provisions VMs (minutes), then images pull and readiness passes. Fixes:
    more headroom (lower target utilization), low-priority placeholder pods that keep spare nodes warm,
    pre-pulled small images, scaling on a leading signal like request rate or queue depth, and scheduled
    scaling for known peaks.

??? question "How would you stop one team's operator from taking down the API server?"
    API Priority and Fairness gives that operator's service account its own flow within a priority
    level, so fair queuing and concurrency limits contain it. Add quotas on custom resource counts,
    require informers (list once, then watch) and pagination in client libraries, and alert on per-user
    request rates. For untrusted or very heavy tenants, give them their own cluster.

??? question "Readiness vs liveness: what goes wrong if you use the same endpoint for both?"
    If the endpoint checks dependencies, a database blip fails liveness on every pod and the kubelet
    restarts them all, turning a dependency hiccup into a full outage. If it is slow under load, liveness
    kills the busiest pods when capacity is scarcest. Readiness should reflect "can I serve now" and only
    remove traffic; liveness should detect only unrecoverable deadlock, with generous thresholds.

## References

- Kubernetes docs: [Considerations for large clusters](https://kubernetes.io/docs/setup/best-practices/cluster-large/), [Controllers](https://kubernetes.io/docs/concepts/architecture/controller/), [Kubernetes API concepts (resourceVersion, watch)](https://kubernetes.io/docs/reference/using-api/api-concepts/).
- Kubernetes SIG Scalability: [Scalability thresholds](https://github.com/kubernetes/community/blob/main/sig-scalability/configs-and-limits/thresholds.md) and [Scalability SLIs/SLOs](https://github.com/kubernetes/community/blob/main/sig-scalability/slos/slos.md).
- Kubernetes docs: [kube-scheduler](https://kubernetes.io/docs/concepts/scheduling-eviction/kube-scheduler/), [Scheduling framework](https://kubernetes.io/docs/concepts/scheduling-eviction/scheduling-framework/), [Scheduler performance tuning](https://kubernetes.io/docs/concepts/scheduling-eviction/scheduler-perf-tuning/), [Pod priority and preemption](https://kubernetes.io/docs/concepts/scheduling-eviction/pod-priority-preemption/), [Taints and tolerations](https://kubernetes.io/docs/concepts/scheduling-eviction/taint-and-toleration/).
- Kubernetes docs: [Nodes](https://kubernetes.io/docs/concepts/architecture/nodes/), [Node status and heartbeats](https://kubernetes.io/docs/reference/node/node-status/), [kube-controller-manager flags](https://kubernetes.io/docs/reference/command-line-tools-reference/kube-controller-manager/), [Liveness, readiness and startup probes](https://kubernetes.io/docs/concepts/workloads/pods/probes/), [Pod QoS classes](https://kubernetes.io/docs/concepts/workloads/pods/pod-qos/), [Force delete StatefulSet Pods](https://kubernetes.io/docs/tasks/run-application/force-delete-stateful-set-pod/), [Node shutdowns](https://kubernetes.io/docs/concepts/cluster-administration/node-shutdown/).
- Kubernetes docs: [Virtual IPs and service proxies](https://kubernetes.io/docs/reference/networking/virtual-ips/), [DNS for Services and Pods](https://kubernetes.io/docs/concepts/services-networking/dns-pod-service/), [EndpointSlices](https://kubernetes.io/docs/concepts/services-networking/endpoint-slices/); Cilium, [Kubernetes without kube-proxy](https://docs.cilium.io/en/stable/network/kubernetes/kubeproxy-free/).
- Kubernetes docs: [Deployments](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/), [Disruptions and PDBs](https://kubernetes.io/docs/concepts/workloads/pods/disruptions/), [Horizontal Pod Autoscaling](https://kubernetes.io/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/), [Node autoscaling](https://kubernetes.io/docs/concepts/cluster-administration/node-autoscaling/).
- Kubernetes docs: [API Priority and Fairness](https://kubernetes.io/docs/concepts/cluster-administration/flow-control/), [Resource quotas](https://kubernetes.io/docs/concepts/policy/resource-quotas/), [Operating etcd clusters for Kubernetes](https://kubernetes.io/docs/tasks/administer-cluster/configure-upgrade-etcd/).
- etcd docs: [FAQ](https://etcd.io/docs/v3.7/faq/), [System limits](https://etcd.io/docs/v3.7/dev-guide/limit/), [Disaster recovery](https://etcd.io/docs/v3.7/op-guide/recovery/).
- Verma et al., [Large-scale cluster management at Google with Borg](https://research.google/pubs/large-scale-cluster-management-at-google-with-borg/), EuroSys 2015; Burns et al., [Borg, Omega, and Kubernetes](https://queue.acm.org/detail.cfm?id=2898444), ACM Queue 2016; Schwarzkopf et al., [Omega](https://research.google/pubs/omega-flexible-scalable-schedulers-for-large-compute-clusters/), EuroSys 2013.
- Related on this site: [Borg paper](../papers/borg.md), [Chubby and ZooKeeper](../papers/chubby-zookeeper.md), [Consensus](../distributed/consensus.md), [Failure modes](../distributed/failure-modes.md), [Load balancing](../building-blocks/load-balancing.md), [Gateway and service discovery](../building-blocks/gateway-discovery.md), [Multi-tenancy](../patterns/multi-tenancy.md), [Multi-region and cells](../patterns/multi-region-cells.md), [Deployment](../operations/deployment.md), [Capacity and cost](../operations/capacity-cost.md), [Job scheduler](job-scheduler.md), [CI/CD platform](ci-cd-platform.md).
