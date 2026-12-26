# GFS & MapReduce

!!! abstract "Why read this"
    The Google File System (SOSP 2003) and MapReduce (OSDI 2004) are the two papers that made
    "build reliable systems out of unreliable commodity machines" a standard design approach. GFS showed that a
    **single metadata leader** can coordinate thousands of disks if it stays off the data path, and
    that a file system can **relax consistency** when it knows its workload. MapReduce showed that a
    narrow programming model (two pure functions) buys you parallelism, locality and **fault
    tolerance by re-execution** almost for free. Hadoop (HDFS and Hadoop MapReduce) cloned both, and
    nearly every data platform since, including Spark, Flink, Dataflow and the cloud object stores,
    is either a refinement or a reaction. Read them to learn how to design *with* your workload
    rather than for a textbook.

## Context — the problem they faced

By the early 2000s Google was crawling and indexing the web on clusters of cheap x86 machines with
IDE disks. The authors (Sanjay Ghemawat, Howard Gobioff and Shun-Tak Leung for GFS; Jeffrey Dean
and Sanjay Ghemawat for MapReduce) started from a few observations that conventional file systems
and parallel-programming tools ignored:

- **Failure is the normal case.** With thousands of machines, at any moment some disk, machine,
  power supply or network link is broken. Recovery must be automatic and continuous, not an
  operator procedure.
- **Files are huge.** Multi-GB files holding many web documents were common. Optimizing for
  billions of small files was not a goal.
- **Writes are mostly appends.** Crawlers and pipelines produce data sequentially; random
  overwrites are rare. Once written, files are mostly read sequentially.
- **Bandwidth beats latency.** The dominant jobs were batch jobs that wanted high sustained
  throughput. Individual read latency mattered much less.
- **Co-designing applications and the file system is allowed.** Google owned both sides, so it
  could push some complexity (for example, deduplicating records) into client libraries.

MapReduce then answered the next question: given a cluster full of data in GFS, how do hundreds of
engineers write parallel computations (inverted index builds, log analysis, graph computations)
without each one re-solving partitioning, scheduling, failure handling and load balancing?

## Key ideas / architecture

### GFS: one master, many chunkservers

```mermaid
flowchart LR
    C["GFS client library<br/>(in the application)"]
    M["Master<br/>namespace + chunk map<br/>in memory"]
    OL[("Operation log<br/>+ checkpoints<br/>replicated")]
    subgraph CS["Chunkservers (Linux files on local disks)"]
        S1["Chunkserver A<br/>chunk 2ef0 (primary)"]
        S2["Chunkserver B<br/>chunk 2ef0 (replica)"]
        S3["Chunkserver C<br/>chunk 2ef0 (replica)"]
    end
    C -->|"1. file + chunk index"| M
    M -->|"2. chunk handle + locations"| C
    M --- OL
    C -->|"3. data, direct"| S1
    C -->|"3. reads from nearest"| S3
    M -.->|"heartbeats, leases, re-replication"| CS
```

**Files are split into fixed 64 MB chunks**, each identified by a globally unique 64-bit chunk
handle and stored as an ordinary Linux file on a chunkserver. Each chunk is replicated (three
replicas by default, configurable per namespace region) across machines and racks.

**A single master holds all metadata in memory**: the file and directory namespace, the mapping
from files to chunks, and the current location of each replica. Keeping it in RAM makes metadata
operations fast and lets the master do global scans for re-replication, rebalancing and garbage
collection. The large chunk size is what makes this feasible: the paper reports under 64 bytes of
metadata per 64 MB chunk, so even petabytes of data fit in one machine's memory.

**Clients never move file data through the master.** A client asks the master which chunkservers
hold chunk *i* of a file, caches the answer, and then talks to chunkservers directly. The master
handles a small number of small requests; the chunkservers carry all the bytes. This is the single
most reusable idea in the paper: **separate the control plane from the data plane**, and a
centralized control plane stops being a bottleneck.

**Chunk locations are not persisted.** The master asks chunkservers what they hold at startup and
keeps current through heartbeats. The paper's reasoning is sharp: the chunkserver has the final word
on what is on its disks (disks die, operators rename machines), so trying to keep a second
authoritative copy on the master would only create inconsistencies.

