# CDN & Edge

!!! abstract "In one minute"
    A content delivery network is a globally distributed tier of caching reverse proxies (points
    of presence, or PoPs) placed close to users. It cuts latency by terminating connections nearby
    and serving cached bytes without a trip to your origin, and it cuts origin load and egress
    cost by absorbing the vast majority of requests. The core design levers are **what is
    cacheable and for how long** (Cache-Control, cache keys), **how you change it** (versioned URLs
    vs purges), and **how misses reach the origin** (tiered caches, origin shield, request
    collapsing). The main trade-off is freshness against offload. Modern CDNs also run code at the
    edge, absorb DDoS attacks and terminate TLS for dynamic traffic. That makes them part of your
    application and a large shared dependency.

## Why it matters

Physics sets the floor: a user in São Paulo is ~120 ms round trip from a server in Virginia, and
an HTTPS page needs several round trips. A PoP 10 ms away makes those round trips cheap. Even
uncacheable API calls get faster, because TCP and TLS handshakes happen at the edge and the edge
reuses warm connections to your origin. See [Networking for Architects](../foundations/networking.md).

Scale sets the other constraint. One million concurrent video viewers at 5 Mbps is 5 Tbps,
more than any single origin site can push. A CDN with a 98% byte hit ratio turns that into 100
Gbps at the origin tier. For most consumer products the CDN serves the majority of bytes, which
makes it the biggest line item in bandwidth spend and one of the biggest blast radii in your
architecture.

## Core ideas

### How a CDN routes and caches

```mermaid
flowchart LR
    U1["User (Lisbon)"] --> E1["Edge PoP Lisbon"]
    U2["User (Madrid)"] --> E2["Edge PoP Madrid"]
    U3["User (Tokyo)"] --> E3["Edge PoP Tokyo"]
    E1 -->|"miss"| M1["Regional tier<br/>Frankfurt"]
    E2 -->|"miss"| M1
    E3 -->|"miss"| M2["Regional tier<br/>Tokyo"]
    M1 -->|"miss"| SH["Origin shield<br/>(one PoP near origin)"]
    M2 -->|"miss"| SH
    SH -->|"miss, collapsed"| O["Origin<br/>(object store / app servers)"]
```

**Getting users to a PoP.** Two main approaches:

- **Anycast**: every PoP announces the same IP prefixes, and BGP delivers each user to a nearby PoP.
  Simple for clients, it spreads DDoS traffic naturally, and a PoP can be drained by withdrawing its
  route. Cloudflare is the best-known example.
- **DNS-based mapping**: the CDN's authoritative DNS returns the IP of a PoP chosen from the resolver's
  location, live PoP load and network measurements. This allows finer, load-aware decisions but
  inherits DNS caching and resolver-location problems. Akamai's mapping system is the classic example.

**Cache hierarchy.** An edge PoP misses often for long-tail content, because each PoP only sees its
own users. Misses go to a **regional / mid-tier** cache that aggregates many edges, and then to an
**origin shield**, a single designated PoP in front of the origin. The shield means the origin sees
at most one request per object per TTL instead of one per PoP. With 300 PoPs, an object that
expires everywhere could otherwise trigger 300 origin fetches.

**Request collapsing (coalescing).** When 10,000 users request the same uncached object at once,
the PoP sends **one** request upstream and holds the other 9,999 until it returns. Without this, every
popular object's expiry is a [thundering herd](caching.md) at the origin.

### Pull vs push

| | Pull (origin pull) | Push (pre-positioning) |
|---|---|---|
| How | Edge fetches from origin on first miss, caches per headers | You upload content to the CDN storage ahead of demand |
| First request | Slow (miss) | Fast |
| Operational effort | Low. Origin stays the source of truth | You manage uploads, versions and deletions |
| Storage | Only what is requested, evicted by LRU-like policies | Everything you push, paid for whether requested or not |
| Best for | Websites, APIs, long-tail catalogs | Large known releases (game patches, OS updates), video catalogs filled off-peak |

Most CDNs today are pull-based with optional pre-warming. Netflix's Open Connect is a notable
push-style design: appliances inside ISP networks are filled with the titles predicted to be popular
during off-peak hours, so peak-time viewing barely touches the backbone.

### Cache keys and `Vary`

The **cache key** decides which requests share a cached object. By default it is roughly
`scheme + host + path + query string`. Getting it wrong either lowers the hit ratio (key too
specific) or serves the wrong content to users (key too broad):

