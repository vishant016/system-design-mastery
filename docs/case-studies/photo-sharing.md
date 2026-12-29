# Design a Photo Sharing Service (Instagram-like)

!!! abstract "The problem in one minute"
    Users upload photos, follow each other, scroll a feed of photos, like and comment, and post stories
    that vanish after 24 hours. The feed itself is the classic [news feed](news-feed.md) problem; what
    makes this system different is that **every post is a media object first and a database row second**.
    Writes are an asynchronous image pipeline: presigned upload, validation, metadata stripping and
    rendering into many sizes and formats. Reads are dominated by image bytes served from a CDN, where
    the long tail of old photos and the privacy of private accounts both have to be solved at the edge,
    not in your API. On top sit three scale traps: counters on a celebrity post that a million people like
    in minutes, a 24-hour TTL on hundreds of millions of stories a day, and a follow graph where one
    account has hundreds of millions of followers. The design pivots on immutable, content-addressed
    media, signed CDN URLs, sharding by user, and counters that are exact eventually and approximate
    instantly.

## 1. Clarify the problem

| Question | Why it matters | Assumed answer |
|---|---|---|
| Scale? | Sizing | 500M DAU; average user follows ~200 accounts; top accounts have 400M+ followers |
| Upload volume? | Pipeline and storage growth | 100M feed photos/day, 300M story items/day |
| Photos only, or video too? | Video needs a different pipeline | Photos in scope; video handled by the [video streaming](video-streaming.md) pipeline |
| Private accounts? | Feed filtering and CDN access control | Yes; posts visible only to approved followers |
| Stories? | TTL storage, a separate "tray" read path | Yes, 24 h visibility; the author's private archive is optional |
| Likes and comments shown with counts? | Counter design | Yes; displayed counts may lag by seconds; exact counts eventually |
| Explore and search? | Recommendation and indexing systems | High level only |
| Global? | Multi-region, CDN footprint | Yes |
| Deletion and privacy changes? | Cache invalidation, legal exposure | Deleted or newly private content must stop being reachable quickly (minutes, not days) |

## 2. Requirements

**Functional**

- Upload one or more photos with a caption; photos are processed into display sizes; the post publishes when media is ready.
- Follow/unfollow; follow requests for private accounts; block.
- Home feed (ranked) of followed accounts' posts plus suggested posts; profile grid.
- Like, unlike, comment; show like and comment counts and "liked by you".
- Stories: post, view the tray of followed accounts with unseen stories, see who viewed your story; disappear after 24 h.
- Explore (recommended content) and search (users, hashtags, places).

**Non-functional**

- Feed first page p99 under 300 ms server-side; first image visible within ~1 s on 4G.
- Image availability 99.99% (served from CDN); upload accepted even if processing is degraded.
- Durability: never lose an accepted photo.
- Privacy: a private account's media is not viewable by non-followers, including via copied CDN URLs beyond a short expiry; location metadata never leaks.
- Counts eventually exact; displayed counts may be approximate for large numbers ("1.2M").

**Out of scope**: ads, direct messages (see [chat system](chat-system.md)), video processing, the
moderation ML itself (we show where it plugs in).

## 3. Back-of-the-envelope estimates

### Uploads and storage

- **Upload rate:** 100M feed photos/day → \( 10^8 / 10^5 = 1{,}000 \)/s average, ~3,000/s peak. Stories:
  300M/day → 3,000/s average, ~9,000/s peak. Combined ~4,000/s average, ~12,000/s peak.
- **Ingress:** the client resizes and compresses before upload (long edge ≤ 2048 px): ~1.5 MB per feed
  photo, ~1 MB per story item. \( 10^8 \times 1.5 \text{ MB} + 3 \times 10^8 \times 1 \text{ MB} = 450 \) TB/day
  ≈ 4.5 GB/s ≈ **36 Gbps average**, ~100 Gbps peak.
- **Derivatives per feed photo:** four widths (150, 320, 640, 1080 px). A JPEG/WebP set is roughly
  10 + 30 + 80 + 200 = 320 KB; an AVIF set at ~half the size adds ~160 KB. Call it **~0.5 MB of
  derivatives** per photo.
- **Feed photo storage:** 100M × (1.5 MB original + 0.5 MB derivatives) = **200 TB/day** ≈ 73 PB/year
  logical. With 3× replication that is ~220 PB/year of raw disk; with erasure coding at ~1.4× it is
  ~100 PB/year. That gap is why cold photos move to erasure-coded storage (section 7.2).
- **Stories:** 300M × ~1.3 MB (original + derivatives) ≈ 390 TB/day, but only ~24 h of it is live:
  a rolling **~400 TB** hot set (~1.2 PB raw with 3 replicas). Stories are a churn problem, not a growth
  problem.
