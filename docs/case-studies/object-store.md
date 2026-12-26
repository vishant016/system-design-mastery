# Design an Object Store (S3-like)

!!! abstract "The problem in one minute"
    Design a service that stores hundreds of petabytes in billions of immutable objects behind a
    simple HTTP API (`PUT`, `GET`, `LIST`, `DELETE`), with eleven-nines durability, strong read-after-write
    consistency and a cost per gigabyte low enough that customers keep everything forever. The design
    splits cleanly into two very different systems: a **metadata service** (small records, high QPS,
    strongly consistent, sorted for listing) and a **data plane** (huge bytes, erasure coded across disks
    and availability zones, repaired continuously). The core trade-off is **storage overhead vs durability
    vs repair cost**: erasure coding cuts raw capacity from 3x to ~1.5x but makes every repair read many
    fragments over the network, so durability becomes a race between disk failures and repair bandwidth.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
| --- | --- | --- |
| Object size distribution? | Bytes to terabytes; median ~50 KB, mean ~200 KB per PUT, a long tail of multi-GB objects | Small objects need packing; large ones need multipart |
| Data volume? | ~100 PB logical today, ~100 billion objects, growing ~100 PB/year | Capacity planning, metadata scale |
| Request rates? | Peak 100K PUT/s and 1M GET/s across the region | Metadata QPS, disk IOPS |
| Mutability? | Objects are immutable; overwrite creates a new version or replaces atomically | No in-place updates; simplifies replication |
| Consistency? | Strong read-after-write for PUT, DELETE and LIST | Metadata must be linearizable |
| Durability / availability targets? | Designed for 11 nines of annual durability; 99.99% availability | Erasure coding, placement, repair |
| Failure domains? | Must survive the loss of an entire availability zone (AZ) | Placement constraints |
| Features? | Versioning, multipart upload, lifecycle expiry, server-side encryption | Data model |
| Out of scope? | Cross-region replication details, storage classes and archival tiers, query-in-place | Keeps the core focused |

## 2. Requirements

**Functional**

- Buckets and keys: `PUT`, `GET` (with byte ranges), `HEAD`, `DELETE`, `LIST` by prefix with a delimiter.
- Multipart upload for large objects: initiate, upload parts in parallel (up to 10,000 parts), complete, abort.
- Versioning: every PUT creates a version; DELETE creates a delete marker; read any version.
- Conditional requests (`If-Match`, `If-None-Match`) for optimistic concurrency.
- Integrity: client-supplied checksums verified end to end.

**Non-functional**

- **Durability:** designed for 99.999999999% per object per year.
- **Availability:** 99.99% for reads and writes; survive one AZ loss without data loss.
- **Consistency:** after a successful PUT or DELETE, every subsequent GET and LIST reflects it.
- **Latency:** first byte in tens of milliseconds for small objects; throughput limited by the client's
  network for large ones.
- **Cost:** raw storage overhead ≤ ~1.5x logical; repair and scrubbing traffic budgeted, not incidental.

## 3. Back-of-the-envelope estimates

**Ingress.** 30K PUT/s average × 200 KB = **6 GB/s** (peak ~20 GB/s at 100K PUT/s). Per day:
\( 6 \text{ GB/s} \times 10^5 \text{ s} = 600 \text{ TB/day} \). With roughly half overwritten or deleted
over time, net growth is ~300 TB/day ≈ 100 PB/year, which matches the stated growth.

**Raw capacity.** With Reed-Solomon RS(6,3) (6 data + 3 parity fragments, 1.5x overhead):

$$
100 \text{ PB} \times 1.5 = 150 \text{ PB raw used} \Rightarrow 150 / 0.7 \approx 215 \text{ PB installed at 70\% fill}
$$

At 20 TB per HDD: **~10,750 disks** (~300 dense servers with 36 disks each). With 3x replication
instead, you would install ~430 PB: twice the disks, power and floor space. That difference is the
business case for erasure coding.

