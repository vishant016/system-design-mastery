# Design a Digital Wallet

!!! abstract "The problem in one minute"
    Build a stored-value wallet: users hold a balance, top up from cards or bank accounts, send money to
    each other instantly, pay merchants, and withdraw to a bank. Unlike a [payment system](payment-system.md),
    which mostly orchestrates external processors, a wallet **is** the bank for money inside it: every
    transfer between two wallet users is a movement in **your own ledger**, and you must never create or
    destroy a cent. The design target is a promotional peak of **~1 million transfers per second**,
    which is far beyond one database, so balances must be partitioned, and most transfers then cross
    partitions. The core trade-off: you give up single-transaction atomicity across accounts and instead
    build transfers as **idempotent, compensatable sagas** over a double-entry ledger, with money in
    flight held in clearing accounts and continuous reconciliation proving that the books still balance.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
| --- | --- | --- |
| Who uses it? | ~300M consumer wallets and ~5M merchant wallets | Account count, partitioning, hot merchants |
| What operations? | P2P transfer, pay merchant, top-up, withdraw, refund | Internal vs external money movement |
| Volume? | ~3 billion internal transfers/day normally; design target 1M transfers/s for promotional peaks | Partitioning and batching |
| Latency? | P2P transfer confirmed to the sender in under ~500 ms p99; receiver sees it within seconds | Synchronous debit, asynchronous credit is acceptable |
| Can balances go negative? | Never for consumers; merchants may go negative only via chargebacks | Balance checks on every debit |
| Currencies? | Multi-currency wallets; one currency per sub-balance | Per-currency accounts, FX as explicit transfers |
| Regulation? | E-money/stored-value licensing, KYC tiers with balance and send limits, customer funds safeguarded at partner banks | Limits in the hot path; daily reconciliation to bank |
| Retention? | 7+ years of immutable history | Storage tiering |

## 2. Requirements

**Functional**

- Create wallets per user and currency; show the current balance and transaction history.
- Transfer between any two wallets (P2P and consumer-to-merchant); refunds as reverse transfers.
- Top up from external instruments and withdraw to bank accounts (through the payment platform).
- Holds: authorize an amount now, capture or release it later (e.g., a ride or a hotel deposit).
- Enforce limits (per transaction, daily, per KYC tier) and call fraud checks before money moves.

**Non-functional**

- **Conservation of money**: the sum of all balances plus money in flight equals customer funds held
  at banks, at every point in time. No transfer is applied twice or lost.
- **No overdraft**: two concurrent debits must never both succeed if together they exceed the balance.
- **Exactly-once effects** under client retries, service crashes and message redelivery.
- **Availability** 99.99% for transfers; balance reads available even if history is degraded.
- **Auditability**: every balance is reproducible from immutable entries.

**Out of scope:** card issuing, lending, crypto, the card-acquiring path (covered by
[payment system](payment-system.md)).

## 3. Back-of-the-envelope estimates

**Normal traffic.**

$$
\frac{3 \times 10^9 \text{ transfers/day}}{10^5 \text{ s/day}} = 30{,}000 \text{ transfers/s average}
$$

Daily peak at 3× average is **~90K/s**. The **design target of 1M/s** covers short promotional spikes
(a national holiday gifting event, a mega-sale), about 11× the normal daily peak. Size the system for
1M/s bursts lasting minutes, not for 1M/s sustained all day.

**Cross-partition share.** With accounts hashed over \(N\) partitions, a random transfer has both
accounts on the same partition with probability \(1/N\). At \(N = 200\), that is 0.5%:
**~99.5% of transfers cross partitions**. The cross-partition path is the normal path, not an edge case.

**Ledger writes at peak.** A cross-partition transfer posts two **legs** (debit side, credit side).
Each leg writes two entries (account and clearing account), one leg record (the dedup key) and one
balance update, so ~4 row writes per leg:

$$
10^6 \text{ transfers/s} \times 2 \text{ legs} \times 4 \text{ rows} = 8 \times 10^6 \text{ row writes/s}
$$

A well-tuned relational primary handles ~5K–20K writes/s. At ~10K/s that is **~800 primaries** for the
peak, before headroom. Batching many legs per transaction raises per-primary throughput several-fold,
and a purpose-built ledger engine that batches thousands of transfers per commit raises it by much more.
This single number drives the v3 decision in section 8.

**Storage.** Per transfer: ~4 entries × ~150 B + a ~300 B transfer record ≈ **~1 KB** with indexes:

