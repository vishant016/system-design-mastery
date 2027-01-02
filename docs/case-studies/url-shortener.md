# Design a URL Shortener

!!! abstract "The problem in one minute"
    Users submit a long URL and get back a short one like `sho.rt/aZ3kP9q`; anyone who opens the short
    URL is redirected to the original. The system is extremely read-heavy (around 100 redirects per
    create), latency-sensitive on the redirect path, and deceptively simple. The interesting parts are
    how you mint billions of unique short keys without a coordination bottleneck, whether you redirect
    with 301 or 302 (which decides whether you can count clicks), how you keep hot links in memory,
    and the part most candidates forget entirely: a shortener is a free cloaking service for phishing
    and malware, so abuse defense is a first-class requirement.

## 1. Clarify the problem

The questions worth asking, with the answers this design assumes:

| Question | Assumed answer | Why it matters |
|---|---|---|
| How many new short URLs per day? | 100 million | Drives write QPS, key-space size and storage |
| Read-to-write ratio? | About 100:1 | Drives cache sizing and read path design |
| How long do links live? | Default forever; optional expiry set by creator | Drives storage growth and cleanup |
| Can users pick custom aliases? | Yes, for signed-in users | Second key namespace with uniqueness checks |
| Do we need click analytics? | Yes, per link: counts, referrer, country, device, near-real-time | Forces 302, adds an event pipeline |
| Same long URL submitted twice: same short URL? | Per user yes, globally no | Avoids leaking that someone else shortened a URL |
| Can a link's destination be edited? | Yes, by the owner (paid feature) | Forbids long-lived browser caching of redirects |
| Global users? | Yes, redirects must be fast worldwide | Multi-region read path |
| Short code length? | As short as possible, at most 7 characters | Key-space math |

## 2. Requirements

**Functional**

- Create a short URL from a long URL, optionally with a custom alias and an expiry time.
- Redirect a short URL to its destination.
- Owners can update the destination, disable the link and view click statistics.
- Expired or disabled links return 404 or 410, never someone else's destination.

**Non-functional**

- Redirect latency: p99 under 20 ms server-side within a region, excluding the client's network.
- Redirect availability: 99.99% (about 4.3 minutes of downtime a month). A dead shortener breaks
  every printed QR code and every embedded link at once; the blast radius is everyone else's product.
- Creation availability can be lower (99.9%); a failed create is retryable, a failed redirect is not.
- Durability: a created link must never be lost or silently changed.
- Short codes should not be trivially enumerable.

**Out of scope**

- Full user management, billing, link-in-bio pages and A/B destination routing.

## 3. Back-of-the-envelope estimates

Using 1 day ≈ 10⁵ s and peak ≈ 3x average (see
[back-of-the-envelope estimation](../foundations/estimation.md)):

**Writes**

$$
\frac{100 \times 10^6 \text{ creates/day}}{10^5 \text{ s/day}} = 1{,}000 \text{ creates/s average},\ \approx 3{,}000/\text{s peak}
$$

**Reads**

$$
100 \times 1{,}000 = 100{,}000 \text{ redirects/s average},\ \approx 300{,}000/\text{s peak}
$$

**Key space.** Over ten years we mint \( 100 \times 10^6 \times 365 \times 10 \approx 3.65 \times 10^{11} \)
links. With the 62-character alphabet `[0-9a-zA-Z]`:

| Length | Keys | Enough for 365B? |
|---|---|---|
| 6 | \( 62^6 \approx 5.7 \times 10^{10} \) | No, exhausted in about 1.5 years |
| 7 | \( 62^7 \approx 3.5 \times 10^{12} \) | Yes, about 10% used after 10 years |
| 8 | \( 62^8 \approx 2.2 \times 10^{14} \) | Plenty, but longer than required |

Seven characters it is. Note that 7 base62 characters hold about 41.7 bits; this matters later.

**Storage.** A row holds the code (7 B), destination (average ~100 B, max 2 KB), owner ID (8 B),
timestamps (16 B), flags and expiry (~10 B), plus store overhead. Budget roughly 500 bytes per row
including indexes:

$$
3.65 \times 10^{11} \times 500 \text{ B} \approx 1.8 \times 10^{14} \text{ B} \approx 180 \text{ TB}
$$

