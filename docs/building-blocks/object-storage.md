# Object & Blob Storage

!!! abstract "In one minute"
    Object storage keeps immutable blobs addressed by a flat key in a bucket, with metadata, over
    HTTP. It gives up in-place updates, POSIX semantics and low latency in exchange for near-infinite
    capacity, very high durability (S3 is designed for eleven nines) and the lowest cost per byte of
    any online storage. Internally it separates a **metadata service** (key to location) from
    **data nodes** (the bytes), and protects bytes with replication or **erasure coding**. Clients
    should upload and download **directly** to the store using presigned URLs and multipart
    uploads, with a CDN in front for hot reads. Use it for anything big, immutable and
    write-once-read-many: media, backups, logs, data lakes, ML datasets.

## Why it matters

Every system with user content (photos, video, attachments, exports) has a blob problem, and the
wrong answer is expensive: blobs in a relational database bloat backups and replication; blobs on
a shared file server become a single point of failure and a capacity ceiling. Object storage
has become the default persistence layer underneath everything else, too: data lakes (Parquet on
S3), Kafka and Pulsar tiered storage, database backups, and even databases whose storage engine
writes directly to object storage. Understanding its consistency, request-rate and cost model is
table stakes for a principal engineer.

## Core ideas

### Block versus file versus object

| | Block storage | File storage | Object storage |
|---|---|---|---|
| Abstraction | Fixed-size blocks on a virtual disk | Hierarchical files and directories (POSIX) | Immutable objects in a flat namespace |
| Access | Attached to one host, filesystem on top | NFS/SMB, shared by many hosts | HTTP API (`PUT`, `GET`, `DELETE`, `LIST`) |
| Update model | Overwrite any block | Overwrite/append bytes, rename, lock | Replace the whole object (or compose parts) |
| Latency | Sub-millisecond (local NVMe) to ~1 ms (network SSD) | Milliseconds | Tens of ms first byte for standard tiers |
| Scale | Tens of TB per volume | Hundreds of TB per filesystem | Effectively unlimited (exabytes) |
| Cost (relative) | Highest | High | Lowest |
| Examples | AWS EBS, GCP Persistent Disk | AWS EFS, Google Filestore, NetApp | Amazon S3, Google Cloud Storage, Azure Blob, Ceph RGW, SeaweedFS |
| Use for | Databases, VM boot disks | Shared home dirs, legacy apps, HPC | Media, backups, data lakes, logs, static assets |

### The object model

- **Bucket**: a namespace with policy (region, access control, versioning, lifecycle, encryption).
- **Key**: an arbitrary string such as `users/42/avatars/2026-12-01.jpg`. The `/` is just a
  character; "folders" are an illusion created by `LIST` with a prefix and delimiter.
- **Object**: the bytes plus **system metadata** (size, ETag, content type, storage class,
  last-modified) and **user metadata** (`x-amz-meta-*` headers, small key-value pairs).
- **Versioning**: when enabled, every overwrite creates a new version and a delete inserts a
  *delete marker* instead of erasing data. Essential protection against accidental deletes and
  ransomware, combined with object lock (write-once-read-many retention).
- **Immutability**: you never modify bytes in place; you write a new object (or version). This is
  what makes caching, replication and erasure coding simple.

### Consistency: S3 is strongly consistent (since December 2020)