$$
3 \times 10^9 \times 1 \text{ KB} = 3 \text{ TB/day} \approx 1.1 \text{ PB/year (before replication)}
$$

Hot data (90 days) is ~270 TB across partitions; older entries move to compressed columnar storage
that remains queryable for audits and disputes.

**Balances in memory.** 305M accounts × ~64 bytes ≈ **~20 GB**: the current balances of the whole
system fit in memory across a handful of nodes, which makes in-memory ledger engines practical.

**Hot accounts.** If the largest merchant receives 5% of a 1M/s promotional peak:

$$
0.05 \times 10^6 = 50{,}000 \text{ credits/s to one account}
$$

A single balance row protected by a lock held ~1–2 ms per transaction tops out at roughly 500–1,000
updates/s. You need a ~50–100× improvement for that one account (section 7.4).

## 4. API design

```http
POST /v1/transfers
Idempotency-Key: 4b6f0c2e-1b7a-4c51-9a55-7d2f8e0c0d11
Content-Type: application/json

{
  "from_wallet": "w_8f21",
  "to_wallet": "w_99c0",
  "amount": 2500,            // minor units: 25.00
  "currency": "USD",
  "purpose": "p2p",
  "note": "dinner"
}

202 Accepted
{ "id": "tr_01J8...", "status": "debited", "sender_balance_after": 117500 }
```

The sender gets a synchronous answer as soon as the **debit leg** commits (money has left their
balance and cannot be double-spent); the credit leg completes asynchronously, usually in milliseconds.
Clients that need certainty poll `GET /v1/transfers/{id}` or receive a push when `status = completed`.

| Endpoint | Purpose |
| --- | --- |
| `GET /v1/wallets/{id}/balance` | Strongly consistent available and held balance per currency (served by the owning partition) |
| `GET /v1/wallets/{id}/transactions?cursor=` | History from the read model (eventually consistent, typically sub-second lag) |
| `GET /v1/transfers/{id}` | Transfer status: `debited`, `completed`, `reversed`, `rejected` |
| `POST /v1/holds` / `POST /v1/holds/{id}/capture` / `.../release` | Two-phase transfers: reserve now, post or void later |
| `POST /v1/topups` | Fund from card or bank via the payment platform |
| `POST /v1/withdrawals` | Pay out to bank; debits immediately into an in-transit account |

Rules: amounts are 64-bit integers in minor units with an explicit currency; every mutating call
requires an `Idempotency-Key`; a retry with the same key returns the original result; the same key with
a different body returns `422`.

## 5. Data model

```mermaid
erDiagram
    WALLET ||--|{ ACCOUNT : "one per currency"
    ACCOUNT ||--o{ LEDGER_ENTRY : "posted to"
    TRANSFER ||--|{ TRANSFER_LEG : "debit and credit legs"
    TRANSFER_LEG ||--|{ LEDGER_ENTRY : "writes"
    ACCOUNT ||--o{ HOLD : "reserves"
    TRANSFER_LEG ||--o| OUTBOX : "emits next step"
    WALLET {
        string id PK
        string owner_id
        string kyc_tier
        string status
    }
    ACCOUNT {
        string id PK
        string wallet_id FK
        string currency
        string type
        bigint balance
        bigint held
        bigint version
    }
    TRANSFER {
        string id PK
        string client_key
        string from_account
        string to_account
        bigint amount
        string currency
        string status
        timestamp created_at
    }
    TRANSFER_LEG {
        string transfer_id PK
        int leg_no PK
        int partition
        string status
    }
    LEDGER_ENTRY {
        bigint id PK
        string transfer_id
        int leg_no
        string account_id FK
        string direction
        bigint amount
    }
    HOLD {
        string id PK
        string account_id FK
        bigint amount
        timestamp expires_at
        string status
    }
    OUTBOX {
        bigint seq PK
        string transfer_id
        string event_type
        string payload
    }
```

**Partitioning.** Everything about an account lives on the account's partition: the account row,
its entries, its holds, and the legs that touch it. The `TRANSFER` record lives on the **sender's**
partition, so creating the transfer and posting the debit leg is one local transaction. Partition by
`hash(wallet_id)` over many logical partitions (e.g., 4,096) mapped onto fewer physical databases, so you
can rebalance by moving logical partitions (see [partitioning](../building-blocks/partitioning.md)).

**Invariants enforced by the store, not by code reviews:**

