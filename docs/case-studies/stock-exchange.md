# Design a Stock Exchange (Matching Engine)

!!! abstract "The problem in one minute"
    Build the core of an equities exchange: brokers send orders over FIX or a binary protocol, the
    exchange checks them, places them in a per-symbol **order book**, matches buyers and sellers by
    **price-time priority**, reports executions, and broadcasts every book change as **market data** to
    thousands of subscribers. Throughput is high but not exotic (hundreds of thousands of messages per
    second at the open). The difficult parts are **latency measured in microseconds**, **fairness**
    (who was first must be provable), and **determinism**: the same input sequence must always produce
    the same trades, so you can replicate, fail over and replay without forking the market. The core
    trade-off: you give up horizontal scaling *within* a symbol and accept a single-threaded,
    in-memory state machine per partition, in exchange for predictable latency, total order and an
    audit trail that can reproduce any second of trading.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
| --- | --- | --- |
| Asset class and venue type? | Cash equities, a lit exchange (public order book) | Defines order types, tick sizes, regulation |
| How many symbols? | ~10,000 listed symbols | Partitioning unit and memory |
| Message volume? | ~1 billion order messages (new, cancel, replace) per trading day | Sizing sequencer, journal, market data |
| Trading hours? | 6.5-hour continuous session plus opening and closing auctions | Volume is compressed into 23,400 s, not 86,400 s |
| Who connects? | ~500 broker/member firms, many colocated in our data center | Latency budget, session management |
| Latency target? | Order-in to acknowledgment-out under ~50 µs median, p99 under ~100 µs, inside our data center | Rules out databases, consensus per order, GC pauses |
| Is there clearing in scope? | No. We hand trades to a central counterparty (CCP) | Exchange ends at the trade report |
| Volatility controls? | Per-symbol price bands, trading halts, market-wide circuit breakers | State machine per symbol, control events |
| Disaster recovery? | Hot standby in the same site, warm DR site in another region | RPO/RTO differ by tier |

