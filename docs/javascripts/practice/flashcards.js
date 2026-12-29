/* Practice: spaced-repetition flashcards (Leitner boxes 1–5), progress stored in localStorage. */
(function () {
  "use strict";

  /* CORE-BEGIN */
  // [category, question, answer]
  var CARDS = [
    // ---------------- Foundations ----------------
    ["Foundations", "What does Little's Law state, and how do you use it?", "L = λW: the average number of items in a system equals the arrival rate times the average time each spends there. It sizes concurrency: 1,000 RPS at 200 ms latency means about 200 requests in flight, so you need at least that many worker slots or connections."],
    ["Foundations", "For estimation, how many seconds are in a day, and what average RPS is 1 million requests per day?", "About 10^5 seconds (86,400). One million requests per day is roughly 12 RPS on average; plan for a peak of 2–3× that."],
    ["Foundations", "Why does latency explode as a server approaches 100% utilization?", "Queueing delay grows roughly like ρ/(1−ρ) in simple models (M/M/1). Going from 80% to 90% utilization doubles the wait, and 95% doubles it again, so latency-sensitive services need headroom."],
    ["Foundations", "What is the difference between latency and throughput?", "Latency is how long one operation takes; throughput is how many operations complete per unit time. Parallelism and batching raise throughput without improving latency, and batching often makes latency worse."],
    ["Foundations", "Why look at p99 latency instead of the average?", "Averages hide the slow tail that real users hit. With fan-out the tail dominates: a request touching 100 backends sees at least one backend's p99 about 63% of the time (1 − 0.99^100)."],
    ["Foundations", "Define SLI, SLO and SLA.", "An SLI is a measured indicator, such as the fraction of requests served under 300 ms. An SLO is the internal target for it, such as 99.9% over 28 days. An SLA is an external contract with penalties, deliberately looser than the SLO."],
    ["Foundations", "How much downtime does 99.9% availability allow?", "About 43 minutes per 30-day month, or about 8.8 hours per year. 99.99% allows about 4.3 minutes per month."],
    ["Foundations", "What is an error budget, and what is it for?", "It is 1 − SLO: the failure you are allowed over the window (0.1% for a 99.9% SLO). Teams spend it on releases and experiments; when it runs out, risky changes slow down until reliability recovers."],
    ["Foundations", "How do availabilities combine in series and in parallel?", "In series they multiply: two 99.9% dependencies give about 99.8%. Independent redundant copies give 1 − Π(1 − Aᵢ): two 99% replicas give about 99.99%, but only if failures are truly independent."],
    ["Foundations", "What does opening a new HTTPS connection cost in round trips, and how do you avoid paying it per request?", "One round trip for the TCP handshake plus one for TLS 1.3 (two for TLS 1.2) before the request is even sent. Connection pooling, keep-alive, HTTP/2 multiplexing and TLS session resumption amortize it."],
    ["Foundations", "What does HTTP/2 fix, and what does HTTP/3 fix on top of it?", "HTTP/2 multiplexes many streams over one TCP connection, removing HTTP-level head-of-line blocking. HTTP/3 runs over QUIC (UDP), so a lost packet stalls only its own stream, and it supports faster handshakes and connection migration."],
    ["Foundations", "When would you choose gRPC over REST with JSON?", "For internal service-to-service calls that benefit from a typed contract (protobuf), compact binary encoding, streaming and generated clients. REST with JSON is friendlier for public APIs, browsers and debugging by humans."],
    ["Foundations", "What makes an operation idempotent, and why do distributed systems need it?", "Performing it twice has the same effect as performing it once. Timeouts force retries, so non-idempotent operations such as payments need client-supplied idempotency keys that the server deduplicates."],
    ["Foundations", "Cursor (keyset) pagination vs offset pagination: which scales and why?", "Cursor pagination (WHERE id > last_id ORDER BY id LIMIT n) uses an index, stays fast at any depth and is stable under inserts. Offset pagination scans and discards rows, slows down with depth and can skip or repeat items when data changes."],
    ["Foundations", "What is head-of-line blocking? Give two places it appears.", "A slow item at the front of a queue delays everything behind it. It appears in TCP (one lost packet stalls the stream), HTTP/1.1 pipelining, single-partition consumers and shared thread pools."],
    ["Foundations", "Vertical vs horizontal scaling: what are the trade-offs?", "Vertical scaling (a bigger machine) is simple but capped and remains a single failure domain. Horizontal scaling (more machines) is nearly unbounded but needs stateless services or partitioned state, with all the distributed-systems problems that brings."],
    ["Foundations", "Why is a stateless service tier so commonly recommended?", "Any instance can serve any request, so you can autoscale, load balance freely and replace failed instances without losing data. State moves into purpose-built stores that handle replication and durability."],
    ["Foundations", "What is backpressure?", "A way for a slow consumer to make producers slow down, such as bounded queues, flow control or 429 responses, instead of letting queues grow until latency and memory blow up."],
    ["Foundations", "What does the Universal Scalability Law add to Amdahl's Law?", "Amdahl's Law caps speedup by the serial fraction of work. USL adds a coherency (crosstalk) cost, so beyond some point adding nodes actually reduces throughput."],
    ["Foundations", "How do you estimate yearly storage for a service?", "Items per day × bytes per item × 365 × replication factor, plus index and metadata overhead. Example: 10 million 1 KB records per day × 365 × 3 replicas ≈ 11 TB per year."],
    ["Foundations", "How do you estimate bandwidth, and when does it force a CDN?", "Requests per second × average response size. 10K RPS × 100 KB is 1 GB/s, about 8 Gbps, which already exceeds a typical server NIC and suggests serving the bytes from a CDN."],
    ["Foundations", "Resource-oriented (REST) vs RPC-style API design: when does each fit?", "REST models resources manipulated with uniform verbs and status codes, which enables HTTP caching and standard tooling; it fits CRUD-like public APIs. RPC models actions directly and fits internal calls, complex operations and streaming."],

    // ---------------- Building Blocks ----------------
    ["Building Blocks", "L4 vs L7 load balancing: what is the difference?", "An L4 balancer routes connections by IP and port: fast and protocol-agnostic. An L7 balancer parses HTTP or gRPC and routes each request by path, header or cookie; it can terminate TLS, retry and balance multiplexed connections, at higher CPU cost."],
    ["Building Blocks", "Why is 'power of two random choices' better than round robin?", "Round robin ignores load, so slow or busy backends get the same share. Picking the less loaded of two random backends captures most of the benefit of global least-loaded without coordination and avoids herding onto one 'best' server."],
    ["Building Blocks", "What problem does consistent hashing solve?", "With hash mod N, changing N remaps almost every key. Consistent hashing remaps only about 1/N of keys when a node joins or leaves; virtual nodes even out the load across nodes."],
    ["Building Blocks", "Describe the cache-aside pattern and its main risks.", "Reads check the cache, and on a miss load from the database and populate the cache; writes update the database and delete the cache entry. Risks are stale data from races and stampedes when a hot key expires."],
    ["Building Blocks", "Write-through vs write-back caching?", "Write-through writes the cache and the backing store synchronously: consistent but slower writes. Write-back acknowledges after the cache write and flushes later: fast, but data is lost if the cache fails before flushing."],
    ["Building Blocks", "What is a cache stampede, and how do you prevent it?", "Many requests miss the same hot key at once and all hit the database. Prevent it with request coalescing (single flight), leases or locks on recomputation, probabilistic early refresh and jittered TTLs."],
    ["Building Blocks", "Why delete the cache entry on writes instead of updating it?", "Two concurrent writers can update the database and the cache in different orders, leaving the cache permanently wrong. Deleting forces the next read to reload from the source of truth; leases close most of the remaining race."],
    ["Building Blocks", "What does a CDN do besides caching static files?", "It terminates TLS near users, absorbs DDoS traffic, routes over optimized backbone paths, caches API responses with short TTLs, runs edge compute and shields the origin with tiered caching."],
    ["Building Blocks", "Pull CDN vs push CDN?", "A pull CDN fetches from the origin on the first miss: simple and good for large catalogs. A push CDN is loaded ahead of time: good for large, predictable releases where a cold miss would be expensive."],
    ["Building Blocks", "How does a log (Kafka) differ from a traditional message queue?", "A queue deletes messages once acknowledged and spreads them across competing consumers. A log retains messages for a period; each consumer group tracks its own offset, can replay, and many groups can read the same data independently."],
    ["Building Blocks", "What ordering does Kafka guarantee?", "Order within a partition only. Messages with the same key go to the same partition, so per-key order holds, but there is no global order across partitions."],
    ["Building Blocks", "At-least-once vs 'exactly-once' delivery in practice?", "At-least-once may redeliver after failures, so consumers must be idempotent. Exactly-once in practice means effectively-once processing: idempotent writes, or transactions that commit outputs and consumer offsets atomically."],
    ["Building Blocks", "What is a dead-letter queue for?", "Messages that keep failing are moved aside after a retry limit so a single poison message does not block the queue; operators inspect, fix and replay them."],
    ["Building Blocks", "What is an inverted index?", "A map from each term to the list of documents (and positions) containing it. Queries intersect or union these posting lists, and a ranking function such as BM25 scores the matches."],
    ["Building Blocks", "Why is object storage cheaper and more durable than block storage?", "It stores immutable whole objects in a flat namespace, which allows erasure coding across many disks and zones and simple horizontal scaling. You give up in-place updates and low-latency random writes."],
    ["Building Blocks", "Erasure coding vs 3× replication?", "Erasure coding splits data into k data and m parity fragments; any k rebuild it. A 10+4 scheme survives 4 lost fragments at 1.4× storage versus 3× for triple replication, but reads and repairs cost more I/O, network and CPU."],
    ["Building Blocks", "What do a token bucket's two parameters control?", "Capacity is the largest burst admitted at once; refill rate is the sustained rate. Over any interval Δ, at most capacity + rate × Δ requests pass."],
    ["Building Blocks", "Why is a fixed-window rate limiter imprecise?", "A client can use the full limit at the end of one window and again at the start of the next, getting about twice the limit within a short span around the boundary."],
    ["Building Blocks", "What is the layout of a Snowflake-style 64-bit ID?", "A sign bit, a 41-bit millisecond timestamp, a 10-bit machine ID and a 12-bit per-millisecond sequence. IDs are roughly time-ordered and generated without coordination; each machine can mint 4,096 per millisecond."],
    ["Building Blocks", "Why are random UUIDv4 primary keys bad for B-tree indexes?", "Random keys scatter inserts across the whole index, causing page splits, poor cache locality and write amplification. Time-ordered IDs (UUIDv7, Snowflake) append near the right edge of the index."],
    ["Building Blocks", "What does a Bloom filter guarantee, and what does it cost?", "No false negatives and a tunable false-positive rate. About 9.6 bits per key gives a 1% false-positive rate, independent of key size."],
    ["Building Blocks", "What is HyperLogLog used for?", "Estimating the number of distinct elements with small, fixed memory: Redis uses 12 KB per HyperLogLog for about 0.81% standard error. Sketches can be merged across shards."],
    ["Building Blocks", "What does an API gateway typically do?", "It is the single entry point that handles authentication, rate limiting, routing, request and response transformation, TLS termination and observability for backend services."],
    ["Building Blocks", "What does a service mesh provide, and what does it cost?", "Proxies next to each service add mTLS, retries, timeouts, traffic shifting and telemetry without application changes. The costs are an extra hop of latency, CPU and memory per pod and significant operational complexity."],
    ["Building Blocks", "How does service discovery work?", "Instances register in a registry (Consul, etcd, Kubernetes endpoints) kept current by health checks; clients find healthy instances through DNS, a client-side library or a proxy."],
    ["Building Blocks", "Geohash: how does it encode a location, and what is its main pitfall?", "It interleaves longitude and latitude bits, halving each range at every step, and base32-encodes the result, so a shared prefix usually means nearby cells. The pitfall is boundaries: two points a few meters apart across a cell edge can share no prefix, so a proximity query must also search the 8 neighboring cells."],
    ["Building Blocks", "What is S2, and why does it handle region queries better than a latitude/longitude grid?", "S2 projects the sphere onto the six faces of a cube and orders cells along a Hilbert curve, giving 64-bit cell IDs across 31 levels with far less area distortion than lat/long grids. A region coverer approximates any shape with a few cells of mixed levels, and each cell is a contiguous ID range you can scan in a sorted index."],
    ["Building Blocks", "What is H3, and what do hexagons buy you?", "H3 is a hierarchical hexagonal grid with 16 resolutions. A hexagon's six neighbors are all the same distance from its center, so k-ring neighborhoods, smoothing and per-zone aggregates (such as surge-pricing areas) behave uniformly. The cost: children do not exactly tile their parent, so the hierarchy is approximate."],
    ["Building Blocks", "Quadtree vs fixed grid (or geohash) for indexing places?", "A quadtree splits a cell into four only when it holds more than a threshold of points, so dense cities get small cells and empty areas stay coarse. A fixed grid or geohash is simpler and easy to shard by key, but cell populations are very uneven. Quadtrees suit in-memory indexes over mostly static data."],
    ["Building Blocks", "Why are moving objects such as drivers indexed differently from static places?", "Positions change every few seconds, so rebuilding a tree is too costly. Keep an in-memory map from cell ID to the objects in it, move an object between cells on each update, and expire stale entries with a TTL. Static places can use precomputed, read-optimized indexes replicated widely."],
    ["Building Blocks", "Where must a fencing token be checked, and why is checking it in the client not enough?", "At the protected resource, such as the storage service, which rejects any token lower than the highest it has seen. A client can check its token, then pause for a GC or network delay past lease expiry and write anyway; only the resource sees writes in their real order."],
    ["Building Blocks", "What is Redlock, and what is the main criticism of it?", "Redlock acquires a lock on a majority of N independent Redis nodes within a time bound. Martin Kleppmann argued it relies on timing assumptions (bounded pauses, clock drift and network delay) and issues no fencing token, so it is unsafe when correctness depends on the lock; Redis's author disputed this. Use it, if at all, for efficiency locks only."],
    ["Building Blocks", "Efficiency lock vs correctness lock: why does the distinction matter?", "An efficiency lock only prevents duplicate work; if it occasionally fails you waste some compute, so a single Redis lock with a TTL is fine. A correctness lock protects data from corruption, so it needs a consensus-backed store (ZooKeeper, etcd) plus fencing tokens checked at the resource."],
    ["Building Blocks", "How do ZooKeeper and etcd implement distributed locks?", "ZooKeeper: each client creates an ephemeral sequential znode; the lowest sequence number holds the lock, each waiter watches only its predecessor (no herd), and the node vanishes when the session expires. etcd: a key bound to a lease, whose revision number can serve as a fencing token."],
    ["Building Blocks", "What is the minimal correct way to take and release a single-node Redis lock?", "Acquire with SET key <random-token> NX PX <ttl>, which is atomic and bounded by an expiry. Release with a Lua script that deletes the key only if it still holds your token; a blind DEL can delete a lock that expired and was granted to someone else."],

    // ---------------- Databases ----------------
    ["Databases", "B-tree vs LSM-tree storage engines?", "B-trees update pages in place: fast, predictable reads but random writes. LSM-trees buffer writes in memory and flush sorted immutable files that compaction merges: high write throughput, but reads may consult several files and compaction consumes I/O."],
    ["Databases", "What is write amplification?", "The ratio of bytes written to storage per byte of user data, caused by the WAL plus page writes in B-trees or by repeated compaction in LSM-trees. It limits throughput and wears out SSDs."],
    ["Databases", "What is a write-ahead log for?", "Changes are appended durably to a log before data pages are modified, so after a crash the database replays the log to restore committed transactions and undo incomplete ones."],
    ["Databases", "What do the letters in ACID mean?", "Atomicity: all or nothing. Consistency: constraints and invariants hold. Isolation: concurrent transactions behave as the isolation level promises. Durability: committed data survives crashes."],
    ["Databases", "What anomaly does snapshot isolation allow that serializable isolation prevents?", "Write skew: two transactions read overlapping data, write disjoint rows based on what they read, and together break an invariant, such as two doctors both going off call."],
    ["Databases", "What does read committed isolation prevent and allow?", "It prevents dirty reads and dirty writes, but allows non-repeatable reads, phantoms and lost updates. It is PostgreSQL's default."],
    ["Databases", "Optimistic vs pessimistic concurrency control?", "Pessimistic control locks before touching data and suits high contention. Optimistic control proceeds without locks and validates at commit (version column, compare-and-set), which is cheaper when conflicts are rare."],
    ["Databases", "What is a covering index?", "An index containing every column a query needs, so the query is answered from the index alone without reading table rows."],
    ["Databases", "Why can adding indexes hurt?", "Every write must update every index, raising write latency, write amplification and storage. Indexes also compete for memory in the buffer cache."],
    ["Databases", "When should you pick a relational database over NoSQL?", "When you need multi-row transactions, joins, ad hoc queries and integrity constraints, and the workload fits one primary or a sharded SQL system. It is the right default for most new systems."],
    ["Databases", "When does a wide-column store such as Cassandra or Bigtable fit?", "Very high write throughput, query patterns known in advance and keyed by partition key, large scale and multi-region availability, where you can denormalize per query and do without joins."],
    ["Databases", "What is a hot partition, and how do you fix it?", "One shard receives a disproportionate share of traffic, such as a celebrity's key or a time-based key. Fix it with key salting or splitting, caching, write sharding with merge on read, or a better partition key."],
    ["Databases", "Range partitioning vs hash partitioning?", "Range partitioning keeps keys ordered, making range scans efficient, but sequential keys create hotspots. Hash partitioning spreads load evenly but loses range locality."],
    ["Databases", "Synchronous vs asynchronous replication?", "Synchronous replication acknowledges after replicas confirm: no data loss on failover, but higher latency and availability tied to replicas. Asynchronous acknowledges immediately: fast, but recent writes can be lost on failover."],
    ["Databases", "How do users notice replication lag, and what is the standard fix?", "They don't see their own write when reading from a lagging replica. Provide read-your-writes: read from the primary for a short time after a write, or wait until the replica has applied the write's log position."],
    ["Databases", "What is a materialized view?", "A stored, precomputed query result kept up to date eagerly or periodically, trading storage and write cost for fast reads."],
    ["Databases", "What is denormalization, and what does it cost?", "Duplicating data so reads avoid joins. The costs are extra writes, more storage and the risk that copies drift out of sync."],
    ["Databases", "Why are joins across shards expensive?", "Matching rows live on different nodes, so the system must shuffle data over the network or broadcast one side; cost grows with data size and tail latency grows with the number of shards touched."],
    ["Databases", "What is MVCC?", "Multi-version concurrency control: writers create new row versions while readers see a consistent snapshot, so reads don't block writes. Old versions need garbage collection, such as VACUUM in PostgreSQL."],
    ["Databases", "Why does PostgreSQL usually need a connection pooler?", "PostgreSQL runs one process per connection, so thousands of connections waste memory and CPU. A pooler such as PgBouncer multiplexes many client connections onto a few server connections."],
    ["Databases", "What is a NewSQL database?", "A horizontally scalable SQL database with strongly consistent transactions, built from per-shard consensus groups plus a distributed commit protocol. Spanner and CockroachDB are examples."],
    ["Databases", "What is change data capture (CDC)?", "Streaming a database's committed changes from its log (MySQL binlog, PostgreSQL WAL) to other systems such as caches, search indexes and warehouses, instead of having the application write to each."],
    ["Databases", "Why are dual writes (database, then message broker) dangerous?", "One write can succeed while the other fails, leaving systems permanently inconsistent. Use a transactional outbox or CDC so a single database commit drives both."],
    ["Databases", "What is a time-series database optimized for?", "Append-heavy writes of timestamped points, compression of similar consecutive values, time-range queries and downsampling with retention policies."],
    ["Databases", "Dremel: what are repetition and definition levels?", "They let nested, repeated records be stored as flat columns and reassembled losslessly. Each value records a repetition level (at which repeated field in its path it started a new repetition) and a definition level (how many optional or repeated fields in its path are actually present), which also encodes NULLs. Parquet uses the same scheme."],
    ["Databases", "Dremel: how does it run ad hoc queries over trillion-row tables in seconds?", "Columnar storage reads only the columns a query references, and a multi-level serving tree fans the query out to thousands of leaf servers and aggregates partial results on the way up. It can return a result once most of the data is processed rather than waiting for stragglers. BigQuery is its public descendant."],

    // ---------------- Distributed Systems ----------------
    ["Distributed Systems", "State the CAP theorem precisely.", "During a network partition, a system must choose between consistency (linearizability) and availability (every non-failed node responds). Without a partition you can have both; the everyday trade-off is latency, which PACELC captures."],
    ["Distributed Systems", "What does PACELC add to CAP?", "If there is a Partition, choose Availability or Consistency; Else, choose Latency or Consistency. Dynamo-style stores are typically PA/EL; Spanner is PC/EC."],
    ["Distributed Systems", "What is linearizability?", "Every operation appears to take effect atomically at a single point between its start and end, consistent with real-time order. It is the strongest consistency model for a single object."],
    ["Distributed Systems", "Linearizability vs serializability?", "Serializability means transactions over many objects are equivalent to some serial order, not necessarily real-time order. Linearizability is about single operations respecting real time. Strict serializability provides both."],
    ["Distributed Systems", "What is causal consistency?", "Causally related operations are seen by everyone in the same order; concurrent operations may be seen in different orders. It is the strongest model that can remain available during partitions."],
    ["Distributed Systems", "Why can't you order events across machines by wall-clock time?", "Clocks drift and NTP corrections can step them, so skew of milliseconds or more is normal and a later timestamp can belong to an earlier event. Use logical clocks or bounded-uncertainty clocks such as Spanner's TrueTime."],
    ["Distributed Systems", "How does a Lamport clock work, and what can't it tell you?", "Each process increments a counter per event and sets it to max(local, received) + 1 on receipt. If a happened before b then L(a) < L(b), but the converse fails, so it cannot detect concurrency."],
    ["Distributed Systems", "What does a vector clock add over a Lamport clock?", "One counter per node, so comparing two vectors tells you whether events are ordered or concurrent. Dynamo used them to detect conflicting writes; their size grows with the number of writers."],
    ["Distributed Systems", "What is a hybrid logical clock?", "A timestamp combining physical time with a logical counter: it stays close to wall-clock time while still respecting causality. CockroachDB uses one."],
    ["Distributed Systems", "What does consensus give you?", "Agreement on a sequence of values (a replicated log) despite crashes, as long as a majority is up and connected. It underpins leader election, configuration stores and strongly consistent replication."],
    ["Distributed Systems", "Why does Raft require a majority?", "Any two majorities overlap. So two leaders cannot be elected in the same term, and every new leader's voters include a server holding every committed entry."],
    ["Distributed Systems", "How many failures does a 5-node Raft cluster tolerate, and does a 6th node help?", "Five nodes tolerate 2 failures (3 is a majority). Six nodes still tolerate only 2, because a majority becomes 4, so the sixth node adds cost without extra fault tolerance."],
    ["Distributed Systems", "What is the FLP impossibility result?", "In a fully asynchronous system where even one process may crash, no deterministic consensus algorithm can guarantee termination. Real systems rely on timeouts (partial synchrony) to make progress."],
    ["Distributed Systems", "How does two-phase commit work, and what is its weakness?", "A coordinator asks all participants to prepare and commits only if all vote yes. If the coordinator fails after participants prepare, they are blocked holding locks until it recovers."],
    ["Distributed Systems", "What is a saga?", "A long-running business transaction split into local transactions, each paired with a compensating action that undoes it if a later step fails. It gives eventual consistency but no isolation between concurrent sagas."],
    ["Distributed Systems", "What does R + W > N guarantee in a quorum system?", "Every read quorum overlaps every write quorum, so a read sees the latest successful write when strict quorums are used. It does not make the system linearizable by itself."],
    ["Distributed Systems", "What are sloppy quorums and hinted handoff?", "When home replicas are unreachable, writes go to other healthy nodes with a hint and are handed back when the replicas return. Availability improves, but R + W > N no longer guarantees overlap."],
    ["Distributed Systems", "What is split brain, and how is it prevented?", "Two nodes both believe they are leader, typically after a network partition, and accept conflicting writes. Majority quorums for leadership plus fencing tokens prevent it."],
    ["Distributed Systems", "What is a fencing token?", "A monotonically increasing number issued with each lock or lease. Storage rejects requests carrying an older token, so a paused former leader cannot corrupt data after its lease expired."],
    ["Distributed Systems", "Why can't a node tell a slow peer from a dead one?", "In an asynchronous network a missing reply might be a crash, a GC pause or a delayed message. Failure detectors use timeouts, trading detection speed against false suspicion."],
    ["Distributed Systems", "How does gossip work, and where is it used?", "Each node periodically exchanges state with random peers, so information spreads in about O(log N) rounds without a coordinator. It is used for membership and failure detection, for example in Cassandra and SWIM-based systems."],
    ["Distributed Systems", "What is a CRDT?", "A replicated data type whose replicas can be updated independently and always converge, because merge is commutative, associative and idempotent. Examples: G-counters, OR-sets and sequence CRDTs for collaborative text."],
    ["Distributed Systems", "What is wrong with last-writer-wins conflict resolution?", "It silently discards all but one of the concurrent writes and depends on clocks, so skew can make an older write win. Use it only where losing concurrent updates is acceptable."],
    ["Distributed Systems", "What is a lease, and what does it rely on?", "A time-bounded lock: the holder may act without asking anyone until it expires. It relies on bounded clock drift and should be combined with fencing tokens for safety."],
    ["Distributed Systems", "Crash faults vs Byzantine faults?", "Crash-faulty nodes simply stop; Byzantine nodes can behave arbitrarily or maliciously. Tolerating f Byzantine faults needs 3f + 1 nodes versus 2f + 1 for crash faults; most datacenter systems assume crash faults only."],
    ["Distributed Systems", "Raft: what is the election restriction, and why is it needed?", "A server votes for a candidate only if the candidate's log is at least as up to date as its own (compare the last entry's term, then its index). With majority quorums this guarantees every new leader already holds every committed entry, so data only ever flows from leader to followers."],
    ["Distributed Systems", "Raft: why can't a new leader commit an entry from an earlier term just by counting replicas?", "An old-term entry stored on a majority can still be overwritten by a later leader (the scenario in the paper's Figure 8). A leader commits by counting replicas only for entries from its current term; earlier entries become committed when a current-term entry after them commits. That is why leaders append a no-op on election."],
    ["Distributed Systems", "Raft: why are election timeouts randomized?", "If followers time out together they split the vote and elections repeat. Randomized timeouts (the paper uses 150–300 ms) make one server usually time out first and win before the others start, so elections normally finish within one round."],
    ["Distributed Systems", "Raft: how does a leader repair a follower whose log diverged?", "AppendEntries carries the index and term of the entry just before the new ones. If the follower has no matching entry it rejects, the leader decrements nextIndex and retries until they agree, and the follower then replaces its conflicting suffix with the leader's entries. A leader never overwrites its own log."],
    ["Distributed Systems", "Percolator: how does it add transactions on top of Bigtable?", "With client-coordinated two-phase commit that stores locks and write records in extra Bigtable columns, and timestamps from a central timestamp oracle, giving snapshot isolation. One cell is the primary lock; the transaction commits at the moment the primary's lock is replaced by a write record."],
    ["Distributed Systems", "Percolator: what happens when a client crashes in the middle of a commit?", "Its locks stay behind. A later transaction that hits one checks the primary lock: if the primary has committed, it rolls the stale lock forward; if the primary is still locked by a client presumed dead, it rolls the transaction back. The primary is the single point of truth for the transaction's fate."],
    ["Distributed Systems", "Percolator: what are observers, and what did the system replace?", "Observers are code registered on a column that runs when the column changes, so work cascades incrementally. Google used it to replace batch MapReduce index rebuilds with incremental updates, cutting the average age of documents in search results by about half. TiKV's transaction model descends from it."],

    // ---------------- Patterns ----------------
    ["Patterns", "How does a circuit breaker work?", "After failures cross a threshold it opens and fails calls fast for a cool-down period, then lets a few trial requests through (half-open) before closing again. It stops callers exhausting resources and gives the dependency room to recover."],
    ["Patterns", "How should retries be done safely?", "Retry only transient failures of idempotent operations, with exponential backoff, jitter and a cap on attempts, ideally under a retry budget. Retry at one layer of the stack, not every layer."],
    ["Patterns", "How do retries turn a small problem into an outage?", "Retries multiply load exactly when the dependency is struggling: if three layers each try 3 times, one user request can become 27 calls at the bottom. Budgets, jitter and single-layer retries prevent the storm."],
    ["Patterns", "What is the bulkhead pattern?", "Isolate resources such as thread pools, connection pools or whole cells per dependency or tenant, so one failing part cannot exhaust capacity for everything else."],
    ["Patterns", "How should you choose timeouts?", "Every remote call needs one, set from the dependency's latency distribution (slightly above its p99) and shorter than the caller's own deadline. Propagate deadlines downstream so work stops when nobody is waiting."],
    ["Patterns", "What is load shedding?", "Deliberately rejecting excess work early and cheaply when overloaded, lowest priority first, so the work you accept still completes within its latency target."],
    ["Patterns", "What is the transactional outbox pattern?", "Write business data and an outbox row describing the event in the same database transaction; a relay publishes outbox rows to the broker. Events are published if and only if the transaction commits, at least once."],
    ["Patterns", "What is CQRS, and what does it cost?", "Command Query Responsibility Segregation separates the write model from read models that are denormalized and updated asynchronously. Each side scales and is optimized independently, at the cost of eventual consistency and more moving parts."],
    ["Patterns", "What is event sourcing?", "The source of truth is the append-only sequence of events; current state is derived by replaying them. You get a full audit trail and time travel, but schema evolution, snapshots and querying become harder."],
    ["Patterns", "What is the strangler fig pattern?", "Incrementally route features from a legacy system to a new one behind a facade until the old system can be switched off, avoiding a risky big-bang rewrite."],
    ["Patterns", "When are microservices the wrong choice?", "With a small team, unclear domain boundaries or a young product. You pay for network calls, distributed transactions and operations without gaining independent team deployment; a modular monolith is usually better first."],
    ["Patterns", "What is a bounded context?", "A boundary within which a domain model and its vocabulary are consistent. Good service boundaries usually follow bounded contexts, not database tables."],
    ["Patterns", "What is a cell-based architecture?", "The system is split into independent, identical cells, each serving a subset of customers behind a thin routing layer, so a failure or bad deploy only affects one cell's customers."],
    ["Patterns", "Active-active vs active-passive multi-region?", "Active-active serves traffic in every region: lower latency and fast failover, but you must handle cross-region write conflicts or assign ownership per key. Active-passive keeps a standby: simpler, but failover is slower and the standby may not really work."],
    ["Patterns", "What is the sidecar pattern?", "A helper process deployed next to each service instance that provides cross-cutting features such as proxying, TLS or log shipping, independent of the service's language."],
    ["Patterns", "What is a backend for frontend (BFF)?", "An API layer dedicated to one client type (web, iOS, Android) that aggregates and shapes backend data for that client, instead of one general API serving everyone poorly."],
    ["Patterns", "Lambda vs Kappa architecture?", "Lambda runs a batch layer and a streaming layer and merges their results. Kappa uses one streaming pipeline and reprocesses history by replaying the log, avoiding two codebases."],
    ["Patterns", "What are event time, processing time and watermarks?", "Event time is when something happened; processing time is when the system sees it. A watermark estimates how complete event-time data is, so windows can close on time while still handling late events in a defined way."],
    ["Patterns", "How do you build an idempotent consumer?", "Record processed message IDs in the same transaction as the side effect, or make the effect naturally idempotent (upsert by key), so a redelivered message changes nothing."],
    ["Patterns", "Fan-out on write vs fan-out on read for feeds?", "Fan-out on write pushes each post into followers' timelines: fast reads, very expensive for accounts with millions of followers. Fan-out on read pulls at read time: cheap writes, slow reads. Large systems mix both."],
    ["Patterns", "Why shard by tenant in a multi-tenant system?", "It keeps each tenant's queries on one shard and limits noisy neighbors to their shard; very large tenants can get dedicated shards or cells."],
    ["Patterns", "Choreography vs orchestration for multi-step workflows?", "Choreography lets services react to each other's events: loose coupling, but the overall flow is hard to see and debug. Orchestration uses a coordinator that drives each step: clear flow and error handling, but more coupling to the orchestrator."],
    ["Patterns", "Multi-tenancy: what are the silo, pool and bridge models?", "Silo gives each tenant dedicated infrastructure: strong isolation, high cost per tenant. Pool shares everything and carries the tenant ID on every row and request: cheapest, but isolation is enforced in software. Bridge mixes them, for example shared compute with per-tenant databases, or pool for small tenants and silo for enterprise ones."],
    ["Patterns", "What is a noisy neighbor, and how do you contain one?", "One tenant's load degrades others that share a resource. Contain it with per-tenant rate limits and quotas, fair-share scheduling and concurrency caps, shuffle sharding, and by moving heavy tenants to their own cells or silos."],
    ["Patterns", "How does PostgreSQL row-level security protect a pooled multi-tenant database?", "A policy such as tenant_id = current_setting('app.tenant_id') is enforced on every query, so a forgotten WHERE clause cannot leak another tenant's rows. Set the tenant per transaction when connections are pooled, and remember that table owners bypass RLS unless it is forced and superusers always bypass it."],
    ["Patterns", "What is shuffle sharding?", "Each tenant is assigned a small random subset of workers, such as 2 of 8. Few tenants share the exact same subset, so a poison tenant that takes down its workers affects only its own combination, and almost every other tenant still has a healthy worker."],
    ["Patterns", "What is a serverless cold start, and how do you reduce it?", "The delay to create a fresh execution environment, load the runtime and run initialization before the first request: tens of milliseconds to seconds. Reduce it with smaller packages, lazy initialization, lighter runtimes, provisioned concurrency or snapshot-restore, or isolate-based edge runtimes."],
    ["Patterns", "When does serverless stop being cheaper than always-on instances?", "Functions bill per request and per GB-second, so cost grows linearly with traffic and nothing is paid when idle: ideal for spiky or low-volume work. At steady high utilization an always-on instance does the same work for much less per request, so compute the break-even utilization before committing a hot path."],
    ["Patterns", "Why do edge runtimes built on V8 isolates start faster than containers?", "Many isolates share one runtime process, so starting one only creates a new heap and context: milliseconds or less, with a small memory footprint. The trade-off is a restricted environment (JavaScript or WebAssembly, CPU-time limits, limited APIs) and a weaker boundary than a VM."],
    ["Patterns", "Why can a serverless fleet overwhelm a relational database, and what fixes it?", "Each concurrent execution opens its own connection, so a burst scales to thousands of connections and exhausts the database. Put a connection pooler or proxy in front, cap function concurrency, or use an HTTP-based data API."],

    // ---------------- Operations ----------------
    ["Operations", "What are the four golden signals?", "Latency, traffic, errors and saturation, from Google's SRE book."],
    ["Operations", "RED vs USE methods?", "RED (Rate, Errors, Duration) describes request-driven services. USE (Utilization, Saturation, Errors) describes resources such as CPUs, disks and queues."],
    ["Operations", "Metrics vs logs vs traces?", "Metrics are cheap aggregated numbers for alerting and trends. Logs are detailed discrete events for debugging. Traces follow one request across services to show where its time went."],
    ["Operations", "Why page on symptoms instead of causes?", "Users feel symptoms (errors, latency), while cause alerts such as high CPU are noisy and miss unknown failure modes. Page on SLO burn, and use cause metrics for diagnosis."],
    ["Operations", "What is burn-rate alerting?", "Alerting when the error budget is consumed much faster than sustainable; for example, a 14.4× burn over one hour uses 2% of a 30-day budget. Pairing a long and a short window makes alerts both fast and precise."],
    ["Operations", "Why are high-cardinality metric labels dangerous?", "Every label combination is a separate time series, so a label such as user ID explodes memory and cost in the metrics system. Put high-cardinality detail in logs or traces."],
    ["Operations", "What is a canary release?", "Deploy the change to a small slice of traffic, compare its metrics with the baseline, and continue or roll back, ideally automatically."],
    ["Operations", "What is blue-green deployment?", "Run two complete environments and switch traffic from the old (blue) to the new (green) at once. Rollback is an instant switch back, at the cost of double capacity during the release."],
    ["Operations", "What do feature flags buy you, and what do they cost?", "They decouple deploy from release: code ships dark and is enabled per user or percentage, which allows instant rollback and experiments. Stale flags pile up as technical debt and untested combinations."],
    ["Operations", "Why must schema migrations be backward compatible?", "During a rolling deploy old and new code run together. Use expand and contract: add the new schema, dual write, backfill, switch reads, and remove the old schema in a later release."],
    ["Operations", "RPO vs RTO?", "RPO (recovery point objective) is how much recent data you can afford to lose; RTO (recovery time objective) is how long recovery may take. Asynchronous replication means RPO > 0; restoring from backups means a long RTO."],
    ["Operations", "What is a blameless postmortem?", "An incident review that asks how the system and process allowed the failure, not who to blame, so people share details honestly; it ends with owned, tracked action items."],
    ["Operations", "What is toil, and why limit it?", "Manual, repetitive, automatable work that grows with the service. Google's SRE guidance keeps it under about half of an engineer's time so the rest goes to engineering that removes it."],
    ["Operations", "How do you do capacity planning?", "Forecast demand (organic growth plus launches), measure per-instance capacity with load tests, provision for peak plus headroom for failure domains, and account for procurement lead time."],
    ["Operations", "Why load test with production-like traffic?", "Uniform synthetic traffic misses hot keys, real cache hit ratios, payload size distributions and dependency limits; replayed or modeled production traffic finds the real bottleneck."],
    ["Operations", "What is a thundering herd after recovery, and how do you avoid it?", "When a service comes back, every client retries at once and knocks it over again. Use jittered backoff, admission control and gradual traffic ramp-up."],
    ["Operations", "What is chaos engineering?", "Deliberately injecting failures (killing instances, adding latency, partitioning networks) in a controlled way to verify the system degrades as designed, starting with a small blast radius."],
    ["Operations", "What does N+2 provisioning mean?", "Enough capacity to serve peak load with one failure domain down for planned maintenance and another failing unexpectedly at the same time."],
    ["Operations", "Name the main cost levers in a cloud architecture.", "Right-size and autoscale, use committed-use and spot capacity, tier storage into hot, warm and cold, reduce cross-zone and cross-region traffic, and cache to cut repeated work and egress."],
    ["Operations", "Why does data egress shape architecture?", "Clouds charge for data leaving a region or going to the internet, and often for cross-zone traffic, so chatty cross-region replication or serving media from origin can dominate the bill."],
    ["Operations", "How does distributed tracing follow a request?", "The request carries a trace ID and parent span ID in headers (for example W3C traceparent); each service records child spans, and the tracing backend reassembles the call tree."],

    // ---------------- Security ----------------
    ["Security", "Authentication vs authorization?", "Authentication establishes who you are; authorization decides what you may do. An identity provider authenticates, and each service authorizes every request."],
    ["Security", "OAuth 2.0 vs OpenID Connect?", "OAuth 2.0 delegates authorization: it issues access tokens for calling APIs. OpenID Connect is an identity layer on top that adds an ID token so clients can authenticate users."],
    ["Security", "Why use the authorization code flow with PKCE?", "It is the recommended flow for browser and mobile apps: tokens come from exchanging a short-lived code, and PKCE binds that exchange to the client that started it, so an intercepted code is useless."],
    ["Security", "What is the main trade-off of JWT access tokens?", "Services verify them locally without a database call, but they cannot easily be revoked before expiry. Keep lifetimes short and use refresh tokens or a revocation list."],
    ["Security", "What does mTLS provide?", "Both sides present certificates, giving mutual authentication plus encryption for service-to-service traffic. Service meshes automate certificate issuance and rotation."],
    ["Security", "What does zero trust mean in practice?", "Network location grants nothing: every request is authenticated and authorized, privileges are minimal, and internal traffic is encrypted."],
    ["Security", "What is envelope encryption?", "Data is encrypted with a data key, and the data key is encrypted with a master key held in a KMS. Access control and key rotation happen at the KMS without re-encrypting all the data."],
    ["Security", "How should passwords be stored?", "With a slow, salted, memory-hard function such as Argon2id, scrypt or bcrypt, never a fast hash like plain SHA-256. Per-user salts defeat precomputed tables."],
    ["Security", "How do you prevent SQL injection?", "Use parameterized queries or prepared statements and never concatenate user input into SQL. Least-privilege database accounts limit the damage if something slips through."],
    ["Security", "What is CSRF, and how do you defend against it?", "A malicious site makes the victim's browser send an authenticated request to your site. Defend with SameSite cookies, anti-CSRF tokens and Origin header checks."],
    ["Security", "What is XSS, and how do you defend against it?", "Attacker-controlled script runs in your page with the user's privileges. Defend with context-aware output encoding, a Content Security Policy and avoiding raw HTML injection."],
    ["Security", "What is the principle of least privilege?", "Give each identity only the permissions it needs, only for as long as it needs them, so leaked credentials or bugs have a small blast radius."],
    ["Security", "How should secrets be managed?", "Store them in a secrets manager or vault, inject them at runtime, rotate them automatically, audit access and never commit them to source control."],
    ["Security", "How is DDoS mitigated in layers?", "Anycast and CDN capacity absorb volumetric floods; SYN cookies and rate limits handle L4 attacks; WAF rules and bot detection handle L7; autoscaling and load shedding protect the origin."],
    ["Security", "RBAC vs ABAC vs ReBAC?", "RBAC grants permissions through roles: simple but coarse. ABAC evaluates policies over user, resource and context attributes: fine-grained but complex. ReBAC, as in Google's Zanzibar, derives permissions from relationships such as owner or member."],
    ["Security", "Encryption in transit vs at rest: what does each protect against?", "TLS in transit protects data crossing networks; encryption at rest protects stored data from stolen disks or snapshots. Neither helps against a compromised application with legitimate access."],
    ["Security", "Why rate limit login endpoints?", "To slow credential stuffing and brute-force attempts; combine per-account and per-IP limits with MFA and breached-password checks."],
    ["Security", "What makes a good audit log?", "It records who did what, to which resource, when and from where, in an append-only, tamper-evident store with restricted access and a defined retention period."],
    ["Security", "How do you isolate tenants in a multi-tenant SaaS?", "Enforce the tenant ID on every query (for example row-level security), use per-tenant encryption keys where required, and give large or regulated tenants their own cells."],
    ["Security", "What is SSRF, and how do you defend against it?", "Server-side request forgery tricks your server into fetching attacker-chosen URLs, such as cloud metadata endpoints. Defend with allow-lists, blocking internal address ranges and hardened metadata services (IMDSv2)."],
    ["Security", "Zanzibar: what is a relation tuple?", "The unit of authorization data, written object#relation@user, for example doc:readme#viewer@user:alice. The user can itself be a userset such as group:eng#member, and namespace configs add rewrite rules such as 'every editor is also a viewer'. A check walks these tuples."],
    ["Security", "Zanzibar: what is the new-enemy problem?", "Getting the order of ACL changes and content changes wrong. If Alice removes Bob from a document and then adds secret content, a check evaluated against the old ACL would let Bob see the new content. Authorization must respect causal order between the two."],
    ["Security", "Zanzibar: what is a zookie, and how does it prevent the new-enemy problem?", "An opaque token encoding a commit timestamp, issued when content changes and stored with the content. Later checks send the zookie, and Zanzibar evaluates against a snapshot at least that fresh, so earlier ACL changes are respected while most checks can still use cached, slightly stale snapshots."],

    // ---------------- Case Study insights ----------------
    ["Case Study insights", "URL shortener: how do you generate short codes?", "Allocate unique IDs (counter ranges per server or a key-generation service) and base62-encode them; 7 base62 characters give about 3.5 trillion codes. Reads dominate, so cache aggressively, and use 302 rather than 301 if you need click analytics."],
    ["Case Study insights", "Distributed rate limiter: where do the counters live?", "Either in a shared store such as Redis, updated atomically with Lua scripts, or in local token buckets synchronized periodically for lower latency. Decide explicitly whether to fail open or closed when the store is down."],
    ["Case Study insights", "Chat system: what are the core components of message delivery?", "Persistent WebSocket connections to gateway servers, a session registry mapping users to gateways, per-conversation sequence numbers for ordering, and store-and-forward plus push notifications for offline users."],
    ["Case Study insights", "News feed: how do you handle celebrities?", "Fan-out on write to tens of millions of followers is too expensive, so use a hybrid: push posts from ordinary accounts into timelines and pull celebrity posts at read time, merging the two."],
    ["Case Study insights", "Typeahead: how do you meet a tens-of-milliseconds latency budget?", "Precompute the top-k completions for each prefix offline from query logs, serve them from memory (trie or prefix table) with heavy caching, and refresh periodically rather than on every query."],
    ["Case Study insights", "Web crawler: what keeps it polite and non-redundant?", "Per-host queues with rate limits and robots.txt compliance, a prioritized URL frontier, URL deduplication (for example a Bloom filter) and near-duplicate content detection (for example SimHash)."],
    ["Case Study insights", "Video streaming: how does playback adapt to network conditions?", "Uploads are transcoded into several bitrates and resolutions and cut into segments (HLS or DASH) served from a CDN; the player's adaptive bitrate logic picks the quality of each segment from measured bandwidth and buffer."],
    ["Case Study insights", "Ride hailing: how do you store and query driver locations?", "Drivers report every few seconds; keep the latest positions in memory indexed by geospatial cells (geohash, S2 or H3), search the rider's cell and neighbors for matches, and write history asynchronously."],
    ["Case Study insights", "Proximity service: how do you find nearby places?", "Index places by geohash or quadtree, look up the user's cell and its neighbors, then filter by exact distance. The data changes slowly, so replicate read-optimized indexes widely."],
    ["Case Study insights", "Ticket booking: how do you prevent double-selling seats?", "Place a short-lived hold with a conditional write or row lock, confirm only after payment succeeds, and release on expiry; a virtual waiting room smooths on-sale spikes."],
    ["Case Study insights", "Payment system: what are the pillars of correctness?", "Idempotency keys on every API, a double-entry ledger as the source of truth, an explicit state machine per payment, and regular reconciliation against the payment providers."],
    ["Case Study insights", "Distributed message queue: how is durability achieved?", "Each partition is replicated to several brokers, and producers are acknowledged only after the in-sync replicas persist the write; consumers commit offsets after processing for at-least-once delivery."],
    ["Case Study insights", "Metrics system: how is storage kept affordable?", "Time-series compression (delta-of-delta timestamps and XOR-encoded floats, as in Facebook's Gorilla), downsampling for long retention, and strict control of label cardinality."],
    ["Case Study insights", "Distributed cache: what are the key design decisions?", "Consistent hashing for placement, client-side or proxy routing, replication or local caching for hot keys, an eviction policy that fits the workload, and stampede protection."],
    ["Case Study insights", "Object store: how are metadata and data separated?", "A strongly consistent metadata service partitioned by bucket and key, and data nodes holding erasure-coded chunks placed across failure domains; durability comes from placement and background repair."],
    ["Case Study insights", "Job scheduler: how do you avoid running a job twice?", "You can't fully avoid it, so make jobs idempotent. Claim jobs with leases and fencing tokens, dispatch at least once, and partition schedules by next-run time for scale."],
    ["Case Study insights", "Leaderboard: what data structure serves rank queries?", "A sorted set (Redis uses a skip list plus hash) gives O(log n) score updates and rank lookups; very large boards shard by score range or use approximate top-k."],
    ["Case Study insights", "Ad click aggregation: how do you count accurately?", "Stream processing with event-time windows and watermarks, deduplication by click ID, idempotent sinks, and a batch reconciliation pipeline for billing-grade accuracy."],
    ["Case Study insights", "LLM inference serving: what limits throughput, and what helps?", "GPU memory for the KV cache limits concurrency. Continuous batching raises throughput, prefix-aware routing reuses cached prompts, and time-to-first-token and tokens-per-second need separate SLOs."],
    ["Case Study insights", "Collaborative editor: OT or CRDT?", "Operational transformation needs a central server to transform concurrent operations; CRDTs merge anywhere without coordination at some metadata cost. Both pair with an operation log, periodic snapshots and ephemeral presence."],
    ["Case Study insights", "File sync: how do you make uploads efficient?", "Split files into content-addressed chunks so only changed chunks upload and identical chunks deduplicate, keep a per-user metadata journal, and notify clients of changes by long poll or push."],
    ["Case Study insights", "Notification system: what is the core pipeline?", "Producers enqueue requests; workers apply user preferences, rate limits and deduplication, then fan out to channel-specific senders (APNs, FCM, SMS, email) with retries and delivery tracking."],
    ["Case Study insights", "Live streaming: why is serving the live edge harder for a CDN than serving video on demand?", "Every viewer requests the same newest segment the moment it is published, so caches see a synchronized burst of misses. Each tier must coalesce concurrent misses into one upstream fetch, with origin shields absorbing the rest; low-latency HLS adds partial segments and blocking playlist reloads, making the timing tighter."],
    ["Case Study insights", "Live streaming: what are the latency tiers and what does each cost?", "Standard HLS/DASH: 15–30 s glass-to-glass over any CDN, cheapest. LL-HLS/LL-DASH with sub-second parts: 2–5 s over a CDN that holds and coalesces requests. WebRTC through SFUs: under a second, but on your own stateful fleet at several times the cost per viewer."],
    ["Case Study insights", "Live streaming: how do you deliver comments to a room with a million viewers?", "Layer the fan-out: comments go to a per-room topic, and each fan-out node subscribes once and pushes to its own connected viewers. Nobody can read thousands of comments per second, so sample to a readable rate (always keeping the viewer's own messages) and aggregate reactions into counts."],
    ["Case Study insights", "Photo sharing: why make media immutable?", "An edit creates a new object with a new ID instead of overwriting, so URLs can be cached at the CDN forever with no invalidation and duplicates can collapse. Mutable state (captions, privacy, likes) lives in small metadata rows; private media still needs unguessable, signed URLs."],
    ["Case Study insights", "Photo sharing: how do you count likes on a post a million people like in minutes?", "Write the like row itself synchronously and idempotently, since that is the truth behind 'liked by you'. Derive the count: like events flow through a log, a stream job aggregates per post every couple of seconds and applies one delta, and hot posts get their counter split across shards."],
    ["Case Study insights", "Photo sharing: how do 24-hour stories expire at scale?", "Store the tray as small (author, expires_at) entries with a TTL, pushed to followers for normal authors and pulled at read time for celebrities, and filter expired entries on read. Visibility ends at 24 hours by the read-time check; physical deletion of the media happens asynchronously soon after."],
    ["Case Study insights", "Email: what do SPF, DKIM and DMARC each verify?", "SPF checks that the sending IP is authorized by the envelope sender domain's DNS record. DKIM checks a signature over headers and body using a key published in the signing domain's DNS. DMARC requires SPF or DKIM to pass and align with the visible From domain, and publishes the owner's policy (none, quarantine or reject)."],
    ["Case Study insights", "Email service: why partition storage by user and keep message bodies immutable?", "The mailbox is the unit of transactions, search and sync, so per-user partitioning keeps each operation on one shard. Labels, flags and threads are small mutable rows; bodies and attachments are write-once blobs that can be deduplicated across recipients."],
    ["Case Study insights", "Email service: why is outbound delivery mostly a reputation problem?", "Receiving providers accept, filter or reject based on the sending IP's and domain's history. So a provider warms new IPs gradually, separates IP pools by traffic type, throttles per destination, and stops abusive senders before they burn shared reputation."],
    ["Case Study insights", "Maps: why can't routing just run Dijkstra on the road graph?", "A continental road graph has hundreds of millions of nodes, and Dijkstra settles a large fraction of them for a long trip, taking seconds. Speed-up techniques precompute structure (contraction hierarchies' shortcuts, CRP's multi-level overlays) so a query touches only thousands of nodes."],
    ["Case Study insights", "Contraction hierarchies vs customizable route planning: which absorbs live traffic?", "CH adds shortcuts in node-importance order; queries are extremely fast, but the shortcuts depend on edge weights, so new traffic speeds mean redoing heavy preprocessing. CRP splits a weight-independent partition from a customization step that recomputes overlay weights in seconds, so it fits live traffic; CH suits fixed weights."],
    ["Case Study insights", "Maps: how do GPS probes become live traffic speeds?", "Anonymous phone locations are map-matched to road segments, aggregated per segment over a short window into speeds, blended with historical baselines where probes are sparse, and published as a new speed version every minute or so for routing and ETAs."],
    ["Case Study insights", "Food delivery: how does one order stay consistent across customer, restaurant and courier apps?", "The order service is the single writer. Apps send commands; the service checks each against an explicit state machine, applies it with a conditional write and publishes the event. Conflicting commands, such as a cancel racing a pickup, resolve by which conditional write wins."],
    ["Case Study insights", "Food delivery: why is dispatch a periodic optimization rather than nearest-courier assignment?", "Greedy nearest assignment ignores prep times, orders arriving seconds later and batching. Optimizing each zone every few seconds over open orders and available couriers, using predicted prep and travel times, lets you batch orders onto one courier only when every delivery promise still holds."],
    ["Case Study insights", "E-commerce: when should stock be reserved: at cart, checkout or payment?", "At checkout, with a short TTL (minutes, shorter during a flash sale). Reserving at cart lets abandoned carts lock up stock; deducting only at payment lets many shoppers pay for the last unit and forces refunds."],
    ["Case Study insights", "Flash sale: how do you never oversell a hot SKU without serializing everyone on one row?", "Layer it: an admission gate caps attempts, an atomic Redis script decides winners in memory (check-and-decrement, per-user limit, idempotent on retry), and only winners write to the inventory database, whose count is split across bucket rows and which remains the source of truth."],
    ["Case Study insights", "E-commerce: why use a saga rather than a distributed transaction for an order?", "The order spans inventory, payment, pricing and fulfillment, each with its own database; two-phase commit would couple their availability and hold locks across services. A saga runs local transactions with compensations (release the reservation, refund) and makes every step idempotent so retries are safe."],
    ["Case Study insights", "Digital wallet: how is a transfer between accounts on different partitions kept correct?", "As a saga over a double-entry ledger: a local transaction debits the sender into a clearing account, an outbox event triggers the credit leg on the receiver's partition, and a business-rule rejection triggers a compensating credit to the sender. Every leg is keyed by transfer ID, and reconciliation checks that clearing balances drain to zero."],
    ["Case Study insights", "Digital wallet: credit-hot vs debit-hot accounts: why are they handled differently?", "Credits cannot overdraw, so a merchant receiving thousands of payments per second can be split into sub-accounts by hash with no balance checks. Debits need a balance check, so a hot payout pool must be pre-funded into sub-pools, accepting occasional false declines when one sub-pool runs dry."],
    ["Case Study insights", "Stock exchange: what is price-time priority?", "Orders match at the best price first; among orders at the same price, the earliest (lowest sequence number) fills first. That makes the sequencer's ordering the definition of fairness."],
    ["Case Study insights", "Stock exchange: why is the matching engine single-threaded?", "Matching within a symbol is inherently sequential. One thread over in-memory state with no locks gives predictable microsecond latency and deterministic output, so a hot standby replaying the same sequenced journal reaches identical state. Scale comes from partitioning symbols across engines."],
    ["Case Study insights", "Stock exchange: how does market data reach thousands of subscribers fairly?", "The publisher sends sequence-numbered incremental updates over redundant multicast feeds, so every subscriber sees the same order. Late joiners build the book from snapshot servers, gaps are filled from retransmit servers, and the publisher never slows down for a slow consumer."],
    ["Case Study insights", "Feature flags: why evaluate flags locally in the SDK rather than calling a service?", "Flags are read on nearly every request, so a remote call would add latency and make the flag service a dependency of everything. SDKs hold the rules in memory and evaluate in microseconds, receive updates over a stream (SSE) with polling as fallback, and fall back to a last-known-good cache and safe code defaults."],
    ["Case Study insights", "Feature flags: how does a percentage rollout stay consistent for a user?", "Hash the flag key, a salt and the user key into a fixed bucket range and serve the variation whose range contains the bucket. Every server gives the same answer without storing assignments, and growing from 5% to 10% keeps the original 5% in."],
    ["Case Study insights", "CI/CD platform: how do you stop a pull request from poisoning the build cache?", "Scope cache writes: a pull-request job may read caches from its own branch and the base branch but write only to its own branch scope. Otherwise a malicious PR could save a trojaned dependency under main's key, and every later main and release build would restore it."],
    ["Case Study insights", "CI/CD platform: why run each job in a fresh microVM instead of a shared container host?", "Jobs run untrusted code from many tenants close to secrets. Containers share the host kernel, so one kernel exploit crosses tenants; a per-job microVM gives a hardware-virtualized boundary, boots quickly and is destroyed afterwards, so nothing persists between jobs."],
    ["Case Study insights", "Recommendation system: why a multi-stage funnel?", "A heavy model cannot score 100M items per request. Cheap candidate generation (two-tower embeddings with ANN, co-visitation, follows, trending) narrows to thousands, a feature-rich ranking model scores hundreds, and re-ranking applies diversity, freshness and business rules."],
    ["Case Study insights", "What is training-serving skew, and how does a feature store prevent it?", "The model sees different feature values in production than in training, because different code or data timing produced them. A feature store defines each feature once, serves it online from a low-latency store, and builds training sets with point-in-time-correct joins (or from logged served features)."],
    ["Case Study insights", "Why is a two-tower model used for candidate generation?", "User and item towers are separate networks whose embeddings' dot product scores relevance. Item embeddings are precomputed and indexed for approximate nearest neighbor search, so retrieval over 100M items costs one user-tower inference plus an ANN lookup."],
    ["Case Study insights", "RAG platform: how do you keep retrieval from leaking documents a user cannot see?", "Filter by ACL during retrieval: exact-scan the allowed set when it is small, otherwise run filtered ANN with a wider beam, and apply the same filter to BM25. Then re-check the final few chunks against the authoritative ACL service before they reach the LLM, because the index's ACL copy can be stale."],
    ["Case Study insights", "RAG: why hybrid retrieval, and how are the result lists combined?", "Vectors catch paraphrases; BM25 catches exact tokens such as error codes, names and IDs that embeddings blur. Reciprocal rank fusion merges the lists by summing 1/(k + rank) per document (k is commonly 60), which needs no score calibration; a cross-encoder then reranks the top candidates."],

    // ---------------- Numbers to know ----------------
    ["Numbers to know", "Main memory reference latency?", "About 100 ns. L1 cache is about 1 ns, so a cache miss to DRAM costs roughly 100× an L1 hit."],
    ["Numbers to know", "SSD random read latency?", "Roughly 16–100 µs: hundreds of times slower than DRAM, but tens to hundreds of times faster than a hard-disk seek."],
    ["Numbers to know", "Round trip within one datacenter?", "About 0.5 ms."],
    ["Numbers to know", "Cross-continent round trip?", "About 70–150 ms. The speed of light in fiber (about 200,000 km/s) puts a hard floor under it, which is why multi-region synchronous writes are slow."],
    ["Numbers to know", "Hard disk seek time?", "About 2–10 ms, so a spinning disk manages only around 100–200 random I/Os per second."],
    ["Numbers to know", "Rough throughput of one server for a cached key-value workload?", "About 10K–100K simple requests per second."],
    ["Numbers to know", "Rough write capacity of a single well-indexed relational primary?", "About 5K–20K writes per second, with tens of thousands of simple reads per second."],
    ["Numbers to know", "Seconds in a month and a year, for estimation?", "A month is about 2.5 × 10^6 seconds; a year is about 3 × 10^7 seconds."],
    ["Numbers to know", "How much downtime does 99.99% allow per year? And 99.999%?", "99.99% allows about 53 minutes per year; 99.999% allows about 5.3 minutes per year."],
    ["Numbers to know", "How many bits per key does a Bloom filter need for a 1% false-positive rate?", "About 9.6 bits per key with the optimal number of hash functions (about 7). Each extra 4.8 bits per key cuts the rate by about 10×."],
    ["Numbers to know", "How many distinct 7-character base62 codes are there?", "62^7 ≈ 3.5 × 10^12, about 3.5 trillion."],
    ["Numbers to know", "What are 2^32 and 2^64, roughly?", "2^32 ≈ 4.3 billion; 2^64 ≈ 1.8 × 10^19."],
    ["Numbers to know", "How fast is a 1 Gbps network link in bytes?", "About 125 MB/s; 10 Gbps is about 1.25 GB/s."],
    ["Numbers to know", "Sequential throughput of an HDD vs an NVMe SSD?", "Roughly 100–250 MB/s for a hard disk, versus several GB/s for an NVMe SSD."],
    ["Numbers to know", "How big is one hour of video at 5 Mbps?", "5 Mb/s × 3,600 s = 18,000 Mb ≈ 2.25 GB."],
    ["Numbers to know", "How much memory do 1 billion 64-bit integers need?", "8 GB, before any data-structure overhead."],
    ["Numbers to know", "How many round trips before the first response byte on a new HTTPS connection with TLS 1.3?", "About three: one for the TCP handshake, one for TLS, and one for the request itself. At a 100 ms round trip that is about 300 ms before any content arrives."],
    ["Numbers to know", "Rough single-instance throughput of Redis?", "On the order of 100K simple operations per second per instance, since commands execute on a single thread; pipelining and clustering go well beyond that."],
    ["Numbers to know", "What response times feel instantaneous to a person?", "Under about 100 ms feels instant; about 1 second keeps a user's flow of thought; beyond about 10 seconds they lose attention (Nielsen's classic limits)."],
    ["Numbers to know", "HyperLogLog error with Redis's 12 KB sketch?", "About 0.81% standard error, for cardinalities into the billions."],
    ["Numbers to know", "Snowflake IDs: how many per millisecond per machine?", "4,096, from the 12-bit sequence field; the 41-bit timestamp lasts about 69 years from the chosen epoch."],
    ["Numbers to know", "How much raw disk does 1 PB of data need with 3-way replication, versus a 10+4 erasure code?", "3 PB for triple replication versus 1.4 PB for a 10+4 erasure code."],
    ["Numbers to know", "Roughly how big is a geohash cell at 5, 6 and 7 characters?", "About 4.9 × 4.9 km at 5 characters, 1.2 × 0.6 km at 6, and 153 × 153 m at 7 (at the equator; cells narrow east-west toward the poles)."]
  ];

  // Leitner schedule: days until a card in box b is due again.
  var INTERVAL_DAYS = [0, 0, 1, 3, 7, 14];
  var DAY = 86400000;

  function cardId(q) {
    var h = 0x811c9dc5;
    for (var i = 0; i < q.length; i++) { h ^= q.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return (h >>> 0).toString(36);
  }
  function answer(state, id, correct, now) {
    var s = state[id] || { box: 1, due: 0, seen: 0, right: 0 };
    s.seen++;
    if (correct) { s.right++; s.box = Math.min(5, s.box + 1); } else s.box = 1;
    s.due = now + INTERVAL_DAYS[s.box] * DAY;
    state[id] = s;
    return s;
  }
  function isDue(state, id, now) { var s = state[id]; return !s || s.due <= now; }
  /* CORE-END */

  if (typeof window === "undefined" || !window.SDLab) return;
  var S = window.SDLab;

  S.onReady("lab-flashcards", function (root) {
    S.injectStyle("sd-style-flashcards", [
      "#lab-flashcards .fc-card{border:2px solid var(--md-primary-fg-color);border-radius:12px;padding:1.2rem 1.4rem;min-height:11rem;background:var(--md-default-bg-color);cursor:pointer;display:flex;flex-direction:column;gap:.6rem;font-size:.85rem;}",
      "#lab-flashcards .fc-card:focus-visible{outline:3px solid var(--md-accent-fg-color);outline-offset:2px;}",
      "#lab-flashcards .fc-meta{font-size:.62rem;text-transform:uppercase;letter-spacing:.04em;opacity:.7;display:flex;justify-content:space-between;gap:.5rem;flex-wrap:wrap;}",
      "#lab-flashcards .fc-q{font-weight:700;font-size:.95rem;}",
      "#lab-flashcards .fc-a{border-top:1px dashed var(--md-default-fg-color--lighter);padding-top:.6rem;line-height:1.55;}",
      "#lab-flashcards .fc-hint{font-size:.65rem;opacity:.65;margin-top:auto;}",
      "#lab-flashcards .fc-actions{display:flex;gap:.6rem;flex-wrap:wrap;margin:.7rem 0;}",
      "#lab-flashcards .fc-again{background:#c62828;border-color:#c62828;color:#fff;}",
      "#lab-flashcards .fc-got{background:#2e7d32;border-color:#2e7d32;color:#fff;}",
      "#lab-flashcards .fc-boxes{display:grid;grid-template-columns:repeat(6,1fr);gap:.4rem;align-items:end;height:90px;margin:.4rem 0 .2rem;}",
      "#lab-flashcards .fc-bar{background:var(--md-primary-fg-color);border-radius:4px 4px 0 0;min-height:2px;}",
      "[data-md-color-scheme='slate'] #lab-flashcards .fc-bar{background:#9fa8da;}",
      "#lab-flashcards .fc-bar.fc-new{background:var(--md-default-fg-color--lighter);}",
      "#lab-flashcards .fc-boxlabels{display:grid;grid-template-columns:repeat(6,1fr);gap:.4rem;font-size:.6rem;text-align:center;opacity:.8;}",
      "#lab-flashcards .fc-done{text-align:center;padding:1.5rem;}"
    ].join("\n"));

    var store = S.store("flashcards-v1");
    var state = store.get({}) || {};
    var cards = CARDS.map(function (c) { return { cat: c[0], q: c[1], a: c[2], id: cardId(c[1]) }; });
    var cats = [];
    cards.forEach(function (c) { if (cats.indexOf(c.cat) < 0) cats.push(c.cat); });
    var queue = [], current = null, flipped = false, session = { reviewed: 0, right: 0 }, cram = false;

    var catSel = S.el("select", { "aria-label": "Category" });
    catSel.appendChild(S.el("option", { value: "", text: "All categories (" + cards.length + ")" }));
    cats.forEach(function (c) {
      var n = cards.filter(function (x) { return x.cat === c; }).length;
      catSel.appendChild(S.el("option", { value: c, text: c + " (" + n + ")" }));
    });
    catSel.addEventListener("change", function () { cram = false; buildQueue(); });

    var resetBtn = S.button("Reset progress", function () {
      if (!window.confirm("Reset all flashcard progress? This cannot be undone.")) return;
      state = {}; store.set(state); session = { reviewed: 0, right: 0 }; cram = false; buildQueue();
    }, "sd-secondary");
    var ctl = S.el("div", { class: "sd-controls" }, [S.el("label", {}, ["Deck ", catSel]), resetBtn]);

    var cardBox = S.el("div", { class: "fc-card", tabindex: "0", role: "button", "aria-live": "polite" });
    cardBox.addEventListener("click", function () { if (current && !flipped) flip(); });
    var flipBtn = S.button("Show answer (Space)", function () { flip(); });
    var againBtn = S.button("Again (1)", function () { grade(false); }, "fc-again");
    var gotBtn = S.button("Got it (2)", function () { grade(true); }, "fc-got");
    var actions = S.el("div", { class: "fc-actions" }, [flipBtn, againBtn, gotBtn]);
    var stats = S.el("div", { class: "sd-grid" });
    var boxes = S.el("div", { class: "fc-boxes", role: "img", "aria-label": "Cards per Leitner box" });
    var boxLabels = S.el("div", { class: "fc-boxlabels" });

    root.appendChild(ctl);
    root.appendChild(cardBox);
    root.appendChild(actions);
    root.appendChild(stats);
    root.appendChild(S.el("div", { class: "sd-stat-label", text: "Cards per Leitner box (current deck)" }));
    root.appendChild(boxes);
    root.appendChild(boxLabels);

    root.addEventListener("keydown", function (e) {
      var tag = (e.target && e.target.tagName) || "";
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || (tag === "BUTTON" && (e.key === " " || e.key === "Enter"))) return;
      if (e.key === " " || e.key === "Enter") { e.preventDefault(); if (current && !flipped) flip(); }
      else if (flipped && (e.key === "1" || e.key === "a" || e.key === "A")) { e.preventDefault(); grade(false); }
      else if (flipped && (e.key === "2" || e.key === "g" || e.key === "G")) { e.preventDefault(); grade(true); }
    });

    function deck() { var c = catSel.value; return cards.filter(function (x) { return !c || x.cat === c; }); }

    function buildQueue() {
      var now = Date.now(), d = deck();
      var due = d.filter(function (c) { return cram || isDue(state, c.id, now); });
      var rand = S.rng(Math.floor(now / DAY) ^ 0x5bd1e995);
      // seen cards first (lowest box first), then new cards in a shuffled order
      var seen = due.filter(function (c) { return state[c.id]; }).sort(function (a, b) { return state[a.id].box - state[b.id].box; });
      var fresh = due.filter(function (c) { return !state[c.id]; });
      for (var i = fresh.length - 1; i > 0; i--) { var j = Math.floor(rand() * (i + 1)); var t = fresh[i]; fresh[i] = fresh[j]; fresh[j] = t; }
      queue = seen.concat(fresh);
      next();
    }

    function next() {
      current = queue.shift() || null;
      flipped = false;
      render();
    }

    function flip() {
      if (!current) return;
      flipped = true;
      render();
      cardBox.focus();
    }

    function grade(ok) {
      if (!current || !flipped) return;
      answer(state, current.id, ok, Date.now());
      store.set(state);
      session.reviewed++;
      if (ok) session.right++;
      else queue.splice(Math.min(queue.length, 4), 0, current);   // see it again soon in this session
      next();
      cardBox.focus();
    }

    function nextDueText() {
      var d = deck(), soon = Infinity;
      d.forEach(function (c) { if (state[c.id] && state[c.id].due < soon) soon = state[c.id].due; });
      if (!isFinite(soon)) return "";
      var ms = soon - Date.now();
      return ms <= 0 ? "Some cards are due now." : "Next card due in " + S.fmtDuration(ms / 1000) + ".";
    }

    function render() {
      while (cardBox.firstChild) cardBox.removeChild(cardBox.firstChild);
      if (!current) {
        cardBox.appendChild(S.el("div", { class: "fc-done" }, [
          S.el("div", { class: "fc-q", text: "All caught up for this deck." }),
          S.el("p", { text: nextDueText() + " Come back later, pick another deck, or review everything now." }),
          S.button("Review all cards in this deck", function () { cram = true; buildQueue(); })
        ]));
        flipBtn.disabled = true; againBtn.disabled = true; gotBtn.disabled = true;
      } else {
        var st = state[current.id];
        cardBox.appendChild(S.el("div", { class: "fc-meta" }, [
          S.el("span", { text: current.cat }),
          S.el("span", { text: st ? "Box " + st.box + " · seen " + st.seen + "×" : "New card" }),
          S.el("span", { text: queue.length + " more in this session" + (cram ? " (review all)" : "") })
        ]));
        cardBox.appendChild(S.el("div", { class: "fc-q", text: current.q }));
        if (flipped) cardBox.appendChild(S.el("div", { class: "fc-a", text: current.a }));
        else cardBox.appendChild(S.el("div", { class: "fc-hint", text: "Answer in your head first, then click the card or press Space." }));
        flipBtn.disabled = flipped; againBtn.disabled = !flipped; gotBtn.disabled = !flipped;
      }
      cardBox.setAttribute("aria-label", current ? (flipped ? "Answer shown" : "Question card") : "No cards due");
      renderStats();
    }

    function renderStats() {
      var d = deck(), now = Date.now(), counts = [0, 0, 0, 0, 0, 0], dueNow = 0, mastered = 0;
      d.forEach(function (c) {
        var s = state[c.id];
        counts[s ? s.box : 0]++;
        if (isDue(state, c.id, now)) dueNow++;
        if (s && s.box === 5) mastered++;
      });
      while (stats.firstChild) stats.removeChild(stats.firstChild);
      function stat(l, v) { return S.el("div", { class: "sd-stat" }, [S.el("div", { class: "sd-stat-label", text: l }), S.el("div", { class: "sd-stat-value", text: v })]); }
      stats.appendChild(stat("Due now", String(dueNow)));
      stats.appendChild(stat("New (unseen)", String(counts[0])));
      stats.appendChild(stat("Mastered (box 5)", mastered + " / " + d.length));
      stats.appendChild(stat("This session", session.reviewed + " reviewed" + (session.reviewed ? " · " + Math.round(session.right / session.reviewed * 100) + "% right" : "")));
      var max = Math.max(1, Math.max.apply(null, counts));
      while (boxes.firstChild) boxes.removeChild(boxes.firstChild);
      while (boxLabels.firstChild) boxLabels.removeChild(boxLabels.firstChild);
      counts.forEach(function (n, b) {
        boxes.appendChild(S.el("div", { class: "fc-bar" + (b === 0 ? " fc-new" : ""), style: "height:" + Math.max(2, n / max * 90) + "px", title: n + " cards" }));
        boxLabels.appendChild(S.el("div", { text: (b === 0 ? "new" : "box " + b) + " · " + n }));
      });
    }

    buildQueue();
  });
})();