- **Processing compute:** assume ~1 CPU-second per photo for the JPEG/WebP set and ~2 more for AVIF:
  3 CPU-s × 3,000 feed photos/s at peak = 9,000 cores, plus ~1 CPU-s × 9,000 story items/s = 9,000 more.
  **~18,000 cores at peak**, cheap enough that you can afford to re-render the catalog when a better
  format appears — if you keep originals.

### Reads

- **Image views:** 500M DAU × ~100 images/day (feed, stories, explore) = 5 × 10^10/day → **500K/s
  average, 1.5M/s peak**.
- **Image egress:** ~100 KB average delivered (mostly 640/1080 px in modern formats, plus thumbnails):
  500K × 100 KB = 50 GB/s = **400 Gbps average, ~1.2 Tbps peak**; 5 PB/day.
- **Origin reads:** at a 95% CDN hit ratio, 5% of 500K = **25K/s average (75K/s peak)** reach storage —
  disproportionately the long tail of old photos, which is exactly the traffic that defeats caches.
- **Feed loads:** 500M × 10 = 5 × 10^9/day → 50K/s average, 150K/s peak (identical to the
  [news feed](news-feed.md) estimate, so we reuse that design).

### Engagement

- **Likes:** 500M × 10/day = 5 × 10^9/day → **50K/s average, 150K/s peak**. Stored twice (by post and by
  user) at ~100 B per row including index overhead: 5 × 10^9 × 200 B = **1 TB/day**.
- **Comments:** 500M/day → 5K/s average; ~300 B each → 150 GB/day.
- **Counter reads:** every rendered post shows counts and "liked by you": 500M × 50 posts/day =
  2.5 × 10^10/day → **250K/s average, 750K/s peak**, batched 20 per feed page.
- **Celebrity post:** an account with 400M followers posts; 10% view it in the first hour = 40M views
  ≈ 11K/s average, several times that in the first minutes. If 10% of viewers like it, that is 4M likes in
  an hour ≈ 1,100/s average and ~10K/s at the start — **all on one counter**.

## 4. API design

```http
POST /v1/media/uploads
{ "kind": "photo", "content_type": "image/jpeg", "size_bytes": 1532211, "sha256": "9f2c..." }
201 { "media_id": "m_7Hq2...", "upload_url": "https://upload.example.com/...signed...",
      "expires_at": "2026-12-28T10:15:00Z" }

PUT <upload_url>            (bytes go straight to object storage)

POST /v1/posts
Idempotency-Key: 5d1e...
{ "media_ids": ["m_7Hq2..."], "caption": "Fjords", "audience": "followers" }
202 { "post_id": "2948572039485720", "state": "PENDING_MEDIA" }

GET /v1/feed?cursor=...&limit=20
200 { "items": [ { "post_id": "...", "author": {...},
        "media": [ { "media_id": "m_7Hq2", "placeholder": "LEHV6nWB2yk8",
                     "variants": [ { "w": 640,  "url": "https://img.cdn.example.com/m/7Hq2/640.avif?e=1798455600&s=..." },
                                   { "w": 1080, "url": "https://img.cdn.example.com/m/7Hq2/1080.avif?e=...&s=..." } ] } ],
        "counts": { "likes": 1204, "comments": 88 }, "viewer_liked": true } ],
      "next_cursor": "..." }

PUT    /v1/posts/{post_id}/like           (idempotent: liking twice is one like)
DELETE /v1/posts/{post_id}/like
POST   /v1/posts/{post_id}/comments  { "text": "...", "client_id": "..." }
POST   /v1/stories  { "media_id": "...", "audience": "close_friends" }
GET    /v1/stories/tray                    -> authors with unseen stories, ranked
POST   /v1/stories/seen  { "items": [ { "author_id": "...", "story_id": "..." } ] }   (batched)
GET    /v1/explore?cursor=...      GET /v1/search?q=fjord&type=hashtag
```

Design notes:

- Like is a `PUT` on a sub-resource, so it is naturally idempotent; retries and double taps cannot
  double-count. See [API design](../foundations/api-design.md).
- The feed returns **several variant URLs** (or a URL template) so the client picks the right width for
  its screen density, plus a tiny **placeholder** (a blur hash of a few dozen bytes) rendered instantly.
- Media URLs carry an expiry (`e`) and signature (`s`). Section 7.2 explains why even public media is signed.

## 5. Data model

