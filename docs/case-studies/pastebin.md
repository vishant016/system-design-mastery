# Design a Pastebin

!!! abstract "The problem in one minute"
    Users paste a blob of text (a stack trace, a config file, a code snippet, a log excerpt) and get
    back a URL like `paste.example/k3Xq9TzA`; anyone with the URL can read it until it expires. On
    paper it is the [URL shortener](url-shortener.md) with a bigger payload, and the scale is modest.
    The real design problems are elsewhere: the payload is **untrusted content you are now hosting
    under your domain**, so stored XSS, malware staging, phishing kits and leaked credentials are your
    problem; "unlisted" pastes are protected only by the unguessability of their URL, which turns ID
    generation into a security decision; bodies belong in object storage and metadata in a database,
    which makes expiry and deletion a two-store problem; and a paste that goes viral on a news site
    needs a CDN in front of an immutable object, which makes deletion and GDPR erasure a cache
    invalidation problem. This page builds on the compact version in
    [the design framework](../start/framework.md#worked-example-design-pastebin) and takes each of
    those problems to production depth.

## 1. Clarify the problem

The questions worth asking, with the answers this design assumes:

| Question | Assumed answer | Why it matters |
|---|---|---|
| How many new pastes per day? | 10 million | Write QPS, storage growth, ID space |
| Read-to-write ratio? | About 20:1 on average, with extreme spikes on single pastes | Cache and CDN design |
| Paste size? | Average ~10 KB, median ~2 KB; max 1 MB free, 10 MB for paid accounts | Splits metadata from bodies; bandwidth on viral pastes |
| Anonymous pastes? | Yes, with tight limits; signed-in users get history, deletion, larger limits | Abuse surface and quota design |
| Visibility options? | Public (listed in a "recent" feed and indexable), unlisted (anyone with URL), private (owner and named users) | ID entropy, caching rules, access checks |
| Expiry options? | 10 minutes, 1 hour, 1 day, 1 week, 1 month, never; plus burn-after-reading | Cleanup design, CDN TTLs |
| Editable? | No. A paste is immutable; "edit" creates a new version with a new ID | Lets us cache aggressively at every layer |
| Rendering? | Syntax-highlighted HTML view plus a raw `text/plain` endpoint | Two read paths; the raw one is the security-sensitive one |
| Analytics? | View count per paste for the owner; approximate is fine | Async counting, no write on the read path |
| Legal? | Takedown requests, abuse reports, GDPR erasure requests from EU users | Deletion must reach caches, replicas and backups |
| Global users? | Yes | CDN for reads; writes can go to a home region |

## 2. Requirements

**Functional**

- Create a paste with content, optional title, syntax, visibility, expiry and burn-after-reading.
- Read a paste as rendered HTML or raw text by its URL; expired and deleted pastes return `410 Gone`.
- Owners list, delete and see view counts for their pastes; anonymous creators get a delete token.
- Public pastes appear in a "recent pastes" feed and an archive; unlisted and private ones never do.
- Users and trusted partners can report abuse; trust-and-safety staff can quarantine or remove pastes.

**Non-functional**

- Read latency: p99 under 100 ms at the edge for cached pastes, under 300 ms on a full origin miss.
- Read availability 99.95%; create availability 99.9% (a failed create is retryable by the user).
- Durability: an acknowledged paste must not be lost before its expiry.
- **Read-your-writes** for the creator: the URL returned by create must work immediately, from any region.
- Unlisted and private pastes must not be discoverable by enumeration.
- Deletion and erasure: removed from every serving path within minutes, from backups within a bounded,
  documented time.

**Out of scope**

- Collaborative editing (see [collaborative editor](collaborative-editor.md)), full-text search over
  all pastes, comments, and forking workflows beyond "create a new paste from this one".

## 3. Back-of-the-envelope estimates

Using 1 day ≈ 10⁵ s and peak ≈ 3x average (see
[back-of-the-envelope estimation](../foundations/estimation.md)):

**Writes**

$$
\frac{10^7 \text{ pastes/day}}{10^5 \text{ s/day}} = 100 \text{ creates/s average},\ \approx 300/\text{s peak}
$$

**Reads**

$$
20 \times 10^7 = 2 \times 10^8 \text{ reads/day} \Rightarrow 2{,}000/\text{s average},\ \approx 6{,}000/\text{s peak}
$$

On top of that, a single paste linked from a front page can draw **50,000 requests/s for an hour**.
That one key is roughly eight times the entire platform's normal peak.

**Content storage.** \( 10^7 \times 10 \text{ KB} = 10^{11} \text{ B} = 100 \) GB/day of raw text, or
36.5 TB/year. Plain text compresses well; assume 3x with zstd or gzip, so about 33 GB/day stored.
Assume half of all pastes choose an expiry of a month or less and half choose "never":

| Bucket | Raw per day | Steady-state footprint (compressed) |
|---|---|---|
| Expiring (≤ 1 month) | 50 GB | At most 30 days × 50 GB ÷ 3 ≈ 0.5 TB, then flat |
| Never-expiring | 50 GB | \( 50 \text{ GB} \times 365 \div 3 \approx 6.1 \) TB per year, growing |

After five years that is about \( 5 \times 6.1 + 0.5 \approx 31 \) TB of compressed bodies: a small
object-storage footprint (object stores replicate internally, so no 3x on our side).

**Metadata.** About 400 bytes per row including indexes (ID, owner, timestamps, status, sizes, content
reference, hashes, delete-token hash). Rows for never-expiring pastes accumulate:

$$
5 \times 10^6 \text{ rows/day} \times 365 \times 5 \text{ years} \approx 9.1 \times 10^9 \text{ rows} \times 400 \text{ B} \approx 3.7 \text{ TB}
$$

plus a transient ~150M full rows (60 GB) for expiring pastes, which shrink to ~50-byte tombstones on
expiry because IDs are never reused (section 7.1): another \( 5 \times 10^6 \times 365 \times 50 \text{ B} \approx 90 \)
GB/year. The never-expiring rows are about 730 GB/year: comfortable on one
relational primary for a year or two, uncomfortable by year five (vacuum, index rebuilds, backup and
restore times). This is the number that drives the v2 → v3 migration in section 8.

**Bandwidth.** \( 2{,}000 \times 10 \text{ KB} = 20 \) MB/s average (160 Mbit/s), 60 MB/s at peak.
Trivial for an origin. The viral case is not: \( 50{,}000 \times 10 \text{ KB} = 500 \) MB/s
(4 Gbit/s) for one URL, and if the viral paste is a 1 MB log dump, \( 50{,}000 \times 1 \text{ MB} = 50 \)
GB/s (400 Gbit/s). Only a CDN serves that.

**Cache.** Suppose 20M distinct pastes are read per day and the hottest 20% (4M) serve most reads:
\( 4 \times 10^6 \times 10 \text{ KB} = 40 \) GB uncompressed, about 13 GB if cached compressed. One
small Redis or Memcached cluster.

**ID space.** Over ten years we mint \( 10^7 \times 365 \times 10 = 3.65 \times 10^{10} \) IDs, and
we never reuse one (section 7.1). Eight base62 characters give \( 62^8 \approx 2.18 \times 10^{14} \),
a fill ratio of \( 3.65 \times 10^{10} / 2.18 \times 10^{14} \approx 1.7 \times 10^{-4} \).

**Expiry churn.** \( 5 \times 10^6 \) expirations/day ≈ 50/s on average, but bursty: every "1 day"
paste created during the evening peak expires during the next evening peak.

!!! info "What the numbers tell you"
    Throughput is small: 300 writes/s and 6,000 reads/s would run on a handful of machines. The
    design pressure comes from three places instead: (1) **one hot key** that can exceed the whole
    platform's traffic by an order of magnitude and has a large body, (2) **a security model built on
    URL secrecy**, where the fill ratio above decides how many unlisted pastes a scanner can find, and
    (3) **a growing two-store dataset** (bodies plus metadata) whose deletion must be correct for
    expiry, abuse takedown and legal erasure.

## 4. API design

A small REST surface (see [API design](../foundations/api-design.md)). The rendered page lives on the
main domain; raw content lives on a separate, cookie-less **user-content domain** (section 7.5).

```http
POST /v1/pastes
Authorization: Bearer <token>            // optional; anonymous allowed
Idempotency-Key: 0b4f...a2
Content-Type: application/json

{ "content": "Traceback (most recent call last): ...",
  "title": "worker crash",
  "syntax": "python",
  "visibility": "unlisted",              // public | unlisted | private
  "expires_in": "1w",                    // 10m | 1h | 1d | 1w | 1M | never
  "burn_after_reading": false,
  "allowed_users": []                    // only for private
}

201 Created
{ "id": "Wf3kQ9zTb7LmA2xYc8RpNq",
  "url": "https://paste.example/Wf3kQ9zTb7LmA2xYc8RpNq",
  "raw_url": "https://pasteusercontent.example/raw/Wf3kQ9zTb7LmA2xYc8RpNq",
  "expires_at": "2027-01-06T10:00:00Z",
  "delete_token": "dt_7Yh...",           // returned once; only its hash is stored
  "status": "active" }
```

```http
GET /{id}                    -> 200 text/html (rendered, escaped) | 404 | 410
GET /raw/{id}                -> 200 text/plain; charset=utf-8 (user-content domain, CDN-cacheable)
GET /v1/pastes/{id}          -> 200 { id, title, syntax, size, created_at, expires_at, views }
DELETE /v1/pastes/{id}       -> 204   (owner auth, or header X-Delete-Token)
GET /v1/users/me/pastes?cursor=...   -> paginated list
POST /v1/pastes/{id}/reports { "reason": "credentials" | "malware" | "phishing" | "illegal" | "other" }
GET /v1/public/recent?since=cursor   -> feed of public paste IDs (cached for a few seconds)
```

Errors to design explicitly: `413 Payload Too Large` over the size limit, `422` when the content
fails a synchronous safety check, `429` on rate limits (see [rate limiting](../building-blocks/rate-limiting.md)),
`404` for unknown IDs (identical for "never existed" and "private and you are not allowed", so access
checks do not leak existence), and `410 Gone` for expired, deleted or taken-down pastes.

The `Idempotency-Key` makes a retried create return the original paste instead of creating a second
one. The server stores `(key, caller) → original response` atomically with the paste row, for 24
hours. It must be the whole response, encrypted, not just the `paste_id`: a retry usually means the
first response was lost, and the `delete_token` cannot be reconstructed from its stored hash.

## 5. Data model

| Entity | Key | Main attributes | Access patterns |
|---|---|---|---|
| `paste` | `paste_id` | `owner_id`, `visibility`, `status`, `created_at`, `expires_at`, `burn_after_reading`, `size_bytes`, `content_ref` or `inline_content`, `content_sha256`, `syntax`, `title`, `delete_token_hash`, `dek_id`, `home_region` | Get by ID (hot path), conditional insert, status updates |
| `paste_acl` | `paste_id` + `principal_id` | `permission` | Check on private reads (rare) |
| `pastes_by_owner` | `owner_id` + `created_at` | `paste_id` | "My pastes" page |
| `expiry_index` | `expiry_bucket` (hour) + `paste_id` | — | Sweeper scans one hour bucket at a time |
| `public_feed` | `minute_bucket` + `created_at` | `paste_id`, `title`, `syntax` | Recent-pastes feed, archive |
| `scan_result` | `paste_id` + `scanner` | verdict, score, rule IDs | Trust-and-safety tooling, audits |
| `abuse_report` | `report_id` | `paste_id`, reporter, reason, state | Moderation queue |
| `view_rollup` | `paste_id` + `day` | views, unique viewers (HyperLogLog) | Owner stats |
| body object | `bodies/{class}/{paste_id}` | compressed bytes, encrypted with `dek_id` | Get by key, delete |

```mermaid
erDiagram
    USER ||--o{ PASTE : "owns"
    PASTE ||--o{ PASTE_ACL : "grants"
    PASTE ||--o{ SCAN_RESULT : "scanned by"
    PASTE ||--o{ ABUSE_REPORT : "reported in"
    PASTE ||--o| BODY_OBJECT : "content in"
    PASTE {
        string paste_id
        bigint owner_id
        string visibility
        string status
        timestamp expires_at
        string content_ref
        string dek_id
    }
    BODY_OBJECT {
        string object_key
        int compressed_size
        string sha256
    }
    PASTE_ACL {
        string paste_id
        bigint principal_id
        string permission
    }
```

**Store choices.**

- **Metadata:** PostgreSQL in v1–v2 (rich admin queries, transactions for the ACL and owner index),
  moving to a partitioned key-value or wide-column store keyed by `paste_id` once the table passes a
  few terabytes (see [NoSQL databases](../building-blocks/databases-nosql.md) and
  [partitioning](../building-blocks/partitioning.md)). The hot path is a point lookup by a random key,
  which partitions perfectly.
- **Bodies:** object storage (see [object storage](../building-blocks/object-storage.md)). It is
  priced and engineered for exactly this: immutable blobs, durable, effectively unlimited, cheap
  per GB. Small bodies are inlined into the metadata row (section 7.2).
- **Analytics:** an event stream into a counter pipeline, never a write to the `paste` row on read.

## 6. High-level design

```mermaid
flowchart LR
    U["Browser / CLI / API client"] --> CDN["CDN PoPs<br/>TLS, WAF, bot rules"]
    CDN -->|"paste.example"| LB["Regional L7 load balancer"]
    CDN -->|"pasteusercontent.example"| LB
    LB --> WAPI["Paste write API"]
    LB --> RD["Read service<br/>render + raw"]
    WAPI --> RL["Rate limiter<br/>per IP, per account"]
    WAPI --> QS["Quick scanner<br/>size, hashes, secrets regex"]
    WAPI --> OS[("Object storage<br/>compressed bodies")]
    WAPI --> MD[("Metadata store<br/>paste rows")]
    RD --> LRU["In-process LRU"]
    RD --> CACHE["Distributed cache<br/>metadata + small bodies"]
    RD --> MD
    RD --> OS
    WAPI -->|"paste.created"| BUS[["Event log"]]
    RD -->|"view events"| BUS
    CDN -.->|"edge logs"| BUS
    BUS --> SCAN["Deep scanners<br/>malware rules, classifier, URL reputation"]
    BUS --> CNT["View counter pipeline"]
    SCAN --> TS["Trust and safety<br/>decisions, takedowns"]
    TS --> MD
    TS -->|"purge by surrogate key"| CDN
    SWEEP["Expiry sweeper"] --> MD
    SWEEP --> OS
    SWEEP -->|"purge"| CDN
```

**Write path.** Authenticate (optional), apply quotas, check size, run the quick synchronous scan
(cheap and deterministic: known-bad hashes, URL blocklists, credential patterns), generate an ID,
compress and encrypt the body, write the body to object storage (or inline it), then conditionally
insert the metadata row. Return the URL. Publish `paste.created` for the deep scanners, the public
feed and analytics. **Body first, metadata second**: a crash between the two leaves an orphaned
blob (harmless, garbage-collected) rather than a row pointing at nothing. Because the body is written
*before* the put-if-absent on the row, the body PUT must itself be conditional (`If-None-Match: *`
on S3 and Azure, `ifGenerationMatch=0` on GCS); otherwise a rare ID collision on the short public IDs
would overwrite an existing paste's body before the row insert detects the conflict. On `412`, mint a
new ID.

**Read path.** CDN → on miss, read service → in-process LRU → distributed cache → metadata store
(falling back to the home region if the row is not yet replicated) → check `status`, `expires_at` and
ACL → fetch the body from cache or object storage → respond with cache headers derived from
visibility and remaining lifetime. A view event is buffered and shipped asynchronously.

```mermaid
sequenceDiagram
    participant C as Client
    participant A as Write API
    participant R as Rate limiter
    participant Q as Quick scanner
    participant O as Object storage
    participant M as Metadata store
    participant B as Event log
    C->>A: POST /v1/pastes (Idempotency-Key)
    A->>R: allow(ip, account)?
    R-->>A: ok
    A->>Q: scan(content)
    Q-->>A: clean, or 422 with reason
    A->>A: id = random 22 chars, compress, encrypt with DEK
    A->>O: PUT bodies/ttl-1w/{id} if absent
    O-->>A: 200
    A->>M: INSERT paste row IF NOT EXISTS
    M-->>A: created
    A-->>C: 201 url, delete_token
    A-)B: paste.created {id, visibility, size}
```

## 7. Deep dives

### 7.1 Key generation: what to reuse from the URL shortener, and what to change

The [URL shortener](url-shortener.md#71-generating-short-keys) chose **counter ranges passed through
a keyed permutation**: no collisions, no retries, 7 characters, codes that look random. A pastebin has
different constraints, and copying that answer would be a mistake.

| Concern | URL shortener | Pastebin |
|---|---|---|
| Write rate | 3,000/s peak, so avoiding a store round trip per collision mattered | 300/s peak; a rare retry costs nothing |
| Length pressure | Very high; links are printed and typed | Low; paste URLs are copied, not typed |
| What the URL protects | Mostly nothing; most links are meant to be shared | Unlisted pastes are often logs and configs that contain secrets |
| Threat | Predicting neighbors | **Density**: guessing any valid ID at random |

The last row is the important one. A keyed permutation stops an attacker predicting the *next* code,
but it does nothing about density. With 8 base62 characters and \( 3.65 \times 10^{10} \) IDs issued,
the probability that a random guess hits a real paste is about \( 1.7 \times 10^{-4} \). A botnet
making 1,000 guesses per second across many IPs finds

$$
1{,}000 \times 1.7 \times 10^{-4} \approx 0.17 \text{ pastes/s} \approx 14{,}000 \text{ pastes/day}
$$

and per-IP rate limits do not stop a distributed scan. That is the failure mode that turned
"unlisted" into "public" for several real paste and file-sharing services over the years.

**Decision: two ID classes, both random.**

- **Public pastes:** 8 random base62 characters (~47.6 bits). They are listed anyway; short URLs
  are a nicety and density does not matter. The flip side: a public paste can never be made unlisted
  or private *in place*, because its 8-character ID gives none of the protection below. The secret
  detector's public → unlisted conversion (section 7.6) runs in the synchronous scan, before the ID is
  minted; any later change of visibility creates a new paste with a long ID and tombstones the old one.
- **Unlisted and private pastes:** 22 random base62 characters, about \( 22 \times \log_2 62 \approx 131 \)
  bits. The expected number of guesses to hit any of \( 3.65 \times 10^{10} \) pastes is
  \( 62^{22} / 3.65 \times 10^{10} \approx 2.7 \times 10^{39} / 3.65 \times 10^{10} \approx 7 \times 10^{28} \).
  At a billion guesses per second that is about \( 7 \times 10^{19} \) seconds, over 2 trillion years.
  Private pastes are protected by ACLs as well; the long ID is defense in depth.
- Generate IDs from a cryptographically secure random source on each API server, insert with
  put-if-absent, retry with a new ID on the (vanishingly rare) conflict. No allocator, no shared
  state, no coordination. See [unique ID generation](../building-blocks/id-generation.md).

!!! warning "Do not use a content hash as the public ID"
    Hashing the content (`sha256(content)` truncated) gives free deduplication and feels elegant. It
    leaks: anyone who can guess a candidate content (a known leaked password file, a specific config)
    can compute its ID and check whether someone pasted it. It also makes two users' pastes the same
    object, which breaks independent deletion and expiry. Hash for **internal** blob deduplication if
    you must, never for the public name, and see section 7.9 for why even internal dedup complicates
    erasure.

**Never reuse IDs.** An expired ID keeps a tombstone (or a compact "used" marker) so it is never
minted again: someone may have bookmarked or linked the old URL, and recycling it would show them a
stranger's content.

### 7.2 Metadata in a database, bodies in object storage

Putting 10 KB average bodies into the database row works at v1 scale and is the right place to start.
It stops working for three reasons: the database's storage is roughly an order of magnitude more
expensive per GB than object storage; large rows bloat the buffer pool so the hot metadata no longer
fits in memory; and backups, replicas and restores all scale with body bytes rather than row count.

| Option | Read hops | Cost | Operational notes | Verdict |
|---|---|---|---|---|
| Everything in the database | 1 | Highest per GB | Simple; backups balloon; 10 MB rows hurt | v1 only |
| Everything in object storage, metadata as object tags | 1 | Lowest | No secondary queries (owner listing, expiry scans); weak conditional semantics | Too limited |
| **Metadata in DB, bodies in object storage, small bodies inlined** | 1 for small, 2 for large | Low | Two stores to keep consistent on delete | **Chosen** |

**Inline threshold.** Object stores charge per request as well as per GB, and a GET has a first-byte
latency of tens of milliseconds. Pastes are skewed small (median ~2 KB). Assume that pastes up to
8 KB are 70% of pastes but only ~15% of bytes: inlining them removes 70% of object-store PUTs and GETs
while adding only 15% of body bytes to the metadata store. Measure your own distribution; the
threshold is a tuning knob, not a principle. Those inline bytes are not in the section 3 metadata
estimate: 15% of the 50 GB/day of never-expiring raw text is ~2.5 GB/day compressed, about 0.9 TB/year,
more than the row overhead itself. That pulls the v2 → v3 metadata migration forward and is a reason to
keep the threshold small.

**Layout in the bucket.** Keys look like `bodies/ttl-1w/{paste_id}`. Grouping by expiry class lets
a bucket lifecycle rule act as a backstop for cleanup (section 7.3). Random IDs spread keys evenly,
which modern object stores handle well without manual prefix sharding.

**Compression and encryption.** Compress first (ciphertext does not compress), then encrypt with a
per-paste data encryption key (DEK) that is itself wrapped by a KMS key. The DEK is what makes erasure
from backups tractable (section 7.9).

**Consistency between the stores.** The body is written first; the metadata row is the commit point.
A paste exists if and only if its row says `active`. Deletion goes the other way: mark the row first,
then purge caches, then delete the body. A periodic reconciler lists objects with no live row (and
rows whose object is missing, which should be zero and pages someone if not).

### 7.3 Expiry and TTL cleanup

Expiry has to be **correct** on every read and **eventually reclaimed** in storage. These are
separate mechanisms.

- **Correctness on read.** Every read checks `expires_at` against the server clock, including cache
  hits, and returns `410`. Every cache TTL (in-process, distributed, CDN, browser) is capped at the
  remaining lifetime. This alone makes expiry correct, even if cleanup lags by days.
- **Reclamation.** A sweeper walks `expiry_index` one hour bucket at a time, in small batches
  (1,000 rows), marks rows `expired`, deletes the body object, and issues CDN purges for pastes that
  were cached. Batching keeps lock times and replication lag spikes small. Native TTL in the metadata
  store (DynamoDB TTL, Cassandra TTL) deletes the whole row, including the tombstone that keeps the ID
  from being minted again (section 7.1); use it for side records (index entries, idempotency records),
  not for the paste row itself, and keep the sweeper for rows, bodies and purges.
- **Backstop.** Bucket lifecycle rules expire objects under `bodies/ttl-1d/` after 2 days,
  `ttl-1w/` after 8 days, and so on: one day of slack because lifecycle rules work at day
  granularity and run asynchronously. Never-expiring pastes live under `bodies/perm/` with no rule.
- **Smoothing.** 5M expirations/day is ~50/s on average, but they arrive in the same diurnal waves as
  creates. The sweeper processes a bucket over the following hour with rate limiting; nothing user-
  visible depends on it.

**Burn after reading** is the hard variant: exactly one successful read. It needs an atomic
state transition, not a delete: `UPDATE paste SET status='burned' WHERE id=? AND status='active'`
(or a conditional write), and only the request that wins the transition gets the body. It is
incompatible with any caching, so these pastes are served with `Cache-Control: no-store` and bypass the
CDN. One real-world trap: chat apps and email scanners fetch URLs to build link previews, which
"reads" the paste before the human does. Mitigation: the URL serves an interstitial, and the body is
released only on an explicit `POST` from the "reveal" button, which preview bots do not send.

### 7.4 Caching immutable pastes and surviving virality

Immutability is the gift that makes this design cheap. A paste's bytes never change, so every
layer can cache it until it expires or is deleted, and there is no invalidation-on-update problem.
The only invalidation events are deletion, takedown and expiry.

**Headers by case** (see [RFC 9111](https://www.rfc-editor.org/rfc/rfc9111) for HTTP caching and
[RFC 9213](https://www.rfc-editor.org/rfc/rfc9213) for CDN-targeted cache control):

| Paste type | Browser | CDN | Why |
|---|---|---|---|
| Public, unlisted | `Cache-Control: public, max-age=min(remaining, 300)` | `CDN-Cache-Control: max-age=min(remaining, 86400)` | Long at the CDN where we can purge, short in browsers where we cannot; never past expiry |
| Private | `Cache-Control: private, no-store` | Not cached | Every read needs an ACL check |
| Burn after reading | `no-store` | Not cached | Exactly-once semantics |
| Still scanning (async verdict pending) | `no-store` | Not cached | Must be removable instantly; quarantined and blocked pastes return `410` |

Tag every cached response with a surrogate key equal to the `paste_id` (and the owner ID), so a single
purge call removes every variant (rendered, raw, different encodings) from every PoP. See
[CDN and edge](../building-blocks/cdn.md).

**A paste goes viral.** 50,000 requests/s on one URL:

1. **CDN** absorbs nearly all of it. With an origin shield (a mid-tier cache), each PoP misses to the
   shield, and the shield sends one request to origin. Even a 60-second CDN TTL reduces origin load
   for that key to a handful of requests per minute.
2. **Request coalescing** at the shield and in the read service: concurrent misses for the same key
   wait on one in-flight fetch instead of all hitting object storage.
3. **In-process LRU** in the read service keeps the hottest bodies in memory so one distributed-cache
   shard does not take the whole load.
4. **The render path matters.** If the HTML view is rendered per request with syntax highlighting,
   a viral paste burns CPU. Render once at creation (or on first read) and cache the rendered HTML as
   its own immutable artifact.

The **public recent feed** is a hot read of a different kind: scrapers poll it constantly to harvest
leaked credentials. Cache it for 5–10 seconds at the CDN, paginate by cursor, and offer a sanctioned,
authenticated feed API with its own quota, so scrapers have a cheaper path than hammering the HTML.

### 7.5 Visibility, access control and hosting untrusted content

**Visibility levels.**

| Level | Who can read | Listed / indexed | Protection |
|---|---|---|---|
| Public | Anyone | Recent feed, archive, search engines | None needed |
| Unlisted | Anyone with the URL | No; `X-Robots-Tag: noindex` | 131-bit ID (section 7.1) |
| Private | Owner and ACL principals | No | Auth + ACL check on every read; 131-bit ID as backup |
| Client-side encrypted | Anyone with the full URL including fragment | No | Server never sees plaintext |

**Client-side (zero-knowledge) encryption** is the strongest option for users and the hardest for
operators. The browser generates a key, encrypts the paste, uploads ciphertext, and puts the key in the
URL **fragment** (`#...`), which browsers do not send to the server ([RFC 3986](https://www.rfc-editor.org/rfc/rfc3986)
defines the fragment as client-side). [PrivateBin](https://privatebin.info/) is an open-source
pastebin built this way. The trade-off is stark: the server **cannot scan** encrypted pastes for
malware or leaked credentials, so abuse handling degrades to reports and metadata signals. Offer it
as an explicit mode with tighter size limits and shorter maximum expiry, not as the default.

**Hosting untrusted content safely.** Anything a user pastes will eventually be HTML, JavaScript or
an executable encoded as text. If the raw endpoint is served from the main domain, a paste can become
stored XSS against your logged-in users or a convincing phishing page on your domain. Defenses:

- Serve raw content from a **separate registrable domain** with no cookies (`pasteusercontent.example`,
  not a subdomain of `paste.example`), the same reason large platforms host user files on separate
  domains ([Google's discussion](https://security.googleblog.com/2012/08/content-hosting-for-modern-web.html)).
- Always `Content-Type: text/plain; charset=utf-8` plus `X-Content-Type-Options: nosniff`, so browsers
  never sniff it into HTML ([MDN](https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/X-Content-Type-Options)).
- `Content-Security-Policy: sandbox; default-src 'none'` on raw responses as a second layer.
- The rendered view escapes everything, and syntax highlighting runs on escaped tokens.
- Private pastes cannot use session cookies on a cookie-less domain. The main domain, after its ACL
  check, links to a short-lived signed raw URL (token bound to paste ID and viewer, valid for minutes),
  served with `no-store`.

### 7.6 Abuse, spam and malware scanning

A pastebin is attractive to attackers because it is anonymous, free, reputable-looking and serves
raw text over HTTPS. Common abuse classes:

| Abuse | What it looks like | Detection |
|---|---|---|
| Credential and data dumps | Lists of emails and passwords, database exports | Pattern and volume heuristics, known-breach hash matching |
| Accidentally leaked secrets | Cloud keys, tokens and private keys in logs or configs | Provider-specific secret patterns plus entropy checks |
| Malware staging | Base64 or hex payloads fetched by a loader from the raw URL | Decode-and-scan, malware signature rules, unusual raw fetch patterns (same paste fetched by many non-browser clients) |
| Phishing and scam text | Links to credential-harvesting sites | URL extraction plus reputation lookups (for example Google's [Web Risk API](https://cloud.google.com/web-risk/docs/overview); the Safe Browsing API is for non-commercial use only) |
| Spam and SEO | Thousands of near-identical public pastes with links | Near-duplicate detection (MinHash; see [probabilistic structures](../building-blocks/probabilistic.md)), per-account velocity |
| Illegal content | Content you are legally required to remove or report | Reports, trusted-flagger channels, legal workflow |

**Pipeline.** Scanning is tiered by cost:

1. **Synchronous, < 20 ms:** size and encoding checks, blocklisted hashes, compiled regexes for
   high-confidence secret formats, URL blocklist. At 300 creates/s × 10 KB that is 3 MB/s of text to
   scan: trivial, so it is affordable to run on every paste.
2. **Asynchronous, seconds:** decode embedded base64, run malware signature rules, an ML classifier,
   URL reputation, near-duplicate clustering. The verdict sets `status` to `active`, `quarantined` or
   `blocked`.
3. **Retroactive:** when a new rule ships, rescan recent pastes; when an abuse report arrives, rescan
   that paste and its near-duplicates.

**Decision policy.** Async scanning keeps write latency low but leaves a window where bad content is
reachable. Close it where it matters: **public** pastes from new or low-reputation creators are not
listed in the feed until the async scan passes (the URL works, the listing waits). Pastes that trip
the secret detector can be auto-converted from public to unlisted, with a notice to the creator, which
protects careless users without blocking them.

**Takedown is a write that must beat every cache.** Set `status = blocked` in the metadata store,
purge the CDN by surrogate key, broadcast an invalidation to read-service LRUs, then delete the body.
Track "time from decision to last byte served" as an SLI; a target of under 60 seconds is reasonable.

```mermaid
stateDiagram-v2
    [*] --> Scanning: created
    Scanning --> Active: async scan clean
    Scanning --> Quarantined: suspicious
    Scanning --> Blocked: high-confidence bad
    Active --> Quarantined: report or new rule
    Quarantined --> Active: reviewer clears
    Quarantined --> Blocked: reviewer confirms
    Active --> Expired: expires_at passed
    Active --> Deleted: owner or erasure request
    Active --> Burned: burn-after-reading consumed
    Blocked --> Purged: body and caches removed
    Expired --> Purged: sweeper
    Deleted --> Purged: deletion workflow
    Burned --> Purged: sweeper
    Purged --> [*]
```

Note that `Scanning` pastes are readable by URL (unless the quick scan flagged them); the state
controls listing and caching, not existence.

### 7.7 Rate limiting and anti-scraping

Limits are per dimension, enforced at the gateway with the patterns in the
[distributed rate limiter](rate-limiter.md) case study:

| Limit | Example policy | Purpose |
|---|---|---|
| Creates per IP (anonymous) | 10/hour, burst 3 | Spam and dump floods |
| Creates per account | 100/hour free, higher for paid | Fair use |
| Bytes created per account per day | 50 MB free | Free hosting abuse |
| Reads of `/raw` per IP | 600/minute | Bulk scraping |
| `404`s per IP and per ASN | 30/minute | Enumeration scans (the signal is misses, not hits) |
| Recent-feed polls per IP | 1 per 10 s | Feed scraping |

New-account and new-IP reputation is the force multiplier: a brand-new anonymous IP gets lower
limits, a shorter maximum expiry and delayed listing. Accounts with history earn their way up.

### 7.8 Analytics: view counts without writes on the read path

Owners want "this paste has 12,345 views". Updating a counter column in the `paste` row on every read
would put a write on the hot path and a lock on the hottest row exactly when it goes viral, which is
the failure the [distributed counter](distributed-counter.md) case study is about. Instead:

- The read service emits a view event into an in-memory buffer, flushed in batches to the event log.
  If the log is down, drop events and count the drops; never block a read.
- CDN-served views never reach origin, so CDN edge logs are a second source. The pipeline merges both
  and filters bots and prefetchers.
- A stream job aggregates per paste per minute and upserts daily rollups. Unique viewers use a
  HyperLogLog sketch per paste per day (about 12 KB at the standard precision, merged across sources).
- The displayed count is approximate and seconds to minutes behind, which no one minds.

### 7.9 Deletion, takedown and GDPR erasure

Deleting a paste touches more places than writing it did:

```mermaid
sequenceDiagram
    participant O as Owner
    participant A as Paste API
    participant M as Metadata store
    participant C as CDN
    participant R as Read services
    participant S as Object storage
    participant K as Key service
    O->>A: DELETE /v1/pastes/{id}
    A->>M: status = deleted (tombstone)
    M-->>A: ok
    A-->>O: 204
    A-)C: purge surrogate key {id}
    A-)R: invalidate {id}
    A-)S: delete bodies/.../{id}
    A-)K: destroy DEK for {id}
    Note over M: tombstone keeps ID reserved, content fields cleared
```

**Ordering.** The tombstone comes first, so every read path returns `410` even if a later step lags.
Then caches, then the body, then the key. Each async step is retried from a durable work queue until it
succeeds.

**GDPR erasure** (Article 17 of the [GDPR](https://eur-lex.europa.eu/eli/reg/2016/679/oj), with the
response deadline in Article 12) adds two hard parts:

1. **Find everything.** An erasure request for a user means all their pastes, their account, and
   personal data in logs (IP addresses in access logs, CDN logs, analytics events). Keep log
   retention short (for example, 30 days for raw access logs) and pseudonymize IPs in analytics at
   ingestion, so that "erase from logs" is mostly "wait for retention".
2. **Backups.** You cannot practically rewrite every database snapshot and object-store version to
   remove one paste. **Crypto-shredding** solves this: each paste body is encrypted with its own DEK;
   destroying the DEK makes every copy of the ciphertext, in every backup, unreadable. That holds only
   if the key service is the one place the DEK lives (the paste row stores `dek_id`, not the wrapped
   key, or every database backup carries a recoverable copy) and the key service's own backups have a
   short, documented retention; a restored key-store backup would resurrect the key. Metadata rows in
   backups still contain the ID and timestamps; minimize what personal data lives in them, and document
   that restored backups re-apply the deletion log before serving.

**Internal deduplication versus erasure.** If two users paste identical content and you store one
blob, deleting one user's paste cannot delete the blob, and crypto-shredding needs a per-paste key.
At ~31 TB after five years, the storage saved by dedup is not worth that complexity. **Decision: no
cross-paste body dedup.**

**Legal holds** invert all of this: a paste under a law-enforcement preservation request must not be
destroyed even if the owner deletes it. Model it as a flag that the deletion workflow and the expiry
sweeper check before deleting the body or destroying the DEK, visible to auditors. The bucket
lifecycle backstop (section 7.3) does not read that flag, so a held body must also be copied out of
its `ttl-*` prefix or placed under an object-level legal hold, or the lifecycle rule deletes it anyway.

### 7.10 Multi-region

Reads are global and mostly served by the CDN, so origin can live in two or three regions.

- **Writes go to the creator's nearest region**, which becomes `home_region`. No cross-region
  coordination is needed to create a paste, because random IDs do not collide in practice and
  put-if-absent still guards the home region.
- **Metadata replicates asynchronously** to the other regions; bodies are replicated by the object
  store's cross-region replication.
- **Read-your-writes across regions.** A user creates a paste in Frankfurt and sends the URL to a
  colleague in Singapore, whose request lands before replication. On a miss, the read service looks at
  the region hint embedded in the ID (a short prefix in the random space, or a lookup table) and reads
  from the home region before returning `404`. That miss must not be negative-cached. The same
  fallback applies to the body: object-store cross-region replication runs separately from metadata
  replication and is often slower (minutes), so a local row hit can still be a local object miss.
- **Deletes and takedowns** replicate the tombstone and fan out cache purges in every region.

## 8. Scaling and evolution

| Stage | Load | Design | What breaks next |
|---|---|---|---|
| v1 | 10K pastes/day | One app, one PostgreSQL with bodies in a `text` column, random IDs, a cron job deleting expired rows, render on read | Table and backup size; one viral paste saturates the app's CPU and bandwidth |
| v2 | 1M pastes/day | Bodies to object storage (small ones inline), CDN with surrogate-key purge, separate user-content domain, Redis cache, async scanning, rate limits, read replicas, view events to a queue | Metadata past ~1 TB; abuse operations workload; single-region availability |
| v3 | 10M pastes/day, global | Partitioned KV metadata keyed by `paste_id`, two ID classes, tiered scanning with trust-and-safety tooling, per-paste DEKs and crypto-shredding, multi-region writes with home-region fallback, stream-based analytics | Cost of storing never-expiring pastes forever; legal workflow volume |

The most common real-world scaling incident is not throughput at all: it is a single paste going
viral (bandwidth, render CPU) or a single spam campaign (abuse operations). Both are solved by
architecture added in v2, not v3.

**Migrating metadata from PostgreSQL to a KV store (v2 → v3).** Dual-write new pastes to both stores,
backfill historical rows in ID order with a checkpointed job, then shift reads per percentage with
shadow comparison, and finally retire the old table. The owner index and the expiry index move to
their own tables, because a KV store will not give you arbitrary secondary queries for free.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Object storage slow or erroring | Origin reads of large pastes fail; creates fail | Error rate and p99 per store operation | CDN and cache keep serving hot pastes; creates fail fast with retryable `503`; inline small pastes are unaffected |
| Metadata store primary failover | Creates unavailable for ~30 s | Write error rate | Client retries with the same `Idempotency-Key`; reads continue from replicas |
| Crash between body write and row insert | Orphaned blob | Reconciler count | Body-first ordering makes this harmless; reconciler deletes orphans after 24 h |
| Viral paste on a cold CDN | Origin and object store hammered for one key | Per-key request rate, shield miss rate | Origin shield, request coalescing, in-process LRU, pre-rendered HTML |
| Enumeration scan | Load on store; leaks if IDs are short | `404` rate per IP and ASN | 131-bit unlisted IDs, `404` rate limits, negative caching |
| Stored XSS via raw endpoint | Session theft on main domain | Security testing, CSP reports | Separate cookie-less domain, `text/plain` + `nosniff`, CSP sandbox |
| Malware campaign uses raw URLs | Domain reputation damage, blocklisting by security vendors | Reports, raw-fetch anomaly detection | Tiered scanning, fast takedown with purge, relationships with security vendors for reporting |
| Takedown does not reach the CDN | Deleted content still served | Synthetic probe after each purge | Purge by surrogate key, verify, retry from a durable queue |
| Sweeper falls behind | Storage cost grows; no correctness impact | Backlog age metric | Read-time expiry checks; lifecycle backstop; scale sweeper workers |
| KMS outage | Cannot decrypt bodies not in cache | KMS error rate | Cache unwrapped DEKs in memory for minutes (encrypted at rest); cached and CDN copies keep serving |
| Preview bots consume burn-after-reading pastes | Recipient sees "already read" | User reports | Interstitial with explicit `POST` reveal |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why |
|---|---|---|---|
| ID generation | Random, two lengths (8 public, 22 unlisted/private) | Counter + permutation as in the URL shortener | Write rate is low; unlisted security depends on density, not predictability |
| Body storage | Object storage, small bodies inlined | All in database | Cost per GB, buffer pool health, backup size |
| Expiry | Read-time check + sweeper + lifecycle backstop | Rely on store TTL alone | TTL deletes lag; correctness must not depend on cleanup |
| Caching | Long CDN TTL with surrogate-key purge, short browser TTL | Long browser TTL with `immutable` | We can purge a CDN, not a browser; deletion must work |
| Scanning | Sync cheap + async deep, delayed listing | All synchronous | Deep scans take seconds; most pastes are benign |
| Client-side encryption | Opt-in mode with tighter limits | Default for all | Strong privacy but blinds abuse detection |
| Body dedup | None | Content-addressed blobs | Breaks per-paste erasure and crypto-shredding; savings small |
| Metadata store | Postgres → partitioned KV | KV from day one | Postgres is simpler and better for admin queries until terabytes |

!!! tip "Principal's lens"
    - **You are a hosting provider for untrusted content.** The architecture decision with the most
      leverage is the separate user-content domain; it costs almost nothing on day one and is very
      expensive to retrofit once millions of raw URLs are embedded in scripts and documentation.
    - **"Unlisted" is a security promise.** Write down its threat model (random guessing, link
      previews, referrer leaks, CDN logs) and size the ID entropy from the fill ratio, not from
      aesthetics.
    - **Deletion is the feature legal will audit.** Model the deletion workflow as a durable,
      observable process with an SLO, and design crypto-shredding in before the first backup exists.
    - **Never-expiring pastes are an unbounded liability.** Storage is cheap, but every stored paste
      is also a future abuse report, erasure request and breach surface. Consider making "never" a
      paid or signed-in feature, and expiring dormant anonymous pastes after a long period of no reads.
    - **Run abuse operations as a product,** with tooling, queues, metrics and on-call, not as an
      afterthought for the infrastructure team.

## 11. Interview follow-ups

??? question "Why not reuse the URL shortener's counter-plus-permutation key scheme?"
    Its strengths (no collisions at a high write rate, the shortest possible codes) matter little at
    300 writes/s and for URLs people copy rather than type. Its weakness matters a lot: it hides
    *which* code comes next but not *how many* codes are valid. With 8 characters and tens of billions
    of pastes, about one random guess in 6,000 hits a real paste. Unlisted pastes need ~128 bits of
    randomness so that density is negligible, and at that length a plain random generator with
    put-if-absent is the simplest correct answer.

??? question "How do you make the creator's link work instantly in another region?"
    The ID carries (or maps to) its home region. On a local miss, the read service reads from the home
    region before returning `404` and does not negative-cache that miss. Async replication catches up
    within seconds, after which reads are local again.

??? question "A paste with leaked production credentials goes viral. What happens, step by step?"
    The quick scanner probably flagged the secret pattern at creation and converted it to unlisted; if
    not, a report or rescan quarantines it. Quarantine sets the status, purges the CDN by surrogate
    key, and invalidates read-service caches, so new reads return `410` within about a minute.
    Separately, notify the affected provider or customer if you participate in secret-reporting
    programs. Then ask what failed: the pattern list, the listing delay, or the purge path.

??? question "Why serve raw pastes from a different domain?"
    Browsers enforce isolation by origin and send cookies by domain. Raw content on the main domain
    could run script in the context of logged-in users (stored XSS) or host a phishing page under your
    brand. A separate registrable domain with no cookies, `text/plain`, `nosniff` and a CSP sandbox
    removes both risks even if one layer fails.

??? question "How do you delete a paste from backups to satisfy an erasure request?"
    You do not rewrite backups; you make the copies unreadable. Each body is encrypted with its own
    data key wrapped by KMS; destroying that key crypto-shreds every copy, including those in
    snapshots and object versions. Restores re-apply the deletion log before serving. Document the
    remaining metadata in backups and its retention period.

??? question "How would you implement burn-after-reading correctly?"
    A conditional state transition (`active` → `burned`) where only the winning request returns the
    body; no CDN or shared caching (`no-store`); the body deleted by the sweeper afterwards. Protect
    against link-preview bots with an interstitial that releases the body only on an explicit `POST`.

??? question "The metadata table is 4 TB and growing. What do you do?"
    First, check what is growing: never-expiring anonymous pastes are the usual culprit, and a product
    policy (expire dormant anonymous pastes) may be the cheapest fix. Then move metadata to a
    partitioned store keyed by `paste_id` (point lookups partition perfectly), move the owner and expiry
    indexes into their own tables, and migrate with dual writes, a backfill and shadow reads.

## References

- [The design framework: compact Pastebin worked example](../start/framework.md#worked-example-design-pastebin) —
  the 45-minute version of this design.
- [RFC 9111: HTTP Caching](https://www.rfc-editor.org/rfc/rfc9111) and
  [RFC 9213: Targeted HTTP Cache Control](https://www.rfc-editor.org/rfc/rfc9213) — browser versus CDN
  cache directives.
- [Fastly: Working with surrogate keys](https://www.fastly.com/documentation/guides/full-site-delivery/purging/working-with-surrogate-keys/) —
  tag-based purging of every variant of an object.
- [Amazon S3: Managing the lifecycle of objects](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lifecycle-mgmt.html)
  and [DynamoDB Time to Live](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/TTL.html) —
  storage-native expiry as a cleanup backstop.
- [RFC 3986: URI Generic Syntax](https://www.rfc-editor.org/rfc/rfc3986) — the fragment component and
  why it stays on the client; [PrivateBin](https://privatebin.info/) — a zero-knowledge pastebin built on it.
- [Google Security Blog: Content hosting for the modern web](https://security.googleblog.com/2012/08/content-hosting-for-modern-web.html) —
  why user content lives on separate domains.
- [MDN: X-Content-Type-Options](https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/X-Content-Type-Options) —
  disabling MIME sniffing.
- [Google Web Risk](https://cloud.google.com/web-risk/docs/overview) (commercial) and
  [Safe Browsing](https://developers.google.com/safe-browsing/reference) (non-commercial use only) — URL reputation lookups.
- [Regulation (EU) 2016/679 (GDPR)](https://eur-lex.europa.eu/eli/reg/2016/679/oj) — Article 17 (right
  to erasure) and Article 12 (response deadlines).
- Related pages: [URL shortener](url-shortener.md), [unique ID generation](../building-blocks/id-generation.md),
  [object storage](../building-blocks/object-storage.md), [CDN and edge](../building-blocks/cdn.md),
  [caching](../building-blocks/caching.md), [rate limiting](../building-blocks/rate-limiting.md),
  [distributed counter](distributed-counter.md), [security architecture](../operations/security.md).