**The operation log is the source of truth for metadata.** Namespace and file-to-chunk mutations
are written to a log that is replicated on remote machines before the master responds to the
client. To keep restart fast, the master periodically writes a **checkpoint** (a compact,
B-tree-like form that can be memory-mapped) and only replays the log suffix after the last
checkpoint. Checkpoints are built in a separate thread so mutations keep flowing. "Shadow" masters
replay the log to serve read-only metadata if the primary is down, possibly slightly stale.

### Leases and the primary replica

Mutations must be applied in the same order at every replica. GFS does not run a consensus protocol
per write. Instead, the master grants a **lease** (initial timeout 60 seconds, extended through
heartbeats) on a chunk to one replica, the **primary**. The primary picks a serial order for all
mutations to that chunk; secondaries apply them in that order.

```mermaid
sequenceDiagram
    participant C as Client
    participant M as Master
    participant P as Primary
    participant S1 as Secondary 1
    participant S2 as Secondary 2
    C->>M: who holds the lease for chunk h
    M-->>C: primary P, secondaries S1 S2
    Note over C,S2: Data flow is pipelined along a chain of chunkservers
    C->>S1: push data
    S1->>P: forward data
    P->>S2: forward data
    C->>P: write request (data now buffered everywhere)
    P->>P: assign serial number, apply locally
    P->>S1: apply in serial order
    P->>S2: apply in serial order
    S1-->>P: done
    S2-->>P: done
    P-->>C: success, or error if any replica failed
```

Two details matter. First, **data flow is decoupled from control flow**: the bytes are pushed along
a chain of chunkservers chosen by network topology (each forwards to the "closest" machine that has
not received it), so each machine's full outbound bandwidth is used, while the small control
message goes to the primary. Second, if a secondary fails to apply the write, the client sees an
error and retries; the replicas may now differ in that region. GFS accepts that and tells
applications how to cope.

**Chunk version numbers** detect stale replicas: the master bumps the version whenever it grants a
new lease, and a chunkserver that was down during a mutation reports an old version and is treated
as garbage. Deleted files are renamed to a hidden name and reclaimed lazily by a background scan,
which makes deletion cheap, uniform and recoverable for a few days.

### Record append and relaxed consistency

GFS's signature operation is **record append**: the client supplies only the data, and GFS picks
the offset and appends it **atomically at least once**. Many producers can append to one file
concurrently without a distributed lock, which made files usable as multi-producer queues and
merge outputs.

The consistency model is defined per file region after a mutation:

| Outcome | Serial success | Concurrent success | Failure |
|---|---|---|---|
| Write (offset chosen by client) | defined | consistent but undefined | inconsistent |
| Record append | defined, interspersed with inconsistent | defined, interspersed with inconsistent | inconsistent |

"Consistent" means every client sees the same bytes from every replica; "defined" means it is
consistent *and* reflects one mutation in its entirety. If a record append fails at one replica,
the client retries, so some replicas contain the record twice and some contain padding or partial
fragments. GFS guarantees only that the successful record lands at the **same offset on all
replicas** at least once.

Applications compensate with simple, local techniques: write self-validating records with
checksums, include unique IDs so readers can drop duplicates, write to a temporary file and
atomically rename, and checkpoint how far a file has been validly written. Each chunkserver also
checksums its data in 64 KB blocks to detect disk corruption independently of other replicas.

### MapReduce: the programming model

A user writes two functions:

```text
map(k1, v1)            -> list(k2, v2)      # e.g. (url, page)  -> [(word, 1), ...]
reduce(k2, list(v2))   -> list(v2)          # e.g. (word, [1,1,1]) -> [3]
```

The library handles everything else. The power is in what the model *forbids*: map and reduce
are expected to be deterministic functions of their input with no shared state. That restriction is
exactly what makes re-running any piece of the computation safe.

### Execution flow

