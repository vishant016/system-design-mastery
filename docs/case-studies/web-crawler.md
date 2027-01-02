# Design a Web Crawler

!!! abstract "The problem in one minute"
    Crawl one billion web pages a month for a search index, keep them fresh, and do it without
    hammering anyone's website. A crawler looks like a simple loop (take a URL, fetch it, extract links,
    enqueue them), but at scale nearly every step hides a hard problem: deciding *which* of billions of
    known URLs to fetch next (priority), never hitting one host too often (politeness), not
    re-downloading pages you already have (URL-seen test and content dedup), escaping infinite URL
    spaces (spider traps), keeping DNS from becoming the bottleneck, and deciding when to come back
    (recrawl scheduling). The central data structure is the **URL frontier**, and the defining
    constraint is that you are a guest on other people's servers.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
|---|---|---|
| Purpose? | Feeding a general web search index | Priority by page importance; store content |
| Scale? | 1 billion pages fetched per month | Throughput sizing |
| Content types? | HTML only for now; record links to images and PDFs but do not fetch them | Bandwidth and parsing |
| Freshness? | Important pages (news, popular sites) refreshed within hours to a day; long tail within weeks to months | Recrawl scheduling |
| Store raw content? | Yes, for indexing and reprocessing; keep 5 years of history for important pages, latest copy for the rest | Storage sizing |
| JavaScript rendering? | Not for v1; a small rendering tier later for pages that need it | Cost: rendering costs far more CPU and memory per page than a plain fetch |
| Respect robots.txt? | Always | Correctness and ethics |
| Seed URLs? | A curated list plus sitemaps | Bootstrapping |

## 2. Requirements

**Functional**

- Given seeds, continuously discover, fetch and store web pages.
- Extract outgoing links and add new ones to the frontier.
- Detect exact and near-duplicate content.
- Recrawl pages on a schedule driven by importance and observed change rate.

**Non-functional**

- **Politeness:** at most one concurrent connection per host by default and a delay between requests,
  adapted to how fast the host responds; obey `robots.txt`.
- **Throughput:** ~400 pages/s average, with headroom for ~1,000/s.
- **Robustness:** survive malformed HTML, huge pages, slow servers, redirect loops and traps.
- **Fault tolerance:** a crawler node crash loses no more than a few minutes of work; the frontier
  survives restarts.
- **Extensibility:** new content types and processing steps can be plugged in.

**Out of scope**

- Indexing and ranking (see [web search engine](search-engine.md)); the crawler hands content to it.
- Crawling behind logins or paywalls.

## 3. Back-of-the-envelope estimates

Using 1 month ≈ 2.5 x 10⁶ s:

$$
\frac{10^9 \text{ pages}}{2.5 \times 10^6 \text{ s}} = 400 \text{ pages/s average}, \approx 1{,}000 \text{ pages/s peak}
$$

**Bandwidth.** Assume an average HTML page of ~100 KB uncompressed (many servers send it gzip-compressed,
which roughly quarters the bytes on the wire):

$$
400 \times 100 \text{ KB} = 40 \text{ MB/s} \approx 320 \text{ Mbit/s average}
$$

Peak around 1 Gbit/s. Not large for a datacenter, but the connections are slow and numerous: if an
average fetch takes ~1 s end-to-end (DNS, TCP and TLS handshakes, server think time, transfer), then by
Little's law (see [concurrency and queueing](../foundations/concurrency-queueing.md)):

$$
L = \lambda W = 1{,}000 \text{ pages/s} \times 1 \text{ s} = 1{,}000 \text{ concurrent fetches at peak}
$$

Plan for several thousand concurrent connections to absorb slow hosts. That needs asynchronous I/O,
not a thread per connection.

**Storage.** Compressed at ~4:1, a page is ~25 KB stored:

$$
10^9 \times 25 \text{ KB} = 25 \text{ TB/month}, \approx 300 \text{ TB/year}
$$

Keeping full history for 5 years would be ~1.5 PB; keeping only the latest version for the long tail and
history for the important minority cuts that substantially. Object storage is the right home (see
[object and blob storage](../building-blocks/object-storage.md)).

**Links.** At ~50 links per page, the parser emits \( 400 \times 50 = 20{,}000 \) URLs/s that each need a
"have I seen this?" test. Most are duplicates of known URLs.