```mermaid
erDiagram
    USER ||--o{ POST : "creates"
    USER ||--o{ FOLLOW : "follows"
    POST ||--|{ MEDIA : "contains"
    POST ||--o{ LIKE_BY_POST : "receives"
    POST ||--o{ COMMENT : "has"
    POST ||--o{ COUNTER_SHARD : "counted by"
    USER ||--o{ STORY : "posts"
    STORY ||--o{ STORY_VIEW : "viewed by"
    USER {
        bigint user_id
        string username
        boolean is_private
    }
    POST {
        bigint post_id
        bigint user_id
        string caption
        string state
        timestamp created_at
    }
    MEDIA {
        string media_id
        bigint owner_id
        string status
        string variants
        string phash
    }
    FOLLOW {
        bigint follower_id
        bigint followee_id
        string status
    }
    LIKE_BY_POST {
        bigint post_id
        bigint user_id
        timestamp liked_at
    }
    COMMENT {
        bigint post_id
        bigint comment_id
        bigint user_id
        string text
    }
    COUNTER_SHARD {
        bigint post_id
        int shard
        bigint likes
        bigint comments
    }
    STORY {
        bigint author_id
        bigint story_id
        string media_id
        timestamp expires_at
    }
    STORY_VIEW {
        bigint story_id
        bigint viewer_id
        timestamp viewed_at
    }
```

| Data | Partition key | Store | Why |
|---|---|---|---|
| Users, posts, media records | `user_id` (logical shards) | Sharded relational DB | A profile grid is one shard; post IDs embed the shard so a post lookup needs no directory |
| Follow edges | follower (following list) and followee (followers list) | Two sharded tables or a graph store with a cache (see [TAO](../papers/tao-memcache.md)) | Both directions are hot: "who do I follow" for feeds, "who follows me" for fan-out |
| Likes | `post_id` (who liked) and `user_id` (what I liked) | Wide-column store | Append-heavy, two access patterns, huge volume |
| Comments | `post_id` | Wide-column store | Read as a page per post, ordered by time |
| Counters | (`post_id`, shard) | Cache + wide-column, write-behind | Hot-key writes (section 7.3) |
| Stories, story views | `author_id` / `story_id`, partitioned by expiry day | Wide-column with TTL or time-partitioned tables | Mass expiry (section 7.4) |
| Image bytes | content key | Object/blob storage + CDN | Immutable, huge, cacheable |