With 3x replication that is about 550 TB over ten years, or roughly 55 TB of new raw capacity per
year. That is a modest distributed key-value deployment, not a hard problem.

**Cache.** Link popularity follows a steep power law. Suppose 10 billion daily redirects touch about
1 billion distinct links, and the top 20% of those (200M links) serve the large majority of traffic:

$$
200 \times 10^6 \times 500 \text{ B} = 100 \text{ GB}
$$

A cache cluster with a few hundred gigabytes of RAM (replicated) holds the hot set comfortably.

**Bandwidth.** A redirect response is small (status line, `Location` header, a few other headers):
around 500 bytes. \( 100{,}000 \times 500 \text{ B} = 50 \text{ MB/s} \) average egress, about
400 Mbit/s; trivial.

**Analytics events.** 10 billion clicks/day at ~200 bytes each (code, timestamp, IP-derived country,
user agent class, referrer) is about 2 TB/day raw before compression. This is now the largest data
stream in the system, by a wide margin. Columnar compression typically gets that down several-fold.

!!! info "What the numbers tell you"
    Storage and bandwidth are easy. The real design pressure is (1) a read path that serves 300K RPS
    at single-digit milliseconds, (2) minting unique keys at 3K/s without a global lock, and (3) an
    analytics firehose that grows about 40x faster than the link table (~2 TB/day of clicks versus
    ~50 GB/day of new links).

## 4. API design

A small REST surface (see [API design](../foundations/api-design.md)):

```http
POST /v1/links
Authorization: Bearer <token>
Idempotency-Key: 6c1d...e9
Content-Type: application/json

{ "long_url": "https://example.com/some/very/long/path?utm=...",
  "custom_alias": "spring-sale",        // optional
  "expires_at": "2027-06-30T00:00:00Z"  // optional
}

201 Created
{ "code": "spring-sale", "short_url": "https://sho.rt/spring-sale",
  "long_url": "https://example.com/...", "expires_at": "2027-06-30T00:00:00Z" }
```

```http
GET /{code}
302 Found
Location: https://example.com/some/very/long/path?utm=...
Cache-Control: private, max-age=0
```

```http
PATCH  /v1/links/{code}          { "long_url": "...", "disabled": true }
GET    /v1/links/{code}/stats?from=2026-12-01&to=2026-12-26&group_by=country
DELETE /v1/links/{code}
```

Errors worth designing explicitly: `409 Conflict` when a custom alias is taken, `422` when the URL
fails validation or a safety check, `404` for unknown codes, `410 Gone` for expired or taken-down
links, and `429` when the creator exceeds their quota (see [rate limiting](../building-blocks/rate-limiting.md)).

The `Idempotency-Key` header makes client retries safe: a retried create returns the same code
instead of minting a second one.

## 5. Data model

The core access pattern is a point lookup by code. Nothing else is on the hot path.

| Entity | Key | Main attributes | Access patterns |
|---|---|---|---|
| `link` | `code` (partition key) | `long_url`, `owner_id`, `created_at`, `expires_at`, `status` (active, disabled, blocked), `version` | Get by code (300K/s), put-if-absent on create, update by owner |
| `links_by_owner` | `owner_id` + `created_at` | `code` | List my links (low QPS); a secondary index or separate table |
| `dedup` | `owner_id` + `sha256(long_url)` | `code` | "Did this user already shorten this URL?" on create |
| `click_event` | append-only stream | `code`, `ts`, `country`, `device`, `referrer_domain` | Written to a log, aggregated, never read on the hot path |
| `click_rollup` | `code` + `hour` | counts by dimension | Stats API |

**Store choice: a distributed key-value or wide-column store** (DynamoDB, Cassandra, Bigtable-style;
see [NoSQL databases](../building-blocks/databases-nosql.md)). Reasons:

- The workload is a single-key get and a conditional put. No joins, no multi-row transactions.
- It scales horizontally by hashing the code (see
  [partitioning and consistent hashing](../building-blocks/partitioning.md)), and codes are
  uniformly distributed by construction, so there are no hot partitions from the key itself.
- Conditional writes (`put if not exists`) give you collision-safe inserts without transactions.
- Native TTL support handles expiry cleanup.

A sharded relational database also works and is a reasonable choice if the team already runs one;
at 3K writes/s peak, a handful of shards would do. The cost is operating the sharding layer yourself.
Analytics go to a separate path: a log (Kafka-style; see [messaging](../building-blocks/messaging.md))
feeding a columnar store.

