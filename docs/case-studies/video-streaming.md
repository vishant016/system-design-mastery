# Design a Video Streaming Platform (YouTube / Netflix)

!!! abstract "The problem in one minute"
    Users upload videos, and the platform makes them playable on any device, on any network, anywhere
    on Earth, with playback starting in about a second and no rebuffering. Two very different systems
    hide behind that sentence. The **upload and processing side** is a write-once, compute-heavy batch
    pipeline: accept multi-gigabyte files over unreliable networks, then turn each one into dozens of
    encoded renditions. The **playback side** is a read-dominated bandwidth problem measured in tens to
    hundreds of terabits per second, solved almost entirely by CDNs, segment-based adaptive bitrate
    streaming and popularity-aware caching. Metadata, search and view counts are comparatively small but
    have their own hot-key traps. The decisive economics are egress bandwidth and storage, not servers.

## 1. Clarify the problem

The questions you ask in the first five minutes determine which half of the system you spend your time
on. A YouTube-style design (user-generated content, enormous long tail) and a Netflix-style design
(curated catalog, every title watched heavily) diverge sharply.

| Question | Why it matters | Assumed answer |
|---|---|---|
| User-generated uploads, or a curated catalog? | UGC means a huge long tail of rarely watched videos and an upload pipeline at massive scale | UGC (YouTube-like), but we borrow Netflix ideas for the head of the distribution |
| How many daily active viewers, and how long do they watch? | Drives egress bandwidth, the dominant cost | 1B DAU, about 30 minutes per day |
| How much video is uploaded? | Drives transcoding compute and storage growth | 500 hours of video per minute |
| Which devices and networks? | Determines codecs, ladder rungs, DRM, protocol (HLS vs DASH) | Phones on cellular, TVs on broadband, browsers; all must work |
| Live streaming in scope? | Live changes latency targets and the segment pipeline entirely | Out of scope (VOD only); mention the deltas at the close |
| Maximum upload size and duration? | Chunked/resumable upload design | Up to 256 GB or 12 hours |
| How fast must an upload become watchable? | Whether to publish progressively (low rungs first) | First playable rendition within minutes for typical videos |
| Global audience? | Multi-region origin, CDN footprint, compliance | Yes, global |
| DRM and content protection? | Adds license servers and per-segment encryption | Required for premium content, optional for UGC |

## 2. Requirements

**Functional**

- Upload a video (resumable, large files), with title, description, tags, visibility.
- Process the video into multiple resolutions, bitrates and codecs; generate thumbnails.
- Stream a video with adaptive bitrate on any supported device; support seeking.
- Browse and search video metadata; show view counts, likes and comments.
- Creator sees processing status and analytics.

**Non-functional**

- **Playback start latency** (time to first frame) under about 1–2 s at p90; **rebuffer ratio** under 0.5% of watch time.
- **Availability** of playback 99.99%; upload and processing can tolerate 99.9% (retries are invisible to viewers).
- **Durability** of originals: effectively never lose an upload (11 nines object durability class).
- **Scalability**: tens of millions of concurrent streams, viral spikes of 100x on a single video.
- **Cost efficiency**: egress per GB and storage per PB-month are the primary optimization targets.

**Out of scope**: live streaming, recommendations ranking, monetization/ads, comments system internals,
copyright matching (we mention where it plugs in).

## 3. Back-of-the-envelope estimates

### Playback (the read side)

- Views: 1B DAU × 5 videos/day = 5 × 10⁹ views/day → \( 5 \times 10^9 / 10^5 = 50{,}000 \) view starts/s average, ~150K/s at peak.
- Watch time: 1B × 30 min = 3 × 10¹⁰ minutes/day. Average concurrency = total watch-minutes / minutes per day:

$$
\text{concurrent streams} \approx \frac{3 \times 10^{10}}{1440} \approx 2.1 \times 10^{7}
$$

  About 21M concurrent streams on average; with a 2.5× evening peak, roughly 50M.
- Bandwidth at an average delivered bitrate of 3 Mbps (a blend of phones at 1 Mbps and TVs at 8–15 Mbps):

$$
2.1 \times 10^{7} \times 3\ \text{Mbps} \approx 63\ \text{Tbps average}, \quad \sim 150\ \text{Tbps peak}
$$

- Daily egress: 1B × 1,800 s × 3 Mbps / 8 = 1B × 675 MB ≈ **675 PB/day**.
- Segment requests: with 4-second segments, each stream fetches 0.25 segments/s → 21M × 0.25 ≈ **5M segment requests/s** average. No origin can serve that; the CDN must absorb > 99% of it.

