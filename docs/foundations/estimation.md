# Back-of-the-Envelope Estimation

!!! abstract "In one minute"
    Estimation turns a vague product statement ("200 million people read their feed") into numbers
    that decide architecture: requests per second at peak, bytes stored per year, bandwidth per
    second, memory for the hot set, and machine counts. You need only a handful of constants, powers of
    ten, and a repeatable method. The goal is the right **order of magnitude**, fast, with assumptions
    written down — because a 10x error changes the design and a 20% error does not.

## Why it matters

Numbers are how you know which problem you actually have. A service doing 50 writes/s fits on one
relational database with a replica; a service doing 500K writes/s needs a partitioned store, and
everything about the data model changes. Without estimating, you either over-build (sharding a
5 GB dataset) or under-build (a single Redis for 2 TB of hot data). Both are expensive, and both are
common.

Estimation also earns trust. In an interview it is one of the clearest signals that you think like
someone who has run production systems. In a design review, a one-page capacity estimate is what
lets finance approve the budget and SREs agree to the on-call.

Jeff Dean's advice from his
[LADIS 2009 keynote](https://research.cs.cornell.edu/ladis2009/talks/dean-keynote-ladis2009.pdf)
still applies: be able to estimate the performance of a design from first principles before you
build it. Pair this page with [latency numbers](latency-numbers.md); try the
[estimation calculator lab](../labs/estimation-calculator.md) to practice.

## Core ideas

### Powers of two and ten

| Power of 2 | Exact | ≈ Power of 10 | Name | Bytes |
|---|---|---|---|---|
| 2^10 | 1,024 | 10^3 | Thousand | 1 KB |
| 2^20 | 1,048,576 | 10^6 | Million | 1 MB |
| 2^30 | ~1.07 billion | 10^9 | Billion | 1 GB |
| 2^40 | ~1.1 trillion | 10^12 | Trillion | 1 TB |
| 2^50 | ~1.13 × 10^15 | 10^15 | Quadrillion | 1 PB |
| 2^60 | ~1.15 × 10^18 | 10^18 | Quintillion | 1 EB |

Also handy: 2^16 = 65,536 (ports, small IDs); 2^32 ≈ 4.3 billion (32-bit IDs and IPv4 run out
here); 2^64 ≈ 1.8 × 10^19 (64-bit IDs effectively never run out). The difference between 2^10 and
10^3 is 2.4%, and it compounds to ~15% at 2^60 — irrelevant for estimates.

### Standard constants (used on every page of this site)

| Constant | Value for estimation |
|---|---|
| Seconds per day | 86,400 ≈ **10^5** |
| Seconds per month | ≈ **2.5 × 10^6** |
| Seconds per year | ≈ **3 × 10^7** |
| Peak-to-average ratio | **2–3x** unless stated (events and launches can be 10x+) |
| 1 million requests/day | ≈ **12 RPS** average (10^6 / 86,400) |
| 1 billion requests/day | ≈ **12K RPS** average (use 10K for speed) |
| DRAM reference | ~100 ns |
| SSD random read | ~16–100 µs |
| Same-datacenter round trip | ~0.5 ms |
| Cross-continent round trip | ~70–150 ms |
| Disk seek (HDD) | ~2–10 ms |
| Cached key-value server | ~10K–100K simple RPS |
| Relational primary | ~5K–20K writes/s; tens of thousands of simple reads/s |

Using 10^5 instead of 86,400 understates per-second rates by ~14% (10 RPS instead of ~11.6 per million
requests/day), which is acceptable and makes mental arithmetic trivial. Because it errs low, round
loads up and let the 2–3x peak factor absorb the difference when you size capacity.

### Typical object sizes

| Object | Rough size |
|---|---|
| A numeric ID / timestamp | 8 bytes |
| UUID | 16 bytes binary, 36 as text |
| A short text post or chat message with metadata | 200 B – 1 KB |
| A user profile row | 1–5 KB |
| A web page (HTML only) | 50–100 KB |
| A compressed photo (feed-sized) | 100–500 KB |
| A minute of 1080p video at streaming bitrate | ~30–40 MB (at ~4–5 Mbps) |
| A metrics sample (timestamp + float) | 16 bytes raw, ~1–2 bytes compressed |
| A log line | 200 B – 1 KB |

## How it works under the hood

### The repeatable method

```mermaid
flowchart LR
    A["1. Write assumptions<br/>DAU, actions, sizes"] --> B["2. Traffic<br/>avg and peak QPS"]
    B --> C["3. Storage<br/>per day, x retention, x replication"]
    C --> D["4. Bandwidth<br/>ingress and egress"]
    D --> E["5. Memory<br/>hot set for cache"]
    E --> F["6. Servers<br/>peak / per-node capacity"]
    F --> G["7. So what?<br/>what the numbers decide"]
```

**Step 1 — Assumptions.** Write them where everyone can see: daily active users (DAU), actions per
user per day, read/write ratio, object sizes, retention. Round aggressively (200M, not 187M).

**Step 2 — Traffic.**

$$
\text{avg QPS} = \frac{\text{DAU} \times \text{actions per user per day}}{10^5}
\qquad
\text{peak QPS} \approx 2\text{–}3 \times \text{avg}
$$

Compute reads and writes separately; they usually hit different components.

**Step 3 — Storage.**

$$
\text{storage} = \text{writes/day} \times \text{bytes per write} \times \text{retention days} \times \text{replication factor} + \text{indexes and overhead}
$$

Replication is usually 3x for databases. Object stores with erasure coding have ~1.2–1.5x raw overhead
(and the provider absorbs it in the price). Indexes and storage engine overhead add 20–100%.

**Step 4 — Bandwidth.** Ingress = write QPS × write size. Egress = read QPS × response size. Convert to
bits for network capacity (× 8) and to GB/month for cost (× 2.5 × 10^6 s).

**Step 5 — Memory for cache.** Access usually follows a skewed (Zipf-like) distribution, so a
small fraction of items takes most requests. The classic rule of thumb: cache the ~20% of daily
items that serve ~80% of reads.

$$
\text{cache memory} \approx 0.2 \times \text{distinct items read per day} \times \text{item size} \times \text{overhead (1.2–2x)}
$$

**Step 6 — Servers.**

$$
\text{servers} = \left\lceil \frac{\text{peak QPS}}{\text{per-server capacity} \times \text{target utilization}} \right\rceil + \text{redundancy (N+1 or N+2, per zone)}
$$

Target utilization is typically 50–70% to absorb spikes and keep queueing delay low (see
[queueing theory](concurrency-queueing.md)). Memory and storage can each independently set the server
count — compute all three and take the maximum.

**Step 7 — So what?** Every number should end in a decision: "8 TB/year fits on one primary with a
replica for three years — no sharding in v1," or "60K peak RPS of reads at 95% cache hit rate means the
database sees 3K RPS — one primary plus two read replicas."

### Precision discipline

- Keep **one or two significant figures**. 2.3 × 10^4 is fine; 23,148 is false precision.
- Multiply mantissas and add exponents: 2 × 10^8 users × 5 × 10^1 actions = 10 × 10^9 = 10^10
  actions/day.
- Write units on every number. Most estimation errors are unit errors (bits vs bytes, per day vs per
  second, KB vs KiB is fine to ignore).
- State when you round and in which direction. Round capacities down and loads up.

## Worked examples

### Example 1 — Social feed

**Assumptions:** 200M DAU. Each opens the feed 10 times/day; each open loads 20 posts. 10% of DAU
publish one post/day. Post text + metadata ≈ 1 KB. 20% of posts carry one image of ~200 KB. Average
follower count 200. Keep 5 years.

**Traffic**

- Feed reads: \( 2 \times 10^8 \times 10 = 2 \times 10^9 \)/day → \( 2 \times 10^9 / 10^5 = \) **20K
  RPS avg**, **~60K RPS peak**.
- Posts: \( 2 \times 10^8 \times 0.1 = 2 \times 10^7 \)/day → **200 writes/s avg, ~600 peak**.
- Read:write ≈ 100:1 → optimize the read path.

**Storage**

- Post text: \( 2 \times 10^7 \times 1 \text{ KB} = 20 \) GB/day → ~7.3 TB/year → ×3 replicas ≈
  **22 TB/year**, ~110 TB over 5 years. Needs partitioning eventually, but not on day one.
- Images: \( 2 \times 10^7 \times 0.2 \times 200 \text{ KB} = 800 \) GB/day → ~**290 TB/year** in
  object storage (plus resized variants, ~1.5x).

**Fan-out on write (push model)**

- Each post goes to 200 timelines: \( 2 \times 10^7 \times 200 = 4 \times 10^9 \) timeline inserts/day
  → **40K inserts/s avg**, ~120K peak. That is 200x the post rate — the cost of the push model.
- Timeline cache: 500 post IDs × 8 B = 4 KB per user. For 200M users: \( 2 \times 10^8 \times 4 \text{
  KB} = 800 \) GB; with ~2x data-structure overhead ≈ **1.6 TB** → ~25–30 cache nodes at 64 GB
  usable each, before replication.

**Bandwidth**

- Feed response: 20 posts × 1 KB = 20 KB (images are separate CDN fetches). Egress:
  \( 2 \times 10^4 \times 20 \text{ KB} = 400 \) MB/s avg ≈ 3.2 Gbps, ~10 Gbps peak from the API tier.
- Image egress dominates and belongs on a [CDN](../building-blocks/cdn.md).

**Servers**

- Feed service: 60K peak RPS / (2K RPS per server × 0.6 utilization) ≈ 50 servers, plus N+2 per
  zone across 3 zones → ~60.

**So what?** The read path must be precomputed and cached; the database cannot assemble feeds on the
fly at 60K RPS. Celebrity accounts with millions of followers would make push fan-out explode
(one post → 10M inserts), so use a hybrid: push for normal users, pull for celebrities. See the
[news feed case study](../case-studies/news-feed.md).

### Example 2 — Video platform: storage and egress

**Assumptions:** 500K uploads/day, average 5 minutes. Source upload ~5 Mbps. Transcoded renditions
(240p–1080p, two codecs) total ~2x the source size. 1B views/day, average 4 minutes watched at an
average delivered bitrate of 2.5 Mbps. Keep everything.

**Upload storage**

- Source per video: 300 s × 5 Mbps = 1,500 Mb ≈ **190 MB** → round to 200 MB.
- Source per day: \( 5 \times 10^5 \times 200 \text{ MB} = 100 \) TB/day.
- Renditions: 2x → 200 TB/day. Total ≈ **300 TB/day** ≈ **110 PB/year**.
- With erasure coding (~1.4x raw), ~150 PB of raw disk added per year. At an illustrative
  $0.02/GB-month, 110 PB = 1.1 × 10^8 GB → **~$2.2M/month added each year**, compounding. Tiering old,
  rarely watched videos to colder storage (and deleting unwatched renditions, regenerating on demand)
  is a first-order cost lever.

**Upload bandwidth**

- 100 TB/day / 10^5 s = 1 GB/s ≈ **8 Gbps avg** ingress, ~20 Gbps peak. Modest.

**Egress**

- Per view: 240 s × 2.5 Mbps = 600 Mb = 75 MB.
- Per day: \( 10^9 \times 75 \text{ MB} = 75 \) PB/day.
- Average bandwidth: \( 75 \times 10^{15} \times 8 / 10^5 = 6 \times 10^{12} \) bps = **6 Tbps
  average**, **12–18 Tbps at peak**.
- Even at a heavily discounted, illustrative $0.005/GB: 7.5 × 10^7 GB/day × $0.005 ≈ **$375K/day**.

**So what?** Egress is ~750x the upload ingress (6 Tbps vs 8 Gbps) and dominates both architecture and cost. This is why large
video platforms build their own CDN and place caches inside ISP networks (Netflix's
[Open Connect](https://openconnect.netflix.com/) is the public example), and why codec efficiency
(each 20% bitrate saving is 20% of the largest bill) is a strategic investment. See the
[video streaming case study](../case-studies/video-streaming.md).

### Example 3 — Chat messages

**Assumptions:** 100M DAU, 40 messages sent per user per day, ~1.2 recipients per message on
average (mostly 1:1, some groups). Message ~100 B text + ~100 B metadata = 200 B. Peak concurrent
users ~25% of DAU. Heartbeat every 30 s. Messages retained indefinitely.

**Traffic**

- Messages: \( 10^8 \times 40 = 4 \times 10^9 \)/day → **40K msg/s avg**, ~120K peak.
- Deliveries: ×1.2 → ~50K/s avg, ~150K peak.
- Heartbeats: 25M concurrent / 30 s ≈ **830K heartbeats/s** — 20x the message rate. A surprise that
  the estimate exposes; it argues for cheap, connection-local heartbeats that never touch shared
  storage.

**Connections**

- 25M concurrent WebSockets. At ~100K–500K per gateway server, that is **50–250 gateways**. Memory at
  ~20 KB per connection: 25M × 20 KB = 500 GB across the fleet.

**Storage**

- \( 4 \times 10^9 \times 200 \text{ B} = 800 \) GB/day → ×3 replication = 2.4 TB/day ≈ **~0.9 PB/year**.
- Write-heavy, append-mostly, read by (conversation, time) → a wide-column or LSM-based store partitioned
  by conversation ID fits well (see [NoSQL databases](../building-blocks/databases-nosql.md)).

**So what?** The hard parts are connection management and fan-out, not storage volume. See the
[chat system case study](../case-studies/chat-system.md).

### Example 4 — Metrics ingestion

**Assumptions:** 50K hosts, each exporting 1,000 time series, collected every 10 s. Raw sample = 8-byte
timestamp + 8-byte float. Full resolution kept 30 days; 1-minute rollups kept 1 year. Replication 3x.

**Ingest**

- Active series: \( 5 \times 10^4 \times 10^3 = 5 \times 10^7 \) = **50M series**.
- Samples: 50M / 10 s = **5M samples/s**.
- Raw bytes: 5M × 16 B = 80 MB/s ≈ 6.9 TB/day uncompressed.

**Compression**

- Delta-of-delta timestamps and XOR-compressed floats, as described in Facebook's
  [Gorilla paper](http://www.vldb.org/pvldb/vol8/p1816-teller.pdf), get to roughly 1.4 bytes per
  sample on real data. 5M × 1.4 B ≈ 7 MB/s ≈ **0.6 TB/day** — a **~12x saving**.

**Storage**

- Full resolution, 30 days: 0.6 × 30 = 18 TB → ×3 = **54 TB**.
- Rollups: 1-minute = 1/6 of the samples → 0.1 TB/day × 335 days ≈ 34 TB → ×3 ≈ **100 TB**.

**Memory**

- Recent data (the "head") is served from memory. Assume ~4 KB per active series for index + open
  chunks: 50M × 4 KB = **200 GB**, ×3 for replication = 600 GB → ~20 ingester nodes at 32 GB each.

**So what?** The dominant risk is **cardinality**, not samples/s: adding one label like `user_id`
with 1M values to a single metric creates 1M new series and multiplies memory. Cardinality limits
per tenant are a core design feature. See the
[metrics and monitoring case study](../case-studies/metrics-monitoring.md).

## Trade-offs

| Approach | When it is right | Risk |
|---|---|---|
| Rough powers-of-ten estimate (this page) | Interviews, early design, go/no-go decisions | Hides nonlinear effects (tail latency, contention) |
| Spreadsheet model with growth curves | Budgeting, capacity planning for 12–24 months | False confidence from precise-looking cells |
| Load test of a prototype | Before committing to a store or a per-node capacity number | Synthetic traffic misses real skew and access patterns |
| Production telemetry and forecasting | Running systems | Only describes the past; launches and product changes break trends |

Strong engineers use all four in sequence: estimate to choose an architecture, load-test the riskiest
assumption, then plan capacity from telemetry.

## Numbers to remember

- 1 day ≈ 10^5 s; 1 month ≈ 2.5 × 10^6 s; 1 year ≈ 3 × 10^7 s.
- 1M/day ≈ 12/s; 1B/day ≈ 12K/s; peak ≈ 2–3x average.
- 1 KB × 1M/day = 1 GB/day ≈ 365 GB/year.
- 1 Gbps ≈ 125 MB/s ≈ 10 TB/day.
- 1 PB = 10^6 GB; at $0.02/GB-month, 1 PB ≈ $20K/month in object storage (illustrative list-price
  order of magnitude).
- Replication 3x for databases; erasure coding 1.2–1.5x raw overhead for object storage.

## Failure modes and gotchas

- **Forgetting peak.** Average QPS is the wrong number for sizing. Use peak, and know where the peak
  comes from (daily cycle, a sports final, a marketing push notification sent to everyone at once).
- **Bits vs bytes.** Network capacity is in bits per second; storage is in bytes. An 8x error.
- **Ignoring replication and indexes.** Raw data × 3 replicas × 1.5 for indexes is ~4.5x the naive number.
- **Ignoring write amplification.** LSM compaction, secondary indexes, and change-data-capture streams
  can multiply physical writes by 3–10x relative to logical writes.
- **Assuming uniform access.** Real traffic is skewed. A celebrity's post, a viral paste, or a popular
  product can put 1,000x average load on one key and one partition. Estimate the hottest key, not only
  the average.
- **Never closing the loop.** An estimate that does not change a decision was wasted time. End every
  estimate with "therefore …".
- **Over-precision.** Spending 10 minutes of a 45-minute interview on arithmetic. Two significant
  figures, then move on.
- **Forgetting growth.** Size storage for retention at the end of the planning horizon, not today:
  data accumulates even if traffic is flat.

### Sanity checks

- **Per-user check.** Divide your total by DAU. If each user generates 50 GB/day of chat, something
  is off.
- **Per-machine check.** If one tier needs 10,000 servers for a modest product, re-check units.
- **Known-system check.** Compare with public numbers you trust (for example, a large engineering blog
  you can cite). Be careful not to quote numbers you cannot source.
- **Cost check.** Multiply storage and egress by rough unit prices. A design that costs more per user
  than the user pays is a business problem first.

## In the real world

- The [Software Engineering in SRE](https://sre.google/sre-book/software-engineering-in-sre/) chapter of
  Google's SRE book describes Auxon, an intent-based capacity planning tool — estimation formalized at fleet scale.
- Facebook's [Gorilla paper (VLDB 2015)](http://www.vldb.org/pvldb/vol8/p1816-teller.pdf) shows how a
  compression estimate (16 bytes to ~1.4 bytes per sample) made an in-memory time-series database
  feasible.
- Netflix's [Open Connect](https://openconnect.netflix.com/) exists because egress math dominates
  video delivery.
- Simon Eskildsen's [napkin-math](https://github.com/sirupsen/napkin-math) collects measured base
  rates you can use as per-node capacity inputs.

!!! tip "Principal's lens"
    At the principal level, an estimate is a **decision document** and a **risk register**. Write down
    which assumption, if wrong by 10x, changes the architecture — then validate that one first
    (load test, survey production data, ask product for the launch plan). Estimate cost alongside
    capacity: storage that grows forever, cross-region replication, and egress are the line items
    that sink budgets two years later. Revisit the estimate at each 10x of growth; the component
    that broke first last time is rarely the one that breaks next. And remember that the
    organization reads your numbers: an estimate with stated assumptions invites correction, while
    a precise-looking number without them invites blind trust.

## Interview angle

Interviewers want to see that you can (1) state assumptions crisply, (2) do arithmetic quickly with
powers of ten, (3) produce QPS (avg and peak), storage, bandwidth and memory, and (4) **use** the
numbers to justify choices. Spend 3–5 minutes, not 15. If the interviewer gives you numbers, use
theirs.

Sample prompts:

1. Estimate storage and QPS for a URL shortener with 100M new URLs/month and a 100:1 read:write ratio.
2. How many servers does a 1M concurrent-connection presence service need?
3. How much memory to cache the hottest 20% of product pages for a store with 10M products?
4. Estimate daily egress for a photo app with 50M DAU viewing 100 photos each.
5. A log pipeline ingests 2 TB/day. How many Kafka partitions and brokers, roughly?

## Check yourself

??? question "A service gets 300M requests per day. What are average and peak RPS?"
    \( 3 \times 10^8 / 10^5 = 3{,}000 \) RPS average (exactly ~3,500). Peak at 2–3x ≈ 6K–9K RPS.

??? question "You store 50M new 2 KB records per day for 3 years with 3x replication. How much storage?"
    \( 5 \times 10^7 \times 2 \text{ KB} = 100 \) GB/day → ×1,095 days ≈ 110 TB → ×3 ≈ 330 TB, plus
    20–100% for indexes and overhead: plan for ~400–650 TB.

??? question "Egress is 2 GB/s. How many Gbps, and how many 25 GbE NICs at 50% utilization?"
    2 GB/s × 8 = 16 Gbps. At 50% target utilization a 25 GbE NIC carries 12.5 Gbps, so 2 NICs minimum
    — realistically spread across more machines for redundancy.

??? question "Why is 'cache 20% of items' a reasonable default, and when is it wrong?"
    Many real workloads are Zipf-like: a small share of items gets most reads, so caching ~20% often
    yields 80%+ hit rates. It is wrong for uniform access (e.g., a batch scan, or a key-value store
    with random keys), where hit rate is roughly cache size divided by dataset size, and for
    extremely skewed workloads, where far less than 20% suffices.

??? question "Your estimate says one relational primary handles the write load. What else could still force sharding?"
    Storage size beyond what one node can hold or back up/restore within your RTO; index size exceeding
    memory and causing random I/O; connection counts; or a single hot table/row with lock contention.
    Check storage and memory, not only QPS.

## Further reading

- [Estimation calculator lab](../labs/estimation-calculator.md) — practice the method interactively.
- [Latency numbers every engineer should know](latency-numbers.md) — the per-operation inputs.
- [Capacity, performance and cost](../operations/capacity-cost.md) — from estimates to budgets.
- [Designs, Lessons and Advice from Building Large Distributed Systems](https://research.cs.cornell.edu/ladis2009/talks/dean-keynote-ladis2009.pdf) — Jeff Dean, LADIS 2009.
- [napkin-math](https://github.com/sirupsen/napkin-math) — measured base rates and practice problems.
- [Gorilla: A Fast, Scalable, In-Memory Time Series Database](http://www.vldb.org/pvldb/vol8/p1816-teller.pdf) — a real estimate-driven design.