Crypto exchanges are the same core with different edges (24/7 trading, retail web clients, custody of
assets); we note the differences where they matter. US equities are moving the same way: the clearing house
NSCC has [cleared 24x5 since June 2026](https://www.dtcc.com/news/2026/june/29/nscc-now-live-with-clearing-hours-extended),
and in December 2026 several US exchanges added
[overnight sessions](https://www.thetradenews.com/the-road-to-extended-trading-hours/) with about one hour's
pause a day. The regular session still sets the peak load, so the sizing below holds, but a venue with an
overnight session cannot treat "after the close" as a long maintenance window.

## 2. Requirements

**Functional**

- Accept, modify and cancel orders: limit, market, immediate-or-cancel (IOC), fill-or-kill (FOK),
  post-only, stop, and iceberg (displayed quantity smaller than total). Time-in-force: day, GTC.
- Match by price-time priority in continuous trading; run opening, closing and reopening **call
  auctions**.
- Send execution reports to the owning firm and a **drop copy** to its risk desk.
- Publish public market data: order-by-order (L3), depth by price (L2) and top of book (L1), plus trades.
- Pre-trade risk: fat-finger limits, price collars, per-firm credit limits, kill switch,
  cancel-on-disconnect.
- Halts, limit up-limit down bands, market-wide circuit breakers.
- Stream trades to clearing; produce end-of-day files and an audit trail for regulators.

**Non-functional**

- **Determinism**: identical input sequence → identical book, trades and output. No exceptions.
- **Latency**: tens of microseconds median, tight tails. Jitter is a fairness problem, not just a
  performance one.
- **Durability**: an acknowledged order must survive a crash of the matching host (RPO = 0 within the
  primary site).
- **Availability**: failover to a hot standby in well under a second; no trade may be lost or
  duplicated across the failover.
- **Fairness**: one queue position per order, assigned at a single point; equal access paths.
- **Auditability**: replay any session from the journal and reproduce every output byte.

**Out of scope:** broker order management, smart order routing between venues, clearing and settlement
mechanics, surveillance analytics (we feed it).

## 3. Back-of-the-envelope estimates

**Inbound messages.** Volume arrives during the session, so divide by trading seconds, not by a day:

$$
6.5 \text{ h} \times 3{,}600 = 23{,}400 \text{ s}, \qquad
\frac{10^9}{23{,}400 \text{ s}} \approx 43{,}000 \text{ msg/s average}
$$

Activity concentrates around the open and the close and on news. Sustained peaks of ~10× average are
normal (**~430K msg/s** for several seconds), and **microbursts** at millisecond granularity run
several times higher still. Plan capacity for **~2M msg/s** aggregate bursts. Most messages are
cancels and replaces, not new orders that trade.

**Executions.** With an order-to-trade ratio around 20:1:

$$
\frac{10^9}{20} = 5 \times 10^7 \text{ executions/day}
$$

**Journal storage.** A sequenced binary message with header is ~100 bytes:

$$
10^9 \times 100 \text{ B} = 100 \text{ GB/day}, \qquad 100 \text{ GB} \times 252 \text{ trading days} \approx 25 \text{ TB/year}
$$

Small. Keep it hot on local NVMe for the day, then archive to object storage for multi-year retention.

**Order book memory.** Suppose 20 million resting orders across all symbols at the busiest moment,
~100 bytes each including the order-id index entry:

$$
2 \times 10^7 \times 100 \text{ B} = 2 \text{ GB}
$$

The whole market fits in RAM on one server; split across partitions, each book fits in L2/L3 cache
for its hot price levels. This is why exchanges are in-memory systems.

**Matching CPU.** A simple add/cancel/match on a preallocated book costs on the order of 0.2–2 µs on
one core, so one core handles roughly **0.5–5M operations/s**. Fowler's description of LMAX reports a
single business-logic thread handling about 6 million orders per second in their benchmark. If the
2M msg/s burst spreads over 16 partitions, each sees ~125K msg/s, far below one core's capacity; the
real constraint is **skew** (one hot symbol can take a few percent of all traffic: 3% of 2M is 60K
msg/s on one book, still fine for one core).

**Market data bandwidth.** Each inbound message produces ~1.2 outbound events of ~40 bytes:

$$
2 \times 10^6 \times 1.2 \times 40 \text{ B} \approx 96 \text{ MB/s} \approx 770 \text{ Mbit/s at the microburst peak}
$$

Unicast to 500 subscribers would be 500 × 770 Mbit/s ≈ **385 Gbit/s** from one source, which is why
market data uses **multicast**: the switch replicates packets, and the publisher sends each one once.

**Latency budget (illustrative, colocated client, kernel-bypass networking).**

| Stage | Budget |
| --- | --- |
| Gateway: decode, session check, stateless risk checks | 2–5 µs |
| Switch hop gateway → sequencer | 1–3 µs |
| Sequencer: stamp, replicate to standby, wait for its ack | 5–15 µs |
| Matching engine: credit check, match, emit events | 1–3 µs |
| Hop back to gateway, encode acknowledgment/execution report | 3–7 µs |
| **Total, order-in to ack-out** | **~12–33 µs median** |

Compare with the [latency numbers](../foundations/latency-numbers.md): a same-datacenter round trip
through the kernel TCP stack is ~0.5 ms, an `fsync` to SSD is tens of microseconds to milliseconds, and
a consensus round across zones is milliseconds. None of these can sit on the per-order path. The
budget forces kernel bypass, in-memory state, and replication to a nearby standby instead of a quorum
across zones.

## 4. API design

Members use two order-entry protocols: **FIX** (text tag=value, universal, slower to parse) and a
**native binary protocol** (fixed-width fields, no parsing ambiguity, used by latency-sensitive firms).
Both terminate at the gateway, which converts them into one internal binary format.

```text
NewOrder        { clOrdId, account, symbol, side, ordType, price, qty, displayQty,
                  timeInForce, flags(postOnly, selfTradePrevention) }
CancelOrder     { clOrdId, origClOrdId, symbol }
ReplaceOrder    { clOrdId, origClOrdId, newPrice, newQty }   // price change or size up = loses priority
MassCancel      { account | firm, symbol? }                   // kill switch

ExecutionReport { clOrdId, orderId, execId, execType(New|Trade|Canceled|Replaced|Rejected),
                  ordStatus, lastPx, lastQty, leavesQty, cumQty, seqNo, transactTime }
```

Session-level rules matter as much as messages:

- **Client order id (`clOrdId`) is unique per session per day** and serves as the idempotency key: a
  resent `NewOrder` with a `clOrdId` already seen is rejected as a duplicate, not booked twice.
- **Sequence numbers on both directions** (as in the [FIX session layer](https://www.fixtrading.org/)):
  after a reconnect, the client requests a resend of execution reports from its last seen sequence
  number, so no fill is ever silently lost.
- **Cancel-on-disconnect** (configurable per session): if the session drops, the gateway submits mass
  cancels for its resting orders, so a firm that lost connectivity is not left with stale quotes.

Market data is a separate one-way interface:

| Channel | Transport | Content |
| --- | --- | --- |
| Incremental feed A and B | UDP multicast, two redundant networks | Add, execute, cancel, replace, trade, status messages, each with a sequence number |
| Snapshot feed | UDP multicast, cycling | Full book per symbol tagged with the last applied sequence number |
| Retransmission | TCP or UDP request/response | Replay of a sequence-number range after a gap |
| Conflated feed | TCP / WebSocket | L1/L2 snapshots every N ms for retail and web clients |

Nasdaq's public [TotalView-ITCH specification](https://nasdaqtrader.com/content/technicalsupport/specifications/dataproducts/NQTVITCHspecification.pdf)
is a good real example of an order-by-order binary feed.

## 5. Data model

All live state is in memory, owned by one thread per partition. Persistent state is the **journal**
(the sequenced input log) plus periodic **snapshots** of each book. Everything else, including trade
history and reports, is derived.

```mermaid
erDiagram
    PARTITION ||--o{ ORDER_BOOK : "owns"
    ORDER_BOOK ||--|{ PRICE_LEVEL : "bids and asks"
    PRICE_LEVEL ||--o{ ORDER : "FIFO queue"
    ORDER_BOOK ||--o{ TRADE : "produces"
    JOURNAL_RECORD }o--|| PARTITION : "sequenced for"
    PARTITION {
        int id PK
        bigint last_seq
        bigint epoch
    }
    ORDER_BOOK {
        string symbol PK
        string trading_state
        bigint best_bid
        bigint best_ask
        bigint band_low
        bigint band_high
    }
    PRICE_LEVEL {
        bigint price PK
        string side
        bigint total_qty
        int order_count
    }
    ORDER {
        bigint order_id PK
        string firm
        string cl_ord_id
        bigint price
        bigint leaves_qty
        bigint display_qty
        bigint seq_in
    }
    TRADE {
        bigint exec_id PK
        bigint buy_order_id
        bigint sell_order_id
        bigint price
        bigint qty
        bigint seq
    }
    JOURNAL_RECORD {
        bigint seq PK
        bigint epoch
        bigint gateway_ts
        string payload
    }
```

**Order book data structure (per symbol).** The operations, in rough order of frequency, are: cancel
by order id, add at a price, match against the best price, and read the best bid and ask.

| Structure | Add | Cancel | Best price | Notes |
| --- | --- | --- | --- | --- |
| Sorted map (red-black tree / skip list) of price → level | O(log P) | O(1) with order index | O(1) cached | General purpose, handles any price grid |
| Array of levels indexed by ticks from a reference price | O(1) | O(1) with order index | O(1) amortized scan | Fastest; needs a bounded price range (price bands make it bounded) |
| Heap of levels | O(log P) | Awkward (lazy deletion) | O(1) | Cancels dominate traffic, so a poor fit |

Each **price level** holds a doubly linked FIFO list of orders plus aggregate quantity. A hash map
`order_id → order node` gives O(1) cancel. Prices are **integers in ticks** (never floating point).
All objects come from preallocated pools, so the hot path never allocates memory and never triggers a
garbage collection pause. Decision: an array of levels around the reference price, with a tree as
overflow for prices far from the market.

**Stores.**

| Data | Store | Why |
| --- | --- | --- |
| Live books, firm credit state | Process memory, single owner thread | Microsecond access, no locks |
| Sequenced input journal | Append-only files on local NVMe, replicated to standbys | Source of truth for replay |
| Snapshots | Local disk, copied off-host | Bounded recovery time |
| Trades, drop copies, end-of-day files | Derived; streamed to downstream stores (Kafka, warehouse) | Off the critical path |
| Reference data (symbols, tick tables, firm limits) | Loaded at start of day, changed only via sequenced admin commands | Determinism: config changes are inputs too |

## 6. High-level design

```mermaid
flowchart LR
    Brokers["Member firms<br/>FIX / binary"] --> GW["Order entry gateways<br/>session, decode, stateless risk"]
    GW --> SEQ["Sequencer per partition<br/>stamp seq, journal"]
    SEQ --> STBY["Hot standby<br/>same input stream"]
    SEQ --> ME["Matching engine<br/>single thread per partition"]
    SEQ --> JRN[("Journal<br/>NVMe + replicas")]
    ME --> OUT["Output events<br/>sequenced"]
    OUT --> GW
    OUT --> MDP["Market data publisher"]
    MDP --> MCA["Multicast feed A"]
    MDP --> MCB["Multicast feed B"]
    MDP --> SNAP["Snapshot and retransmit servers"]
    OUT --> DROP["Drop copy and audit"]
    OUT --> CLR["Clearing handoff<br/>to CCP"]
    RISK["Risk and admin console<br/>limits, halts, kill switch"] --> SEQ
    REF["Reference data<br/>start of day"] --> ME
```

**Write path (an order's life).**

1. The firm's session sends `NewOrder` to a gateway. The gateway validates the session and sequence
   number, decodes the message, and runs **stateless checks**: symbol exists, quantity and price within
   fat-finger limits, price within the collar around the last trade, `clOrdId` not a duplicate.
2. The gateway forwards the order to the **sequencer** for the symbol's partition. The sequencer assigns
   the next sequence number and epoch, writes the record to its journal buffer, and replicates it to
   the hot standby. Only after the standby acknowledges (in memory) does the record become "committed".
3. The **matching engine** consumes committed records in sequence order. It checks the firm's credit
   slice, matches against the opposite side, updates the book, and emits output events: an
   acknowledgment, zero or more executions, and market data deltas.
4. Output events flow back to the gateway (which converts to FIX or binary and sends execution reports),
   to the **market data publisher**, to drop copy, and to clearing.

**Read path.** There is no read path into the engine for market participants. Everyone reads the
public book from market data feeds and their own state from execution reports. Internal queries
(surveillance, support) read derived stores, never the live engine.

```mermaid
sequenceDiagram
    autonumber
    participant F as Firm
    participant G as Gateway
    participant S as Sequencer
    participant H as Hot standby
    participant M as Matching engine
    participant P as Market data
    F->>G: NewOrder buy 500 XYZ at 100.05
    G->>G: decode, session and fat-finger checks
    G->>S: internal order message
    S->>S: assign seq 88120451, epoch 7
    par replicate
        S->>H: record seq 88120451
        H-->>S: ack
    and persist
        S->>S: append to journal buffer
    end
    S->>M: committed record 88120451
    M->>M: credit check, match 300 at 100.04, rest 200 at 100.05
    M-->>G: ack plus 1 execution
    G-->>F: ExecutionReport New, then Trade 300 at 100.04
    M-->>P: delete or reduce resting ask, trade, add bid 200
    P-->>F: multicast incrementals seq 551203-551205
```

## 7. Deep dives

### 7.1 The matching engine: single-threaded and deterministic

**Price-time priority.** An incoming buy at limit price \(L\) matches against the lowest asks with
price \(\le L\); within a price level, the oldest order (lowest sequence number) fills first. Trades
print at the **resting** order's price, so the aggressor gets price improvement. What remains rests
in the book (limit), is canceled (IOC, market), or the whole order is rejected if it cannot fully fill
(FOK).

```java
// Sketch: one thread owns this book. No locks, no allocation, no clock reads.
void onNewOrder(Order in, long seq) {
    in.seqIn = seq;
    Side opp = in.side.opposite();
    if (in.postOnly && crosses(in, opp)) { emitReject(in, POST_ONLY_WOULD_TRADE); return; }
    if (in.tif == FOK && !canFillFully(in, opp)) { emitCancel(in, FOK_UNFILLED); return; }
    while (in.leavesQty > 0) {
        PriceLevel best = book.best(opp);
        if (best == null || !marketable(in, best.price)) break;
        Order resting = best.head();                       // oldest at best price
        if (sameFirmSelfTrade(in, resting)) { applyStp(in, resting); continue; }
        long qty = Math.min(in.leavesQty, resting.visibleQty());
        emitTrade(in, resting, best.price, qty, seq);       // price = resting order's price
        in.leavesQty -= qty;
        book.reduce(resting, qty);                          // may refill an iceberg to the back of the queue
    }
    if (in.leavesQty > 0 && in.tif.rests()) book.add(in);   // keeps time priority = seq
    else if (in.leavesQty > 0) emitCancel(in, IOC_REMAINDER);
}
```

Details that interviewers probe:

- **Replace semantics.** Reducing quantity keeps queue position; increasing quantity or changing
  price loses it (it is a cancel plus a new order). Otherwise firms could reserve a queue spot with a
  tiny order and grow it later.
- **Iceberg orders** show `displayQty`; when the displayed slice fills, a new slice joins the **back**
  of the level's queue with a new priority.
- **Stop orders** sit in a separate trigger book and enter the main book when a trade prints through the
  trigger price. Triggering happens inside the same thread, in a defined order, so it stays deterministic.
- **Self-trade prevention**: if both sides belong to the same firm (or account), cancel the newest,
  the oldest, or both, according to the order's flag.

**Why one thread per book?**

| Option | Throughput per symbol | Latency and jitter | Determinism | Verdict |
| --- | --- | --- | --- | --- |
| Single thread owns the book, consumes a sequenced stream | One core: millions of ops/s | Lowest, no lock waits | Total by construction | **Chosen** |
| Multi-threaded book with fine-grained locks | Barely higher (matching is inherently serial at the best price) | Lock contention and cache-line bouncing at the hot level | Order depends on thread scheduling | Rejected |
| Optimistic concurrency in a database | Thousands/s on a hot row | Milliseconds | Depends on DB isolation and retry timing | Far too slow |
| Partition one symbol across threads by price | Breaks price priority across partitions | — | Hard | Not meaningful |

Matching is serial by nature: every aggressive order touches the same best price level. Adding threads
adds coordination without adding parallelism. A single thread with data in cache does each operation in
about a microsecond, and parallelism comes from **many partitions** (groups of symbols), each with its
own sequencer and thread.

**Rules that keep it deterministic.** The engine must be a pure function of (snapshot, input sequence):

- **No wall-clock reads.** Time comes from the sequencer's stamp in each record; timers (GTD expiry,
  auction end) are themselves sequenced events.
- **No randomness**, or randomness from a seed in the input stream.
- **No iteration over hash maps** where order affects output; iterate in sequence or price order.
- **No external calls** from the matching thread: reference data and limit changes arrive as
  sequenced admin commands.
- **Bounded pauses.** Use a language and runtime where you control allocation: C++ or Rust, or Java with
  preallocated object pools and a low-pause collector. A 10 ms pause is a fairness incident.

This is exactly the architecture Martin Fowler describes for LMAX in
[The LMAX Architecture](https://martinfowler.com/articles/lmax.html): a single-threaded business logic
processor holding all state in memory, fed by an input ring buffer (the
[LMAX Disruptor](https://lmax-exchange.github.io/disruptor/)) whose consumers journal events to disk,
replicate them to other nodes and unmarshal them before the business logic runs, with an output
Disruptor that marshals results. The ring buffer is a preallocated array of power-of-two size with
monotonically increasing 64-bit sequence counters, so producer and consumers coordinate through
sequence numbers instead of locks or queue allocation. The same ideas apply whether or not you use that
library.

### 7.2 Sequencer, journal and event sourcing

The sequencer is where **fairness and determinism** are created. It assigns each inbound message a
monotonically increasing sequence number within its partition; that number *is* the order's time
priority. Everything after the sequencer is a deterministic replay of the log, which is
[event sourcing](../patterns/event-driven.md) taken to its logical conclusion: the journal is the
database, and the order book is a cached fold over it.

**Where to sequence?**

=== "One sequencer per partition (chosen)"
    Each partition (a set of symbols) has its own sequencer, journal and matching thread. Partitions
    scale independently and a slow partition cannot delay others. Market-wide events (a circuit
    breaker, end of session) are injected into **every** partition's stream by the control plane; each
    partition applies them at a well-defined point in its own sequence. Cross-symbol atomicity is not
    required for single-leg equities.

=== "Single global sequencer"
    One total order across all symbols. Simplifies cross-symbol features (multi-leg orders, global
    auditing) but makes one component the throughput and failure bottleneck for the whole market.
    Reasonable for a small venue; a ceiling for a big one.

=== "Consensus-replicated log per partition"
    Replicate each record through a Raft group before applying it (as frameworks such as
    [Aeron Cluster](https://github.com/aeron-io/aeron) do). Automatic, provably safe leader election
    and no split brain, at the cost of a quorum round trip per batch. Within one data center on
    kernel-bypass networking this costs tens of microseconds; across zones it is milliseconds. A
    good choice when you can batch or the latency budget allows it.

**Durability without `fsync` per message.** An `fsync` per order would dominate the latency budget.
The usual answer is: a record counts as committed once it is **in memory on at least two machines**
(primary sequencer and hot standby on independent power and network paths), and disk writes happen
asynchronously in large sequential batches. You lose committed data only if both machines fail
before their disk flush, a much smaller risk than losing a single disk. The output of the matching
engine (acknowledgments and fills) is released only for committed records, so nobody is told about a
trade that a failover could erase. Some venues go further and use battery-backed memory or
write caches; the principle is the same.

**Snapshots and recovery.** Take a snapshot of each book at a quiet point (after the close, or by a
standby that pauses briefly and then catches up). Recovery = load snapshot + replay the journal from
the snapshot's sequence number. A full day is 10⁹ records; at a few million records per second that
replay takes minutes, which is why snapshots matter even though full replay is possible. Outputs need
not be stored at all: a deterministic engine can recompute them from the journal, so the input journal
is the one thing you must never lose.

### 7.3 Hot standby, failover and split brain

The standby consumes the same committed stream and runs the same matching code, producing identical
state, but its output is suppressed. Failover is therefore a role change, not a recovery: the standby
already holds the book.

```mermaid
stateDiagram-v2
    [*] --> Standby: start, load snapshot, replay
    Standby --> CatchingUp: gap detected in stream
    CatchingUp --> Standby: retransmit applied
    Standby --> Promoting: primary lost, arbiter grants epoch n+1
    Promoting --> Primary: last committed seq confirmed, output enabled
    Primary --> Fenced: higher epoch observed
    Fenced --> [*]: restart as standby
```

The dangerous part is **split brain**: the old primary is alive but partitioned, and both believe they
are primary. Two primaries would assign the same sequence numbers to different orders and fork the
market. Defenses:

1. **Epochs (terms)**. Every record carries the epoch of the sequencer that wrote it. Promotion requires
   a grant of epoch \(n+1\) from an external arbiter (a small consensus group such as ZooKeeper or etcd,
   see [consensus](../distributed/consensus.md)), and gateways and the market data publisher drop
   anything from a lower epoch.
2. **Fencing at the gateways**: gateways accept output only from the current epoch's primary, so a
   zombie primary cannot send fills to firms.
3. **Determining the cut point**: the new primary must start from the highest sequence that was
   *committed* (replicated). Records the old primary had stamped but not replicated were never
   acknowledged to anyone and are simply discarded; firms retransmit or see a reject.

**Downstream deduplication.** Execution reports and market data carry sequence numbers. After a
failover, the new primary may re-emit outputs near the cut point; consumers and gateways drop sequence
numbers they have already processed, so nobody sees a duplicate fill.

**Disaster recovery site.** Synchronous replication to another region would add milliseconds per
order, so the DR site receives the journal **asynchronously**. RPO is therefore a few milliseconds of
orders, and failing over to it is a declared, human-approved event with a market-wide halt, member
reconciliation of open orders, and a controlled reopen. That is acceptable because regional disasters
are rare and a trading halt is a known, regulated procedure.

### 7.4 Market data fan-out

Market data is the exchange's largest output and, for many members, the product that matters most.
Requirements: every subscriber sees the **same sequence** of events, late joiners can build the book,
packet loss is recoverable, and the publisher never slows down for a slow consumer.

```mermaid
sequenceDiagram
    autonumber
    participant ME as Matching engine
    participant MP as MD publisher
    participant SN as Snapshot server
    participant RT as Retransmit server
    participant SUB as Subscriber
    ME->>MP: events seq 1000-1999
    MP->>SUB: multicast A and B incrementals
    SUB->>SUB: arbitrate A and B, keep first copy of each seq
    Note over SUB: joins late or detects gap at seq 1500
    SN-->>SUB: snapshot of XYZ at seq 1480
    SUB->>SUB: buffer incrementals, discard those up to 1480
    SUB->>RT: request seq 1481-1499 if still missing
    RT-->>SUB: replayed messages
    SUB->>SUB: apply in order, book live again
```

Design choices:

- **UDP multicast with sequence numbers.** One send per packet regardless of subscriber count; loss is
  detected by gaps. **A/B feeds** carry identical packets over physically separate networks;
  subscribers take whichever copy arrives first (line arbitration), so a single lost packet is almost
  always recovered without a request.
- **Snapshot + incremental.** A snapshot channel cycles through all books, each tagged with the last
  sequence applied. A subscriber buffers incrementals, applies a snapshot, discards incrementals with
  sequence ≤ the snapshot's, and applies the rest. The same algorithm recovers from large gaps.
- **Retransmission** handles small gaps on request, rate-limited per subscriber so a misbehaving client
  cannot overload it.
- **Levels.** Order-by-order (L3) feeds are the most detailed and the easiest to make consistent:
  they are the matching engine's events nearly verbatim. L2 and L1 are aggregations, computed by the
  publisher.
- **Slow consumers.** Multicast never waits. Retail and web clients get a **conflated** TCP or WebSocket
  feed: the latest top-of-book or depth every N milliseconds, skipping intermediate states, like the
  fan-out tiers in [live streaming](live-streaming.md).

### 7.5 Pre-trade risk, fairness and volatility controls

**Risk checks before the book.** Some checks are stateless and belong in the gateway (format, symbol,
max quantity and notional per order, price collar around a reference price). **Credit limits** are
stateful: a firm's open exposure across all its orders. Getting this wrong is a "double-spend" of
credit: two gateways each see headroom and both accept orders that together exceed the limit.

| Option | Extra latency | Correctness | Cost |
| --- | --- | --- | --- |
| Central risk service called synchronously | One extra hop (~5–10 µs) plus a new single point of failure | Exact | Another replicated state machine |
| Credit **slices** per partition, checked inside the matching thread | None | Exact per slice; may reject an order when one slice is used up while others have headroom | Needs a rebalancer |
| Post-trade checks only | None | Exposure can overshoot | Unacceptable for an exchange |

Decision: **slices**. A firm's limit is split across the partitions it trades on; each matching
thread checks and reserves exposure when an order is **accepted** (not when it fills), and releases it
on cancel or converts it on fill. Because the check runs inside the single-threaded, replicated state
machine, two orders can never both consume the same headroom, and the state survives failover. A risk
service watches usage and moves headroom between partitions with sequenced "limit update" commands.
The **kill switch** is a sequenced mass cancel plus a "reject new orders for firm X" flag.

**Fairness.** Price-time priority is fair only if time is assigned fairly:

- Time priority = **sequencer order**, not gateway timestamps (gateway clocks drift; see
  [time and clocks](../distributed/time-clocks.md)).
- Equal access: colocation cross-connects of identical length, gateways that are interchangeable and
  load-balanced per session, no "fast lane" ports.
- Determinism also makes fairness **auditable**: a regulator or member can ask "why did that order fill
  before mine?" and you can replay the exact sequence.

**Trading states and circuit breakers.** Each symbol is a state machine driven by sequenced control
events, so halts happen at an exact point in the sequence on primary and standby alike.

```mermaid
stateDiagram-v2
    [*] --> PreOpen: start of day
    PreOpen --> OpeningAuction: auction call begins
    OpeningAuction --> Continuous: uncross at single price
    Continuous --> Paused: price leaves band and does not recover
    Paused --> ReopeningAuction: pause timer elapses
    ReopeningAuction --> Continuous: uncross
    Continuous --> Halted: regulatory or market-wide halt
    Halted --> ReopeningAuction: halt lifted
    Continuous --> ClosingAuction: close call begins
    ClosingAuction --> Closed: closing uncross
    Closed --> [*]
```

- **Per-symbol bands.** In US equities, the limit up-limit down mechanism blocks trades outside a price
  band around a recent reference price; if the price stays at the band edge for 15 seconds, trading in
  that stock pauses for five minutes (see Investor.gov on
  [limit up-limit down](https://www.investor.gov/introduction-investing/investing-basics/glossary/limit-uplimit-down)).
  The engine recomputes bands as the reference price moves and rejects or holds orders outside them.
- **Market-wide circuit breakers** halt all trading when a broad index (the S&P 500 in the US) falls
  by set thresholds in a day, at levels of 7%, 13% and 20% (see Investor.gov on
  [stock market circuit breakers](https://www.investor.gov/introduction-investing/investing-basics/glossary/stock-market-circuit-breakers)).
  The control plane injects a halt event into every partition.
- **Auctions** after a halt reopen trading at a single price that maximizes executable volume, so the
  market does not jump straight back into a one-sided book.

### 7.6 Clearing and settlement handoff

The exchange matches; it does not move money or shares. Each trade is streamed in near real time to
the **central counterparty (CCP)**, which steps in as buyer to every seller and seller to every buyer
(novation), nets positions per member, collects margin, and instructs settlement at the depository.
US equities have settled on [T+1](https://www.investor.gov/introduction-investing/investing-basics/glossary/settling-securities-transactions-t2)
since May 2024 (T+2 before that), and the EU plans the same move for 11 October 2027. Your responsibilities end at a correct, complete, deduplicated trade feed:

- Every trade has a unique, monotonically assigned `execId` from the matching engine; the clearing
  feed is idempotent by `execId`.
- **Trade busts and corrections** (for clearly erroneous trades) are new sequenced events that reference
  the original, never edits: the same immutability rule as a [payment ledger](payment-system.md).
- An end-of-day **reconciliation** compares the exchange's trade file with the CCP's accepted trades
  and each member's drop copy; any break is investigated before the next session opens.

## 8. Scaling and evolution

| Stage | Load | Architecture | What breaks first |
| --- | --- | --- | --- |
| v1 | A new venue, ~100 symbols, ~10K msg/s peak | One process: gateway, sequencer and matching threads on one host; journal on local disk; one hot standby; TCP market data | Kernel network stack latency and jitter; GC pauses if on a managed runtime |
| v2 | ~1,000 symbols, ~200K msg/s peak, colocated members | Symbols split into partitions with their own sequencer and matching thread; kernel-bypass NICs; binary protocol; UDP multicast A/B feeds with snapshot and retransmit; credit slices | Hot symbols concentrating in one partition; market data microbursts; manual failover procedures |
| v3 | ~10,000 symbols, ~2M msg/s bursts | Partition rebalancing by measured load (overnight moves only); consensus-based or arbiter-fenced failover; async DR site; FPGA feed handlers and possibly hardware risk checks at the gateway; conflated feeds for retail | Operational complexity, regulatory change management, determinism regressions in new order types |

Moving a symbol between partitions is never done intraday: it changes which sequencer orders its
messages. Do it after the close, with a snapshot-based migration, and publish the change to members.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
| --- | --- | --- | --- |
| Matching host crashes | Partition stops trading | Heartbeat loss in microseconds to milliseconds | Promote hot standby with a new epoch; downstream dedups by sequence number |
| Network partition isolates the primary | Risk of two primaries | Arbiter lease expiry | Epoch fencing at gateways and publishers; only the arbiter grants promotion |
| Non-deterministic code path (e.g., hash iteration) | Primary and standby diverge silently | Continuous comparison of state hashes per N records | Halt the partition, fail to a replica that matches a replay; fix and add a determinism test |
| GC or OS jitter spike | Latency outliers, fairness complaints | p99/p999 latency per stage | Preallocation, CPU pinning, isolated cores, busy-spin threads, no syscalls on hot path |
| Multicast packet loss | Subscribers' books stale or wrong | Sequence gaps at subscribers | A/B line arbitration, retransmit, snapshot recovery |
| Gateway overload at the open | Orders rejected or delayed | Queue depth, throttle rejects | Per-session rate limits ([rate limiting](../building-blocks/rate-limiting.md)), more gateways, admission by message type (cancels first) |
| Runaway algorithm at a member | Erroneous orders flood the book | Order rate and notional anomalies | Per-session throttles, credit limits, kill switch, cancel-on-disconnect |
| Fat-finger price | Trades far from market | Collars and bands | Reject outside collar; clearly erroneous trade bust procedure |
| Journal disk fails | Loss of durability margin | Disk health, write errors | Records committed in memory on two hosts; continue on replica disk; alert |
| Clock drift | Wrong timestamps in audit trail | PTP monitoring | Priority from sequence, not clocks; PTP-disciplined clocks for reporting only |
| Data center loss | Market down | Site-level monitoring | Declared failover to DR with halt and controlled reopen; RPO of a few ms |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | When to switch |
| --- | --- | --- | --- |
| Concurrency model | Single-threaded matching per partition | Lock-based multi-threaded books | Never for a central limit order book; consider for non-price-time venues |
| State | In memory, event-sourced from a journal | Database per order | Low-volume venues (OTC, auctions once a day) where ms latency is fine |
| Durability | Replicated in memory to a standby, async disk | `fsync` per record or quorum across zones | If regulation or risk appetite demands zero loss even on double host failure; batch to amortize |
| Failover | Arbiter-fenced hot standby | Raft group per partition | When automatic, provably safe election is worth a few extra microseconds |
| Partitioning | By symbol groups | One global sequence | Small venues or multi-leg-heavy products (options spreads) needing atomic cross-book matching |
| Market data | UDP multicast with A/B, snapshot, retransmit | TCP fan-out | Retail/web distribution; cloud environments without multicast |
| Credit checks | Per-partition slices inside the engine | Central synchronous risk service | When a firm's limit must be exact across all books (no false rejects from an exhausted slice) and an extra hop of latency is acceptable |
| Matching rule | Price-time (FIFO) | Pro-rata (common in some futures markets) | Products where size, not speed, should be rewarded |

!!! tip "Principal's lens"
    - **Determinism is a product feature**, not an implementation detail. It is what lets you replicate
      without consensus per order, fail over without reconciliation, answer regulators by replay, and
      test new releases by replaying yesterday's journal and diffing the output byte for byte. Guard
      it with tests that run in CI on production journals.
    - **Tail latency is fairness.** A median of 15 µs with occasional 5 ms pauses means some members
      systematically lose queue position. Measure p999 per stage and treat jitter regressions as
      incidents.
    - **Control-plane actions are inputs.** Halts, limit changes, symbol additions and kill switches go
      through the sequencer like orders. Any side channel that mutates engine state breaks replay.
    - **The hard migrations are operational**: adding an order type, changing tick tables, moving
      symbols between partitions. Each needs a member notice, a certification environment, and a
      replay-based regression test. Plan release cadence around those, not around code readiness.
    - **The exchange sells trust.** One incident of a lost or duplicated fill costs more than any
      latency improvement gains. Build reconciliation with members and the CCP into every day.

## 11. Interview follow-ups

??? question "Why not store the order book in a database and use row locks?"
    Matching at the best price is serial: every aggressive order touches the same few rows. A database
    adds a network hop, transaction overhead and lock waits, giving milliseconds and thousands of
    operations per second on the hot rows, versus microseconds and millions in memory. Durability comes
    from the replicated input journal instead, and the book is a deterministic fold over that journal.

??? question "The primary crashes after matching an order but before the standby received it. What happens?"
    That cannot produce a visible trade: output is released only for records already committed
    (replicated to the standby). If the standby never received the record, the order was never
    acknowledged; the firm sees a timeout or reject and resends with a new `clOrdId` or queries status.
    The new primary starts at the highest committed sequence, so primary and standby agree on every
    published event.

??? question "How do you scale beyond one core for a single extremely hot symbol?"
    You usually do not need to: one core processes millions of simple operations per second, more than
    any single equity symbol generates. If you did, you would move everything except matching off the
    thread (decoding, risk prechecks, market data encoding) and keep the matching loop minimal and
    cache-resident. Splitting one book across threads breaks price-time priority.

??? question "How does a subscriber that connects at 11:00 build the current book?"
    It joins the incremental multicast and buffers messages, then takes a snapshot of the symbol from
    the snapshot channel, which states the last sequence included. It discards buffered incrementals at
    or below that sequence, applies the rest in order, and fills any remaining gap from the retransmit
    server. From then on it tracks gaps by sequence number.

??? question "Two gateways accept orders from the same firm simultaneously. How do you prevent exceeding its credit limit?"
    Credit is checked inside the matching partition's single thread, which serializes all orders that
    consume a given slice, and exposure is reserved on acceptance, not on fill. Each partition holds a
    slice of the firm's limit, so no two threads ever share the same headroom. A risk service moves
    headroom between slices with sequenced commands.

??? question "How do you test a new order type safely?"
    Implement it behind a feature flag that is itself a sequenced configuration event. Replay recent
    production journals through old and new builds and confirm byte-identical output for all
    existing message types. Add property-based tests (book invariants: no crossed book after
    matching, quantities conserved). Certify with members in a test environment before enabling it on
    a few symbols.

??? question "What would change for a 24/7 crypto exchange with retail users?"
    No session close means snapshots and partition moves must happen online (a standby pauses, snapshots,
    catches up). Most users connect over the internet via WebSocket, so conflated market data and
    strong rate limiting at the edge dominate. The exchange often custodies assets, so pre-trade checks
    become balance checks against a wallet ledger (see [digital wallet](digital-wallet.md)), and
    settlement is internal and immediate rather than via a CCP.

## References

- Martin Fowler — [The LMAX Architecture](https://martinfowler.com/articles/lmax.html)
- LMAX — [Disruptor documentation and technical paper](https://lmax-exchange.github.io/disruptor/)
- Aeron project — [Aeron](https://github.com/aeron-io/aeron), messaging and Raft-based clustering used for low-latency systems
- Nasdaq — [TotalView-ITCH 5.0 specification](https://nasdaqtrader.com/content/technicalsupport/specifications/dataproducts/NQTVITCHspecification.pdf)
- FIX Trading Community — [FIX protocol standards](https://www.fixtrading.org/)
- Investor.gov — [Limit up-limit down](https://www.investor.gov/introduction-investing/investing-basics/glossary/limit-uplimit-down) and [stock market circuit breakers](https://www.investor.gov/introduction-investing/investing-basics/glossary/stock-market-circuit-breakers)

**Related pages on this site:** [Event-driven, CQRS and event sourcing](../patterns/event-driven.md) ·
[Consensus](../distributed/consensus.md) · [Replication](../building-blocks/replication.md) ·
[Time, clocks and ordering](../distributed/time-clocks.md) · [Latency numbers](../foundations/latency-numbers.md) ·
[Queues, pub/sub and logs](../building-blocks/messaging.md) · [Concurrency and queueing](../foundations/concurrency-queueing.md) ·
[Payment system](payment-system.md) · [Digital wallet](digital-wallet.md)