- **Normalize the key**: sort query parameters, drop tracking parameters (`utm_*`, `fbclid`), lowercase
  the host. One page with 50 tracking variants is 50 cache entries otherwise.
- **`Vary`** tells caches that the response depends on a request header. `Vary: Accept-Encoding` is
  fine (a few variants: gzip, br, identity). `Vary: User-Agent` creates thousands of variants and
  effectively disables caching. `Vary: Cookie` makes every user's copy unique. Normalize instead:
  map User-Agent to a device class at the edge and key on that.
- **Anything that changes the response must be in the key**, or you get **cache poisoning** (see
  failure modes). Anything in the key that does *not* change the response wastes hit ratio.

### Freshness: TTLs and `Cache-Control`

| Directive | Meaning | Typical use |
|---|---|---|
| `max-age=N` | Fresh for N seconds in any cache | Static assets, public API responses |
| `s-maxage=N` | Overrides max-age for shared caches (CDN) only | Short browser TTL, longer CDN TTL |
| `public` / `private` | May / may not be stored by shared caches | `private` for per-user responses |
| `no-cache` | Store but revalidate before every use | HTML that must always be current but benefits from 304s |
| `no-store` | Never store anywhere | Sensitive data (banking pages, PII) |
| `immutable` | Will never change during its lifetime, so skip revalidation | Content-hashed assets |
| `stale-while-revalidate=N` | After expiry, serve stale for up to N s while refreshing in the background | Feeds, product pages, API reads |
| `stale-if-error=N` | Serve stale for up to N s if the origin errors | Resilience during origin outages |

`stale-while-revalidate` and `stale-if-error` are defined in RFC 5861. `CDN-Cache-Control`
(RFC 9213) and vendor `Surrogate-Control` headers let you give the CDN a different policy from
browsers, for example caching HTML at the edge for 5 minutes (purgeable) while telling browsers to
revalidate every time.

**Revalidation** uses validators: `ETag` + `If-None-Match`, or `Last-Modified` +
`If-Modified-Since`. A `304 Not Modified` saves the body bytes but still costs a round trip to the
origin.

```mermaid
sequenceDiagram
    participant U as Users
    participant E as Edge PoP
    participant O as Origin
    U->>E: GET /feed (object expired 5 s ago)
    E-->>U: serve stale copy immediately (within stale-while-revalidate)
    E->>O: one background revalidation, If-None-Match "v41"
    O-->>E: 200 with new body, ETag "v42"
    Note over E: replace cached object
    U->>E: GET /feed
    E-->>U: fresh v42 from cache
```

### Invalidation and versioned URLs

There are two ways to change cached content:

1. **Versioned (fingerprinted) URLs**: `app.3f9a1c.js`, `/img/hero.jpg?v=42`. The HTML references
   the new URL, the old object simply stops being requested and ages out. Set
   `Cache-Control: public, max-age=31536000, immutable`. This is the best approach for static assets:
   no purge, no race, atomic rollback (point HTML back at the old hash), and you can deploy assets
   before the HTML that references them.
2. **Purging**: explicitly evict by URL, by prefix, or by **tag / surrogate key** (tag every
   response with `product-123`, then purge every page that shows product 123 with one call).
   Needed for content whose URL can't change: HTML pages, API responses, images at canonical URLs.

Purges are eventually consistent across hundreds of PoPs (propagation from well under a second to
minutes depending on the provider), and a broad purge turns warm caches cold at once. More on that
in failure modes. Event-driven tag purging plus short TTLs plus `stale-while-revalidate` is the
standard approach for semi-dynamic content like product pages.

### Dynamic content acceleration

For responses that cannot be cached (personalized pages, API writes, checkout), a CDN still helps:

- **TCP and TLS termination at the edge**: handshakes cost ~10 ms round trips instead of ~150 ms.
- **Warm, long-lived connections from edge to origin**: no handshake or slow start on the long leg.
- **Better routes**: CDNs measure their own backbone and overlay paths and can route around
  congested internet paths.
- **Protocol upgrades**: HTTP/3 to the user even if your origin only speaks HTTP/1.1.

A cold uncacheable request from Sydney to us-east might drop from about four long round trips (DNS
aside) to one long round trip plus three short ones: roughly 800 ms → 250 ms.

### Edge compute

CDNs now run your code in their PoPs: lightweight isolates (Cloudflare Workers runs V8 isolates)
or WebAssembly (Fastly Compute), alongside function-style offerings like Lambda@Edge.