- `PRIMARY KEY (transfer_id, leg_no)` on `TRANSFER_LEG`: a leg posts at most once.
- `UNIQUE (from_wallet, client_key)` on `TRANSFER`: one transfer per idempotency key.
- `CHECK (balance - held >= 0)` on consumer accounts.
- A deferred check that each leg's entries sum to zero.

**Stores.** Ledger partitions on a relational database (v2) or a purpose-built ledger engine (v3);
transaction history in a read-optimized store (wide-column or search) fed by change events; idempotency
keys co-located with the ledger partition (they must commit atomically with the effect).

## 6. High-level design

```mermaid
flowchart LR
    App["Mobile app / merchant API"] --> GW["API gateway<br/>auth, rate limits"]
    GW --> TS["Transfer service<br/>stateless, validates, routes"]
    TS --> RISK["Risk and limits<br/>fraud score, sanctions"]
    TS --> LA[("Ledger partition A<br/>sender accounts")]
    LA --> OBA["Outbox relay A"]
    OBA --> BUS["Event log (Kafka)"]
    BUS --> CW["Credit workers"]
    CW --> LB[("Ledger partition B<br/>receiver accounts")]
    LB --> OBB["Outbox relay B"]
    OBB --> BUS
    BUS --> HIST["History read model"]
    BUS --> NOTIF["Notifications"]
    BUS --> RECON["Reconciliation"]
    TS --> PAY["Payment platform<br/>top-ups, withdrawals"]
    PAY --> BANK["Partner banks"]
    RECON --> BANK
```

**Write path (P2P transfer).**

1. The transfer service authenticates, validates the request, checks static limits, and calls risk
   scoring with a strict budget (~50 ms). It routes to the sender's ledger partition.
2. **Debit leg (partition A, one local transaction):** insert the `TRANSFER` row (idempotency), insert
   leg 1, debit the sender and credit partition A's **clearing account**, decrement the sender's
   balance with a conditional update, and append an outbox event `credit_requested`. Commit. The
   sender's API call returns here.
3. **Credit leg (partition B, one local transaction):** a credit worker consumes `credit_requested`,
   inserts leg 2 (dedup), debits partition B's clearing account and credits the receiver, and appends
   `credit_posted`. A redelivered event hits the primary key on leg 2 and becomes a no-op.
4. **Completion:** partition A consumes `credit_posted` and marks the transfer `completed`.

**Read path.** Balance reads go to the account's partition (primary, or a replica with a version
check), so a user sees their own debit immediately. History is a [CQRS](../patterns/event-driven.md)
read model built from ledger events; it shows the credit leg as "pending" until completion.

```mermaid
sequenceDiagram
    autonumber
    participant U as Sender app
    participant T as Transfer service
    participant A as Ledger partition A
    participant K as Event log
    participant W as Credit worker
    participant B as Ledger partition B
    U->>T: POST transfer, key K1, 25.00 to w_99c0
    T->>A: txn - transfer row, leg 1, debit sender, credit clearing A, outbox
    alt balance sufficient
        A-->>T: committed, balance after 1175.00
        T-->>U: 202 debited
    else insufficient funds
        A-->>T: conditional update matched 0 rows
        T-->>U: 422 insufficient funds, transfer rejected
    end
    A->>K: credit_requested tr_01J8
    K->>W: deliver (at least once)
    W->>B: txn - leg 2, debit clearing B, credit receiver, outbox
    B->>K: credit_posted tr_01J8
    K->>A: mark transfer completed
    Note over A,B: clearing A + clearing B net to zero once completed
```

## 7. Deep dives

### 7.1 The double-entry ledger, partitioned

The accounting rules are the same as in the [payment system ledger](payment-system.md): entries are
immutable, every journal balances, balances are derived from entries, and corrections are new reversing
entries. What changes in a wallet is that **both sides of almost every transfer are your own accounts**
and they live on different partitions.

**Clearing accounts make each leg balance locally.** Each partition has a clearing account per
currency. A cross-partition transfer of 25.00 from Alice (partition A) to Bob (partition B):

| Leg | Partition | Account | Debit | Credit |
| --- | --- | --- | --- | --- |
| 1 | A | Alice wallet | 2,500 | |
| 1 | A | Clearing A | | 2,500 |
| 2 | B | Clearing B | 2,500 | |
| 2 | B | Bob wallet | | 2,500 |