Until late 2020, S3 offered read-after-write consistency for new objects but only eventual
consistency for overwrites, deletes and `LIST`, which forced tools like EMRFS Consistent View and
S3Guard to maintain a side index in DynamoDB. On 1 December 2020 AWS announced that
[S3 delivers strong read-after-write consistency automatically](https://aws.amazon.com/about-aws/whats-new/2020/12/amazon-s3-now-delivers-strong-read-after-write-consistency-automatically-for-all-applications/)
for `GET`, `PUT` and `LIST` on all objects, at no extra cost. Werner Vogels described how they did
it in [Diving Deep on S3 Consistency](https://www.allthingsdistributed.com/2021/04/s3-strong-consistency.html):
a replicated, strongly consistent "witness" tracks the latest write per object so the metadata
cache can tell when its entry is stale.

What it still does **not** give you: multi-object transactions, atomic rename of a "directory",
or locking between concurrent writers to the same key (last writer wins, though S3 now supports
[conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)
with `If-None-Match` and `If-Match` for compare-and-set style patterns). Google
Cloud Storage and Azure Blob Storage are also strongly consistent for object operations.

## How it works under the hood

### Architecture: metadata service versus data nodes

```mermaid
flowchart TB
    C["Client"] --> FE["API front end<br/>auth, routing, throttling"]
    FE --> MD["Metadata service<br/>bucket and key to placement"]
    MD --> MDB[("Partitioned metadata store<br/>sorted by key")]
    FE --> DN1["Data node A<br/>fragments"]
    FE --> DN2["Data node B<br/>fragments"]
    FE --> DN3["Data node C<br/>fragments"]
    BG["Background services<br/>repair, scrub, GC, lifecycle"] --> DN1
    BG --> MDB
```

- **Front end**: stateless HTTP servers. Authenticate (SigV4), authorize (bucket policy, IAM),
  rate-limit per prefix, and orchestrate the write.
- **Metadata service**: maps `(bucket, key, version)` to a placement (which data nodes hold which
  fragments, plus checksums). It is a partitioned, sorted, strongly consistent key-value store,
  range-partitioned by key so that `LIST prefix` is a range scan. This is the hardest part to scale
  and the part that defines consistency.
- **Data nodes**: dumb, dense storage servers that store chunks/fragments, often in large append-only
  volume files (the Haystack idea: avoid one filesystem inode per object).
- **Background services**: **scrubbers** read data and verify checksums to catch silent corruption;
  **repair** rebuilds lost fragments after disk or node failure; **garbage collection** reclaims
  deleted data; **lifecycle** transitions objects between classes.

**Write path**: the front end streams bytes, splits them into chunks, erasure-codes each chunk,
writes fragments to data nodes in distinct failure domains, waits for enough acks, and only then
commits the metadata entry. The metadata commit is the linearization point: before it, the object
does not exist; after it, every reader sees it. **Read path**: look up placement, fetch enough
fragments (or one replica), verify checksums, stream to the client.

### Durability: replication versus erasure coding

**Replication** stores N full copies. Simple, fast to read and repair, but 3x storage overhead.

**Erasure coding** splits data into \( k \) data fragments and computes \( m \) parity fragments
(Reed-Solomon, written RS(k, m)). Any \( k \) of the \( k + m \) fragments can reconstruct the data.

| Scheme | Storage overhead | Failures tolerated | Repair cost for one lost fragment | Read cost |
|---|---|---|---|---|
| 3x replication | 3.0x | 2 | Copy 1 fragment-size of data | Read 1 copy |
| RS(6, 3) | 1.5x | 3 | Read 6 fragments | Read 6 fragments (or 1 if a systematic fragment covers the range) |
| RS(10, 4) | 1.4x | 4 | Read 10 fragments | Read up to 10 fragments |
| RS(10, 4) + cross-region XOR (f4-style) | about 2.1x | 4 per region + a whole region | Higher | Higher |

RS(10, 4) tolerates **more** failures than 3x replication at **less than half** the storage. The costs:
reconstructing a lost fragment requires reading 10 others (repair network traffic), small-object
reads touch many nodes, and encoding uses CPU. That is why systems commonly keep **hot, recent data
replicated** and **erasure-code it once it cools** (Facebook's f4 warm storage did exactly this),
and why codes such as Azure's Local Reconstruction Codes reduce the fragments needed for repair.

#### Durability math (simplified)

Assume independent disk failures with annual failure rate 2% and a 24-hour repair window.
Probability that a given disk fails within one repair window:

$$
p \approx 0.02 \times \frac{1}{365} \approx 5.5 \times 10^{-5}
$$

**3x replication.** Data is lost if, after one copy fails, the other 2 fail before repair.
First-failure events per object per year: \( 3 \times 0.02 = 0.06 \). Then:

$$
P_{\text{loss/yr}} \approx 0.06 \times p^2 = 0.06 \times 3.0 \times 10^{-9} \approx 1.8 \times 10^{-10}
$$

about 9.7 nines.

**RS(10, 4).** Data is lost if, after one fragment fails, 4 of the remaining 13 fail in the window.
First-failure events: \( 14 \times 0.02 = 0.28 \). Then:

$$
P_{\text{loss/yr}} \approx 0.28 \times \binom{13}{4} p^4 = 0.28 \times 715 \times 9.2 \times 10^{-18} \approx 1.8 \times 10^{-15}
$$

about 14.7 nines, at 1.4x instead of 3x storage.

!!! warning "Real durability is dominated by correlated failures"
    The independent-failure model is optimistic. Real data loss comes from correlated events:
    a rack or power domain going down, a bad firmware batch, an operator deleting the wrong thing,
    a software bug that corrupts all replicas identically. Hence fragments spread across racks
    and availability zones, slow software rollouts per zone, end-to-end checksums, continuous
    scrubbing, versioning and object lock. Eleven nines is a design target that includes all of
    these, not just disk math.

### Multipart upload

Large objects are uploaded in parts: `CreateMultipartUpload`, then `UploadPart` many times (in
parallel, each part retryable independently), then `CompleteMultipartUpload` with the list of part
ETags. On S3, parts are 5 MiB to 5 GiB, up to 10,000 parts per upload, and objects can be up to
50 TB (raised from 5 TB in
[December 2025](https://aws.amazon.com/about-aws/whats-new/2025/12/amazon-s3-maximum-object-size-50-tb)).

Benefits: parallelism (saturate bandwidth with 8-16 concurrent parts), resumability (a dropped
connection costs one part, not the whole upload) and the ability to start uploading before the
total size is known. Gotcha: incomplete multipart uploads are billed until aborted; add a
lifecycle rule to abort them after a few days.

### Presigned URLs and direct-to-storage upload

Never proxy large uploads through your application servers: a fleet of API servers streaming
4 GB videos is paying for bandwidth, memory and connection slots it does not need. Instead, the API
authorizes the upload and hands the client a **presigned URL**: a URL with an expiring signature
that grants exactly one operation on exactly one key.

```mermaid
sequenceDiagram
    participant U as Client app
    participant API as Upload API
    participant S3 as Object store
    participant Q as Event queue
    participant W as Processing worker
    U->>API: POST /uploads with size and type
    API->>API: authz, quota check, choose key
    API-->>U: upload id and presigned part URLs, 15 min expiry
    par parallel parts
        U->>S3: PUT part 1 via presigned URL
        U->>S3: PUT part 2 via presigned URL
    end
    U->>API: POST /uploads/id/complete with part ETags
    API->>S3: CompleteMultipartUpload
    S3-->>Q: ObjectCreated event
    Q->>W: process object
    W->>W: virus scan, transcode, thumbnails
    W->>API: mark media READY
```

Design notes:

- The **key is chosen by the server** (`uploads/{uuid}`), never by the client, to prevent
  overwriting other users' objects and path tricks.
- Constrain the signature: content type, maximum size (POST policies support content-length
  ranges), short expiry (minutes).
- Treat the uploaded object as **untrusted** until processed: scan, validate type by content, strip
  metadata (EXIF location), then move or mark it as ready. Serve originals only after that.
- Downloads use the same trick: presigned `GET` URLs or, better for public-ish content, signed CDN
  URLs/cookies so the CDN can cache.

### Storage classes and lifecycle policies

Object stores price by **storage**, **requests**, **retrieval** and **egress**. Colder classes are
cheaper to store and more expensive to read. Approximate S3 list prices in us-east-1, December 2026 (check the
[current pricing page](https://aws.amazon.com/s3/pricing/) before relying on them):

| Class | Storage $/GB-month (approx.) | Retrieval | Minimum duration | Use for |
|---|---|---|---|---|
| Express One Zone | 0.11 | Per-GB fee | 1 hour | Single-digit ms latency in one AZ; much cheaper requests, so it suits many small reads and writes |
| Standard | 0.023 | None | None | Hot data, frequently read |
| Standard-IA | 0.0125 | Per-GB fee | 30 days | Read about monthly or less; backups needing fast restore |
| Glacier Instant Retrieval | 0.004 | Higher per-GB fee | 90 days | Rarely read, milliseconds access (old photos) |
| Glacier Flexible Retrieval | about 0.0036 | Minutes to hours | 90 days | Archives |
| Glacier Deep Archive | about 0.001 | Hours | 180 days | Compliance, 7-10 year retention |
| Intelligent-Tiering | Tiered automatically + monitoring fee | None | None | Unknown or changing access patterns |

**Lifecycle reasoning, worked example.** A photo service stores 2 PB. Access logs show 90% of
reads hit photos younger than 30 days, and photos older than a year are read less than once a year.

- All Standard: 2,000,000 GB x $0.023 = **$46K/month**.
- Policy: Standard for 30 days, Standard-IA to 1 year, Glacier Instant Retrieval after. If 5% of
  bytes are under 30 days, 25% between 30 days and 1 year, and 70% older:
  \( 100{,}000 \times 0.023 + 500{,}000 \times 0.0125 + 1{,}400{,}000 \times 0.004 \)
  \( = 2{,}300 + 6{,}250 + 5{,}600 = \$14{,}150 \)/month, a 3x reduction, minus retrieval fees.

Watch the traps: per-object transition request fees (transitioning a billion tiny objects costs
real money), minimum billable object sizes in IA classes (small objects are billed as 128 KB),
and minimum storage durations (deleting a Deep Archive object after 10 days still bills 180).

### The small-files problem

Object stores are optimized for objects from hundreds of KB to GB. Billions of tiny objects hurt:

- **Request cost dominates**: at roughly $0.005 per 1,000 PUTs, writing 10 billion 1 KB objects costs
  about $50K in requests, while storing all 10 TB costs about $230/month.
- **Metadata dominates**: each object is a metadata entry of a few hundred bytes; the metadata tier,
  not the disks, becomes the bottleneck.
- **Analytics slow down**: a query engine listing and opening a million small files spends its time
  on per-request latency, not reading data.

Fixes: batch small records into larger files (aim for roughly 128 MB-1 GB Parquet files in a data
lake, with compaction jobs), pack small blobs into container files with an index (Haystack's
approach), or keep tiny values in a key-value store and reserve object storage for large ones.

### CDN fronting

For user-facing reads, put a [CDN](cdn.md) in front of the bucket. The bucket becomes the origin;
edges serve cached copies close to users, with lower latency and usually lower egress cost. Use
origin access control so the bucket is not public, long cache TTLs with **content-addressed or
versioned keys** (`avatar/42/v7.jpg` or a hash) instead of purging, and signed URLs or cookies for
private content. An origin shield (a mid-tier cache) collapses cache misses from hundreds of edges
into one origin request.

### Key naming and request-rate scaling

S3 scales request throughput **per prefix**: each partitioned prefix supports at least
[3,500 PUT/COPY/POST/DELETE and 11,000 GET/HEAD requests per second](https://docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance.html),
and S3 automatically splits busy prefixes, so throughput grows with the number of prefixes you spread
load across. Scaling up takes time, so a sudden jump to 50K RPS on one prefix sees `503 Slow Down`
errors while partitions split. Practical rules:

- Spread hot workloads across many prefixes: `logs/{shard 00-ff}/2026/12/26/...` rather than
  everything under one date prefix.
- Older advice to randomize the leading characters of keys is no longer required for S3, but
  spreading load across prefixes still matters for very high request rates.
- Use exponential backoff with jitter on 503s; SDKs do this by default.
- Design key layouts around your `LIST` access patterns (by tenant, by date), since `LIST` is a
  prefix range scan paginated at 1,000 keys per call.

## Trade-offs

| Decision | Option A | Option B | When to choose |
|---|---|---|---|
| Blob location | In the database (BYTEA/BLOB) | Object store + pointer in DB | DB only for small blobs (KB) needing transactional coupling; object store otherwise |
| Redundancy | Replication | Erasure coding | Replication for hot/small/latency-sensitive; EC for large and cooling data |
| Upload path | Through API servers | Presigned direct upload | Direct for anything over a few MB; through API only if you must transform inline |
| Public delivery | Bucket URLs | CDN with signed URLs | CDN for anything user-facing at scale |
| Tiering | Manual lifecycle rules | Intelligent-Tiering | Manual when access patterns are known; automatic when they are not and objects exceed 128 KB |
| Self-host vs cloud | Ceph, SeaweedFS or Garage on your hardware | S3/GCS/Azure | Self-host for on-prem constraints or massive steady-state volume; cloud otherwise |

**A warning about MinIO.** It was the default answer for self-hosted S3-compatible storage for years,
and many tutorials still use it. Its [open-source repository](https://github.com/minio/minio) was
archived in April 2026 and is no longer maintained; the README points to the vendor's commercial
product. Plan a migration for existing deployments.

**Beyond blobs.** Object storage is absorbing neighbouring jobs.
[S3 Vectors](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-vectors.html) stores embeddings
and answers similarity queries in about 100 ms to under a second, which suits large, rarely queried
collections (see [Search](search.md)).
[S3 Files](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-files.html) exposes a bucket as a
shared file system for tools that need file semantics.

## Numbers to remember

- S3 durability design target: **99.999999999%** (11 nines) for most classes.
- S3 per-prefix request rates: **3,500 writes/s and 11,000 reads/s** (raised from 5,500 in Nov 2026), scaling with prefixes.
- Multipart: **5 MiB-5 GiB** parts, **10,000** parts max; max object **50 TB** (5 TB before Dec 2025).
- First-byte latency of standard object storage: typically **tens of ms**;
  [single-zone express tiers](https://docs.aws.amazon.com/AmazonS3/latest/userguide/directory-bucket-high-performance.html)
  offer single-digit ms at roughly 5x the storage price.
- RS(10, 4): **1.4x** overhead, tolerates 4 lost fragments. 3x replication: 3.0x, tolerates 2.
- Storage price ladder (S3, approx.): **$0.023 to $0.0125 to $0.004 to about $0.001** per GB-month.

## Failure modes and gotchas

- **Accidental deletion or overwrite**: enable versioning and lifecycle-expire noncurrent versions;
  use object lock for backups.
- **Public bucket leaks**: block public access at the account level; serve via CDN with origin access
  control.
- **Runaway costs**: abandoned multipart uploads, noncurrent versions never expired, small-object
  transition fees, cross-region egress.
- **Hot prefix 503s** during traffic spikes; spread prefixes and back off.
- **Assuming filesystem semantics**: "rename a directory" is a copy plus delete of every object, not
  atomic, and slow for millions of objects.
- **Event delivery is at-least-once** and not always ordered: object-created notifications can be
  duplicated, so processing must be idempotent (key on bucket, key and version ID or ETag).
- **Regional outage**: a bucket lives in one region; for disaster recovery, use cross-region
  replication (asynchronous, so a small RPO) and fail reads over.

## In the real world

- **Amazon S3**: the strong-consistency launch is described in
  [AWS's announcement](https://aws.amazon.com/about-aws/whats-new/2020/12/amazon-s3-now-delivers-strong-read-after-write-consistency-automatically-for-all-applications/)
  and [Werner Vogels's deep dive](https://www.allthingsdistributed.com/2021/04/s3-strong-consistency.html).
- **Facebook Haystack** packed billions of photos into large volume files to cut per-photo metadata
  I/O: [Finding a needle in Haystack (OSDI 2010)](https://www.usenix.org/legacy/event/osdi10/tech/full_papers/Beaver.pdf).
- **Facebook f4** moved warm blobs to RS(10,4) with cross-region XOR, reducing effective replication:
  [f4: Facebook's Warm BLOB Storage System (OSDI 2014)](https://www.usenix.org/conference/osdi14/technical-sessions/presentation/muralidhar).
- **Microsoft Azure** introduced Local Reconstruction Codes to cut repair cost:
  [Erasure Coding in Windows Azure Storage (USENIX ATC 2012)](https://www.usenix.org/conference/atc12/technical-sessions/presentation/huang).

!!! tip "Principal's lens"
    Object storage is where cost architecture lives. Storage is cheap; **requests, retrievals,
    cross-region replication and egress** are what surprise you, so model them before launch and put
    per-bucket cost dashboards next to the latency ones. Make keys **content-addressed or versioned**
    from day one, because it makes CDN caching, deduplication and safe overwrites trivial and is
    painful to retrofit across billions of objects. Treat lifecycle and retention rules as code,
    reviewed like schema changes: a mistaken expiration rule is a mass-deletion incident that no
    replica will save you from. Finally, the bucket layout is an organizational boundary: per-team
    or per-tenant buckets (or prefixes with distinct IAM) make access audits, cost attribution and
    data-deletion requests tractable.

## Interview angle

Object storage appears in almost every media design (photos, video, file sync) and as a full
problem ([design S3](../case-studies/object-store.md)). Strong answers:

- Store bytes in object storage and **metadata in a database**, with clear ownership of each.
- Use **presigned direct uploads** and multipart for large files; process asynchronously on the
  object-created event.
- Put a **CDN** in front and use immutable, versioned keys.
- For a "design S3" question: separate metadata and data planes, explain erasure coding with
  overhead math, consistency via the metadata commit, repair and scrubbing.
- Mention lifecycle tiering with a cost estimate.

Sample questions:

1. Design the upload path for a video platform where users upload files up to 20 GB from mobile.
2. Design an S3-like object store; how do you achieve 11 nines of durability?
3. Your storage bill doubled last month while stored bytes grew 10%. Where do you look?
4. Why is erasure coding not used for all data?
5. How would you serve private images to millions of users with low latency?

## Check yourself

??? question "Why does RS(10,4) survive more failures than 3x replication with less storage?"
    Each RS(10,4) stripe has 14 fragments and needs any 10, so it survives 4 losses; storage is
    14/10 = 1.4x. Replication survives 2 losses at 3x. The price is paid elsewhere: repair reads 10
    fragments to rebuild one, reads of small ranges may touch many nodes, and encoding costs CPU.

??? question "A client finishes a PUT and immediately LISTs the prefix. On S3 today, will it see the object?"
    Yes. Since December 2020, S3 provides strong read-after-write consistency for GET, PUT and LIST.
    Before that, LIST was eventually consistent, which is why Hadoop-era tooling kept a consistent
    side index.

??? question "Why should the server, not the client, choose the object key for uploads?"
    A client-chosen key lets a malicious user overwrite someone else's object or write into
    privileged prefixes, and makes keys collide. A server-generated key (UUID, or tenant-scoped path)
    plus a presigned URL scoped to exactly that key and a short expiry enforces authorization.

??? question "You have 5 billion 2 KB thumbnails. What is wrong with storing each as an object?"
    Request costs (billions of PUTs and GETs), metadata overhead per object, minimum billable sizes in
    infrequent-access tiers, and slow listing all dominate. Pack thumbnails into large volume files
    with an index (Haystack style), store them in a key-value store, or at least keep them in Standard
    class and serve through a CDN.

??? question "Your lifecycle rule moves everything to Deep Archive after 30 days. What can go wrong?"
    Deep Archive retrieval takes hours, so any user-facing read of an older object fails or stalls;
    there is a 180-day minimum billing duration; per-object transition fees on many small objects may
    exceed the savings; and restores at scale are slow and costly. Base tiering on measured access
    patterns, not age alone.

## Further reading

- [Amazon S3 strong consistency announcement (Dec 2020)](https://aws.amazon.com/about-aws/whats-new/2020/12/amazon-s3-now-delivers-strong-read-after-write-consistency-automatically-for-all-applications/)
- [Diving Deep on S3 Consistency (Werner Vogels)](https://www.allthingsdistributed.com/2021/04/s3-strong-consistency.html)
- [S3 performance design patterns](https://docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance.html)
- [S3 storage classes](https://aws.amazon.com/s3/storage-classes/)
- [Finding a needle in Haystack (OSDI 2010)](https://www.usenix.org/legacy/event/osdi10/tech/full_papers/Beaver.pdf)
- [f4: Facebook's Warm BLOB Storage System (OSDI 2014)](https://www.usenix.org/conference/osdi14/technical-sessions/presentation/muralidhar)
- [Erasure Coding in Windows Azure Storage (USENIX ATC 2012)](https://www.usenix.org/conference/atc12/technical-sessions/presentation/huang)
- Related: [Object Store case study](../case-studies/object-store.md), [CDN & Edge](cdn.md),
  [File Sync case study](../case-studies/file-sync.md)