Good uses: authentication and token validation, A/B assignment, header and URL rewriting, geo and
bot rules, personalization of cached pages (fetch a cached shell, inject user-specific fragments),
image resizing, request routing for multi-region backends.

Limits to respect: tight CPU-time and memory budgets per request, cold starts on some platforms,
and **data locality**. Code at 300 PoPs talking to a database in one region is *slower* than code
next to the database, because every query crosses the long path. Edge compute pays off when it
needs no data, reads replicated or edge-cached data, or saves a round trip to the origin.

### Video delivery

Modern streaming is HTTP-based so it can ride CDN caches:

- The video is encoded into a **bitrate ladder** (for example 240p at 0.3 Mbps up to 4K at 15+ Mbps) and
  each rendition is cut into **segments** of a few seconds (2–10 s is typical).
- A **manifest** lists the renditions and segments: **HLS** (`.m3u8`, RFC 8216; its successor draft adds low-latency HLS) or **MPEG-DASH** (`.mpd`).
- The player measures throughput and buffer level and picks the next segment's rendition:
  **adaptive bitrate (ABR)**.
- Caching profile: segments are immutable (long TTLs, high hit ratio), while live manifests change every
  segment duration (TTL of about one segment, or less).
- **Live** adds a thundering-herd problem: every viewer requests the newest segment within the same
  few seconds. Request collapsing at the edge and at the shield is essential. Facebook described
  serving live-broadcast segments where more than 98% of requests were already in edge caches, and
  using coalescing at edge and origin caches for the rest.
- **Low-latency live** (LL-HLS, chunked CMAF) trades CDN efficiency for latency by delivering
  partial segments.

See the [Video Streaming Platform](../case-studies/video-streaming.md) case study.

### Security at the edge