**Metadata.** Each object version needs ~1 KB (key up to ~1 KB but ~100 B typical, version id, size,
checksums, owner, ACL reference, timestamps, and a manifest pointing to data). For 100 billion objects:
\( 10^{11} \times 1 \text{ KB} = 100 \text{ TB} \), or **300 TB on SSD** with 3 replicas. If each
metadata partition (a consensus group) holds ~30 GB, that is **~3,300 partitions**.

**Metadata QPS.** 1M GET/s plus 100K PUT/s plus LISTs. GETs need a metadata lookup each (cacheable only
with care, because of strong consistency; see 7.2). Spread over 3,300 partitions, ~300 reads/s and ~30
writes/s on average per partition; the real problem is **skew** (one hot prefix), not the average.

**Disk IOPS: the hidden bottleneck.** A small object (≤ 1 MB) lives inside one data fragment, so a GET
that misses cache costs ~1 random disk read. A 7,200 RPM HDD does ~100–200 random IOPS.
If 60% of 1M GET/s miss caches:

$$
\frac{600{,}000 \text{ IOPS}}{150 \text{ IOPS/disk}} = 4{,}000 \text{ busy disks}
$$

That is 37% of the fleet doing nothing but small random reads, before repair and scrubbing traffic.
Large dense disks have **more capacity per IOPS** every generation, so a hot-data cache tier (RAM/SSD)
and careful placement of hot objects are part of the core design, not an optimization.

## 4. API design

```http
PUT /photos/2026/12/26/cat.jpg HTTP/1.1
Host: my-bucket.objects.example.com
Content-Length: 482113
x-checksum-crc32c: 3fGx8w==
If-None-Match: *                    # create only if absent (optional)

200 OK
ETag: "9b2cf535f27731c974343645a3985328"
x-version-id: 3HL4kqtJlcpXroDTDmJ.rmSpXd3dIbrHY
```

```http
GET /photos/2026/12/26/cat.jpg?versionId=3HL4kq... HTTP/1.1
Range: bytes=0-65535

206 Partial Content
```

```http
GET /?list-type=2&prefix=photos/2026/12/&delimiter=/&max-keys=1000&continuation-token=eyJrIjoi... HTTP/1.1

200 OK
{ "contents": [{"key": "photos/2026/12/26/cat.jpg", "size": 482113, "etag": "...", "last_modified": "..."}],
  "common_prefixes": ["photos/2026/12/25/", "photos/2026/12/26/"],
  "is_truncated": true, "next_continuation_token": "eyJrIjoicGhvdG9zLzIwMjYvMTIvMjYvZG9nLmpwZyJ9" }
```

| Operation | Request | Notes |
| --- | --- | --- |
| Initiate multipart | `POST /key?uploads` | Returns `upload_id` |
| Upload part | `PUT /key?partNumber=7&uploadId=...` | Parts are independent, retryable, parallel; returns part ETag |
| Complete | `POST /key?uploadId=...` with `[(partNumber, etag)]` | Atomic metadata commit; object becomes visible |
| Abort | `DELETE /key?uploadId=...` | Parts become garbage; lifecycle rules abort stale uploads |
| Delete | `DELETE /key` | Versioned bucket: inserts a delete marker; else removes the key |

## 5. Data model

The metadata separates **names** (what the user sees) from **placement** (where bytes live), with an
indirection layer so that repair and rebalancing never touch the object records.

```mermaid
erDiagram
    BUCKET ||--o{ OBJECT_VERSION : "contains"
    OBJECT_VERSION ||--|{ MANIFEST_SEGMENT : "described by"
    MANIFEST_SEGMENT }o--|| EXTENT : "points into"
    EXTENT ||--|{ FRAGMENT : "erasure coded into"
    BUCKET {
        string bucket_id PK
        string name
        string owner
        boolean versioning
    }
    OBJECT_VERSION {
        string bucket_id PK
        string object_key PK
        string version_id PK
        bigint size
        string etag
        string checksum
        boolean delete_marker
        timestamp created_at
    }
    MANIFEST_SEGMENT {
        string version_id FK
        int seq
        string extent_id FK
        bigint offset
        bigint length
    }
    EXTENT {
        string extent_id PK
        string state
        bigint size
        string ec_scheme
    }
    FRAGMENT {
        string extent_id FK
        int index
        string node_id
        string disk_id
        string crc32c
    }
```