Each leg balances on its own partition, so it commits with a **local** ACID transaction. After both
legs, clearing A is +2,500 (credit) and clearing B is −2,500 (debit): across the system they net to zero.
Between the legs, the 25.00 sits visibly in clearing: money **in flight** is an explicit balance, not a
gap. A global invariant you can check continuously, measuring each clearing balance as credits minus
debits:

$$
\sum_{p} \text{clearing}_p = \sum \text{amounts of transfers whose leg 1 has posted but neither leg 2 nor a compensating leg has}
$$

Define in-flight by **posted legs**, not by the transfer's status field: the status flips to `completed`
only after partition A consumes `credit_posted`, so a status-based check would flag every transfer in
that short window.

During the example transfer, clearing A is +2,500 and clearing B is 0, so the sum is 2,500, the amount
in flight; after leg 2 it is +2,500 − 2,500 = 0. Any other value means a leg was lost or duplicated.

**Debits must serialize per account; credits need not.** The overdraft race is two debits each reading
a balance of 100 and each withdrawing 80. Prevent it with a single conditional statement inside the
leg transaction, never with read-then-write in application code:

```sql
UPDATE account
   SET balance = balance - :amt, version = version + 1
 WHERE id = :sender AND currency = :ccy
   AND balance - held >= :amt
   AND status = 'active';
-- 0 rows -> insufficient funds or frozen: roll back the whole leg
```

The row lock serializes concurrent debits on the same account for the few milliseconds of the
transaction. Credits can never violate a balance constraint, which matters for hot accounts (7.4).

**Limits belong in the same transaction.** A daily send limit checked in a separate service has the same
race as the balance: two concurrent transfers each see headroom. Keep the per-account daily counter as a
column (or row) on the sender's partition and update it conditionally in the debit leg. Then "limit
check" and "debit" are one atomic step.

### 7.2 Cross-partition transfers: saga vs distributed transaction

| Option | How it works | Latency and throughput | Failure behavior | Verdict |
| --- | --- | --- | --- | --- |
| **Two-phase commit** across partitions | Coordinator prepares both partitions (locks held), then commits | Two extra round trips; locks held across them, so hot accounts suffer most | Coordinator failure leaves participants blocked holding locks (see [distributed transactions](../distributed/distributed-transactions.md)) | Rejected for the hot path |
| **Distributed SQL** (Spanner, CockroachDB) | Serializable multi-row transactions with consensus underneath | Commit latency of milliseconds to tens of ms; contention aborts on hot rows | Correct and simple to code | Good for v1/v2 at moderate scale; expensive at 1M/s |
| **Saga with clearing accounts** (chosen) | Local debit leg, event, local credit leg; compensation if the credit cannot apply | One local commit on the user's critical path | Money in flight is visible and reconcilable; no blocking | **Chosen** |
| **Co-locate both accounts** | Partition so that most transfers are single-partition | Ideal when possible | Only works for structured traffic (e.g., a merchant and its sub-accounts) | Use opportunistically |

The saga is easy to get right here because it is almost always **forward-recoverable**: once the
debit has committed, the credit leg cannot fail for lack of funds. It is retried until it succeeds.
Compensation is needed only for business-rule failures on the receiver's side: the receiver account was
frozen or closed, or the credit would exceed a KYC balance cap.

```mermaid
stateDiagram-v2
    [*] --> Requested: API call accepted
    Requested --> Rejected: debit failed, insufficient funds or limit
    Requested --> Debited: leg 1 committed
    Debited --> Completed: leg 2 committed
    Debited --> Reversing: leg 2 rejected by business rule
    Reversing --> Reversed: compensation leg credits sender
    Rejected --> [*]
    Completed --> [*]
    Reversed --> [*]
```

Implementation rules:

- **Every step is a local transaction plus an outbox event** (the [transactional outbox](../patterns/event-driven.md)),
  so "leg posted" and "next step requested" are atomic. The relay is at-least-once; legs are
  deduplicated by `(transfer_id, leg_no)`.
- **A rejected credit is recorded, not just skipped.** Partition B inserts leg 2 with status `rejected`
  (same primary key) and emits `credit_rejected` in one transaction. Without that row, a redelivered
  `credit_requested` arriving after the receiver is unfrozen would post the credit *and* the sender
  would already have been refunded: money created from nothing.
- **Compensation is a new leg (leg 3)**, not a rollback: it debits clearing A and credits the sender, with
  its own dedup key. History shows the transfer and its reversal.
- **A sweeper** finds transfers stuck in `debited` beyond an SLA (say 60 s), re-publishes their events,
  and pages a human after repeated failure. The clearing invariant above detects anything it misses.