**Sharding by user.** Instagram's engineers described splitting data into thousands of logical shards
mapped onto fewer physical database servers, with 64-bit IDs that embed a timestamp and the logical
shard ID ([Sharding & IDs at Instagram](https://medium.com/instagram-engineering/sharding-ids-at-instagram-1cf5a71e5a5c)).
That design gives time-sortable IDs, routing without a lookup service, and shard moves that relocate a
whole logical shard. The cost is that a celebrity's posts all live on one shard — acceptable, because posts
are tiny and read through a cache, while the hot write traffic (likes, comments) lives elsewhere, keyed by
post. See [unique ID generation](../building-blocks/id-generation.md) and
[partitioning](../building-blocks/partitioning.md).

## 6. High-level design

```mermaid
flowchart LR
    APP["Mobile and web clients"]
    API["API gateway<br/>auth, rate limits"]
    MS["Media service<br/>upload sessions, status"]
    UPB["Upload bucket<br/>quarantine"]
    Q["Media events queue"]
    IMG["Image workers<br/>validate, strip, render"]
    SAFE["Safety checks<br/>hash match, classifiers"]
    BLOB["Blob store<br/>hot and warm tiers"]
    PS["Post service<br/>sharded by user"]
    FAN["Feed fan-out<br/>see news feed"]
    ENG["Engagement service<br/>likes, comments, counters"]
    ST["Story service<br/>tray, TTL"]
    CDN["Image CDN<br/>signed URL check at edge"]

    APP --> API
    API --> MS
    APP -->|"PUT bytes"| UPB
    UPB -->|"object created"| Q
    Q --> IMG
    IMG --> SAFE
    IMG -->|"variants"| BLOB
    IMG -->|"media READY"| MS
    MS --> PS
    API --> PS
    PS --> FAN
    API --> ENG
    API --> ST
    APP -->|"GET images"| CDN
    CDN -->|"miss"| BLOB
```

**Write path.** The client asks the media service for an upload slot, then `PUT`s bytes directly to a
quarantine bucket (the API tier never handles image bytes). The client immediately creates the post with
the `media_id`; the post sits in `PENDING_MEDIA`. The object-created event drives image workers that
validate, strip metadata, run safety checks and render variants into the blob store. When every media item
of a post is `READY`, the post service flips the post to `PUBLISHED` and emits a post-published event that
drives feed fan-out, search indexing and notifications. Two races matter: media can finish *before* the
post is created (so post creation checks media status and may publish at once), and several media items
of one post can finish concurrently. Each side writes its own state first and then reads the other's
(the post records its media IDs before checking their status; a worker marks media `READY` before
looking for a post that references it), so at least one of them sees everything complete. The flip is a
compare-and-set from `PENDING_MEDIA`, so exactly one caller wins and fan-out runs once.

**Read path.** Feed reads follow the [news feed](news-feed.md) design: a precomputed list of post IDs
(hybrid push/pull), hydrated with post records, counts and per-viewer state, then ranked. Hydration
generates **signed media URLs** for the viewer. The client then fetches images from the CDN, which
validates the signature at the edge and serves from cache, missing to a regional shield and then the
blob store.

```mermaid
sequenceDiagram
    participant C as Client
    participant MS as Media service
    participant UB as Upload bucket
    participant W as Image worker
    participant BS as Blob store
    participant PS as Post service
    participant FO as Feed fan-out
    C->>MS: create upload (size, sha256)
    MS-->>C: media_id + presigned URL
    C->>UB: PUT bytes
    C->>PS: create post (media_id, Idempotency-Key)
    PS-->>C: 202 PENDING_MEDIA (shown locally at once)
    UB->>W: object created event (at least once)
    W->>W: validate, decode, apply orientation, strip EXIF
    W->>BS: write variants (deterministic keys)
    W->>MS: media READY (conditional update)
    MS->>PS: all media of post READY
    PS->>PS: state PENDING_MEDIA to PUBLISHED
    PS->>FO: post published event
    FO->>FO: push post_id to active followers
```

### How the feed differs from the generic news feed

The [news feed case study](news-feed.md) covers fan-out, the celebrity threshold, ID-list caches, ranking
and cursors. A photo product changes a few things:

- **Publication is gated on media.** Nobody else sees a post until its images exist (no broken tiles);
  the author sees it instantly from local state.
- **Bytes dominate.** A feed page is ~20 KB of JSON (signed URLs are long) and ~2 MB of images, so client prefetching at the
  right width, placeholders and modern formats matter more to perceived latency than server tuning.
- **Privacy filters at hydration.** Fan-out writes only to approved followers of private accounts, but
  relationships change after fan-out, so hydration re-checks follow and block state for every candidate.
- **Suggested content is mixed in** from the Explore pipeline below.

### Explore and search at a high level

**Explore** is a recommendation system: candidate generation (accounts and posts similar to what you
engage with, via embeddings and co-engagement), lightweight then heavy ranking, and safety and diversity
filtering. Meta has described the Explore stack in
[Powered by AI: Instagram's Explore recommender system](https://ai.meta.com/blog/powered-by-ai-instagrams-explore-recommender-system/)
and later in [Scaling the Instagram Explore recommendations system](https://engineering.fb.com/2023/08/09/ml-applications/scaling-instagram-explore-recommendations-system/).
The general architecture is the subject of the [recommendation system](recommendation-system.md) case
study. **Search** indexes users, hashtags and places (not pixels), ranks by text match plus social
proximity and popularity, and is fed by change data capture from the post and user stores; prefix
matching uses the [typeahead](typeahead.md) design and the [inverted index](../building-blocks/search.md)
for captions and hashtags. Private accounts' posts are excluded from hashtag and Explore results entirely.

## 7. Deep dives

### 7.1 The upload and image processing pipeline

**Synchronous or asynchronous?**

| Option | Upload latency | Robustness | Cost | Notes |
|---|---|---|---|---|
| Process inside the upload request | Slow (seconds), timeouts on big images | A worker crash loses the request | Ties API capacity to CPU work | Only viable at tiny scale |
| **Async pipeline from an object-created event** | Upload returns as soon as bytes are durable | Retries, dead-letter queues, backpressure | Workers scale independently | The standard design |
| On-the-fly resizing at the CDN/image proxy, nothing pre-rendered | Fast upload; first view of each size is slow | Image proxy becomes a critical, CPU-hot tier | Pays CPU per cache miss forever | Great for arbitrary sizes, bad for the long tail |

**Decision:** an async pipeline pre-renders a small fixed set of widths and formats (the ones that cover
~all requests), and an on-demand resizer behind the CDN handles rare sizes, writing its output back to the
blob store so each odd size is rendered once. Pre-rendering bounds CPU to uploads (1× per photo) instead of
to cache misses, which for the long tail would be repeated whenever an old photo falls out of cache.

**What the worker does, in order:**

1. **Validate.** Check magic bytes (not the declared content type), dimensions and pixel count before
   decoding fully — a small file can declare a 50,000 × 50,000 canvas and exhaust memory (a
   decompression bomb). Decode in a sandboxed process with memory and time limits; image decoders are a
   classic attack surface. See [security architecture](../operations/security.md).
2. **Normalize.** Apply the EXIF orientation to pixels, convert color to sRGB using the embedded profile,
   and then **strip metadata**: GPS coordinates, device serials, capture times and thumbnails embedded in
   EXIF. Stripping is server-side and mandatory; never trust a client to do it. If the user explicitly
   tags a location, that is stored as post metadata they chose to share, not as hidden EXIF.
3. **Hash.** Compute a cryptographic hash for exact dedup and a **perceptual hash** for near-duplicate
   detection and for matching known abusive images against industry hash lists. Matches go to the safety
   pipeline before publication.
4. **Render.** Produce each width in each format with deterministic object keys
   (`/m/{media_id}/{width}.{format}`), so a retried task overwrites the same objects — at-least-once
   events become effectively-once output.
5. **Commit.** Conditionally update the media record from `PROCESSING` to `READY` (compare-and-set on the
   status). A duplicate event that loses the race does nothing; a late duplicate after `READY` is a no-op.

```mermaid
stateDiagram-v2
    [*] --> Uploading
    Uploading --> Uploaded: bytes durable
    Uploading --> Abandoned: URL expired
    Uploaded --> Processing: worker claims
    Processing --> Ready: all variants written
    Processing --> Rejected: invalid or unsafe
    Processing --> Uploaded: worker crash, lease expired
    Ready --> Deleted: owner deletes
    Abandoned --> [*]
    Rejected --> [*]
    Deleted --> [*]
```

**Keep the original — stripped.** The original lets you re-render the catalog when a better format
arrives. Keeping it *with* EXIF in a "never served" bucket is a trap: location data eventually leaks
through a bug, an export tool or a legal request. Data you do not keep cannot leak.

**Client-side work.** Resizing to ≤ 2048 px before upload cuts ingress several-fold and helps uploads
succeed on poor networks.

### 7.2 Storage tiers, the CDN and private media URLs

**Hot, warm and the long tail.** Photo popularity decays fast: most views of a photo happen in its first
days, but users scroll old profiles, so ancient photos still get a trickle of reads that miss every cache.
Facebook's [Haystack paper](https://www.usenix.org/conference/osdi10/finding-needle-haystack-facebooks-photo-storage)
describes the problem precisely: with one file per photo, filesystem metadata lookups cost extra disk seeks
on every long-tail read. Haystack packs many photos into large append-only volume files and keeps a small
in-memory index (volume, offset, size) per photo, so a read is one disk seek. Its successor for older,
less-read data, [f4](https://www.usenix.org/conference/osdi14/technical-sessions/presentation/muralidhar),
moved "warm" blobs to erasure-coded storage to lower the effective replication factor. The lessons
generalize to any object store:

| Tier | Holds | Redundancy | Read path |
|---|---|---|---|
| Hot | Photos from the last ~weeks, all variants | Replicated (fast reads, fast repair) | CDN → shield → hot store |
| Warm | Older photos | Erasure coded (~1.4× instead of 3×) | CDN → shield → warm store, a bit slower |
| Original archive | Stripped originals for re-rendering | Erasure coded, cold | Only pipeline reads |

With ~200 TB/day of new feed media, moving data older than a few weeks to ~1.4× erasure coding instead of
3× replication cuts raw disk for a year of photos from ~220 PB to ~100 PB. See
[object storage](../building-blocks/object-storage.md) and the [object store case study](object-store.md).

**CDN hierarchy.** Edge → regional shield → blob store. Variants are immutable (a new edit produces a new
`media_id` or version), so they cache with long TTLs and never need invalidation except on deletion. A 95%
edge hit ratio still leaves 25K–75K origin reads/s, most of them long-tail; the shield tier raises the
effective hit ratio and coalesces the first-minute stampede on a celebrity's new photo. See
[CDN & Edge](../building-blocks/cdn.md).

**Private accounts and URLs.** A CDN cannot call your API to ask "may this viewer see this photo?" at 1.5M
requests per second. The options:

| Option | Privacy | Cacheability | Cost | Verdict |
|---|---|---|---|---|
| Public, guessable URLs | None | Perfect | None | Never |
| Unguessable random URLs, no expiry | A shared or leaked URL works forever | Perfect | None | Insufficient for private accounts |
| **Signed URLs with expiry, validated at the edge** | Leak window bounded by expiry | Perfect if the signature is excluded from the cache key | Edge CPU for signature check | **Chosen** |
| Per-request auth callback from the CDN to your API | Exact | Poor (no shared cache) | Enormous API load | Only for tiny volumes of very sensitive media |
| Cookies scoped to the media domain | Similar to signed URLs | Good | Cookie handling on native apps | An alternative for web |

**Decision:** every media URL — public or private — is unguessable (random `media_id`) **and** signed with
an expiry. The API only issues URLs to viewers who pass the visibility check at hydration time. The edge
validates the signature and expiry without any callback, then serves from a cache keyed on the path only.
Expiries are short for private accounts (hours) and longer for public ones (days). AWS documents this
pattern for CloudFront as [signed URLs and signed cookies](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/PrivateContent.html).

Two traps a principal engineer checks:

1. **Cache key vs authorization order.** The signature must be excluded from the cache key (or every
   viewer's URL is a miss), so the edge must **validate the signature before serving from cache**. An edge
   that checks only on misses serves cached private photos to anyone holding the bare path.
2. **Revocation.** Signed URLs cannot be revoked individually. On block, going private or deletion, the
   API stops issuing URLs at once and issued ones die at expiry; deletion also purges the CDN path, and
   "must disappear now" cases rotate the object key so even unexpired URLs point at nothing.

```mermaid
sequenceDiagram
    participant V as Viewer app
    participant API as Feed API
    participant G as Graph cache
    participant E as CDN edge
    participant B as Blob store
    V->>API: GET feed
    API->>G: may viewer see author (private), any block
    G-->>API: approved follower, no block
    API-->>V: posts + URLs signed with 6 h expiry
    V->>E: GET /m/7Hq2/1080.avif?e=...&s=...
    E->>E: verify signature and expiry
    alt cached under path key
        E-->>V: image bytes
    else miss
        E->>B: GET object (origin credentials)
        B-->>E: bytes
        E-->>V: image bytes
    end
```

### 7.3 Likes, comments and counters on a celebrity post

Showing "1,204 likes" and "liked by you" on every rendered post is two different problems: a **counter**
(how many) and a **membership** check (did this viewer like it).

**Membership.** The `likes_by_user` table answers "did I like these 20 posts?" as one batched read per feed
page against the viewer's own partition. For speed, cache each active user's recent likes (most likes are
on recent posts). The `likes_by_post` table answers "who liked this" for the likers list, paginated.

**Counting options:**

| Approach | Exactness | Hot-post write capacity | Read cost | Notes |
|---|---|---|---|---|
| `UPDATE posts SET likes = likes + 1` | Exact, immediate | A few thousand/s per row before lock contention | 1 read | Dies on celebrity posts |
| `COUNT(*)` over the likes table on read | Exact | Unlimited writes | Scans millions of rows | Never at read time |
| **Sharded counters**: N sub-rows per post, increment a random one, sum on read | Exact | N× | N reads (cached) | Good for hot posts; N adapts to heat |
| **Write-behind aggregation**: like events → log → stream job sums per post per few seconds → one increment | Exact after the window | Millions/s | 1 read | Standard for the bulk of posts |
| Approximate in-memory counter | Approximate | Very high | 1 read | Fine for display only |

**Decision:** the like itself (the membership row) is written synchronously and idempotently — that is
the source of truth and what makes "liked by you" correct immediately. The **count** is derived: like and
unlike events go to a partitioned log ([messaging](../building-blocks/messaging.md)), a stream job
aggregates per post every ~2 s and applies one delta to the counter store; posts detected as hot get their
counter split into N shards (16–64) so even the aggregated writes spread out. The read path serves counts
from cache and adds the viewer's own pending like locally, so the number the liker sees always reflects
their tap. A nightly job recomputes counts from the membership tables and corrects drift.

**Why the count can drift, and why that is fine.** Events can be duplicated (retries) or reordered
(like, unlike, like). Make the stream job apply events idempotently: key each event by
`(post_id, user_id, version)` and keep only the latest state per pair inside the window, emitting the net
delta. Residual errors are fixed by reconciliation. Displayed counts above 10K are rounded ("12.4K"), so
seconds of lag and tiny errors are invisible; exact counts matter only where money or ranking integrity
depends on them, and those read the reconciled value.

**The celebrity post end-to-end.** 40M views in an hour: the post record and counter are hot keys. Serve
them from cache with **request coalescing** and **hot-key replication** (copy the key to several cache
nodes or into a small in-process cache on API servers with a 1–2 s TTL). Likes at ~10K/s in the first
minutes hit the log, not a row; the aggregator turns them into one counter write per window. Comments are
appended to the post's partition at a few hundred per second — fine — but the comment list shown to
viewers is a ranked, cached top-N, not a live query. The image bytes are absorbed by the CDN; the shield
coalesces the first wave of misses.

### 7.4 Stories with a 24-hour TTL

Stories invert the usual storage problem: 300M items/day that must become invisible at exactly 24 h and be
physically deleted soon after.

**The tray.** Opening the app shows a row of accounts with unseen stories. Options:

| Option | Write cost | Read cost | Notes |
|---|---|---|---|
| Pull: for each of ~200 followees, check "has an active story" | None | ~200 key lookups per tray load × 150K/s peak = 30M lookups/s | Simple, fresh, expensive reads |
| Push: when an author posts their first story in a 24 h window, add them to each follower's tray set | 100M authors/day × 200 followers = 2 × 10^10 inserts/day ≈ 200K/s average | One key read | Celebrity problem again |
| **Hybrid**: push for normal authors, pull for the few hundred celebrity accounts a viewer follows | ~Push cost minus celebrities | One key read + a handful of cached celebrity heads | Same trade as the feed |

**Decision:** hybrid, mirroring the feed. A viewer's tray is a small set of `(author_id, expires_at)`
entries with TTL; read-time filtering drops anything whose newest story has expired. Ranking the tray
(who appears first) uses the author's latest story timestamp plus affinity signals, computed at read time
over the ~50 entries.

**Seen state.** Per `(viewer, author)`, store the newest story ID the viewer has seen; an author is
"unseen" if their latest story ID is greater. Clients batch seen reports every few seconds. Volume:
~1.5 × 10^10 pairs/day × ~40 B ≈ 600 GB written per day; with a 48 h TTL and repeat pairs overwritten in
place, ~0.6–1.2 TB is live — a modest distributed cache or KV cluster.
**Story viewers** ("seen by") are `(story_id, viewer_id)` rows in a table partitioned by story, written
from the same batched reports.

**Expiry without deleting row by row.** Three layers:

1. **Visibility is a read-time check**, `expires_at > now`, never "wait until it is deleted". Deletion
   lag must not become a privacy bug.
2. **Bulk physical deletion by time partition.** Write stories and story views into tables (or object
   prefixes) partitioned by expiry hour; drop a whole partition a day after it expires. Per-row TTLs in an
   LSM store work too but generate tombstones that slow reads until compaction — dropping partitions
   avoids that entirely. See [NoSQL databases](../building-blocks/databases-nosql.md).
3. **Media lifecycle.** Story media lives under an expiry-dated prefix with an object lifecycle rule; CDN
   cache TTLs and signed URL expiries are capped at the story's remaining lifetime, so the edge cannot
   outlive the story.

If the author has enabled their private archive, a copy moves to the archive (cold tier, owner-only
access) before the public partition is dropped. "Close friends" stories are the same object with a
different audience list, checked at tray and URL-signing time.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks first |
|---|---|---|---|
| v1 | 100K DAU | Monolith, one relational DB, uploads through the app server, synchronous resize, files on one bucket behind a CDN, feed by pull query | App servers stall on image processing; pull feed query slows past a few hundred follows |
| v2 | 10M DAU | Presigned uploads, async image workers, read replicas + cache, push-based feed cache, likes table + cached counters, signed URLs | Single DB primary on writes; hot counters on popular posts; storage bill grows 3× faster than data due to replication |
| v3 | 500M DAU | Logical shards by user with shard-embedding IDs, hybrid fan-out, stream-aggregated sharded counters, story tray hybrid, hot/warm erasure-coded tiers, multi-region with users homed to a region | Cross-region follow graphs (a viewer in one region, a celebrity in another), egress cost, abuse at scale |

At v3, the follow graph and post metadata replicate asynchronously to all regions for reads, while each
user's writes go to their home region; a feed in Asia hydrates a US celebrity's post from the local replica.
See [multi-region & cells](../patterns/multi-region-cells.md) and [replication](../building-blocks/replication.md).

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Image worker backlog | Posts stuck in `PENDING_MEDIA` | Queue age SLO | Autoscale workers, prioritize feed posts over backfills, render the 640 px variant first and publish |
| Poison image (crashes decoder) | Retries burn workers | Same media failing N times | Sandboxed decode, retry cap, dead-letter, mark `Rejected` with reason |
| Duplicate media events | Double work | Duplicate task IDs | Deterministic keys + compare-and-set to `READY` |
| Cache node with a celebrity post fails | Stampede on DB shard | Miss rate spike on a shard | Request coalescing, hot-key replication, in-process micro-cache |
| Counter aggregation lag | Counts freeze | Consumer lag | Show cached counts; viewer's own like applied locally; alert on lag; nightly reconciliation |
| Edge serves private media without validating | Privacy breach | Synthetic probes requesting private media with bad signatures | Edge validates before cache lookup; tested in CI and by continuous probes |
| Signing key leaked | Anyone can mint URLs | Key access audit | Key rotation with overlapping key IDs; short expiries bound exposure |
| Blob store region degraded | Long-tail images fail | Origin error rate | Shield serves cached; fail over to the replica region for reads |
| Story expiry job late | Storage grows; no visibility issue | Partition age | Read-time `expires_at` check makes it purely a cost problem |
| Follow cache stale after a block | Blocked user still sees posts | Consistency checker | Write-through invalidation on block; hydration re-checks blocks from the primary for private content |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why / when to switch |
|---|---|---|---|
| Image rendering | Pre-render fixed set + on-demand for rare sizes | Fully on-the-fly | On-the-fly is simpler and fine when the catalog is small or a managed image CDN is used |
| Original retention | Keep stripped originals in cold tier | Keep only derivatives | Dropping originals saves ~75% of bytes but blocks future re-rendering |
| Media access control | Signed, expiring URLs for all media | Public unguessable URLs | Unguessable-only is acceptable for a product with no private accounts |
| Shard key | `user_id` with logical shards | `post_id` | Post-ID sharding spreads celebrity posts but makes profile grids scatter-gather |
| Like counts | Event log + windowed aggregation + sharded counters for hot posts | Synchronous increments | Synchronous is fine below ~1K likes/s on the hottest post |
| Story tray | Hybrid push/pull | Pure pull | Pure pull is fine at small scale; 30M lookups/s is not |
| Story deletion | Time-partition drop + read-time expiry check | Per-row TTL | Per-row TTL is simpler on stores that handle tombstones well |

!!! tip "Principal's lens"
    - **Media is immutable; metadata is mutable.** Every edit creates a new object. That one rule makes
      caching trivial, makes retries safe, and confines invalidation to deletion. Teams that allow
      in-place overwrite of image bytes spend years fighting stale caches.
    - **Privacy must be enforced where the bytes are served.** An API check means nothing if the CDN
      will hand the object to anyone. Design the signed-URL scheme, the cache key and the revocation story
      together, and test them continuously with synthetic probes.
    - **Data minimization is a design tool.** Stripping EXIF from the stored original and deleting expired
      stories by partition removes whole classes of incidents, legal exposure and cost.
    - **The storage bill compounds; the CPU bill does not.** Rendering is paid once per upload; every
      replicated byte is paid every month forever. Tiering and erasure coding are worth more than worker
      optimizations. See [capacity & cost](../operations/capacity-cost.md).
    - **Counts are a product decision.** Ask which numbers must be exact (anything tied to payments or
      integrity) and which only need to feel alive. The answer determines whether you need a ledger or a
      stream job.

## 11. Interview follow-ups

??? question "Why not resize images on the fly at the CDN instead of pre-rendering?"
    It is attractive: no pipeline, any size. But CPU is spent on every cache miss, and long-tail photos miss
    repeatedly as they fall out of cache, so you pay to render the same old photo many times. Pre-render
    the handful of sizes that cover nearly all requests, and use an on-demand resizer only for rare sizes,
    persisting its output so each odd size renders once.

??? question "A user switches their account to private. What happens to their photos already in caches and feeds?"
    The API immediately stops issuing URLs to non-followers, and hydration filters their posts out of
    non-followers' feeds (feed entries are IDs, so no rewrite is needed). URLs already issued keep working
    until they expire (hours), and the CDN may still hold the bytes — but the edge validates signatures, so
    without a valid URL nobody can fetch them. If immediate removal is required, rotate object keys.

??? question "How do you count likes on a post receiving 10,000 likes per second?"
    Write the like membership row idempotently (that is the truth and powers "liked by you"). Send like
    events to a partitioned log; aggregate per post per window and apply one delta per window, splitting the
    counter into sub-counters for hot posts. Serve counts from cache with the viewer's own like applied
    locally. Reconcile nightly from membership tables.

??? question "How do you make stories disappear exactly at 24 hours?"
    Never rely on deletion for visibility: every read checks `expires_at`, and signed URLs and CDN TTLs are
    capped at the remaining lifetime. Physical deletion happens later in bulk by dropping time partitions
    and via object lifecycle rules. Deletion lag then costs storage, not privacy.

??? question "Why strip EXIF on the server if the client already does it?"
    Clients can be old, buggy, third-party or malicious, and the server is where the obligation lives.
    Location in EXIF has exposed users' home addresses. Apply orientation and color first, then strip, and
    strip the stored original too so the data cannot leak later.

??? question "What changes if most uploads become short videos?"
    The pipeline becomes the [video streaming](video-streaming.md) DAG (chunked transcode, ABR ladders),
    egress multiplies by one to two orders of magnitude per view, and popularity-aware encoding and
    pre-positioning become the main cost levers. Feed, graph and counters stay the same.

## References

- Instagram Engineering, [Sharding & IDs at Instagram](https://medium.com/instagram-engineering/sharding-ids-at-instagram-1cf5a71e5a5c).
- Beaver et al., [Finding a Needle in Haystack: Facebook's Photo Storage](https://www.usenix.org/conference/osdi10/finding-needle-haystack-facebooks-photo-storage), OSDI 2010.
- Muralidhar et al., [f4: Facebook's Warm BLOB Storage System](https://www.usenix.org/conference/osdi14/technical-sessions/presentation/muralidhar), OSDI 2014.
- Meta AI, [Powered by AI: Instagram's Explore recommender system](https://ai.meta.com/blog/powered-by-ai-instagrams-explore-recommender-system/); Meta Engineering, [Scaling the Instagram Explore recommendations system](https://engineering.fb.com/2023/08/09/ml-applications/scaling-instagram-explore-recommendations-system/).
- AWS, [Serve private content with signed URLs and signed cookies (CloudFront)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/PrivateContent.html) and [presigned URLs for uploads (S3)](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html).
- Related on this site: [News feed](news-feed.md), [Video streaming](video-streaming.md), [Recommendation system](recommendation-system.md), [Object storage](../building-blocks/object-storage.md), [CDN & Edge](../building-blocks/cdn.md), [TAO & Memcache](../papers/tao-memcache.md), [Leaderboard & top-K](leaderboard-top-k.md).