### Upload and processing (the write side)

- 500 hours/minute × 1,440 = **720,000 hours of video per day** ≈ 8.3 hours of video per second.
- Originals at an average of ~10 Mbps (4.5 GB/hour): 720K × 4.5 GB ≈ **3.2 PB/day of originals**.
- Renditions: an H.264 ladder of 240p/360p/480p/720p/1080p sums to roughly 0.4 + 0.8 + 1.5 + 3 + 5 ≈ 10.7 Mbps; adding a second codec (VP9 or AV1) at ~60% of the bitrate brings the total to ~17 Mbps ≈ 7.7 GB per hour of video → **~5.5 PB/day** of renditions if every video gets every rendition.
- Total growth ≈ 8.7 PB/day ≈ **3.2 EB/year** at naive full replication of the ladder. This single number justifies most of the storage deep dive: you cannot afford to store every rendition of every video in hot storage with 3× replication.
- Transcoding compute: assume encoding the full H.264 ladder costs ~5 CPU-hours per hour of 1080p input, and a modern codec such as AV1 costs 5–10× more per rung. H.264 alone: 720K × 5 = 3.6M CPU-hours/day = **150K cores busy around the clock**. Encoding everything in AV1 would multiply that several times — which is why advanced codecs are applied only to videos that earn it (see deep dive 7.2).
- Upload ingress: 3.2 PB/day / 10⁵ s ≈ 32 GB/s ≈ **260 Gbps** average ingress. Large, but more than two orders of magnitude (~240×) below the 63 Tbps of egress.

### Metadata

- Video records: 720K hours/day at an average length of 10 minutes ≈ 4.3M new videos/day ≈ 1.6B/year. At ~2 KB per record (title, description, tags, rendition pointers), that is ~3 TB/year — small enough for a sharded relational store.
- Metadata reads: every view start reads the video record and manifest pointer: ~50K–150K QPS, highly cacheable.

!!! info "The shape of the problem"
    Egress (675 PB/day) is ~200× the upload volume. Every architectural decision on the read side is about
    moving bytes closer to viewers and reducing bytes per minute watched. Every decision on the write side
    is about not spending compute and storage on videos nobody will watch.

You can play with these assumptions in the [estimation calculator lab](../labs/estimation-calculator.md).

## 4. API design

Uploads use a **two-step, presigned, resumable** flow: the API server never touches video bytes.

```http
POST /v1/uploads
Authorization: Bearer <token>
Content-Type: application/json

{ "filename": "trip.mov", "size_bytes": 8589934592, "content_type": "video/quicktime",
  "sha256": "<optional whole-file hash>", "title": "Iceland trip", "visibility": "private" }

201 Created
{ "upload_id": "up_8f2c", "video_id": "v_Qw3e9", "part_size_bytes": 16777216,
  "parts": [ { "part_number": 1, "url": "https://upload.example.com/...signed..." }, ... ],
  "expires_at": "2026-12-27T10:00:00Z" }
```

```http
PUT https://upload.example.com/<bucket>/<key>?partNumber=17&uploadId=...&X-Signature=...
Content-Length: 16777216
<bytes>

200 OK
ETag: "a54357aff0632cce46d942af68356b38"
```

```http
POST /v1/uploads/up_8f2c/complete
{ "parts": [ { "part_number": 1, "etag": "..." }, ... ] }

202 Accepted
{ "video_id": "v_Qw3e9", "status": "PROCESSING" }

GET /v1/uploads/up_8f2c          -> which parts are already committed (for resume)
GET /v1/videos/v_Qw3e9           -> metadata, status, available renditions
GET /v1/videos/v_Qw3e9/playback  -> { "manifest_url": "https://cdn.example.com/v_Qw3e9/master.m3u8?token=...",
                                       "drm_license_url": "...", "cdn_hint": "edge-fra-3" }
POST /v1/videos/v_Qw3e9/views    -> { "session_id": "...", "position_s": 30 }   (heartbeat, batched)
GET /v1/search?q=iceland&cursor=... -> ranked list of video summaries
```

Design notes:

- The playback API returns a **signed manifest URL**, not video bytes. The token is short-lived and scoped to the video, so the CDN can authorize requests without calling back to the origin.
- View reporting is a **heartbeat** (for example at 30 s of watch time), not a single "view" call, so the backend can apply a definition of a view and detect abuse.
- `GET /uploads/{id}` lets a client resume after a crash or network change by asking which parts the server already has. This mirrors how S3 multipart upload and the [tus protocol](https://tus.io/) work.

## 5. Data model

| Entity | Key | Main fields | Store | Why |
|---|---|---|---|---|
| Video | `video_id` | owner_id, title, description, status, duration, visibility, created_at | Sharded relational DB (by `video_id`), e.g. MySQL/[Vitess](https://vitess.io/) | Transactional status changes, modest size, secondary indexes per shard |
| Rendition | (`video_id`, `codec`, `resolution`) | bitrate, storage_tier, object_prefix, segment_count | Same shard as Video | Always read with the video; co-locate |
| Upload session | `upload_id` | video_id, size, part_size, committed parts bitmap, expires_at | Key-value store with TTL | High churn, short-lived, simple lookups |
| Processing job | `job_id` | video_id, DAG state, task attempts | Workflow engine's store | Needs durable state machine semantics |
| Original and segments | object key `/{video_id}/{rendition}/{seg_no}.m4s` | bytes | Object storage | Immutable blobs, cheap, durable, CDN-friendly |
| View counters | `video_id` | approximate count, last batch offset | Sharded counter store (wide-column) | Write-heavy increments, read by key |
| Search index | `video_id` | text fields, tags, popularity signals | Inverted index cluster | Full-text relevance |

Two decisions worth defending out loud:

1. **Bytes never go in the database.** Video segments are immutable objects addressed by a deterministic key; the database only stores pointers and status. See [object storage](../building-blocks/object-storage.md).
2. **Shard by `video_id`, not `owner_id`.** Reads are overwhelmingly "fetch this video"; a channel with 100K videos would make an owner-sharded partition hot. A secondary index (owner_id → video_ids) is maintained asynchronously for channel pages. See [partitioning](../building-blocks/partitioning.md).

## 6. High-level design

```mermaid
flowchart LR
    C["Client<br/>app or browser"]
    API["API gateway<br/>+ upload/playback services"]
    UPL["Upload endpoint<br/>presigned multipart"]
    RAW["Object store<br/>originals bucket"]
    Q["Event log<br/>upload-complete topic"]
    ORCH["Transcode orchestrator<br/>DAG workflow"]
    WRK["Encoder fleet<br/>spot/preemptible VMs"]
    SEG["Object store<br/>segments + manifests"]
    META["Metadata DB<br/>sharded by video_id"]
    SRCH["Search index"]
    CDN["CDN edge + ISP caches"]
    SHIELD["Origin shield<br/>regional mid-tier"]
    VIEW["View events<br/>stream processor"]

    C -->|"1. create upload"| API
    C -->|"2. PUT parts"| UPL
    UPL --> RAW
    RAW -->|"3. complete event"| Q
    Q --> ORCH
    ORCH --> WRK
    WRK -->|"segments"| SEG
    ORCH -->|"status, renditions"| META
    META -->|"CDC"| SRCH
    C -->|"4. playback request"| API
    API --> META
    C -->|"5. manifest + segments"| CDN
    CDN -->|"miss"| SHIELD
    SHIELD -->|"miss"| SEG
    C -->|"6. heartbeats"| VIEW
    VIEW --> META
```

**Write path.** The client asks the API for an upload session and receives presigned part URLs. It
uploads parts in parallel directly to object storage, retrying individual parts on failure. On
completion, the object store (or the complete-upload call) emits an event. The transcode orchestrator
consumes it, validates the file (probe container, duration, codecs, malware and policy checks), splits it
into segments, fans out encode tasks to a fleet of preemptible workers, assembles renditions and
manifests, writes them to the segments bucket and flips the video status to `READY` (or `PARTIALLY_READY`
when low rungs finish first). Change data capture from the metadata DB updates the search index.

**Read path.** The player calls the playback API, which checks visibility and entitlements, picks a CDN
(or returns a ranked list), and returns a signed manifest URL. The player fetches the master manifest,
chooses a starting rendition, and requests segments from the nearest edge. Misses go to a regional
**origin shield** (so N edges missing simultaneously produce one origin fetch, not N), then to object
storage. The player continually measures throughput and buffer level and switches renditions per segment.

```mermaid
sequenceDiagram
    participant P as Player
    participant API as Playback API
    participant E as CDN edge
    participant S as Origin shield
    participant O as Segment store
    P->>API: GET playback for video v1
    API-->>P: signed master manifest URL + DRM license URL
    P->>E: GET master.m3u8
    E-->>P: list of variant playlists by bandwidth and codec
    P->>E: GET 720p playlist
    E-->>P: segment list
    loop every segment
        P->>E: GET 720p segment n
        alt edge hit
            E-->>P: segment bytes
        else edge miss
            E->>S: GET segment n
            alt shield hit
                S-->>E: segment bytes
            else shield miss
                S->>O: GET object
                O-->>S: bytes
                S-->>E: bytes
            end
            E-->>P: segment bytes
        end
        Note over P: measure throughput and buffer, maybe switch rung
    end
```

## 7. Deep dives

### 7.1 Uploading multi-gigabyte files reliably

A 20 GB upload from a phone on a train will fail at least once. Three properties make uploads robust:

1. **Chunking.** The file is split into fixed parts (8–64 MB). Each part is uploaded, checksummed and acknowledged independently. A failure costs one part, not the file. Parallel parts (4–8 at a time) saturate high-latency links that a single TCP stream cannot fill.
2. **Resumability.** The server keeps the upload session (committed parts, expiry). After a crash, the client asks "which parts do you have?" and continues. Session state lives in a TTL'd key-value store; abandoned sessions are garbage-collected along with their parts (S3-style multipart uploads accrue storage cost until aborted — set a lifecycle rule).
3. **Presigned URLs.** The API server issues time-limited, scope-limited URLs that authorize writing exactly one part of one object. Bytes flow client → object store (or an upload edge close to the user), bypassing your application tier entirely. Your API fleet sizes for ~50 requests per upload, not 260 Gbps.

Part size is a trade-off: small parts mean cheap retries but more requests and more per-part overhead
(S3 caps a multipart upload at 10,000 parts, so a 256 GB file needs parts of at least ~26 MB). A common
policy is `part_size = max(8 MB, ceil(size / 9,000))`.

An upload edge — accepting bytes at a nearby point of presence and forwarding over the provider's
backbone — measurably helps users far from the storage region because TCP throughput is bounded by
window/RTT. This is the same idea as S3 Transfer Acceleration.

### 7.2 The transcoding pipeline as a DAG

Transcoding is a directed acyclic graph, not a single job:

```mermaid
flowchart TB
    IN["Original in object store"]
    PROBE["Probe + validate<br/>container, codecs, duration"]
    POLICY["Policy checks<br/>malware, content ID"]
    SPLIT["Split at keyframes<br/>into GOP-aligned chunks"]
    subgraph ENC["Parallel encode tasks"]
        E1["chunk 1 x ladder"]
        E2["chunk 2 x ladder"]
        E3["chunk N x ladder"]
    end
    AUD["Audio encode<br/>AAC, Opus, languages"]
    THUMB["Thumbnails<br/>+ preview sprites"]
    STITCH["Stitch + verify<br/>per rendition"]
    PKG["Package<br/>CMAF segments, HLS + DASH manifests, DRM"]
    PUB["Publish<br/>status READY, CDN warm for hot videos"]
    IN --> PROBE --> POLICY --> SPLIT
    SPLIT --> E1
    SPLIT --> E2
    SPLIT --> E3
    PROBE --> AUD
    PROBE --> THUMB
    E1 --> STITCH
    E2 --> STITCH
    E3 --> STITCH
    AUD --> PKG
    STITCH --> PKG
    THUMB --> PUB
    PKG --> PUB
```

**Why split.** Encoding a 2-hour 4K film serially takes hours. Split at keyframes into, say, 1–2 minute
chunks; each (chunk × rung) is an independent task. 60 chunks × 6 rungs = 360 tasks that finish in the
time of the slowest one. Splitting must be **GOP-aligned** (cut only at keyframes) and each encoded chunk
must start with a keyframe so segments can be stitched and switched cleanly. The cost: rate control has
less context at chunk boundaries, so quality can dip slightly; mitigate by overlapping chunks or using
two-pass encoding with a shared analysis step.

**The ladder.** Each rendition is a (resolution, bitrate, codec) rung. A static ladder wastes bits on
simple content (a slideshow does not need 5 Mbps at 1080p) and starves complex content (sports).
**Per-title encoding** analyzes the content's complexity and picks a ladder on its rate-quality convex
hull; Netflix described this approach in its [per-title encode optimization](https://netflixtechblog.com/per-title-encode-optimization-7e99442b62a2)
post and later refined it to per-shot encoding. Quality is measured with a perceptual metric such as
[VMAF](https://github.com/Netflix/vmaf) rather than PSNR.

| Codec | Relative bitrate for same quality (rough) | Encode cost | Device support | Use for |
|---|---|---|---|---|
| H.264/AVC | 1.0× | 1× | Universal | Every video, every device — the safety net |
| VP9 | ~0.6–0.7× | 3–5× | Browsers, Android, many TVs | Moderately popular videos |
| HEVC/H.265 | ~0.6× | 3–5× | Apple devices, TVs; licensing complexity | Premium/HDR catalog |
| AV1 | ~0.5–0.6× | 5–20× (software) | Newer devices with hardware decode | The head of the popularity curve |

AV1 is mainstream: Netflix reported it at
[about 30% of its streaming](https://netflixtechblog.com/av1-now-powering-30-of-netflix-streaming-02f592242d80)
in December 2025, second only to H.264. Its successor AV2 reached
[version 1.0](https://aomedia.org/press%20releases/Alliance-for-Open-Media-Releases-AV2-Codec/) in mid-2026
with roughly 30% better compression claimed, but hardware decoders are not widespread, so plan for it (keep
originals) rather than encode with it. Do not assume "royalty-free" settles the legal question: Dolby
[sued Snap](https://accessadvance.com/2026/03/24/access-advance-licensor-sues-snap-inc-for-av1-and-hevc-patent-infringement/)
over AV1 and HEVC in March 2026. Have counsel review codec choices.

**Popularity-aware encoding** is the principal-level move. Encoding cost is paid once; bandwidth savings
are paid per view. A video viewed 10 times never recovers the cost of an AV1 encode; a video viewed
10 million times pays for it within an hour. So:

- On upload: encode H.264 ladder (fast), publish low rungs first (240p/360p become playable in minutes), then higher rungs.
- When a video crosses a view-velocity threshold: enqueue VP9/AV1 encodes at low priority on spare capacity.
- For the long tail: consider keeping only the original plus a few rungs, and transcode rare rungs on demand (accepting a slow first play) — see 7.3.

**Orchestration.** Use a durable workflow engine (Temporal, Cadence, AWS Step Functions, or a home-grown
DAG scheduler on a queue). Each task is **idempotent** — its output key is deterministic
(`/{video}/{rung}/{chunk}.mp4`), so a retried or duplicated task overwrites the same object. Workers run on
preemptible/spot capacity (60–90% cheaper); a preempted task simply re-runs. Tasks are prioritized: a
creator with 10M subscribers whose fans are waiting outranks backfill re-encodes.

**Packaging.** Modern pipelines encode once into **CMAF** (fragmented MP4) segments that can be referenced
from both **HLS** ([RFC 8216](https://datatracker.ietf.org/doc/html/rfc8216), whose
[second edition](https://datatracker.ietf.org/doc/draft-pantos-hls-rfc8216bis/) is the version players
follow but was still a draft at the end of 2026) and **MPEG-DASH** manifests, avoiding storing two copies of every segment. DRM (Widevine, FairPlay, PlayReady) encrypts
segments with common encryption (CENC/CBCS) and adds a license server to the playback path.

### 7.3 Storage tiers and the long tail

The popularity of UGC is extremely skewed: a small fraction of videos earns most views, and a large
fraction is rarely watched after its first week. Paying hot-storage prices for exabytes of cold renditions
is the single biggest avoidable cost.

| Tier | Example | Rough list price (US) | Retrieval | What lives there |
|---|---|---|---|---|
| Hot object storage | S3 Standard | ~$0.021–0.023/GB-month | ms, no fee | Renditions of recent and popular videos, manifests |
| Infrequent access | S3 Standard-IA | ~$0.0125/GB-month + per-GB retrieval fee | ms | Renditions of videos with occasional views |
| Archive | S3 Glacier Instant/Flexible/Deep Archive | ~$0.004 down to ~$0.001/GB-month | ms to hours | Originals of cold videos |

Prices change; see [S3 pricing](https://aws.amazon.com/s3/pricing/) and the
[storage class overview](https://docs.aws.amazon.com/AmazonS3/latest/userguide/storage-class-intro.html).
At exabyte scale you build your own storage with erasure coding (for example 1.4× overhead instead of 3×
replication), which is exactly what large platforms do.

**Cost math.** One year of ingest at naive full ladder is ~3.2 EB. In hot storage at $0.021/GB-month:

$$
3.2 \times 10^{9}\ \text{GB} \times \$0.021 \approx \$67\text{M per month}
$$

and it compounds every year. A tiering policy changes the picture:

- Keep originals forever, but in archive (~$0.002/GB-month): 1.2 EB × $0.002 ≈ $2.4M/month.
- Keep the full ladder hot only for videos with recent views (say 10% of bytes): 0.2 EB × $0.021 ≈ $4.2M/month.
- Keep only 360p + 720p for the cold 90% in infrequent access: renditions shrink to ~25% of ladder bytes → 2 EB × 0.9 × 0.25 × $0.0125 ≈ $5.6M/month.

Roughly $12M/month instead of $67M — a 5× difference from policy alone, before erasure coding. The price
is complexity: a lifecycle engine that moves objects based on access logs, an on-demand transcode path
for a cold video that suddenly goes viral (first viewers get a lower rung while higher rungs regenerate),
and careful handling of retrieval fees.

### 7.4 Delivery: CDN, adaptive bitrate and pre-positioning

**Adaptive bitrate (ABR).** The video is cut into 2–6 second segments per rendition. The **master
manifest** lists the renditions (bandwidth, resolution, codec); each **media playlist** lists segment URLs.
The player, not the server, decides which rendition to fetch next, using throughput estimates and buffer
occupancy (buffer-based algorithms switch down when the buffer drains, regardless of a noisy throughput
estimate). Because segments are just HTTP objects, any HTTP cache can serve them.

| Segment duration | Startup and switching | Request rate and overhead | Compression |
|---|---|---|---|
| 2 s | Fast start, fast adaptation | 2× the requests of 4 s | Slightly worse (more keyframes) |
| 4–6 s | Typical VOD sweet spot | Moderate | Good |
| 10 s | Slow to adapt, slow start | Fewest requests | Best |

**Cache hierarchy.** Edge → regional shield → origin. The shield collapses concurrent misses
(request coalescing) so a viral video's first minute does not stampede the origin. Hit ratios of 95–99%
at the edge are normal for popular content because a small set of segments accounts for most bytes. See
[CDN & Edge](../building-blocks/cdn.md) and [caching](../building-blocks/caching.md).

**Popularity-aware pre-positioning.** For a catalog service, you know tomorrow's demand surprisingly
well: new releases, continuing series, regional taste. Netflix's
[Open Connect](https://openconnect.netflix.com/) places its own cache appliances inside ISP networks and
at internet exchanges and fills them proactively during off-peak hours based on predicted popularity,
so peak-hour traffic is served from inside the viewer's ISP. For UGC, you cannot predict as well, but you
can still push the first segments of rising videos to edges, and use consistent hashing within a PoP so
each segment is cached on one server rather than all of them.

**Egress cost math.** 675 PB/day is ~20 EB/month. Even at a heavily discounted commercial CDN rate of
$0.005/GB:

$$
2 \times 10^{10}\ \text{GB} \times \$0.005 \approx \$100\text{M per month}
$$

At public list prices (several cents per GB; see [CloudFront pricing](https://aws.amazon.com/cloudfront/pricing/))
it would be an order of magnitude more. This is why platforms at this scale build their own CDNs and
embed caches in ISPs (which also benefit, because the traffic no longer crosses their transit links), and
why a 20% bitrate reduction from better encoding is worth more than almost any server optimization.

**CDN selection.** The playback API can steer each session to a specific CDN or PoP based on real-user
measurements (throughput, error rates per ASN), cost, and capacity. Multi-CDN gives you failover when one
provider has a regional incident.

### 7.5 View counting at scale

A view count looks like `UPDATE videos SET views = views + 1`. At 50K–150K view starts per second, with a
viral video receiving millions of views in an hour, that design dies on row-lock contention on one hot
row.

| Approach | Accuracy | Throughput | Freshness | Notes |
|---|---|---|---|---|
| Row increment in primary DB | Exact | One hot row ≈ a few thousand/s | Immediate | Fails on viral videos |
| Sharded counters (N sub-rows, sum on read) | Exact | N× | Immediate | Read cost grows with N |
| Event log + stream aggregation, batch flush | Exact after reconciliation | Millions/s | Seconds to a minute | The standard design |
| In-memory approximate counter | Approximate | Very high | Immediate | Fine for display, not for payouts |

The design: players send heartbeats to an ingestion tier that writes them to a partitioned log
([messaging](../building-blocks/messaging.md)). A stream processor applies the **view definition**
(for example, at least 30 s watched), deduplicates by session, filters obvious bots, and aggregates
per video per minute, flushing one increment per video per window to the counter store. Displayed counts
come from the counter store via cache. A daily **batch job** recomputes authoritative counts from the raw
log with heavier fraud detection and corrects the counters — counts can even go down, which is fine
because money (creator payouts, ad billing) is computed from the batch result, not the real-time counter.
See [data pipelines](../patterns/data-pipelines.md) and the related
[ad click aggregation](ad-click-aggregation.md) case study, which faces the same problem with stricter
accuracy. Unique-viewer counts use [HyperLogLog](../building-blocks/probabilistic.md).

### 7.6 Metadata and search

Metadata is small and read-heavy: cache the video record aggressively (a few KB per video, a 99%+ hit
rate on popular videos), and protect the DB from hot-key stampedes with request coalescing. Search uses a
separate inverted index fed by change data capture from the metadata DB; ranking blends text relevance
with popularity and freshness. Index lag of seconds to minutes is acceptable. See
[search & inverted indexes](../building-blocks/search.md) and the [search engine](search-engine.md) and
[typeahead](typeahead.md) case studies.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks first |
|---|---|---|---|
| v1 | 10K DAU, 100 uploads/day | Monolith, uploads through the app server, a queue + a few ffmpeg workers, single bucket, one commercial CDN, MP4 progressive download | App servers tied up streaming upload bytes; no ABR means rebuffering on mobile |
| v2 | 10M DAU | Presigned multipart uploads, HLS/DASH with a fixed ladder, DAG workflow on autoscaled spot workers, metadata DB with replicas + cache, view counts via log + aggregation | Storage bill grows linearly forever; transcode backlog spikes when a big creator uploads; one CDN's outage is your outage |
| v3 | 1B DAU | Per-title and popularity-aware encoding, tiered storage with lifecycle policies and on-demand transcode, multi-CDN plus own edge caches embedded in ISPs, sharded metadata (Vitess-style), multi-region origin, hardware encoders for the hottest content | Egress cost and peak-hour ISP capacity become negotiations, not just engineering |

The migration path matters: introduce CMAF packaging early so that adding DASH or a new DRM does not
require re-encoding the catalog; keep the ladder definition as data so per-title encoding can be rolled
out video by video; and keep originals forever so any future codec can be applied retroactively.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Upload interrupted mid-file | Creator frustration, wasted bandwidth | Session progress stalls | Resumable multipart, part-level retry, client persists `upload_id` |
| Encoder worker preempted or crashes | Task lost | Heartbeat timeout in orchestrator | Idempotent tasks with deterministic output keys; automatic retry with backoff |
| Poison video (crashes encoder every time) | Retries burn the fleet | Same task failing N times | Retry cap, quarantine to a dead-letter queue, mark video `FAILED` with a reason |
| Transcode backlog after a spike | Videos stuck in processing | Queue age SLO | Priority queues, publish low rungs first, burst to extra spot pools |
| CDN PoP or provider outage | Rebuffering/failure in a region | Real-user monitoring error rates per CDN/ASN | Multi-CDN steering at the playback API, short DNS TTLs, client-side fallback URL list |
| Viral video cold at the edge | Origin stampede | Shield miss rate spikes | Origin shield with request coalescing, pre-warm first segments on velocity signal |
| Cold-tier video goes viral | Slow first plays, retrieval fees | Retrieval rate alarms | Promote on access, on-demand transcode of missing rungs, serve available rung meanwhile |
| Metadata DB shard down | Playback API errors for that shard's videos | Error rate by shard | Replicas with failover, cached video records serve stale-but-usable metadata |
| View counter pipeline lag | Counts freeze | Consumer lag | Counts are eventually consistent by design; alert on lag; batch reconciliation |
| Bad manifest published | Videos unplayable everywhere | Synthetic playback probes on new uploads | Validate manifests and play a few segments before flipping to `READY`; manifests short-TTL so fixes propagate |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why / when to switch |
|---|---|---|---|
| Streaming protocol | HLS + DASH over CMAF segments | Progressive MP4 | ABR is essential for mobile; progressive is fine only for short clips |
| Ladder | Per-title, popularity-aware | Fixed ladder for all | Fixed is simpler and fine below ~1M views/day total |
| Encode timing | Eager H.264, lazy advanced codecs | Encode everything eagerly | Eager-all wastes compute on the long tail |
| Storage | Tiered with lifecycle | All hot | All-hot is fine until storage is a top-3 cost line |
| CDN | Multi-CDN + own ISP-embedded caches at scale | Single commercial CDN | Single CDN is right until egress is tens of PB/month |
| View counts | Stream aggregation + batch reconciliation | Synchronous DB increment | Synchronous is fine at small scale and gives exact counts |
| Segment size | 4 s | 2 s or 6–10 s | Shorter for faster start and live; longer for efficiency |

!!! tip "Principal's lens"
    - **Bandwidth is the product's cost of goods sold.** A 20% bitrate saving at equal perceptual quality is
      worth more than any compute optimization, so invest in encoding science and measure quality with a
      perceptual metric. Tie encoding spend to expected views, not to uploads.
    - **Originals are the only irreplaceable asset.** Everything else is a cache that can be regenerated.
      That framing lets you be aggressive about deleting and tiering renditions and keeps codec migrations
      cheap.
    - **Measure from the player.** Server-side metrics look perfect while viewers rebuffer. Startup time,
      rebuffer ratio, bitrate delivered and playback failures per ASN/CDN/device are the real SLIs; see
      [observability](../operations/observability.md).
    - **Owning a CDN is an organizational decision.** It means peering teams, hardware logistics and ISP
      relationships. Do it when egress economics demand it, not because it is interesting.
    - **Design the pipeline for re-processing.** You will re-encode the catalog for a new codec, a bug in a
      packager or a new DRM. A backfill at 1% priority that never disturbs fresh uploads is a feature
      you need on day one.

## 11. Interview follow-ups

??? question "How would you make a newly uploaded video watchable within a minute?"
    Publish progressively. Split into chunks, encode the lowest rungs (240p/360p) first with a fast preset,
    write their manifests, and flip the status to `PARTIALLY_READY`. Higher rungs and advanced codecs land
    later and the master manifest is regenerated (short TTL). Chunk-parallel encoding bounds latency by the
    slowest chunk rather than video length.

??? question "A celebrity's video gets 5 million views in 10 minutes. What breaks?"
    Edge misses on the first segments stampede the origin — the origin shield's request coalescing absorbs
    that. The metadata row is a hot key — serve from cache with coalescing. The view counter is a hot key —
    the stream aggregator flushes one increment per window. Popularity signals should trigger advanced-codec
    encodes and pre-positioning of early segments.

??? question "How do you add live streaming?"
    Live replaces the batch DAG with a real-time pipeline: ingest (RTMP/SRT) to a regional encoder that
    produces segments as they are captured, short segments (1–2 s) or partial segments (LL-HLS/chunked CMAF)
    for low latency, manifests that update continuously with short TTLs, and a DVR window stored in the
    segment store. Fan-out is still the CDN's job. Encoder redundancy matters because there is no retry.
    Media over QUIC ([MoQ](https://datatracker.ietf.org/doc/draft-ietf-moq-transport/)) targets sub-second
    latency at CDN scale but is still an IETF draft. See the [live streaming](live-streaming.md) case study.

??? question "How would you protect premium content?"
    DRM: encrypt segments with CENC/CBCS, issue licenses from a license server after entitlement checks,
    with hardware-backed key protection on devices for high resolutions. Signed, short-lived URLs or cookies
    at the CDN stop hot-linking. Forensic watermarking identifies leaks. None of this stops screen capture
    on all devices; it raises cost.

??? question "Why do the player, not the server, choose the bitrate?"
    The player sees its own buffer and throughput in real time and can react per segment; the server would
    need per-session state and feedback, which breaks cacheability. Server-side hints (CDN steering,
    capping bitrate during congestion) still exist, but segment selection stays client-side so every
    segment remains a plain cacheable HTTP object.

??? question "How do you count unique viewers per video per day?"
    Exact distinct counts per video need a set per video — too much memory for billions of videos. Use a
    HyperLogLog sketch per (video, day): ~12 KB at about 1% error, mergeable across partitions and days.
    Exact counts, if needed for billing, come from the batch pipeline.

??? question "What changes if this is Netflix rather than YouTube?"
    Uploads are few and from studios, so encoding can be exhaustive (per-shot, many codecs, extensive QC)
    and is never the bottleneck. The catalog is small and predictable, so proactive pre-positioning into
    ISP-embedded caches works extremely well. The hard problems move to device diversity, DRM, recommendations
    and peak-hour capacity. See [Netflix](../real-world/netflix.md).

## References

- Netflix, [Open Connect overview](https://openconnect.netflix.com/) — ISP-embedded caches and proactive fill.
- Netflix Technology Blog, [Per-Title Encode Optimization](https://netflixtechblog.com/per-title-encode-optimization-7e99442b62a2).
- Netflix, [VMAF perceptual video quality metric](https://github.com/Netflix/vmaf).
- IETF, [RFC 8216: HTTP Live Streaming](https://datatracker.ietf.org/doc/html/rfc8216); Apple, [HLS authoring specification](https://developer.apple.com/streaming/hls-authoring-specification-for-apple-devices.html).
- [DASH Industry Forum](https://dashif.org/) — MPEG-DASH interoperability guidelines.
- AWS, [Multipart upload overview](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpuoverview.html) and [presigned URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html).
- [tus — open protocol for resumable uploads](https://tus.io/).
- Related on this site: [CDN & Edge](../building-blocks/cdn.md), [Object storage](../building-blocks/object-storage.md), [Object store case study](object-store.md), [Queues and logs](../building-blocks/messaging.md), [Capacity, performance & cost](../operations/capacity-cost.md), [Resilience patterns](../patterns/resilience.md).