**URL-seen set.** Over time the crawler knows perhaps 10–20 billion distinct URLs. At an average of
~100 bytes per URL, an exact set is 1–2 TB, too big for RAM on one machine. A Bloom filter at 1% false
positives needs ~9.6 bits per element:

$$
10^{10} \times 9.6 \text{ bits} \approx 1.2 \times 10^{10} \text{ bytes} = 12 \text{ GB}
$$

Easily held in memory when sharded across crawler nodes. See
[probabilistic data structures](../building-blocks/probabilistic.md) and the
[Bloom filter lab](../labs/bloom-filter.md).

**Metadata.** Per known URL, ~200 bytes (last fetch time, status, checksum, SimHash, next-crawl time,
priority): \( 2 \times 10^{10} \times 200 \text{ B} = 4 \text{ TB} \) in a wide-column store.

## 4. API design

A crawler is mostly an internal pipeline, but it still has interfaces.

```text
// Control plane
SubmitSeeds(urls[], priority)                  -> accepted count
SetHostPolicy(host, {max_qps, max_concurrency, paused})
GetHostStatus(host) -> {queue_depth, last_fetch, robots_cached_at, error_rate}

// Output contract to downstream consumers (indexer, link graph), published to a log
PageFetched {
  url, final_url, fetch_time, http_status, content_type,
  content_location: "s3://crawl/2026/12/26/part-00042.warc.gz#offset=91827364",
  checksum_sha256, simhash64, outlinks_count, is_duplicate_of?
}
```

Downstream systems consume `PageFetched` events from a log (see
[queues, pub/sub and logs](../building-blocks/messaging.md)), which decouples crawl rate from indexing
rate.

## 5. Data model

| Store | Key | Contents | Access pattern | Technology |
|---|---|---|---|---|
| URL frontier | per-host queues | URLs waiting to be fetched, with priority | Enqueue and dequeue at 20K/s and 1K/s | Disk-backed queues on crawler nodes, in-memory heads and tails |
| URL-seen set | URL fingerprint (64-bit hash of normalized URL) | Membership | Test at 20K/s | Bloom filter in memory plus exact set in a local KV store |
| URL metadata | URL fingerprint | Last fetch, status, checksum, SimHash, change history, next crawl time, priority | Point reads and writes; scans by next-crawl time | Wide-column store (Bigtable-like; see [Bigtable](../papers/bigtable.md)) |
| Host table | host | robots.txt rules and fetch time, crawl delay, error stats, DNS result | Read per fetch, cached | KV store plus in-memory cache |
| Content store | WARC file + offset | Raw responses with headers | Append in big files, read by batch jobs | Object storage, files of ~1 GB |
| Content fingerprints | checksum, SimHash bands | URL of the canonical copy | Dedup lookups | KV store |