| Table | Key | Store | Access pattern |
| --- | --- | --- | --- |
| Object versions | `(bucket, key, version_id DESC)` | Range-partitioned, consensus-replicated KV (Spanner- or Raft-group-style) | Point lookup of latest version; ordered prefix scans for LIST |
| Manifests | `version_id, seq` | Same partition as the object row (co-located) | Read with the object |
| Extents and fragments | `extent_id` | Separate placement service, hash-partitioned | Read on GET; updated by repair, rebalancing, GC |

**Why sorted, range-partitioned metadata?** `LIST prefix=photos/2026/` is a range scan. Hash
partitioning would scatter keys and turn every LIST into a fan-out to all partitions. The cost of range
partitioning is **hot ranges** (all writes to `logs/2026-12-26/...` hit one partition), solved by
automatic splitting on load (section 7.5).

**Why extents?** Packing many small objects into large append-only **extents** (Haystack's "needles in a
volume" idea) means per-object overhead is one manifest entry, not 9 fragments on 9 disks. Erasure coding a
4 KB object directly would create 9 tiny fragments, each costing a disk seek and an index entry.

## 6. High-level design

```mermaid
flowchart TB
    Client["Clients / SDKs"] --> LB["Load balancers"]
    LB --> FE["Front-end fleet<br/>auth, routing, streaming, EC encode"]
    FE --> Cache["Hot object cache<br/>RAM / SSD"]
    FE --> MD["Metadata service<br/>range partitions, Raft groups"]
    FE --> PL["Placement service<br/>extent to fragments"]
    subgraph AZ1["AZ 1"]
        DN1["Storage nodes<br/>fragments 0-2"]
    end
    subgraph AZ2["AZ 2"]
        DN2["Storage nodes<br/>fragments 3-5"]
    end
    subgraph AZ3["AZ 3"]
        DN3["Storage nodes<br/>fragments 6-8"]
    end
    FE --> DN1
    FE --> DN2
    FE --> DN3
    Repair["Repair and rebalancer"] --> PL
    Scrub["Scrubbers on every node"] --> Repair
    GC["Garbage collector<br/>and extent compactor"] --> MD
    GC --> PL
```

**Write path (small object).** The front end authenticates, streams the body while computing checksums,
appends it to an **open extent** that is replicated 3 ways across AZs (erasure coding needs a full stripe,
which a 50 KB object does not fill), waits for all 3 appends to be durable, then **commits the metadata
row** in the key's partition. Only after the commit does the PUT return 200, and only then is the object
visible. When the extent reaches its size limit (say 1 GB), it is **sealed** and a background job
erasure codes it into RS(6,3) fragments across the 3 AZs and deletes the temporary replicas. Many large
systems use this "replicate while open, erasure code once sealed" approach (Azure Storage seals extents
before erasure coding them; Facebook's f4 moves sealed warm data from replicated to EC storage).

**Write path (large object).** Front ends encode stripes on the fly and write fragments directly to
storage nodes; multipart parts are written independently and stitched together at completion.

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant FE as Front end
    participant S1 as Extent replica AZ1
    participant S2 as Extent replica AZ2
    participant S3 as Extent replica AZ3
    participant MD as Metadata partition leader
    C->>FE: PUT bucket/key (482 KB, crc32c)
    FE->>FE: authenticate, verify checksum while streaming
    par append to open extent in 3 AZs
        FE->>S1: append(extent 77, bytes)
        FE->>S2: append(extent 77, bytes)
        FE->>S3: append(extent 77, bytes)
    end
    S1-->>FE: durable at offset 9.1 MB
    S2-->>FE: durable
    S3-->>FE: durable
    FE->>MD: commit version v9 (manifest extent 77 offset len)
    MD->>MD: Raft replicate to quorum, apply
    MD-->>FE: committed
    FE-->>C: 200 OK, ETag, version id
    Note over S1,S3: Later, sealed extent 77 is erasure coded RS(6,3) and replicas dropped
```

If the front end dies after appending but before committing, the bytes are **orphans**: unreferenced
space that the garbage collector reclaims later. No reader ever sees a partial object, because
visibility is defined by the metadata commit.

**Read path.**

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant FE as Front end
    participant MD as Metadata service
    participant PL as Placement service
    participant D as Storage nodes
    C->>FE: GET bucket/key
    FE->>MD: latest version of key (linearizable read)
    MD-->>FE: v9, manifest extent 77 offset 9.1 MB len 482 KB
    FE->>PL: fragments of extent 77
    PL-->>FE: fragment 2 on node 41 disk 7 (plus parity locations)
    FE->>D: read range from data fragment 2
    alt healthy and fast
        D-->>FE: bytes plus stored crc
    else slow or failed after hedge timeout
        FE->>D: read 6 other fragments of the stripe
        D-->>FE: fragments
        FE->>FE: reconstruct with RS decode
    end
    FE->>FE: verify checksum
    FE-->>C: 200 OK, stream body
```

Because the code is **systematic** (data fragments hold the original bytes), a healthy read is a plain
range read from one fragment; decoding happens only when a fragment is missing or slow (a
**degraded read**). Hedging the slow case keeps tail latency bounded.

## 7. Deep dives

### 7.1 Erasure coding, placement and durability math

**Options.**

| Scheme | Raw overhead | Tolerates | Single-fragment repair reads | Notes |
| --- | --- | --- | --- | --- |
| 3x replication | 3.0x | 2 lost copies | 1 copy | Simple, fast repair, fast small reads |
| RS(6,3) | 1.5x | Any 3 lost fragments | 6 fragments | 3 per AZ across 3 AZs survives an AZ loss |
| RS(10,4) | 1.4x | Any 4 | 10 | Cheaper, but cannot spread across 3 AZs and survive an AZ loss |
| LRC(12,2,2) (Azure) | 1.33x | Any 3, and many 4-failure patterns | 6 (local group) | Local parities cut repair reads in half vs RS(12,4) |

**AZ-aware placement.** To survive the loss of one of 3 AZs, no AZ may hold more than \( m \) of the
\( k + m \) fragments. With equal spreading, \( (k+m)/3 \le m \), so \( m \ge k/2 \). RS(6,3) with 3
fragments per AZ just satisfies it: losing an AZ leaves exactly 6 fragments, enough to read. Note what
that means: **during an AZ outage, every stripe has zero remaining redundancy**. A permanent AZ loss
forces reconstruction of one third of all fragments from the other two AZs, a massive repair. Some
designs choose more parity or keep a second, cheaper copy to reduce that risk; you pay in overhead.

Within an AZ, fragments go to different racks, power domains and disks, chosen pseudo-randomly
(CRUSH-style placement or a placement service) so that repair load spreads over the whole fleet.

**Durability math (simplified, independent failures).** Assume a 2% annual failure rate (AFR) per disk
and a 6-hour window to detect and repair a lost fragment. The probability that a given disk fails within
the window:

$$
p = 0.02 \times \frac{6}{8{,}760} \approx 1.4 \times 10^{-5}
$$

For RS(6,3), data is lost if, after one fragment's disk fails, 3 of the other 8 fail before repair:

$$
P(\text{loss per first failure}) \approx \binom{8}{3} p^3 = 56 \times 2.6 \times 10^{-15} \approx 1.4 \times 10^{-13}
$$

First failures happen at a rate of \( 9 \times 0.02 = 0.18 \) per stripe-year, so the annual loss
probability per stripe is about \( 2.6 \times 10^{-14} \): roughly **13 nines**. The same math for 3x
replication: \( 3 \times 0.02 \times \binom{2}{2} p^2 \approx 1.1 \times 10^{-11} \), roughly **11 nines**,
at twice the storage.

Two lessons. First, loss probability scales with \( p^{m} \), so **repair time is the biggest lever**:
stretch the window from 6 to 24 hours and RS(6,3) loses about 64x more (\( 4^3 \)). Second, the real
world is dominated by what this model ignores: **correlated failures** (a bad batch of drives, a
firmware bug, a power event), software bugs and operator error. That is why published targets say
"designed for 11 nines" with margin over the independent-failure math, and why the defenses in 7.4
(scrubbing, checksums, careful deployments) matter as much as the code parameters.

### 7.2 Metadata: strong consistency at high QPS

The metadata service is where strong consistency is decided. Requirements: linearizable per-key
reads and writes (read-after-write), ordered scans for LIST, and conditional writes (`If-None-Match`).

**Design:** the key space of each bucket is split into ranges; each range is a **Raft group** with 3
replicas across AZs (see [consensus](../distributed/consensus.md)). The leader holds a lease and serves
linearizable reads locally without a quorum round trip while the lease is valid; writes go through the
log. A PUT commit is a single-row conditional write: `insert version v9 for (bucket, key)`, plus updating
the "latest version" pointer, atomically in one partition.

**Caching metadata without breaking consistency.** Front ends would love to cache "key → latest
version", but a cached entry can be stale after an overwrite. Options: no cache for the latest-version
lookup (pay the QPS); cache with a cheap **version check** against the partition leader (a tiny read
that confirms the cached version is still current); or route all reads for a key through the same
front-end shard that also sees its writes. S3 moved from eventual to strong read-after-write consistency
in December 2020 without a price or performance change, which shows that the problem is solvable with
care in the metadata and caching layers.

**Placement metadata** (extent → fragments) is deliberately separate: an object's manifest points to an
`extent_id`, never to disks. Repair moves fragments by updating one extent record, without touching the
millions of object rows that reference it.

### 7.3 Listing, versioning and multipart

**LIST** is a range scan in the sorted key index starting at `prefix` (or after the continuation
token's last key). With `delimiter=/`, keys sharing the next path segment collapse into one
`common_prefix`, and the scan **skips ahead** to the end of that sub-prefix instead of reading every key
under it. Results are capped at 1,000 per page; the continuation token encodes the last key returned
(sign it so clients cannot forge scans into other tenants' ranges). A LIST that spans multiple
partitions walks them in key order.

**Versioning.** Version ids sort in reverse time order within a key so "latest" is the first row. A
`DELETE` without a version id inserts a **delete marker** (a version with no data), so GET returns 404
but older versions remain. Lifecycle rules expire noncurrent versions after N days, feeding the garbage
collector. In unversioned buckets, an overwrite replaces the latest pointer and the old version becomes
garbage immediately.

**Multipart.** `initiate` creates an upload record. Each part is stored as its own data (with its own
checksum and ETag), invisible to readers. `complete` validates the part list and commits **one object
version whose manifest lists the parts' extents in order**: no data is copied. Incomplete uploads hold
storage indefinitely, so lifecycle rules abort them after a configured number of days. The completed
object's ETag is not an MD5 of the whole object; clients that need whole-object integrity should send a
full-object checksum.

### 7.4 Integrity: checksums, scrubbing and bit rot

Disks, controllers, memory and networks all corrupt data occasionally, silently. Defense in depth:

1. **End-to-end checksums.** The client sends a checksum (CRC32C, CRC64, SHA-256); the front end
   verifies it while streaming and stores it. Every hop (front end → storage node) re-verifies. A
   corruption anywhere is detected before the PUT is acknowledged.
2. **Per-fragment checksums** stored with each block on disk and checked on **every read**; a mismatch
   turns into a degraded read plus a repair ticket.
3. **Background scrubbing.** Every node continuously reads all its data at a throttled rate and checks
   checksums, so that cold data nobody reads is verified too. Size the cycle: a 20 TB disk scrubbed in
   14 days needs \( 20 \text{ TB} / (14 \times 86{,}400 \text{ s}) \approx 17 \text{ MB/s} \), a sustainable
   background load for an HDD that streams ~200 MB/s.
4. **Metadata audits.** Periodically cross-check that every manifest points to live extents and every
   extent is referenced, catching bugs in GC or repair before they destroy data.
5. **Safe deployments.** Most large-scale data loss stories are software bugs. Roll out storage-node
   changes one AZ at a time with long bake times, and prefer formal methods and extensive testing for
   the storage engine. AWS has published on using lightweight formal methods for S3's ShardStore.

### 7.5 Repair bandwidth, garbage collection and hot objects

**Repair bandwidth.** A failed 20 TB disk holds ~20 TB of fragments. With RS(6,3), rebuilding each lost
fragment reads 6 others: **120 TB read and 20 TB written**. Two placement strategies:

| | Fixed disk groups (RAID-like) | Declustered placement (fragments spread pseudo-randomly) |
| --- | --- | --- |
| Who rebuilds | One replacement disk receives everything | Thousands of disks each rebuild a small share |
| Time to repair 20 TB at 200 MB/s on one target | ~28 hours | Minutes to an hour, limited by throttling |
| Durability effect | Long window, high \( p \) | Short window, low \( p \) |

At 10,750 disks and 2% AFR, ~0.6 disks fail per day, generating ~70 TB/day of repair reads, two thirds
of it cross-AZ. Repair is a **permanent** background workload with its own network budget; it must be
throttled so it does not hurt foreground latency, and prioritized by risk (stripes that lost 2 fragments
repair before stripes that lost 1). LRC codes reduce repair reads for the common single-failure case.

**Garbage collection.** Deleted objects, overwritten versions, aborted multipart uploads and orphaned
appends all leave dead bytes inside extents. A GC pipeline:

1. Scan metadata to compute the live byte ranges per extent (mark).
2. For extents whose live ratio falls below a threshold (say 60%), copy live data to a new extent,
   update the affected manifests, then delete the old extent (compaction, like an
   [LSM tree](../building-blocks/databases-nosql.md)).
3. Never delete data younger than a **grace period** longer than the longest in-flight write, so a PUT
   that appended bytes but has not committed yet cannot lose its data.

GC directly trades CPU and I/O against wasted capacity: compacting at 60% live wastes up to 40% of an
extent; compacting at 90% live rewrites data much more often.

**Hot objects.** A viral object can receive 100K GET/s, all on the disk holding one fragment.
Mitigations: the front-end cache tier (RAM/SSD) absorbs repeated reads, with **request coalescing** so a
cache miss triggers one backend read; extra replicas of hot extents on SSD; and a [CDN](../building-blocks/cdn.md)
for public content. Hot metadata ranges are split automatically; S3 documents that each partitioned prefix
supports at least 3,500 write and 11,000 read requests per second and that it scales prefixes gradually,
returning 503 Slow Down while it does, which is why clients must retry with backoff.

## 8. Scaling and evolution

| Stage | Scale | Shape | What breaks first |
| --- | --- | --- | --- |
| v1 | 100 TB, 100M objects | Metadata in one replicated SQL database; files on a few storage servers with 3x replication | Metadata DB size and write rate; LIST on a huge bucket |
| v2 | 10 PB, 10B objects | Range-partitioned metadata on Raft groups; extents for small objects; 3x replication across AZs | Disk cost (3x); repair storms after a rack loss |
| v3 | 100 PB+, 100B objects | Erasure coding of sealed extents; declustered placement; scrubbing; hot-object cache tier; automatic range splits | IOPS per TB on large disks; cross-AZ repair bandwidth; GC debt |
| v4 | Exabytes, many regions | Storage classes (hot, infrequent, archive) with different codes and media; cross-region replication as a feature; cell-based regional deployments | Organizational: hundreds of microservices, safe deployments, cost per GB |

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
| --- | --- | --- | --- |
| Disk failure | Fragments lost; stripes at reduced redundancy | Node health, I/O errors, scrubber | Declustered repair, prioritized by stripe risk |
| Storage node or rack loss | Many fragments unavailable at once | Heartbeats | Placement spreads fragments across racks; degraded reads; repair after a grace period (avoid repairing transient reboots) |
| AZ loss | One third of fragments unavailable; zero redundancy left | AZ health | 3-per-AZ placement keeps data readable; pause risky operations; repair if the loss is permanent |
| Silent corruption (bit rot) | Wrong bytes served if undetected | Checksums on read, scrubbing | Reconstruct from other fragments; never serve without a checksum match |
| Metadata partition leader failure | Writes to that key range stall for seconds | Raft election | Fast elections, lease expiry; clients retry with backoff |
| Hot prefix | 503s on one range | Per-partition throttling metrics | Automatic split; key naming guidance |
| Front end dies mid-PUT | Orphaned bytes, client sees an error | Client retries | Atomic visibility via metadata commit; GC orphans |
| GC bug deletes live data | Permanent loss | Metadata/data audits, canary checks | Grace periods, soft-delete (tombstone and delay physical deletion), staged rollouts |
| Repair traffic starves foreground | Latency spikes | Network and disk utilization | Throttling, separate QoS classes, schedule bulk repair off-peak when risk allows |
| Correlated drive batch failure | Many simultaneous failures | AFR per model and batch | Mix drive models and batches across each stripe's placement |
| Metadata and data disagree | 404s or leaked capacity | Audits | Reconciliation jobs, never trust a single index |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | When to switch |
| --- | --- | --- | --- |
| Redundancy | RS(6,3) across 3 AZs for sealed extents, 3x replication while open | 3x replication everywhere | Small, hot, latency-critical data where IOPS and repair speed matter more than capacity |
| Code family | Reed-Solomon | LRC | When repair bandwidth dominates cost (wide stripes) |
| Metadata store | Range-partitioned Raft groups | Hash-partitioned KV (Dynamo-style) | If you do not need ordered LIST or strong consistency |
| Small objects | Packed into extents | One file per object on a filesystem | Never at scale: per-file metadata and inode overhead dominate (Haystack's lesson) |
| Consistency | Strong read-after-write | Eventual (S3 before 2020) | Simpler caching, but pushes complexity to every client |
| Visibility | Metadata commit as the single linearization point | Data and metadata written together in 2PC | 2PC adds latency and coupling without improving correctness here |
| Media | HDD for bulk, SSD/RAM for metadata and hot objects | All-flash | When IOPS per TB, not capacity, drives cost |

See [object and blob storage](../building-blocks/object-storage.md) for the building-block view and
[GFS](../papers/gfs-mapreduce.md) for the ancestor of the chunk-server design.

!!! tip "Principal's lens"
    - **Durability is an operational property, not a coding parameter.** The math says 13 nines; bugs,
      bad deployments and correlated hardware failures decide the real number. Invest in audits,
      scrubbing, staged rollouts and formal methods for the storage engine.
    - **Repair bandwidth and GC are permanent workloads.** Budget them like customer traffic, with
      their own SLOs (time to restore redundancy, GC debt in PB) and capacity plans.
    - **IOPS per TB keeps falling** as drives grow. The design must keep hot data off the slow tier;
      otherwise every new drive generation makes performance worse.
    - **The API is forever.** Once customers depend on a behavior (key naming, LIST order, consistency,
      ETag semantics), you cannot change it. S3's move to strong consistency was valuable precisely
      because it removed a long-standing source of client bugs without breaking anyone.
    - **Indirection buys operability.** Object → extent → fragment indirection lets you re-encode,
      move, compact and repair data without touching customer-visible metadata. That flexibility is
      what lets a storage system evolve for decades.

## 11. Interview follow-ups

??? question "Why not store each object as a file on a replicated filesystem?"
    At 100 billion objects, per-file metadata (inodes, directory entries) and per-file disk seeks dominate.
    Facebook's Haystack paper describes exactly this: several disk operations per photo read just for
    filesystem metadata. Packing objects into large extents keeps the per-object cost to one index entry
    and one read.

??? question "How do you guarantee read-after-write consistency?"
    Visibility is defined by the metadata commit, which goes through a Raft group for the key's range.
    Reads go to the range leader (holding a lease) or validate any cached entry against it. Data is
    written durably before the commit, so once the commit is visible the bytes are guaranteed to exist.

??? question "Walk through the durability math for RS(6,3) and explain what dominates."
    With a 2% AFR and a 6-hour repair window, a disk fails within the window with probability ~1.4e-5. Loss
    requires 3 more of the 8 remaining fragments to fail during repair: 56 × p³ ≈ 1.4e-13 per first failure,
    times 0.18 first failures per stripe-year ≈ 2.6e-14. Repair time enters cubed, so faster repair
    (declustering) is the main lever; correlated failures and bugs dominate reality.

??? question "How does LIST work with millions of keys under a prefix and a delimiter?"
    Range scan in the sorted index starting at the prefix; on encountering a key with the delimiter after
    the prefix, emit a common prefix and seek past all keys sharing it. Page at 1,000 entries with a
    continuation token holding the last key. Range partitioning keeps prefixes contiguous; automatic
    splitting handles hot ranges.

??? question "What happens when an entire AZ is lost permanently?"
    With 3 fragments per AZ, all stripes stay readable from the remaining 6 fragments but have zero
    redundancy. Repair must regenerate one third of all fragments using cross-AZ reads, which takes days
    at petabyte scale; prioritize by risk, throttle foreground impact, and consider temporarily raising
    protection for the most valuable data. This is the scenario that justifies more parity or extra copies
    for some storage classes.

??? question "How do you delete data safely?"
    Deletion is logical first (metadata row removed or delete marker), physical later. GC computes live
    ranges from metadata, compacts extents below a live-ratio threshold, and respects a grace period
    longer than any in-flight write. Audits compare metadata and data before and after GC changes, and new
    GC code rolls out slowly with soft-deletes that can be undone.

??? question "A single object is getting 200K GET/s. What do you do?"
    Serve it from the front-end cache with request coalescing so one backend read serves all concurrent
    misses; add SSD replicas of its extent; and if it is public, put a CDN in front. The metadata row is
    equally hot, so cache it with version validation or rely on leader leases for cheap local reads.

## References

- Amazon S3 — [Strong read-after-write consistency announcement (2020)](https://aws.amazon.com/blogs/aws/amazon-s3-update-strong-read-after-write-consistency/), [FAQs (durability design)](https://aws.amazon.com/s3/faqs/), [Performance guidelines](https://docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance.html), [Multipart upload overview](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpuoverview.html)
- Andy Warfield — [Building and operating a pretty big storage system called S3](https://www.allthingsdistributed.com/2023/07/building-and-operating-a-pretty-big-storage-system.html)
- Bornholt et al. — [Using lightweight formal methods to validate a key-value storage node in Amazon S3 (SOSP 2021)](https://www.amazon.science/publications/using-lightweight-formal-methods-to-validate-a-key-value-storage-node-in-amazon-s3)
- Beaver et al. — [Finding a needle in Haystack: Facebook's photo storage (OSDI 2010)](https://www.usenix.org/conference/osdi10/finding-needle-haystack-facebooks-photo-storage)
- Muralidhar et al. — [f4: Facebook's Warm BLOB Storage System (OSDI 2014)](https://www.usenix.org/conference/osdi14/technical-sessions/presentation/muralidhar)
- Huang et al. — [Erasure Coding in Windows Azure Storage (USENIX ATC 2012)](https://www.usenix.org/conference/atc12/technical-sessions/presentation/huang)
- Weil et al. — [CRUSH: Controlled, Scalable, Decentralized Placement of Replicated Data (SC 2006)](https://ceph.io/assets/pdfs/weil-crush-sc06.pdf)
- Backblaze — [Hard drive test data (real-world annualized failure rates)](https://www.backblaze.com/cloud-storage/resources/hard-drive-test-data)

**Related pages on this site:** [Object and blob storage](../building-blocks/object-storage.md) ·
[GFS and MapReduce](../papers/gfs-mapreduce.md) · [Consensus](../distributed/consensus.md) ·
[Partitioning](../building-blocks/partitioning.md) · [Replication](../building-blocks/replication.md) ·
[CDN and edge](../building-blocks/cdn.md) · [File sync and storage](file-sync.md) ·
[Video streaming](video-streaming.md) · [Distributed message queue (tiered storage)](distributed-message-queue.md) ·
[Availability lab](../labs/availability.md)