- **Order per account does not matter for credits** but does for the receiver's own later debits:
  Bob can spend Alice's 25.00 only after leg 2 commits, which is the natural behavior.

The sender-visible guarantee is "your money has left and cannot be spent twice"; the receiver-visible
guarantee is "it arrives within seconds or is returned". That is the contract most P2P wallet users
already experience.

### 7.3 Event sourcing and the ledger engine at 1M transfers/s

A ledger is naturally [event-sourced](../patterns/event-driven.md): the entries are the events, and a
balance is a fold over them. The `balance` column is a cache maintained in the same transaction as the
entries. You can drop it and rebuild it from entries at any time, and you should do exactly that every
night as a check.

At 1M transfers/s, the relational design needs hundreds of primaries (section 3). The alternative that
purpose-built ledgers use is to make the event-sourced model **literal**:

=== "Relational partitions (v2)"
    Each partition is a database primary with synchronous replicas. Every leg is a transaction with
    row locks and an index update per entry. Simple and well understood. At ~4 row writes per leg, a
    primary doing ~10K writes/s posts ~2,500 legs/s; batching several legs per transaction gets that
    to perhaps 10K legs/s. Operating several hundred primaries is the cost at the 1M/s peak.

=== "Log-based ledger engine (v3)"
    Each partition is a **replicated log** plus a **single-threaded state machine** holding balances in
    memory. Requests are batched (thousands of legs per batch), the batch is replicated through
    consensus (one round trip per batch, not per leg), then applied in order: check balance, update in
    memory, emit results. No locks, because one thread owns each partition's accounts; no per-row index
    maintenance on the hot path; entries are written sequentially to the log and indexed asynchronously
    for history. This is the same replicated-state-machine design as a
    [stock exchange matching engine](stock-exchange.md), and it is the approach taken by databases
    built for double-entry accounting such as [TigerBeetle](https://tigerbeetle.com/).

Decision: start relational (v1/v2) because correctness tooling, ad-hoc queries and operator familiarity
are worth more than throughput early; move the **hot path** to a log-based engine for v3, keeping the
relational and analytical stores as **read models** fed from the log. The leg/saga protocol from 7.2 is
unchanged: a leg is a command to the partition's state machine, and the outbox becomes the partition's
output stream.

**Rebuilding balances.** Snapshot each partition's balances periodically with the log position they
include; recovery is snapshot + replay. The same mechanism answers "what was Alice's balance at
14:03:07 yesterday?", which auditors and customer support ask more often than you would expect.

**Holds as two-phase transfers.** A hold moves an amount from `available` into `held` without changing
the total balance; a capture posts the transfer for an amount up to the hold; a release voids it; an
expiry voids it automatically. TigerBeetle documents the same shape as
[two-phase transfers](https://docs.tigerbeetle.com/coding/two-phase-transfers/) (pending, then post or
void). Capturing must be idempotent and must check that the hold is still pending, inside the same
partition, so a capture and an expiry cannot both apply.

### 7.4 Hot accounts

Some accounts are written far more often than others: a big merchant during a sale, the platform's fee
account, a partner bank's settlement account, a promotional "red packet" pool paying thousands of users.
The [payment system](payment-system.md) page introduces sub-accounts and batching; at wallet scale you
need to treat credit-hot and debit-hot accounts differently.

**Credit-hot (merchant receiving 50K payments/s).** Credits cannot overdraw, so they need no
balance check and no lock on a balance row:

1. **Sub-accounts.** Split the merchant's account into \(k\) sub-accounts (`m_42:USD:00..63`), each
   possibly on a different partition. Each incoming payment credits one sub-account chosen by
   `hash(transfer_id) mod k`. At 64 sub-accounts, 50K/s becomes ~780/s each, which a row lock handles.
   The merchant's balance is the sum of sub-accounts (64 reads, or a maintained aggregate).
2. **Append-only credits with periodic roll-up.** Write credit entries without touching the balance
   row; a roll-up job folds them into the balance every second in one batched update. Reads add the
   un-rolled tail. Fewer rows, slightly more complex reads.
3. **Sweep.** Periodically move sub-account balances into a main account (for payouts), as ordinary
   transfers through the ledger.

**Debit-hot (one pool paying out to many).** Debits need the balance check, so splitting requires
**pre-funding**: divide the pool into \(k\) sub-pools in advance, each with its own balance, and route
each payout to a sub-pool. A sub-pool that runs dry rejects or retries on another, so you may decline a
payout while other sub-pools still hold funds, which is the price of avoiding one serialized row. For a
"first N users get a reward" promotion, use the same pre-split counters as
[flash-sale inventory](ecommerce-checkout.md).

| Technique | Good for | Cost |
| --- | --- | --- |
| Sub-accounts by hash | Credit-hot accounts, fee accounts | Reads sum \(k\) rows; payouts need a sweep |
| Append + roll-up | Very high credit rates | Balance lags up to the roll-up interval unless reads add the tail |
| Pre-funded sub-pools | Debit-hot pools | Possible false declines; rebalancing between pools |
| Single-threaded engine (v3) | Everything | Hot account is limited by one core, roughly 10⁵–10⁶ updates/s, which is usually enough |

Note how the v3 engine changes the picture: with no locks and in-memory balances, a single account can
absorb hundreds of thousands of updates per second, so sub-accounts become an exception rather than
the rule.

### 7.5 Idempotency, limits, fraud, currency and reconciliation

**Idempotency, end to end.** The client generates an `Idempotency-Key` per user intent; the transfer
service maps it to a deterministic `transfer_id` stored in the `TRANSFER` row with `UNIQUE (from_wallet,
client_key)` and **committed in the same transaction as the debit leg**. A retry after a timeout either
finds the row (return the stored result) or does not (the first attempt never committed, so proceed).
There is no window where the debit happened but the key was not recorded. Downstream, every leg is
deduplicated by `(transfer_id, leg_no)`, and consumers of the event log deduplicate by event id.

**Limits and fraud hooks.**

| Hook | Where | Budget | On failure |
| --- | --- | --- | --- |
| Static limits (per transfer, per KYC tier) | Transfer service | < 1 ms | Reject |
| Velocity and daily limits | Inside the debit leg transaction, on the sender's partition | Part of the leg | Reject atomically with no debit |
| Fraud score (device, graph features, recipient risk) | Synchronous call before the debit | ~50 ms | Fail open below an amount threshold, fail closed above |
| Sanctions screening | Before first transfer to a new recipient; cached | ~100 ms | Hold for review |
| Post-transaction monitoring | Stream consumer | Seconds to minutes | Freeze account; reversals through support |

Fraud signals for P2P differ from cards: new-recipient bursts, many senders to one new account (mule
collection), account takeover (new device + password reset + max transfer). Freezing an account is a
status flag checked inside the debit leg, so a freeze takes effect on the very next transfer.

**Currency.** Each account has exactly one currency, and entries never mix currencies. A cross-currency
transfer is three legs: debit the sender in EUR; on the FX desk's partition, credit the desk's EUR
account and debit its USD account; credit the receiver in USD. Each leg balances within its own
currency through clearing accounts, and the **quote id and rate** are stored on the transfer. Quotes expire (say 30 s); the debit leg
checks expiry so a stale rate is never used. FX desk accounts accumulate positions that treasury hedges;
that is a business process on top of correct ledger entries. Minor-unit exponents vary by currency
(JPY 0, USD 2, KWD 3), so store the exponent with the currency and never use floating point.

**Reconciliation.** Three loops, each with an SLI:

1. **Internal consistency (continuous):** clearing accounts net to in-flight transfers; each partition's
   journals balance; cached balances equal the fold of entries (nightly full recompute, sampled
   continuously).
2. **Saga completeness (minutes):** no transfer stays in `debited` beyond the SLA; no leg 2 exists
   without a leg 1.
3. **External (daily):** total customer balances (a liability) equal the safeguarded funds at partner
   banks (an asset), adjusted for top-ups and withdrawals in transit; each top-up and withdrawal matches
   a bank or processor record. This is the regulator's question, and the
   [payment system reconciliation](payment-system.md) pipeline answers it.

## 8. Scaling and evolution

| Stage | Load | Architecture | What breaks first |
| --- | --- | --- | --- |
| v1 | < 1K transfers/s | One PostgreSQL primary with synchronous replica; transfers are single local transactions (both accounts in one database); outbox → events | Nothing for throughput; the risk is skipping reconciliation and idempotency |
| v2 | ~10K–100K/s | Ledger sharded by wallet over 4,096 logical partitions on ~50–200 primaries; cross-partition saga with clearing accounts; history read model; sub-accounts for top merchants | Hot accounts during promotions; operational load of hundreds of databases; saga backlog during event-log incidents |
| v3 | 1M/s bursts | Log-based ledger engine: per-partition replicated logs and single-threaded state machines with batched consensus; relational and analytical stores become read models; regional cells for data residency | Cross-cell transfers, replay and snapshot times, governance of many products posting to one ledger |

Moving from v1 to v2 is a migration of the meaning of a transfer (single transaction → saga). Do it
by introducing clearing accounts and the leg table while still on one database (both legs local), so
the protocol is proven before data moves to different partitions.

Regional cells ([multi-region and cells](../patterns/multi-region-cells.md)) keep each wallet's
partition in its home region. A transfer between cells is the same saga with an inter-cell clearing
account and slightly higher credit-leg latency. Cross-region failover of a ledger partition is a
controlled, fenced operation; you would rather pause one cell's transfers for minutes than fork the books.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
| --- | --- | --- | --- |
| Client retries after a timeout | Possible double transfer | Duplicate-key hits (expected, counted) | Idempotency key committed with the debit leg |
| Event log outage | Credits delayed; transfers stuck in `debited` | Outbox backlog age, `debited` age | Debits still commit; relay catches up; receivers see "pending"; sweeper republishes |
| Duplicate event delivery | Double credit | Leg primary-key violations | `(transfer_id, leg_no)` dedup in the leg transaction |
| Receiver frozen between check and credit | Credit leg rejected | Compensation rate | Reversal leg back to the sender; notify both |
| Concurrent debits on one account | Overdraft | Constraint violations | Conditional update inside the leg; `CHECK` constraint as a backstop |
| Hot merchant account | Lock waits, timeouts at peak | Lock wait time per account | Sub-accounts or append + roll-up; v3 engine |
| Partition primary failure | Transfers involving it fail | Health checks | Synchronous replica failover with fencing; sagas resume from the outbox |
| Cached balance drift | Wrong available balance | Nightly recompute from entries | Sev-1; freeze affected accounts, repair with entries, root-cause |
| Bug posts wrong amounts | Books wrong | Recon breaks, clearing invariant | Reversing entries only; replay from log into a corrected read model |
| Account takeover | Funds drained | Velocity anomalies, new device signals | Step-up auth, cooling-off for new recipients, limits per new device |
| Bank file missing or late | External recon gap | Recon job SLI | Age-based escalation; do not block internal transfers |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | When to switch |
| --- | --- | --- | --- |
| Cross-partition atomicity | Saga with clearing accounts | 2PC or distributed SQL | Moderate volume and a team that prefers simpler code over cost |
| Credit timing | Asynchronous credit leg | Synchronous credit before responding | Low volume, or single-partition designs |
| Ledger storage | Relational, then log-based engine | Relational forever with more shards | If peak stays below ~100K/s, more shards is simpler than a new engine |
| Balance | Cached column updated atomically with entries | Computed from entries on every read | Low volume, or for audit queries |
| Hot accounts | Sub-accounts / roll-up, then engine | Rate-limit the merchant | Never acceptable for a merchant during its own sale |
| Limits | Counters inside the debit leg | Separate limit service | Limits spanning many accounts (household or business groups), with reservation semantics |
| History | CQRS read model from events | Query ledger partitions directly | Early versions only |

!!! tip "Principal's lens"
    - **Name the money in flight.** Most ledger bugs hide in the gap between two steps. Clearing accounts
      turn that gap into a balance you can query, alert on and explain to an auditor. If you cannot
      point to where a cent is at every moment, the design is not finished.
    - **Choose the partition key for the common transfer**, not the average account. If 80% of
      volume is consumers paying 50 large merchants, the hot-account strategy matters more than the
      cross-partition protocol.
    - **The ledger outlives every service around it.** Products change yearly; the ledger's schema and
      posting rules last a decade. Give product teams posting templates (named transfer types with fixed
      account patterns), not raw entry writes, and version them.
    - **Regulators and finance are your strictest users.** Safeguarding reconciliation, balance as of any
      timestamp, and immutable history are requirements, not reports you add later.
    - **Throughput migrations are protocol migrations.** Moving from one database to a saga, or from
      relational to a log-based engine, changes what "a transfer" means. Prove the new protocol while
      still on the old storage, behind the same API, before moving data.

## 11. Interview follow-ups

??? question "Alice sends 25.00 to Bob and the service crashes right after the debit commits. What happens?"
    The debit leg committed atomically with the transfer row and an outbox event, so the event will be
    published when the relay runs. The credit worker posts leg 2 (deduplicated by `(transfer_id, 2)`),
    and the transfer completes. Alice's retry with the same idempotency key finds the existing transfer
    and returns its status. Meanwhile the 25.00 is visible in clearing A, and the sweeper republishes
    if the transfer stays in `debited` too long.

??? question "Why not just use a distributed transaction for every transfer?"
    Almost every transfer crosses partitions, so every transfer would pay two extra round trips with
    locks held, and hot accounts would hold locks across the network. A coordinator failure blocks
    participants. The saga commits one local transaction on the user's path, and because a credit cannot
    fail for lack of funds, compensation is rare and simple.

??? question "How do you prevent two concurrent transfers from overdrawing an account?"
    The debit is a conditional update (`balance - held >= amount`) inside the leg transaction on the
    account's own partition; the row lock serializes concurrent debits for milliseconds and the second
    one sees the reduced balance. A `CHECK` constraint backs it up. In the v3 engine, one thread owns the
    account, so debits are serialized by construction.

??? question "A merchant receives 50,000 payments per second during a sale. What do you do?"
    Split its account into sub-accounts chosen by hash of the transfer id, so each takes a few hundred
    credits per second; sum them for reads; sweep into a main account for payouts. Credits need no
    balance check, so no locking is needed beyond each sub-account row. With a single-threaded in-memory
    ledger engine, one account can often absorb this rate directly.

??? question "How do you prove that no money was created or lost today?"
    Every leg balances by construction (checked by a deferred constraint). Clearing accounts across
    partitions must equal the amount in flight. The fold of all entries must equal cached balances.
    Total customer balances must equal safeguarded funds at banks after in-transit adjustments. Each
    check runs continuously or daily, and each has an owner and an SLI.

??? question "How do you show the transaction history fast for a user with 100,000 transactions?"
    From a read model, not from ledger partitions: a store keyed by `(wallet_id, time desc)` built from
    ledger events, paginated with cursors. It may lag by a fraction of a second; the balance shown
    beside it comes from the partition and is authoritative. Very old history is served from cold
    storage on demand.

??? question "How would you implement a 'hold' for a ride whose final price is unknown?"
    A two-phase transfer: on booking, move the estimated amount from available to held on the rider's
    account (conditional update). On trip end, capture the actual amount (up to the hold, or a second
    debit for the difference) and release the rest. Expiry releases automatically. Capture, release and
    expiry are idempotent and check the hold's state inside the partition, so they cannot both apply.

??? question "What changes if the wallet must support 40 currencies and instant FX?"
    One account per currency per wallet; FX transfers become legs through FX desk accounts with a quote
    id and expiry checked in the debit leg. Treasury hedges the desk's accumulated positions. Reporting
    in a base currency uses recorded rates per transfer, never re-converted at today's rate.

## References

- Stripe Engineering — [Ledger: Stripe's system for tracking and validating money movement](https://stripe.dev/blog/ledger-stripe-system-for-tracking-and-validating-money-movement)
- Modern Treasury — [How to scale a ledger, part I](https://www.moderntreasury.com/journal/how-to-scale-a-ledger-part-i) and [Behind the scenes: how we built Ledgers for high throughput](https://www.moderntreasury.com/journal/behind-the-scenes-how-we-built-ledgers-for-high-throughput)
- Uber Engineering — [How LedgerStore supports trillions of indexes at Uber](https://www.uber.com/us/en/blog/how-ledgerstore-supports-trillions-of-indexes/)
- TigerBeetle — [Two-phase transfers](https://docs.tigerbeetle.com/coding/two-phase-transfers/) and [concepts](https://docs.tigerbeetle.com/concepts/)
- Airbnb Engineering — [Avoiding double payments in a distributed payments system](https://medium.com/airbnb-engineering/avoiding-double-payments-in-a-distributed-payments-system-2981f6b070bb)
- Chris Richardson — [Saga pattern](https://microservices.io/patterns/data/saga.html) and [Transactional outbox](https://microservices.io/patterns/data/transactional-outbox.html)

**Related pages on this site:** [Payment system](payment-system.md) · [Stock exchange](stock-exchange.md) ·
[Distributed transactions](../distributed/distributed-transactions.md) · [Event-driven, CQRS and event sourcing](../patterns/event-driven.md) ·
[Partitioning](../building-blocks/partitioning.md) · [Relational databases](../building-blocks/databases-relational.md) ·
[Consistency models](../distributed/consistency-models.md) · [Multi-region and cells](../patterns/multi-region-cells.md) ·
[Stripe architecture](../real-world/stripe.md)