```mermaid
flowchart LR
    IN[("Input in GFS<br/>M splits, 16-64 MB")]
    MS["Master<br/>task state + locations"]
    subgraph MAP["Map phase"]
        W1["Map worker 1"]
        W2["Map worker 2"]
    end
    LD[("Local disks<br/>R partitions per map task")]
    subgraph RED["Reduce phase"]
        R1["Reduce worker 1"]
        R2["Reduce worker 2"]
    end
    OUT[("Output in GFS<br/>R files")]
    IN --> W1
    IN --> W2
    MS -.->|"assign tasks"| MAP
    MS -.->|"assign tasks"| RED
    W1 -->|"partition by hash(key) mod R"| LD
    W2 --> LD
    LD -->|"shuffle: remote reads"| R1
    LD --> R2
    R1 -->|"sort, group, reduce"| OUT
    R2 --> OUT
```

1. The input is divided into *M* splits (typically 16–64 MB, matching GFS chunks). The user picks
   *R*, the number of reduce partitions.
2. A master assigns map tasks to idle workers, **preferring a machine that holds a replica of the
   split**, or failing that one on the same rack. Locality keeps the scarce network bandwidth for
   the shuffle.
3. Each map worker parses records, calls `map`, and buffers output in memory, periodically
   spilling to **local disk** partitioned into *R* regions by a partitioning function (default
   `hash(key) mod R`). An optional **combiner** pre-aggregates on the map side (for word count,
   it turns a million `(the, 1)` pairs into one `(the, 1000000)`).
4. Reduce workers fetch their partition from every map worker's disk via RPC (the **shuffle**),
   sort by key (externally if needed), and call `reduce` once per key with an iterator over values.
5. Each reduce task writes to a temporary file and **atomically renames** it into the final GFS
   output when done, so a duplicate reduce execution cannot produce duplicate output.

### Fault tolerance by re-execution

The master pings workers. If a worker dies:

- Its **in-progress** map or reduce tasks are reset to idle and rescheduled.
- Its **completed map tasks are also re-run**, because their output lived on the dead machine's
  local disk. Reducers that had not yet fetched from it are told to read from the new location.
- Its **completed reduce tasks are not re-run**, because their output is already in GFS.

Master failure was handled by simply failing the job (the paper notes it could checkpoint, but a
single master failure was rare enough not to bother). Determinism gives the semantics: when map and
reduce are deterministic, the distributed result equals some sequential execution. With
non-deterministic functions, each reduce output still corresponds to some sequential run, but
different reduce outputs may correspond to *different* runs.

### Stragglers and backup tasks

A job finishes only when its slowest task finishes. A machine with a bad disk doing corrected reads,
a misconfiguration that disables caches, or contention from other jobs can make one task many times
slower than its peers. Near the end of a job, MapReduce launches **backup (speculative) copies** of
the remaining in-progress tasks and takes whichever finishes first. The cost is a few percent of
extra compute; the paper reports that its sort benchmark took 44% longer with backup tasks
disabled. This is the same idea later generalized as **hedged requests** in "The Tail at Scale".

## What was clever

- **Choosing the workload over generality.** GFS gives up POSIX semantics, small-file efficiency and
  strong consistency for concurrent writers, and gets in exchange a simple design that scaled to
  hundreds of terabytes per cluster at the time. You cannot make that trade without first measuring
  your workload.
- **A single leader that is not on the data path.** Most engineers assume "single master" means
  "bottleneck and SPOF". GFS made it neither by shrinking what the master does per byte (one lookup
  per 64 MB, cached by clients) and by making its state recoverable from a replicated log plus
  chunkserver reports.
- **Leases instead of consensus for ordering.** A time-bounded delegation to one replica gives a
  total order per chunk with one round trip, and the master can always wait out a lease to safely
  reassign it.
- **Idempotence and determinism as the fault-tolerance mechanism.** MapReduce needs no distributed
  transactions: tasks are pure, outputs are committed by atomic rename, and any task can run twice.
- **Moving computation to the data.** Scheduling map tasks on machines that already hold the input
  turns a network-bound job into a disk-bound one.
- **Treating tail latency as a first-class problem** years before it became fashionable.

## What they got wrong or what changed later