- **DDoS absorption**: an anycast CDN spreads a volumetric attack across every PoP's capacity
  instead of concentrating it on your origin's uplink. Large CDNs have total network capacity measured in
  hundreds of Tbps (Cloudflare [passed 500 Tbps](https://blog.cloudflare.com/500-tbps-of-capacity/)
  in 2026).
- **WAF and bot management**: inspect requests at the edge (SQL injection patterns, credential
  stuffing, scraping) before they consume origin capacity.
- **Signed URLs and signed cookies**: the origin issues a URL with an expiry and an HMAC or
  public-key signature (optionally bound to an IP or path prefix). The edge validates it without
  calling the origin. This is how paid video, private downloads and user uploads are protected.
- **Origin cloaking**: the origin accepts traffic only from the CDN (IP allow-lists, mTLS between CDN
  and origin, or a secret header). Otherwise attackers bypass the CDN and hit the origin directly.
- **TLS key management**: the CDN holds your certificates. Treat CDN configuration and credentials as
  production-critical secrets.

### Cost model: egress

Bandwidth out to the internet (**egress**) dominates CDN cost. List prices for cloud and CDN egress
in the first volume tiers are typically several US cents per GB, and committed contracts at
petabyte scale cost a fraction of that. Worked example for a media site serving **2 PB/month**:

$$
2\,\text{PB} = 2 \times 10^{6}\,\text{GB}
$$

| Price per GB | Monthly egress cost |
|---|---|
| $0.08 (list, low volume) | $160,000 |
| $0.02 (negotiated) | $40,000 |
| $0.005 (very large commit) | $10,000 |

Average throughput: \( 2 \times 10^{15} \times 8 \,/\, 2.5 \times 10^{6}\,\text{s} \approx 6.4\,\text{Gbps} \), with
peaks of roughly 13–19 Gbps at 2–3× average. Commit levels are usually sized on the 95th-percentile
peak, so peak shape matters as much as total bytes.

**Hit ratio is the multiplier on origin cost.** Origin traffic = total × (1 − hit ratio). Going from
95% to 99% looks like +4%, but origin bytes and requests drop from 5% to 1% of the total, a 5× reduction in
origin servers and origin egress. Distinguish **request hit ratio** (drives origin CPU) from **byte
hit ratio** (drives origin bandwidth). Big video files and small API calls behave very differently.

Other cost levers: compression (Brotli for text), modern image formats (WebP/AVIF), right-sized
images, keeping origin and CDN on the same provider (origin-to-CDN transfer is often discounted
or free), and peering or embedded appliances at very large scale (Netflix Open Connect).

### Multi-CDN

Large properties often use two or more CDNs, steering traffic per region by real-user measurements
(RUM), cost and availability.

| Benefit | Cost |
|---|---|
| Survive a full CDN outage (they happen) | Lowest-common-denominator features. Edge code and WAF rules must be ported or duplicated |
| Better performance per region (pick the best CDN per country or ISP) | Each CDN sees only part of the traffic, so hit ratios drop and origin load rises |
| Negotiating leverage on price | Purges, certificates, logs and config must be kept in sync across vendors |
| Capacity for huge events | A steering layer (DNS-based, RUM-driven) that becomes its own critical dependency |

Use an origin shield (or your own mid-tier cache) behind all CDNs so the lower hit ratio doesn't
multiply origin load.

## How it works under the hood

**Inside a PoP.** A PoP is a rack (or many racks) of servers behind routers and L4 balancers
(see [Load Balancing](load-balancing.md)). Requests for an object are usually hashed (consistent
hashing on the cache key) to the server that owns it, so each object is stored once per PoP and the
PoP's total disk and RAM act as one large cache. Hot objects may be replicated to several servers.
Storage is tiered: RAM for the hottest objects, then NVMe SSD, sometimes HDD for the long tail.
Eviction is LRU-like with admission policies that keep one-hit wonders (objects requested once)
from flushing valuable content.

**Why the hierarchy works mathematically.** Popularity follows a heavy-tailed (Zipf-like)
distribution. A small edge cache holds the head and serves most requests. A mid-tier that
aggregates 20 PoPs sees 20× the request stream, so the tail objects it holds get enough requests to be
worth caching. Each tier trades extra latency on a miss for a higher combined hit ratio.

**Purge propagation.** A purge API call fans out to every PoP (often through a message bus or a
gossip-style system). Tag-based purge requires each PoP to index objects by tag. Some providers
"soft purge" (mark stale and revalidate) instead of deleting, which avoids origin floods because
stale content can still be served while revalidation happens.

## Trade-offs

| Decision | Option A | Option B | Prefer A when | Prefer B when |
|---|---|---|---|---|
| Change propagation | Versioned URLs | Purge (URL or tag) | Static assets, anything you can rename | Canonical URLs: HTML, APIs, SEO pages |
| Freshness | Long TTL + purge | Short TTL + stale-while-revalidate | Content changes rarely but must update quickly | Content changes often, slight staleness is fine |
| Routing | Anycast | DNS-based mapping | Simplicity, DDoS resilience | Fine-grained, load-aware PoP selection |
| Distribution | Pull | Push / pre-position | Long tail, unpredictable demand | Known large releases, predictable video catalogs |
| Personalization | At origin (bypass cache) | At edge (cached shell + edge code) | Heavy per-user data, low traffic | High traffic pages with small per-user parts |
| Vendor strategy | Single CDN | Multi-CDN | Simplicity, edge features, moderate scale | Very large scale, strict availability, cost leverage |

## Numbers to remember

| Quantity | Typical value |
|---|---|
| User → nearest PoP RTT (well-served regions) | ~5–30 ms |
| Hit ratio, static assets | 90–99%+ |
| Hit ratio, HTML / APIs with short TTLs | 30–90%, highly workload-dependent |
| Origin load | total × (1 − hit ratio): 99% → 1%, 95% → 5% |
| Video segment length | 2–10 s (live: often 2–6 s) |
| Live manifest TTL | ≈ one segment duration or less |
| Long-lived asset TTL | 1 year (`max-age=31536000, immutable`) |
| Egress list price (low tiers) | Several US cents per GB, much lower with commits |
| 1M viewers × 5 Mbps | 5 Tbps at the edge |
| Purge propagation | Sub-second to minutes, provider-dependent |

## Failure modes and gotchas

- **Cache poisoning.** An *unkeyed* input (for example `X-Forwarded-Host`, or an unkeyed query
  parameter) changes the response, an attacker sends a crafted request, and the poisoned response is
  cached and served to everyone. Fix: key on every input that affects the response, strip
  unexpected headers at the edge, and never reflect request headers into cached responses.
- **Web cache deception.** An attacker tricks a victim into loading `/account/profile/x.css`. The origin
  ignores the suffix and returns the private profile, and the CDN caches it as a "static" `.css`.
  Fix: cache by explicit rules and `Cache-Control` from the origin, never by file extension alone.
  Mark personalized responses `private` or `no-store`.
- **Caching `Set-Cookie` or personalized responses** leaks one user's session or data to others.
  Default to not caching responses with `Set-Cookie` or `Authorization`.
- **Origin overload after a purge.** A global purge-all on a site at 1M RPS with a 99% hit ratio takes
  origin load from ~10K RPS toward ~1M RPS for a short time: a 100× spike. Mitigate with soft purge,
  targeted tag purges, origin shield, request collapsing, and rate-limited or staged purges.
- **Thundering herd on expiry.** Popular objects expiring at the same moment across PoPs. Mitigate
  with collapsing, `stale-while-revalidate`, and jittered TTLs.
- **Negative caching gone wrong.** A transient 404 or 500 cached with a long TTL keeps "breaking" the
  page after the origin recovers. Cache errors for seconds, not hours. Use `stale-if-error` to prefer
  old good content.
- **Origin bypass.** Attackers find the origin IP (old DNS records, email headers) and DDoS it
  directly. Cloak the origin.
- **The CDN itself fails.** A bad global configuration push at a CDN provider can take down large parts of
  the web in minutes (see In the real world). Plan for it: multi-CDN or a tested bypass path for the most
  critical traffic.
- **Cache key fragmentation** from tracking parameters, `Vary: User-Agent` or random query strings
  silently halves your hit ratio. Monitor hit ratio per path prefix.

## In the real world

- **Akamai** described its globally distributed platform, including DNS-based mapping and tiered
  distribution, in
  [The Akamai Network: A Platform for High-Performance Internet Applications](https://dl.acm.org/doi/10.1145/1842733.1842736)
  (ACM SIGOPS OSR, 2010).
- **Netflix Open Connect** embeds caching appliances inside ISP networks and fills them off-peak:
  [Open Connect](https://openconnect.netflix.com/) and
  [How Netflix works with ISPs around the globe](https://about.netflix.com/en/news/how-netflix-works-with-isps-around-the-globe-to-deliver-a-great-viewing-experience).
- **Facebook** explained segment caching and request coalescing for live video in
  [Under the hood: Broadcasting live video to millions](https://engineering.fb.com/2015/12/03/ios/under-the-hood-broadcasting-live-video-to-millions/).
- **Cloudflare** documents tiered caching and how Workers run in V8 isolates:
  [Tiered Cache](https://developers.cloudflare.com/cache/how-to/tiered-cache/),
  [How Workers works](https://developers.cloudflare.com/workers/reference/how-workers-works/).
  Its [July 2, 2019 outage write-up](https://blog.cloudflare.com/details-of-the-cloudflare-outage-on-july-2-2019/)
  shows how one bad WAF rule pushed globally exhausted CPU across its edge. The same failure shape
  returned in 2025: on [18 November](https://blog.cloudflare.com/18-november-2025-outage/) a generated
  bot-management file grew past a hard size limit and crashed proxies worldwide, and on
  [5 December](https://blog.cloudflare.com/5-december-2025-outage/) a global configuration change broke
  about 28% of its HTTP traffic for about 25 minutes. Its
  [follow-up plan](https://blog.cloudflare.com/fail-small-resilience-plan/) is to roll out configuration
  in stages, with health checks, the way code is rolled out.
- **Fastly**'s [summary of the June 8, 2021 outage](https://www.fastly.com/blog/summary-of-june-8-outage)
  describes how a customer configuration change triggered a latent bug that broke most of its network.
  It is a canonical example of CDN blast radius.
- **AWS CloudFront** documents [Origin Shield](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/origin-shield.html)
  and [signed URLs and cookies](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/PrivateContent.html).
- **PortSwigger** research on [practical web cache poisoning](https://portswigger.net/research/practical-web-cache-poisoning)
  and [web cache deception](https://portswigger.net/web-security/web-cache-deception).

!!! tip "Principal's lens"
    - **Design URLs for cacheability on day one.** Content-hashed static assets, cache-friendly API
      shapes (public data separated from per-user data), and stable canonical URLs are hard to
      retrofit, and they decide your hit ratio and egress bill for years.
    - **The CDN is part of your application now.** Edge code, WAF rules, cache keys and purge logic
      are production code. Version them, review them, test them, and roll them out progressively.
      Global CDN config pushes are among the highest-blast-radius changes a company makes.
    - **Know your origin's capacity with a cold cache.** Your real capacity requirement is set by the
      worst-case hit ratio (after a purge, a new CDN, a region failover), not by the steady state.
      Shield, collapse and soft-purge so the worst case is survivable.
    - **Egress is a negotiated cost.** At scale, CDN pricing is a contract, not a list price. Traffic
      shape (95th percentile), commit levels and multi-CDN leverage are architecture inputs, and
      finance is a stakeholder.
    - **Have an exit and a bypass.** Keep a tested path to serve critical traffic if your CDN is
      down or misbehaving, and avoid edge features that lock you in unless they earn it.

## Interview angle

CDNs show up in almost every user-facing design (news feed media, video streaming, file sharing, web
apps). Strong answers go beyond "put it behind a CDN": say *what* is cacheable and with what TTL,
how updates propagate (versioned URLs for assets, tag purge for pages), how the origin is protected
on misses (shield, collapsing), how private content is protected (signed URLs), and roughly what
it costs.

Sample questions:

1. Design static asset delivery for a web app deployed 20 times a day. How do users get new assets without stale mixes?
2. A product's price changes. How do you make every cached product page reflect it within 10 seconds?
3. Your origin falls over every time marketing purges the CDN. What do you change?
4. How do you deliver live video of a sports final to 10M concurrent viewers?
5. How would you protect paid video content from hot-linking and sharing?

## Check yourself

??? question "Why does an origin shield help even when edge hit ratios are already high?"
    Each PoP caches independently, so an object that expires or is purged gets fetched separately by
    every PoP that requests it: up to hundreds of origin fetches per object per TTL. The shield
    funnels all those misses through one cache, so the origin sees roughly one fetch per object per
    TTL. It also enables request collapsing across PoPs. The cost is an extra hop on misses and a
    potential bottleneck at the shield PoP.

??? question "Why is `Vary: User-Agent` usually a bad idea, and what do you do instead?"
    There are thousands of distinct User-Agent strings, so the CDN stores a separate copy per string
    and the hit ratio collapses. Instead, classify the User-Agent into a few buckets at the edge
    (mobile, tablet, desktop), put that bucket in the cache key or a normalized header, and vary on
    that. Better still, use responsive design so one response serves all devices.

??? question "What is the difference between versioned URLs and purging, and when do you need each?"
    Versioned URLs change the resource's name whenever its content changes, so caches never need
    invalidating: the old object just stops being requested. That is ideal for static assets with
    year-long `immutable` TTLs. Purging evicts content at a URL that can't change (HTML pages,
    canonical image URLs, API responses). It is eventually consistent across PoPs and can flood the
    origin if done broadly.

??? question "A site at 500K RPS has a 98% CDN hit ratio. What is origin load, and what happens if the hit ratio drops to 90%?"
    At 98%, origin sees 500K × 0.02 = 10K RPS. At 90%, it sees 500K × 0.10 = 50K RPS: 5× more, from
    an 8-point drop in hit ratio. That is why hit ratio regressions (cache-key fragmentation, a new
    CDN vendor, a purge) are capacity incidents.

??? question "How does web cache deception differ from cache poisoning?"
    Poisoning makes the cache store a *malicious* response (built from an unkeyed attacker-controlled
    input) and serve it to other users. Deception makes the cache store a *victim's private*
    response under a URL the attacker can then fetch, usually by abusing path handling so a private
    page looks like a cacheable static file. Defenses: key on all response-affecting inputs and
    strip unknown headers (poisoning), and cache only on origin `Cache-Control` with private pages
    marked `no-store` or `private` (deception).

??? question "When does edge compute make an application slower?"
    When the edge code needs data that lives in one central region. Each database call from a
    far-away PoP crosses the long path, often several times per request, which is worse than running
    the logic next to the database and paying the long path once. Edge compute wins for logic that
    needs no data, uses edge-replicated or cached data, or removes an origin round trip.

## Further reading

- [RFC 9111: HTTP Caching](https://www.rfc-editor.org/rfc/rfc9111)
- [RFC 5861: HTTP Cache-Control Extensions for Stale Content](https://www.rfc-editor.org/rfc/rfc5861)
- [RFC 9213: Targeted HTTP Cache Control (CDN-Cache-Control)](https://www.rfc-editor.org/rfc/rfc9213)
- [MDN: Cache-Control](https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Cache-Control)
- [RFC 8216: HTTP Live Streaming](https://www.rfc-editor.org/rfc/rfc8216)
- [The Akamai Network (Nygren, Sitaraman, Sun)](https://dl.acm.org/doi/10.1145/1842733.1842736)
- [Fastly: Working with surrogate keys](https://www.fastly.com/documentation/guides/full-site-delivery/purging/working-with-surrogate-keys/)
- [PortSwigger: Practical Web Cache Poisoning](https://portswigger.net/research/practical-web-cache-poisoning)