## 6. High-level design

```mermaid
flowchart LR
    U["Browser or app"] --> EDGE["Edge / CDN PoP<br/>TLS, WAF, bot rules"]
    EDGE --> LB["Regional L7 load balancer"]
    LB --> RS["Redirect service<br/>stateless"]
    LB --> WS["Link API service<br/>create, update"]
    RS --> LC["In-process LRU<br/>hottest codes"]
    RS --> CACHE["Distributed cache<br/>code to URL"]
    RS --> KV[("Link store<br/>KV, replicated")]
    WS --> ALLOC["Key allocator<br/>range leases"]
    WS --> SAFE["URL safety service<br/>blocklists, reputation"]
    WS --> KV
    RS -->|"click event"| LOG[["Click log<br/>partitioned"]]
    LOG --> AGG["Stream aggregator"]
    AGG --> OLAP[("Analytics store<br/>columnar")]
    SAFE -.->|"rescans, takedowns"| KV
```

**Write path.** The API service authenticates the caller, applies per-user quotas, normalizes and
validates the URL, runs a fast synchronous safety check, then obtains a code. For a custom alias it
does a conditional put on that alias; otherwise it takes the next code from its locally leased key
range (section 7.1) and does a conditional put. The response returns immediately; a deeper,
asynchronous safety scan follows.

**Read path.** The redirect service checks an in-process LRU (a few hundred thousand entries, a
few seconds TTL), then the distributed cache, then the store. On a hit it emits a click event to the
log asynchronously (fire-and-forget into a local buffer, never blocking the response) and returns a
302. Unknown codes are cached as negatives for a short time so scanners cannot hammer the store.

```mermaid
sequenceDiagram
    participant C as Client
    participant A as Link API
    participant K as Key allocator
    participant S as Safety service
    participant D as Link store
    participant R as Redirect service
    participant M as Cache
    participant L as Click log
    C->>A: POST /v1/links (long_url)
    A->>S: quick check (blocklist, domain reputation)
    S-->>A: ok
    A->>K: next code (served from local leased range)
    K-->>A: aZ3kP9q
    A->>D: put-if-absent(aZ3kP9q, long_url)
    D-->>A: created
    A-->>C: 201 short_url
    A-)S: deep async scan
    C->>R: GET /aZ3kP9q
    R->>M: get aZ3kP9q
    alt cache hit
        M-->>R: long_url
    else cache miss
        R->>D: get aZ3kP9q
        D-->>R: long_url
        R->>M: set aZ3kP9q (TTL)
    end
    R-)L: click event (async)
    R-->>C: 302 Location long_url
```

## 7. Deep dives

### 7.1 Generating short keys

Three families of solutions. Each produces a 7-character base62 code; they differ in coordination,
collision handling and predictability.

=== "Hash the URL"

    Compute `SHA-256(long_url + salt)`, reduce it modulo \( 62^7 \) (about 41.7 bits), and
    base62-encode the result to 7 characters.
    Insert with put-if-absent; on collision, change the salt (or append a counter) and retry.

    - Pros: no shared state, any node can mint a code; deterministic per input if you want dedup.
    - Cons: collisions grow as the table fills. The probability that a *new* key collides is about
      the fill ratio \( n / 62^7 \). After 10 years, \( 3.65 \times 10^{11} / 3.5 \times 10^{12} \approx 10\% \)
      of first attempts collide, and each collision costs an extra round trip to the store. Truncating
      a hash to ~42 bits keeps its output uniform but throws away its collision resistance: by the
      birthday bound, collisions start appearing after only a few million links.

=== "Counter + base62"

    A global counter increments per create; the number is base62-encoded. To avoid a single counter
    bottleneck, an allocator hands out **ranges** (for example, 10,000 IDs at a time) stored in a
    strongly consistent store (ZooKeeper, etcd, or a single-row table with compare-and-set). Each API
    server burns through its range locally.

    - Pros: zero collisions, no retry loop, one allocator call per 10,000 creates
      (3K/s peak means a lease request every ~3 seconds across the whole fleet).
    - Cons: sequential codes are enumerable; anyone can walk `aZ3kP9q`, `aZ3kP9r`, ... and scrape
      every link, including private documents people shortened. Codes also leak your volume.
      Crashed servers waste the rest of their range (harmless with a 3.5 trillion key space).

