# Lab: Estimation Calculator

!!! abstract "In one minute"
    Back-of-the-envelope estimation turns a product description ("200M daily users post and read
    timelines") into the numbers that decide architecture: peak QPS, bytes stored, bandwidth, cache
    memory and fleet size. Every estimate is a chain of multiplications, so the skill is choosing
    sensible inputs, keeping units straight and knowing which output drives the design. This calculator
    shows each formula next to its result so you can practice the chain, then check your own
    pencil-and-paper answers.

## The formulas

Everything starts from daily volume. With \( D \) daily active users, \( r \) reads and \( w \)
writes per user per day, and \( s \) seconds per day:

$$
\text{QPS}_{\text{write}} = \frac{D \cdot w}{s}, \qquad
\text{QPS}_{\text{read}} = \frac{D \cdot r}{s}, \qquad
\text{QPS}_{\text{peak}} = k_{\text{peak}} \cdot \text{QPS}_{\text{avg}}
$$

Use \( s = 86{,}400 \) for accuracy or \( s \approx 10^5 \) in an interview; the shortcut understates
QPS by about 14%, well inside estimation error. Useful anchor: **1 million requests per day is about
12 per second on average.**

Storage grows only with writes. With \( b_w \) bytes per write, \( Y \) years of retention and
replication factor \( R \):

$$
S_{\text{day}} = D \cdot w \cdot b_w, \qquad
S_{\text{total}} = S_{\text{day}} \cdot 365 \cdot Y \cdot R
$$

Bandwidth is QPS times payload: ingress \( = \text{QPS}_{\text{write}} \cdot b_w \), egress
\( = \text{QPS}_{\text{read}} \cdot b_r \). Multiply bytes by 8 for bits; network links are sold in
bits per second.

Cache sizing uses the 80/20 heuristic: if a hot fraction \( h \) of a day's read traffic covers most
requests, caching it needs at most

$$
M_{\text{cache}} = h \cdot D \cdot r \cdot b_r
$$

That is an upper bound. Popular items are read many times but stored once, so the real working set is
usually smaller. Fleet sizes are ceilings of demand divided by per-node capacity.

## The lab

<div class="sd-lab" id="lab-estimation-calculator"></div>

Inputs accept suffixes: `200M`, `1.5k`, `2B`, `3e6`. The presets are illustrative assumptions chosen
to be in a plausible range, not published figures for any company.

## Experiments to try

1. **Do it by hand first.** Load *URL shortener*, hide the table with your hand, and estimate average
   and peak read QPS, storage over 5 years and cache size on paper. Then compare. With the
   \( 10^5 \) shortcut, you should get 10K average and 30K peak reads per second, 5 GB of new data per
   day and about 27 TB after 5 years with 3 replicas.
2. **Read-heavy vs write-heavy.** Compare *URL shortener* (100:1) with *Chat app* (2.5:1). The
   shortener's design is dominated by read caching; the chat app's write path (about 46K messages per
   second on average, over 100K at peak) dominates storage engine choice and partitioning.
3. **Payload size moves the bottleneck.** Load *Video platform*. Request rates are modest
   (a few thousand views per second), but egress is above 2 Tbps on average. The design question is
   no longer "how many app servers" but "how much CDN capacity and peering". Now set bytes per read to
   `1M` and watch the problem change shape.
4. **Retention is a multiplier you control.** On *Twitter-like*, change retention from 10 years to 1.
   Storage drops 10×. In real designs, tiering (hot SSD for 30 days, cold object storage after) is often
   the biggest cost lever, larger than any compute optimization.
5. **Peak factor and fleet size.** Set peak factor to 1, then 5. App servers scale linearly with it.
   You provision for peak, so a spiky workload costs more than its daily average suggests, and
   autoscaling or queues that smooth peaks pay for themselves.
6. **The cache upper bound.** On *Twitter-like*, the cache estimate is many TB because every timeline
   read is counted as distinct bytes. Real timelines share most posts, so the true working set is much
   smaller. Lower the hot fraction to 0.02 and ask which assumption you can defend in an interview.
7. **Sanity-check a claim.** Pick any "we handle X requests per day" statement from an engineering blog,
   enter it as DAU 1 and reads per user X, and see what average QPS it really implies. Many impressive
   daily numbers are a few thousand QPS.

## What this teaches about real systems

- **Find the dominant term.** Most systems have one number that drives the architecture: write QPS
  for chat and metrics, egress for video, read QPS for shorteners and feeds, storage for logs and
  backups. Estimation exists to find it fast, not to produce ten precise numbers.
- **Orders of magnitude beat precision.** If your estimate is within 2–3× you will pick the same
  architecture. Round aggressively, state assumptions out loud, and keep going.
- **Translate numbers into machines.** 30K QPS of cached reads fits on a handful of servers;
  30K writes per second to one relational primary does not. Use the constants in
  [Latency Numbers](../foundations/latency-numbers.md) and the per-server rules of thumb in the
  [Estimation](../foundations/estimation.md) page to turn QPS into node counts.
- **Replication and retention compound.** Replication factor 3 and 10-year retention multiply raw
  daily data by more than 10,000. That is why storage tiering, compression and TTLs show up in every
  serious design review.

## Related reading on this site

- [Back-of-the-Envelope Estimation](../foundations/estimation.md) and
  [Latency Numbers](../foundations/latency-numbers.md).
- [Capacity, Performance & Cost](../operations/capacity-cost.md).
- Case studies that start from these numbers: [URL Shortener](../case-studies/url-shortener.md),
  [News Feed](../case-studies/news-feed.md), [Chat System](../case-studies/chat-system.md),
  [Video Streaming Platform](../case-studies/video-streaming.md).
- Next lab: [Queueing & Latency](queueing.md) shows why you should not run servers at 100% of the
  capacity you just estimated.