**The single master hit its limits.** In a 2009 ACM Queue interview ("GFS: Evolution on
Fast-forward"), Sean Quinlan described how the number of files, not bytes, became the problem: the
master's memory and the time to scan metadata grew with file count, and applications such as
Gmail and BigTable wanted many smaller files and **lower latency**, which a design tuned for batch
throughput served poorly. Failover of the master also took longer than interactive services could
tolerate. Google worked around it with multiple cells and multiple masters per cell, then replaced
GFS with **Colossus**, which shards metadata across a scalable store (Google has said publicly that
Colossus keeps its metadata in Bigtable) and leans on erasure coding such as Reed-Solomon instead of
relying only on plain 3× replication.

**Relaxed consistency leaked into every application.** Duplicates and padding in record-append
files forced every reader to deduplicate and validate. That was acceptable when a few teams wrote
both sides; it is a tax at organizational scale. Later systems (Colossus clients, HDFS, cloud object
stores) moved toward simpler, stronger guarantees. Amazon S3, for example, has offered strong
read-after-write consistency since December 2020.

**MapReduce was the wrong abstraction for multi-stage and iterative work.** Every MapReduce job
materializes its output to the distributed file system, so a pipeline of ten jobs pays ten rounds of
replicated writes and a machine-learning loop re-reads its input every iteration. The successors:

- **FlumeJava** (PLDI 2010) inside Google let engineers write pipelines of parallel collections and
  compiled them into an optimized sequence of MapReduces.
- **Apache Spark** (RDDs, NSDI 2012) keeps intermediate data in memory and recovers lost partitions
  through **lineage** (recompute from parents), which is MapReduce's re-execution idea applied at
  finer grain.
- **Dataflow / Apache Beam** (the Dataflow Model, VLDB 2015) unified batch and streaming with
  windows, triggers and watermarks, which MapReduce never addressed.

**The shuffle was the real bottleneck.** Materializing *M × R* small files and pulling them across
the network made the shuffle the slowest and most failure-prone phase. Modern systems use dedicated
shuffle services, push-based shuffle and disaggregated storage for it.

## Lessons you can reuse

1. **Write down the workload before the design.** File size distribution, read/write ratio,
   append versus overwrite, latency versus throughput. GFS's design is only "obviously right" given
   those numbers.
2. **Keep a centralized coordinator off the data path.** If you need a single scheduler, metadata
   service or control plane, make clients cache its answers and move bulk bytes directly between
   workers. This is how you get the simplicity of one leader without its throughput ceiling.
3. **Make the large unit of allocation large.** Bigger chunks, partitions or segments mean less
   metadata and fewer lookups; the cost is hot spots and internal fragmentation for small objects.
   Size it deliberately and revisit when the workload shifts.
4. **Use leases to delegate ordering.** A time-bounded grant lets one node order writes without
   consensus on every operation; safety comes from waiting out the lease before reassigning.
5. **Be explicit about your consistency contract and give clients the tools to cope.** If you
   relax guarantees, ship the checksum, record-ID and atomic-rename patterns in the client library
   so every team does not rediscover them.
6. **Design tasks to be deterministic and idempotent.** Then retries, speculative execution and
   recovery all become "run it again" and you never need distributed transactions for batch work.
7. **Plan for stragglers, not just failures.** Backup tasks and hedged requests cost a few percent
   of capacity and remove the long tail that dominates job and request latency.
8. **Expect the successful system to outgrow its assumptions.** GFS's batch assumptions broke when
   interactive services adopted it. Leave room (sharded metadata, pluggable placement) to evolve.

## Where it shows up in interviews

- **"Design a distributed file system / object store / Dropbox backend."** Interviewers expect the
  GFS split: a metadata service (namespace, chunk map) plus storage nodes, clients reading data
  directly, replication or erasure coding, re-replication on node loss, and garbage collection.
  Strong answers then say how to avoid GFS's single-master limit: shard metadata by namespace or
  key range and store it in a replicated database. See [Object Store](../case-studies/object-store.md),
  [File Sync & Storage](../case-studies/file-sync.md) and
  [Object & Blob Storage](../building-blocks/object-storage.md).
- **"Design a web crawler / search index / ad click aggregation."** Batch stages of these designs
  are MapReduce-shaped: map to extract keys, shuffle by key, reduce to aggregate. Know when you
  need streaming instead. See [Web Crawler](../case-studies/web-crawler.md),
  [Web Search Engine](../case-studies/search-engine.md) and
  [Data Pipelines](../patterns/data-pipelines.md).
- **"Your batch job is slow at the end"** is a straggler question: speculative execution, better
  partitioning to fix skew, combiners to cut shuffle volume.
- **Follow-ups on leases and leader failure** connect to [Chubby & ZooKeeper](chubby-zookeeper.md)
  and [Consensus](../distributed/consensus.md).

## Check yourself

??? question "Why does GFS use 64 MB chunks, and what goes wrong with them?"
    Large chunks shrink master metadata (under 64 bytes per chunk), reduce client-master
    interactions (one lookup covers many MB of sequential I/O), and let clients keep a persistent
    TCP connection to a chunkserver for a long time. The cost is that a small file is a single
    chunk, so a popular small file concentrates load on its few replicas. The paper describes a
    batch executable read by hundreds of machines at once overloading its chunkservers; the fix was
    a higher replication factor for such files and staggered start times.

??? question "The GFS master is a single machine. Why was it not the bottleneck, and what eventually made it one?"
    Clients only ask the master for chunk locations, cache them, and move data directly to and
    from chunkservers, so per-byte master work is tiny. Its state is in memory, recovered from a
    replicated operation log plus checkpoints, and chunk locations are rebuilt from chunkserver
    reports. It became a bottleneck when file *counts* grew (memory and scan time scale with
    metadata, not bytes) and when latency-sensitive services needed fast master failover.

??? question "A record append fails at one replica and the client retries. What does a reader see?"
    The record may appear twice on some replicas, and the failed region may contain padding or a
    partial fragment that differs between replicas. GFS guarantees only that the successful attempt
    is written at the same offset on all replicas at least once. Readers use checksums to skip
    invalid regions and unique record IDs to drop duplicates.

??? question "Why does MapReduce re-execute completed map tasks when a worker dies, but not completed reduce tasks?"
    Map output lives on the worker's local disk, so it disappears with the machine and reducers can
    no longer fetch it. Reduce output has been committed to GFS, which is replicated, so it survives
    the worker's failure.

??? question "How do backup tasks relate to hedged requests in an online service?"
    Both attack tail latency by issuing a redundant copy of slow work and taking whichever finishes
    first. MapReduce does it near the end of a job for in-progress tasks; a hedged request sends a
    second RPC to another replica after waiting roughly the p95 latency. Both require the work to be
    idempotent and both spend a small amount of extra capacity to remove a large amount of tail.

??? question "Why did Spark replace MapReduce for iterative workloads?"
    MapReduce writes every job's output to the replicated file system and reads it back, so an
    iterative algorithm pays full disk and replication cost per iteration. Spark keeps intermediate
    datasets in memory and recovers lost partitions by recomputing them from lineage, which keeps
    MapReduce's re-execution-based fault tolerance without materializing every step.

## Sources

- Ghemawat, Gobioff, Leung. "The Google File System." SOSP 2003.
  [research.google](https://research.google/pubs/the-google-file-system/) ·
  [PDF](https://static.googleusercontent.com/media/research.google.com/en//archive/gfs-sosp2003.pdf)
- Dean, Ghemawat. "MapReduce: Simplified Data Processing on Large Clusters." OSDI 2004.
  [USENIX](https://www.usenix.org/conference/osdi-04/mapreduce-simplified-data-processing-large-clusters) ·
  [research.google](https://research.google/pubs/mapreduce-simplified-data-processing-on-large-clusters/)
- McKusick, Quinlan. "GFS: Evolution on Fast-forward." ACM Queue, 2009.
  [queue.acm.org](https://queue.acm.org/detail.cfm?id=1594206)
- Google Cloud blog. "A peek behind Colossus, Google's file system." 2021.
  [cloud.google.com](https://cloud.google.com/blog/products/storage-data-transfer/a-peek-behind-colossus-googles-file-system)
- Zaharia et al. "Resilient Distributed Datasets." NSDI 2012.
  [USENIX](https://www.usenix.org/conference/nsdi12/technical-sessions/presentation/zaharia)
- Akidau et al. "The Dataflow Model." VLDB 2015.
  [PDF](https://www.vldb.org/pvldb/vol8/p1792-Akidau.pdf)
- Dean, Barroso. "The Tail at Scale." CACM 2013.
  [research.google](https://research.google/pubs/the-tail-at-scale/)