Storing pages as many small objects would be expensive and slow; append them into large WARC files
(the format used by web archives and by [Common Crawl](https://commoncrawl.org/)) and keep the file and
offset in metadata.

## 6. High-level design

```mermaid
flowchart LR
    SEED["Seeds and sitemaps"] --> FR["URL frontier<br/>priority and politeness queues"]
    SCHED["Recrawl scheduler"] --> FR
    FR --> FE["Fetchers<br/>async HTTP"]
    FE <--> DNS["DNS cache and resolvers"]
    FE <--> ROB["robots.txt cache"]
    FE --> STORE[("Content store<br/>WARC in object storage")]
    FE --> PARSE["Parser<br/>links, text, metadata"]
    PARSE --> DEDUP["Content dedup<br/>checksum and SimHash"]
    PARSE --> NORM["URL normalizer<br/>and trap filters"]
    NORM --> SEEN["URL-seen test<br/>Bloom plus exact set"]
    SEEN -->|"new URLs"| FR
    DEDUP --> META[("URL metadata<br/>wide-column")]
    FE --> META
    META --> SCHED
    PARSE --> OUT[["PageFetched log"]]
```

**The crawl loop.** The frontier picks the next URL whose host may be contacted now. A fetcher resolves
the host (from cache), checks robots.txt rules (from cache), fetches the page with timeouts and size
limits, writes the raw response to the content store, and passes it to the parser. The parser extracts
links and text; links are normalized, filtered for traps, tested against the URL-seen set, and new ones
are added to the frontier with a priority. The content is fingerprinted for dedup; metadata records what
happened and when to come back.

```mermaid
sequenceDiagram
    participant F as Frontier
    participant W as Fetcher
    participant D as DNS cache
    participant R as robots cache
    participant H as Web host
    participant S as Content store
    participant P as Parser
    participant U as URL-seen
    F->>W: next URL for host example.org (allowed now)
    W->>D: resolve example.org
    D-->>W: 192.0.2.10 (cached, TTL ok)
    W->>R: is /news/today allowed for our agent
    R-->>W: allowed
    W->>H: GET /news/today (If-Modified-Since, gzip)
    alt 200 OK
        H-->>W: 200, HTML 96 KB
        W->>S: append to WARC
        W->>P: page bytes
        P->>U: test 52 normalized outlinks
        U-->>P: 7 new
        P->>F: enqueue 7 URLs with priority
    else 304 Not Modified
        H-->>W: 304
        W->>F: record unchanged, lengthen revisit interval
    else 429 or 503
        H-->>W: 503 Retry-After 120
        W->>F: back off host for 120 s
    end
    W->>F: report fetch duration for host delay
```

## 7. Deep dives

### 7.1 The URL frontier: priority plus politeness

Two goals pull in different directions. **Priority** wants the most important URLs first, regardless of
host. **Politeness** wants requests to any single host spaced out. A single priority queue would happily
emit 10,000 URLs from the same big site in a row.

The classic solution, from the Mercator crawler ([Heydon and Najork](https://www.cs.cornell.edu/courses/cs685/2002fa/mercator.pdf)),
uses two tiers of queues:

```mermaid
flowchart LR
    IN["New and due URLs"] --> PRI["Prioritizer<br/>score to level"]
    PRI --> F1["Front queue 1<br/>highest priority"]
    PRI --> F2["Front queue 2"]
    PRI --> FN["Front queue F<br/>lowest"]
    F1 --> BS["Back-queue selector<br/>biased toward high priority"]
    F2 --> BS
    FN --> BS
    BS --> B1["Back queue: host A"]
    BS --> B2["Back queue: host B"]
    BS --> BM["Back queue: host M"]
    B1 --> HEAP["Min-heap of next-allowed<br/>fetch time per back queue"]
    B2 --> HEAP
    BM --> HEAP
    HEAP --> FW["Fetcher workers"]
```

- **Front queues (priority).** A prioritizer assigns each URL to one of F queues by score (page
  importance such as link-based rank, site quality, freshness need). When a back queue needs refilling,
  the selector pulls from front queues with a bias toward high priority (for example, weighted random),
  so low-priority URLs still trickle through.
- **Back queues (politeness).** Each back queue holds URLs from exactly one host. A min-heap keyed by
  "earliest time this host may be contacted again" tells workers which queue to serve next. After a
  fetch, the host's next-allowed time is set to `now + delay`, where the delay is adaptive: a multiple of
  the last fetch duration (a common heuristic is about 10x), bounded by any explicit crawl-delay, lengthened on errors,
  `429` or `503`.
- **Sizing.** Keep the number of back queues at a few times the number of concurrent fetch slots so that
  workers always find a host that is ready. When a back queue empties, the host is released and the
  selector assigns a new host.

The frontier holds billions of URLs, so it is **disk-backed**: each queue keeps a small in-memory buffer
at the head (for dequeue) and the tail (for enqueue) and spills the middle to sequential files. This is
the same trick as a log: sequential I/O at the ends, nothing random.

**Decision:** Mercator-style front/back queues per crawler node, disk-backed, with adaptive per-host
delay. Priority scores come from the link graph and site-level quality signals computed offline.

### 7.2 Distributing the crawl

Partition by **host** (or registrable domain), not by URL: hash the host to choose the owning crawler
node. Then every politeness decision for a host is local to one node, with no cross-node coordination on
the hot path. Use [consistent hashing](../building-blocks/partitioning.md) so adding nodes moves only a
fraction of hosts.

When node A's parser discovers URLs for hosts owned by node B, it batches them and ships them to B every
few seconds (most links are to the same host, so cross-node traffic is a minority). Each node owns the
URL-seen shard and metadata shard for its hosts, which keeps the 20K/s seen-tests local too.

Things to watch:

- **Huge hosts.** A few hosts (large platforms with billions of URLs) dominate. Partition them by host
  plus a path hash across several nodes, and coordinate their per-host rate through a shared budget,
  since politeness is about the *host's* load, not yours.
- **Shared IPs.** Thousands of small sites can share one IP (shared hosting). Politeness should also be
  enforced per IP address, or a crawler can overload a shared server while being "polite" to each
  hostname.
- **Checkpointing.** The frontier and seen-set shards checkpoint to durable storage every few minutes; a
  replacement node restores the checkpoint and replays from the metadata store.

### 7.3 DNS: the hidden bottleneck

Every fetch to a new host starts with a DNS lookup, which can take tens to hundreds of milliseconds and
which many stub resolvers perform synchronously. At 1,000 fetches/s across perhaps 100K distinct hosts per
hour, an unmanaged resolver path stalls fetchers and hammers upstream resolvers.

- Run **local caching resolvers** on each crawler node and a shared caching tier, honoring TTLs (with a
  minimum floor so very short TTLs do not cause thrash).
- Use **asynchronous resolution** so a slow lookup does not block a worker.
- **Prefetch**: when a host is assigned to a back queue, resolve it before its first URL reaches the head.
- Cache negative results (NXDOMAIN) for a while to avoid re-resolving dead domains found in links.

See [networking for architects](../foundations/networking.md) for DNS mechanics.

### 7.4 robots.txt and politeness rules

The Robots Exclusion Protocol is standardized as [RFC 9309](https://www.rfc-editor.org/rfc/rfc9309).
Key behaviors to implement:

- Fetch `/robots.txt` per host (and per scheme and port) before crawling it, cache it, and refresh it
  regularly; the RFC says crawlers should not use a cached copy for more than 24 hours unless the file is
  unreachable.
- Match the most specific user-agent group; apply the longest matching `Allow`/`Disallow` rule.
- If robots.txt returns a 4xx status (such as 404), the crawler may access any path. If it is unreachable
  because of server or network errors (5xx), assume complete disallow until it can be fetched. Treat `429`
  like a 5xx, as [Google does](https://developers.google.com/crawling/docs/robots-txt/robots-txt-spec): a
  host telling you to slow down has not granted access.
- Parse at least the first 500 KiB (the RFC's minimum) and cap what you read beyond that.
- `Crawl-delay` is not part of the RFC. Some crawlers honor it anyway; treat it as a hint that only ever
  slows you down.
- Respect `<meta name="robots" content="noindex, nofollow">` and the `X-Robots-Tag` header during
  parsing.

**Purpose matters now, not just paths.** Since AI training crawlers arrived, site owners want to allow
search and refuse training, which path rules for one user agent cannot express. What to support in 2027:

- **One product token per purpose** (for example `ExampleBot-Search` and `ExampleBot-Training`), so
  a site can block one without the other. Carry the allowed purposes with each stored page, or a downstream
  team will train on content fetched for search.
- **Usage preferences.** The IETF AIPREF group is adding a `Content-Usage` rule to robots.txt and an HTTP
  header ([draft-ietf-aipref-attach](https://datatracker.ietf.org/doc/draft-ietf-aipref-attach/), still a
  draft at the end of 2026). Parse and store it, and expect the vocabulary to change.
- **Signed requests.** Web Bot Auth
  ([IETF draft](https://datatracker.ietf.org/doc/draft-ietf-webbotauth-httpsig-protocol/)) uses HTTP Message
  Signatures so a site can verify a bot without IP lists. Google's own support is
  [experimental](https://developers.google.com/crawling/docs/crawlers-fetchers/web-bot-auth), so keep
  published IP ranges and reverse DNS too.
- **Being blocked by default.** CDNs enforce these choices at the edge: Cloudflare lets sites treat
  search, agent and training bots separately, and a crawler that mixes purposes gets the
  [most restrictive rule](https://blog.cloudflare.com/content-independence-day-ai-options/). Track `403`s and
  challenges per CDN as a coverage metric; the fix is identification or an agreement, never evasion.

Also read site-provided signals: [sitemaps](https://www.sitemaps.org/protocol.html) give URL lists and
`lastmod` hints that make discovery and recrawl cheaper for both sides.

### 7.5 URL-seen test

20,000 candidate URLs per second, most already known. Normalize first (lowercase scheme and host, remove
default ports and fragments, resolve `.` and `..` segments, sort query parameters, strip known session
and tracking parameters), then take a 64-bit fingerprint of the normalized URL.

| Option | Memory for 10B URLs | False positives | False negatives | Notes |
|---|---|---|---|---|
| Exact hash set in RAM | ~80 GB+ of fingerprints plus overhead | None (fingerprint collisions aside) | None | Expensive but feasible when sharded |
| Exact set on disk (sorted, batch-merged) | Disk only | None | None | Mercator approach: batch checks, high throughput, adds latency |
| Bloom filter only | ~12 GB at 1% | ~1%: new URLs wrongly skipped | None | Silently never crawls 1% of new URLs |
| Bloom filter in front of an exact disk KV | ~12 GB + disk | None (exact check confirms) | None | Bloom answers "definitely new" in memory |

A Bloom filter has no false negatives: if it says "not present", the URL is definitely new and can be
added to the frontier with no disk access. If it says "maybe present", which is the common case for
duplicate links, confirm against the exact store. **Decision:** Bloom filter plus exact store per shard.
Be precise about what each part buys: the filter makes every brand-new URL a pure in-memory decision,
and the exact store turns the filter's 1% false positives from "silently never crawled" into "one extra
disk lookup". Batch the exact lookups (sort a few seconds of candidates and probe the store in key
order) to keep them cheap.

A subtle point: "seen" is not "do not fetch again". Recrawls come from the scheduler reading metadata, not
from rediscovering links. The seen test only gates *first-time* discovery.

### 7.6 Content dedup: checksums and SimHash

Large parts of the web are duplicated: mirrors, syndicated articles, the same page under many URLs,
printer-friendly versions, pages that differ only by a timestamp or ad block.

- **Exact duplicates:** hash the normalized content (strip whitespace differences) and look it up in a
  fingerprint store. Duplicate pages are stored by reference, and their links usually are not re-extracted.
- **Near duplicates: SimHash.** Compute a 64-bit fingerprint where similar documents produce fingerprints
  that differ in few bits: hash each weighted feature (shingle or token) to 64 bits, add the weight to
  a per-bit counter when that bit is 1 and subtract it when 0, and take the sign of each counter.
  Documents with a small Hamming distance are near duplicates. Manku, Jain and Das Sarma's
  [Detecting near-duplicates for web crawling](https://research.google/pubs/detecting-near-duplicates-for-web-crawling/)
  showed this working at the scale of billions of pages with 64-bit fingerprints and a Hamming-distance
  threshold of 3.
- **Finding close fingerprints fast:** split the 64 bits into blocks. If two fingerprints differ in at
  most 3 bits, then with the bits split into 4 blocks at least one block must match exactly. Index each
  fingerprint under its block values in a few permuted tables, look up candidates sharing a block, then
  compute exact Hamming distances on the small candidate set.

Near-duplicate status feeds the indexer (choose one canonical URL) and the scheduler (do not spend budget
recrawling 50 copies of the same article).

### 7.7 Recrawl scheduling

The web changes at very different rates: a news front page changes every few minutes, a personal blog
post may never change. Treat each page's changes as roughly a Poisson process and estimate its change rate
from history: if the last 10 visits over 20 days found 5 changes, the rate is about one change every
4 days.

- **Revisit interval** shrinks when a fetch finds a change and grows when it does not (bounded between,
  say, 1 hour and 90 days).
- **Budget allocation:** you can fetch ~1B pages/month total. Rank candidates by
  `importance x probability_changed_since_last_fetch`, so a popular page that changes daily outranks an
  obscure page that changes hourly.
- **Cheap checks:** use conditional requests (`If-Modified-Since`, `If-None-Match` with ETags); a `304 Not
  Modified` costs the host almost nothing. Sitemaps' `lastmod` and feeds (RSS/Atom) give change hints
  for free.
- The scheduler is a batch or streaming job over URL metadata that emits "due" URLs into the frontier's
  prioritizer, smoothing output so the frontier is not flooded at midnight.

### 7.8 Spider traps and robustness

Some URL spaces are infinite, by accident or malice: calendars with a "next month" link forever, session
IDs appended to every link, faceted search with endless parameter combinations, symbolic-link loops that
produce `/a/b/a/b/a/b/...`, or pages generated dynamically to trap crawlers.

| Defense | What it stops |
|---|---|
| Max URL length (for example, 2,000 characters) and max path depth | Recursive path loops |
| Repeated-segment detection (`/a/b/a/b`) | Symlink-style loops |
| Per-host page budget proportional to host importance | Infinite generated spaces on low-value hosts |
| Parameter normalization and learned "ignorable parameters" per host | Session IDs, tracking parameters, facets |
| Near-duplicate rate per host | Thousands of URLs with the same content |
| Max redirects per fetch (for example, 5) and redirect-loop detection | Redirect traps |
| Response size cap (for example, 10 MB) and fetch timeouts | Infinite streams, slow-loris servers |
| Content-type checks | Huge binaries served as HTML |

When a host trips several of these, lower its priority and budget automatically and flag it for review.

### 7.9 Ethics and being a good citizen

A crawler at this scale can cause real harm to small sites. Principles a principal engineer enforces:

- Obey robots.txt, meta robots and `X-Robots-Tag`, and back off on `429` and `503` (see Google's guidance
  on [reducing crawl rate](https://developers.google.com/crawling/docs/crawlers-fetchers/reduce-crawl-rate)
  for how site owners expect crawlers to behave).
- Identify yourself: a stable `User-Agent` with a URL explaining the crawler and how to contact you or opt
  out, and publish your crawler IP ranges so sites can verify you.
- Adapt to server health: slower responses mean slower crawling.
- Do not crawl behind authentication, do not bypass paywalls, and respect takedown requests.
- Treat collected content as sensitive: pages can contain personal data; retention and access controls
  apply, as do copyright and data-protection laws in the jurisdictions you operate in.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks next |
|---|---|---|---|
| v1 | 1M pages, one machine | Single process, in-memory frontier and hash set, threads | Memory for the seen set; DNS stalls |
| v2 | 100M pages/month, 10 nodes | Host-partitioned nodes, disk-backed frontier, Bloom + exact seen set, caching DNS | Recrawl policy (fixed intervals waste budget) |
| v3 | 1B pages/month, 50+ nodes | Adaptive recrawl, SimHash dedup, trap defenses, WARC storage, event log for consumers | Rendering JavaScript-heavy sites |
| v4 | 10B+ pages/month | Separate rendering tier for pages needing JS, multi-region fetchers near hosts, learned priorities | Cost of rendering; politeness for huge platforms needs partnerships and feeds |

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Crawler node crash | Its hosts stop being crawled; in-memory frontier state lost | Heartbeats, per-node fetch rate | Checkpointed frontier and seen-set shards; consistent hashing reassigns hosts |
| DNS resolver overload | Fetchers stall, throughput collapses | DNS latency and timeout rate | Local caching, async resolution, prefetch, negative caching |
| Overloading a host | Site owner complaints, blocks, real harm | Host response-time increase, 429/503 rate | Adaptive delay, per-IP limits, immediate backoff, manual pause control |
| Spider trap | Budget wasted on infinite URLs | Per-host URL growth vs content diversity | Per-host budgets, URL heuristics, near-dup rate per host |
| Frontier skew (a few huge hosts) | Most back queues blocked waiting on politeness delays | Ready-queue count | More back queues than fetch slots; spread huge hosts' URLs over time |
| Bloom filter saturation | False positive rate climbs | Filter fill ratio | Size for growth; rotate to a bigger filter rebuilt from the exact store |
| Content store write failure | Fetched pages lost | Write error rate | Buffer locally, retry; refetch on loss (pages are re-fetchable) |
| Parser crash on malformed input | Worker restarts, pages lost | Crash rate by host | Sandboxed parsers with memory and time limits; quarantine bad pages |
| Bad robots.txt parsing | Crawling disallowed paths | Audits against a robots test suite | Use a conformance-tested parser |

## 10. Trade-offs and alternatives

- **BFS vs priority-driven crawl:** pure BFS is simple and finds important pages early by accident;
  priority-driven crawling uses your budget far better once you have link signals.
- **Host-partitioned vs URL-partitioned:** host partitioning makes politeness local; URL partitioning
  balances load better but requires a shared politeness service. Host partitioning wins, with special
  handling for giant hosts.
- **Exact vs probabilistic dedup:** exact sets cost memory or latency; Bloom filters cost a small error
  rate. Combine them.
- **Freshness vs coverage:** every recrawl is a page you could have discovered instead. The ratio is a
  product decision (news freshness vs long-tail coverage).
- **Building vs buying data:** for many purposes, starting from [Common Crawl](https://commoncrawl.org/)'s
  open crawl archives is far cheaper than running your own crawler.

!!! tip "Principal's lens"
    - **Politeness is the requirement that can end the project.** If site owners block you, coverage
      collapses and reputational damage follows. Make politeness configurable per host by operators,
      monitored, and impossible to disable by accident.
    - **The crawl budget is the real currency.** Every design choice (dedup, recrawl, priority, traps)
      is about spending a fixed number of fetches per month on the pages that matter most. Measure the
      value of what you fetch, not just the count.
    - **Decouple with a log.** Downstream consumers (indexing, link graph, ML training data) evolve on
      their own schedules. A durable `PageFetched` log plus WARC files let them reprocess without
      recrawling.
    - **Cost is dominated by the expensive tail.** JavaScript rendering, huge pages and slow hosts consume
      a disproportionate share of resources. Measure cost per useful page and route only what needs it to
      expensive tiers.
    - **Legal and ethical review is part of the design**, not an afterthought: data retention, personal
      data, copyright, and opt-out mechanisms.

## 11. Interview follow-ups

??? question "Why partition by host instead of by URL hash?"
    Politeness is a per-host property. If URLs from one host were spread across all nodes, every node
    would need to coordinate on the host's request rate, putting a distributed rate limiter on the hot
    path. Host partitioning makes it a local heap operation. Huge hosts are the exception and get special
    handling.

??? question "What does a Bloom filter false positive cost here, and how do you avoid it?"
    A false positive means a new URL is treated as already seen and never crawled. At 1% that silently
    loses 1% of discovered URLs. Avoid it by confirming every "maybe present" answer against an exact
    store; the filter's job is to make "definitely new" answers free.

??? question "How would you detect that a page's content changed if the server ignores If-Modified-Since?"
    Compare the new content checksum with the stored one (exact change) and the SimHash (to ignore trivial
    changes like timestamps or rotating ads). Update the change-rate estimate only on meaningful changes.

??? question "How do you crawl a site with 1 billion pages without overloading it?"
    You cannot do it quickly, and you should not try. Respect its rate limits, prioritize its important
    pages, use its sitemaps and feeds for change detection, and if the relationship matters, negotiate a
    higher rate or a data feed with the site owner.

??? question "How do you handle JavaScript-rendered pages?"
    Detect pages whose fetched HTML has little content but heavy scripts, and route them to a separate
    rendering tier running headless browsers with strict time and resource limits. Rendering is far more
    expensive per page, so do it selectively, cache rendered results, and render less often than you fetch.

??? question "How would you prioritize URLs you have never fetched?"
    Use signals available before fetching: the importance of linking pages (a link from a high-ranked page
    is worth more), the host's quality and history, anchor text, URL patterns (shallow paths, no
    parameters), and sitemap hints. Refine with link-based ranking once the page is fetched.

## References

- Heydon and Najork, [Mercator: A Scalable, Extensible Web Crawler](https://www.cs.cornell.edu/courses/cs685/2002fa/mercator.pdf) (1999) — front and back queues, politeness, URL-seen test.
- Manku, Jain and Das Sarma, [Detecting Near-Duplicates for Web Crawling](https://research.google/pubs/detecting-near-duplicates-for-web-crawling/) (WWW 2007) — SimHash at web scale.
- [RFC 9309: Robots Exclusion Protocol](https://www.rfc-editor.org/rfc/rfc9309).
- [How Google interprets the robots.txt specification](https://developers.google.com/crawling/docs/robots-txt/robots-txt-spec).
- IETF drafts: [AI preferences in robots.txt](https://datatracker.ietf.org/doc/draft-ietf-aipref-attach/) and
  [Web Bot Auth](https://datatracker.ietf.org/doc/draft-ietf-webbotauth-httpsig-protocol/).
- [Sitemaps protocol](https://www.sitemaps.org/protocol.html).
- [Common Crawl](https://commoncrawl.org/) — open web crawl data in WARC format.
- [SimHash](https://en.wikipedia.org/wiki/SimHash) — overview of the technique.
- Related pages: [web search engine](search-engine.md), [probabilistic data structures](../building-blocks/probabilistic.md),
  [partitioning](../building-blocks/partitioning.md), [object storage](../building-blocks/object-storage.md),
  [messaging](../building-blocks/messaging.md), [data pipelines](../patterns/data-pipelines.md),
  [Bloom filter lab](../labs/bloom-filter.md), [GFS and MapReduce](../papers/gfs-mapreduce.md).