=== "Pre-generated key service (KGS)"

    A background job generates random unused codes and stores them in a "free keys" table; a key
    generation service hands batches to API servers and marks them used.

    - Pros: random-looking codes, no collision check on the hot path.
    - Cons: another stateful service with its own replication and failover; must guarantee a key
      is never handed out twice (two servers getting the same batch is a correctness bug); you store
      keys you have not used yet (a year of keys is 36.5B x ~8 B ≈ 300 GB).

**Decision: counter ranges passed through a keyed permutation.** Take the leased counter value
`n` (in a 41-bit domain, \( 2^{41} \approx 2.2 \times 10^{12} \), which fits in 7 base62 characters and
covers about 60 years at our rate), and pass it through a small format-preserving permutation, such as
a 4-round [Feistel network](https://en.wikipedia.org/wiki/Feistel_cipher) with a secret key, over that
41-bit domain (41 is odd, so use an unbalanced 20/21-bit split). A permutation is a bijection: distinct inputs give distinct outputs, so you keep the
counter's "no collisions, no retries" property while the output looks random. Without the key, an
attacker cannot predict neighbors.

This is a common pattern for public IDs generally; the [unique ID generator](unique-id-generator.md)
case study covers the allocator side in more depth.

| Approach | Collisions | Hot-path coordination | Enumerable? | Extra infra | Verdict |
|---|---|---|---|---|---|
| Hash + retry | Yes, rising with fill | None | No | None | Fine at small scale |
| Counter ranges | None | One lease per range | Yes | Small consistent store | Fine for internal tools |
| Pre-generated keys | None | Batch handout | No | Stateful key service | Works, heavier to operate |
| Counter + keyed permutation | None | One lease per range | No (without the key) | Small consistent store | **Chosen** |

!!! warning "Custom aliases share the namespace"
    Custom aliases and generated codes live in the same table. Generated codes are always exactly
    7 characters from the base62 alphabet; to prevent a user claiming an alias that the generator will
    later mint, either require custom aliases to be a different length (for example, at least 8
    characters or containing a hyphen) or keep the alias namespace on a separate path prefix. The
    put-if-absent protects correctness either way, but a collision would surface as a confusing
    failed create. Also keep a reserved-word list (`api`, `admin`, `login`, brand names) and a
    profanity filter.

### 7.2 301 vs 302, and what it does to analytics

[RFC 9110](https://www.rfc-editor.org/rfc/rfc9110) defines `301 Moved Permanently` as cacheable by
default and `302 Found` and `307 Temporary Redirect` as not cacheable unless explicit freshness
information is given.

| Choice | Behavior | Analytics | Destination edits | Load on you |
|---|---|---|---|---|
| 301 (no cache headers) | Browsers may cache the redirect for a long time | Repeat clicks from the same browser are invisible to you | Edits do not reach users who cached it | Lowest |
| 301 + `Cache-Control: max-age=3600` | Cached for an hour | Partial | Edits propagate within an hour | Low |
| 302 / 307 + `Cache-Control: private, max-age=0` | Every click comes back to you | Complete | Immediate | Highest |

**Decision: 302 by default**, because the product sells analytics and editable destinations. Offer
301 to customers who explicitly do not want tracking and prefer fewer hops. `307` preserves the
method and body of a `POST`; for links clicked in browsers it is equivalent to `302`, which is
universally understood, so `302` is the safer default.

The cost is that every click reaches your edge. That is exactly the 300K RPS read path sized above,
so the decision is a capacity decision as much as a product one.

**Click analytics without slowing redirects.** The redirect service writes the event into an
in-memory ring buffer and returns; a background thread batches events to the click log every
~100 ms. If the buffer fills (the log is down), drop analytics events and increment a counter.
Losing some clicks is acceptable; slowing every redirect is not. Downstream, a stream processor
(see [data pipelines](../patterns/data-pipelines.md)) rolls events into per-code hourly counts,
filters known bots, and deduplicates double-clicks within a short window. For exact counts that
customers are billed on, reconcile the streaming rollups against a daily batch job over the raw log.

### 7.3 Caching hot links

Link traffic is heavily skewed: a link in a viral post or a TV ad can take a large share of all
traffic for an hour. Three layers:

1. **Edge.** With 302 + `private`, browsers do not cache, but your own CDN can still cache the
   redirect response at the PoP for a few seconds using a header aimed only at CDNs
   (`CDN-Cache-Control`, standardized in [RFC 9213](https://www.rfc-editor.org/rfc/rfc9213); some CDNs
   use their own, such as `Surrogate-Control`). Even a 5-second edge TTL turns
   100K RPS on one hot link into one origin request per PoP every 5 seconds. Clicks are then counted
   from CDN logs rather than origin events, which is fine as long as the pipeline merges both.
   See [CDN and edge](../building-blocks/cdn.md).
2. **In-process LRU** in each redirect server: absorbs hot keys without a network hop, so no single
   cache shard melts. TTL of a few seconds bounds staleness after an edit.
3. **Distributed cache** (Redis or Memcached cluster, ~100–300 GB): read-through, TTL of hours,
   explicitly invalidated (delete, not update) when the owner edits or the safety service blocks a
   link. See [caching](../building-blocks/caching.md) and the [distributed cache](distributed-cache.md)
   case study.

**Hot-key and stampede protection.** When a hot entry expires, hundreds of servers miss at once.
Use request coalescing (one in-flight store read per key per server) and probabilistic early refresh.
Cache negative results (unknown code) for ~60 seconds, which stops enumeration scans from reaching
the store.

The [cache eviction lab](../labs/cache-eviction.md) lets you compare LRU and LFU on skewed workloads.

### 7.4 Expiration and cleanup

- **On read:** always check `expires_at` and `status`, even on cache hits, and return `410`. The cache
  TTL should be capped at the remaining lifetime of the link.
- **Physically deleting:** use the store's native TTL (DynamoDB TTL, Cassandra TTL) or a background
  sweeper that scans a secondary index on `expires_at` in small batches. Physical deletion can lag
  by hours or days; the read-time check makes that harmless.
- **Never recycle codes.** Reusing an expired code would silently send old printed QR codes, old
  emails and bookmarks to a stranger's destination. With 3.5 trillion keys there is no reason to
  reuse. Keep a tombstone row for deleted links so the code is never re-minted or re-claimed as an
  alias.

### 7.5 Abuse, malware and phishing

A shortener hides the destination, which is precisely what phishing campaigns want. If your domain
becomes known for malicious links, email providers and messaging apps start flagging or blocking
*every* link on it, including your paying customers'. Domain reputation is a business-critical asset.

Defense in depth:

| Layer | Mechanism |
|---|---|
| Creation quotas | Per-account and per-IP limits; anonymous creation heavily limited or disabled |
| Synchronous check | URL normalization, blocklisted domains, lookup against a threat list such as Google's [Web Risk API](https://cloud.google.com/web-risk/docs/overview) (local hash-prefix database, so no network call for most creates). The free [Safe Browsing API](https://developers.google.com/safe-browsing/reference) uses the same model but is licensed for non-commercial use only |
| Asynchronous scan | Fetch the destination in a sandbox, follow redirect chains, classify content; block if malicious |
| Periodic rescans | Destinations change after creation (domain expires, site gets compromised); rescan active links on a schedule weighted by click volume |
| Interstitials | For suspicious-but-unproven links, show a warning page instead of redirecting |
| Takedown flow | Abuse reports, trusted-reporter APIs, fast propagation: a block must purge every cache layer within seconds |
| Redirect-chain limits | Refuse to shorten other shorteners' links, which are a common cloaking trick |

The block path is a write that must beat caches: the safety service sets `status=blocked` in the
store, then publishes an invalidation that every redirect server and the CDN act on. Measure "time
from block decision to last redirect served" as an SLI.

### 7.6 Multi-region reads

Redirect traffic is global, and a cross-continent round trip is 70–150 ms. Serve reads from every
region:

- **Replicate the link table to all regions** asynchronously (multi-region tables in DynamoDB,
  multi-datacenter replication in Cassandra). The data is small (tens to hundreds of TB) and
  write-light, so full replication is cheap. See [multi-region architecture](../patterns/multi-region-cells.md).
- **Writes go to the creator's nearest region.** Key ranges are leased per region (each region
  owns disjoint counter ranges), so regions never coordinate to mint codes.
- **Replication lag.** A user creates a link in Europe and immediately pastes it into a chat read
  by someone in Asia; the Asian region may not have it yet (typically sub-second, occasionally
  longer). On a miss, the redirect service does not return 404 immediately: if the code's counter
  range belongs to another region (derivable from the code after inverting the permutation), it
  falls back to a read from that home region. The negative cache must not cache this miss.
- **Edits and blocks** propagate through the same replication; the invalidation message is fanned
  out to all regions.

## 8. Scaling and evolution

| Stage | Load | Design | What breaks next |
|---|---|---|---|
| v1 | 1K creates/day, 100K redirects/day | One app, one PostgreSQL with a unique index on `code`, random 7-char codes with retry | Nothing for a long time |
| v2 | 1M creates/day, 100M redirects/day (~1,200 RPS avg) | Add Redis read-through cache, read replicas, async click logging to a queue | Click counting in the primary DB; table size |
| v3 | 100M creates/day, 10B redirects/day | KV store, counter ranges with permutation, three cache layers, stream analytics, multi-region | Analytics cost; abuse operations headcount |
| v4 | Enterprise: custom domains, per-tenant data residency | Tenant-aware routing, per-region partitions for residency, per-tenant quotas | Certificate management for thousands of custom domains |

The first real scaling pain is usually not the redirect path; it is analytics writes landing in the
primary database (a counter update per click). Move clicks off the primary as early as v2.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Cache cluster down | All 300K RPS hit the store; store saturates | Cache hit-ratio and store latency alerts | In-process LRU absorbs the hottest keys; store provisioned for a large fraction of peak; load shedding of cold misses |
| Hot link (viral) | One cache shard and one store partition hammered | Per-key request rate, shard CPU skew | Edge caching for seconds, in-process LRU, request coalescing |
| Key allocator unavailable | No new ranges; creates fail once local ranges run out | Lease failure rate, remaining-range gauge | Lease large ranges, prefetch the next range at 50% use; existing redirects unaffected |
| Store region outage | Redirects fail in that region | Error rate SLO burn | Fail over traffic to another region via DNS / anycast; replicas are complete copies |
| Replication lag spike | New links 404 in remote regions | Replication lag metric | Fallback read to home region on miss; do not negative-cache |
| Click log outage | Analytics gap | Producer error rate, dropped-events counter | Bounded buffer, drop rather than block; backfill from CDN logs where available |
| Malicious link goes viral | Users phished; domain reputation damage | Abuse reports, threat-list rescans, anomaly on new-link click spikes | Fast block with global cache purge; interstitials; quarantine new links with sudden spikes |
| Enumeration scan | Load on store; privacy leak of unlisted links | Spikes of 404s per client | Non-sequential codes, negative caching, per-IP rate limits on 404s |
| Leaked permutation key | Codes become predictable | Not directly detectable | Treat as a secret; rotate for new ranges only (old codes remain valid since they are stored) |

## 10. Trade-offs and alternatives

- **302 vs 301:** you trade capacity for analytics and editability. If the product did not need
  analytics, 301 with a moderate `max-age` would cut origin traffic dramatically.
- **Global dedup of identical URLs:** saves a little storage but leaks information (anyone can learn
  that a URL was shortened before) and couples users' links (one owner's edit would affect another).
  Dedup per owner only.
- **Strong vs eventual consistency:** link creation needs strong uniqueness (conditional put in the
  home region); redirects tolerate eventual consistency with the home-region fallback.
- **Relational vs KV:** relational is simpler at small scale and gives you rich admin queries; KV
  wins once you need multi-region replication and tens of TB.
- **Shorter codes via variable length:** 6-character codes for the first 57 billion links, then 7.
  Saves one character for early links at the cost of more complex allocation; rarely worth it.

!!! tip "Principal's lens"
    - **The irreversible decisions are the domain name, the code alphabet and length, and the
      redirect semantics.** Every link ever printed depends on them. Choose them as if they are
      permanent, because they are. Google stopped taking new goo.gl links in 2019 and planned to switch
      every old link off in August 2025, then
      [kept the actively used ones](https://blog.google/technology/developers/googl-link-shortening-update/)
      because they were embedded in countless documents. Retiring a shortener is harder than running one.
    - **This is a trust-and-safety product with a redirect feature.** Staff the abuse pipeline
      from day one and measure time-to-block. One phishing wave can get the domain blocklisted by
      mail providers, which takes every customer down at once.
    - **Analytics is the cost center.** The link table is ~55 TB/year of raw growth; the click
      stream is ~2 TB/day raw. Retention tiers (raw for 30 days, hourly rollups for 2 years, daily
      forever) are where you save real money.
    - **A redirect outage breaks other people's products.** Run the redirect path as a separate
      deployable with its own SLO, deploy it more conservatively than the management API, and keep it
      dependency-free: no auth service, no safety service, no analytics on its critical path.
    - **Design for the takedown, not just the redirect.** Legal and abuse teams will need to block a
      link globally in seconds; that invalidation path is a feature that needs tests and an SLO.

## 11. Interview follow-ups

??? question "How would you guarantee two servers never hand out the same code?"
    Ranges are leased from a strongly consistent store with compare-and-set: read the high-water
    mark, write `mark + range_size` conditionally. Only one writer wins each increment. Each server
    then owns its range exclusively. The keyed permutation is a bijection, so distinct counters give
    distinct codes. The put-if-absent on the link store is a final safety net that turns any bug into a
    failed create rather than an overwritten link.

??? question "Why not just use a random 7-character code and retry on collision?"
    It is a fine design at small scale and has no shared state. The costs: collision rate grows with
    fill (about 10% of first attempts after ten years at our rate), each retry is a store round trip,
    and you need put-if-absent semantics everywhere. The permutation approach has the same
    non-guessable output without retries, at the cost of a tiny lease service.

??? question "A customer prints a QR code on 10 million product boxes. What do you promise them?"
    That the code never changes meaning, never gets recycled, and that the redirect path is held to
    a 99.99% SLO across regions. Offer a custom domain so their brand, not ours, carries the
    reputation, and make sure expiry is opt-in only. This is why codes are never reused.

??? question "How do you count unique visitors per link without storing every IP?"
    Use a HyperLogLog sketch per link per day (about 12 KB at standard precision, mergeable across
    servers and days). It estimates distinct counts with roughly 1% error. See
    [probabilistic data structures](../building-blocks/probabilistic.md).

??? question "One link gets 1 million clicks per second from a Super Bowl ad. What fails first?"
    Without edge caching, the cache shard holding that key and the redirect fleet's network to it.
    Mitigations: cache the redirect at the CDN for a few seconds (counting from CDN logs), in-process
    LRU on every redirect server, and request coalescing. With those, the origin sees one request per
    PoP per TTL rather than a million per second.

??? question "How would you let owners change the destination without breaking caching?"
    Write the new destination with a version bump, delete (not update) the distributed cache entry,
    and broadcast an invalidation so in-process LRUs drop it; their short TTL bounds staleness anyway.
    Use 302 so browsers do not hold the old destination. If a customer insists on 301, tell them edits
    will not reach users who already clicked.

??? question "How do you shard the analytics store so the stats page is fast for a link with billions of clicks?"
    Never query raw events for the stats page. Pre-aggregate into `(code, hour, dimension) -> count`
    rollups in the stream processor; the page reads at most a few thousand rows. Raw events go to
    cheap columnar storage for ad hoc analysis and backfills.

## References

- [RFC 9110: HTTP Semantics](https://www.rfc-editor.org/rfc/rfc9110) — definitions and caching
  rules for 301, 302, 307 and 308 redirects.
- [Google Web Risk](https://cloud.google.com/web-risk/docs/overview) (commercial use) and
  [Safe Browsing](https://developers.google.com/safe-browsing/reference) (non-commercial use) — threat lists
  and the hash-prefix lookup model for checking URLs locally.
- [RFC 9213: Targeted HTTP Cache Control](https://www.rfc-editor.org/rfc/rfc9213) — `CDN-Cache-Control`.
- Google, [goo.gl link shortening update](https://blog.google/technology/developers/googl-link-shortening-update/) (2025).
- [Amazon DynamoDB Time to Live](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/TTL.html) —
  how a KV store expires items in the background.
- [Feistel cipher](https://en.wikipedia.org/wiki/Feistel_cipher) — the construction behind
  small-domain keyed permutations.
- Related pages: [unique ID generation](../building-blocks/id-generation.md),
  [caching](../building-blocks/caching.md), [CDN and edge](../building-blocks/cdn.md),
  [probabilistic data structures](../building-blocks/probabilistic.md),
  [security architecture](../operations/security.md).
