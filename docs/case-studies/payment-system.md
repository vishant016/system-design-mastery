# Design a Payment System

!!! abstract "The problem in one minute"
    Build the payment platform behind a marketplace checkout: buyers pay with cards and wallets, the
    marketplace keeps a fee, sellers receive payouts, and refunds and chargebacks flow back. You do not
    build a card network; you integrate with payment service providers (PSPs) such as Stripe or Adyen.
    The interesting parts are not throughput (a few thousand payments per second is a lot of money) but
    **correctness under partial failure**: a timeout must never charge a customer twice, every cent must be
    traceable in a **double-entry ledger**, and your books must **reconcile** against the PSP's and the
    bank's records every single day. The core trade-off: you give up latency and simplicity to buy
    exactly-once *effects*, strong consistency for money, and a full audit trail.

## 1. Clarify the problem

The questions that change the design, with the answers we will assume:

| Question | Assumed answer | Why it matters |
| --- | --- | --- |
| Are we a PSP or a merchant/marketplace using PSPs? | Marketplace using 2 PSPs (primary + fallback) | Defines PCI scope and what "authorize" means for us |
| Who are the parties? | Buyers, sellers, the platform (takes a 10% fee) | Drives ledger accounts and payouts |
| Payment methods? | Cards (with 3-D Secure), wallets; bank transfers later | Async methods need a robust state machine |
| Currencies? | 30+ currencies, settlement in seller's currency | Minor units, FX, per-currency balances |
| Auth and capture separate? | Yes: authorize at checkout, capture at shipment (within 7 days; the window varies by network, so read the expiry from the PSP) | Two-phase money movement, holds expire |
| Volume? | ~20M payment attempts/day, 10x spikes on sale days | Sizing; hot accounts |
| Payouts? | Daily batch to seller bank accounts, with risk holds | Separate pipeline, different failure modes |
| Compliance? | PCI DSS (v4.0.1 is the current version as of 2026), SOX-style auditability, 7–10 year retention | Immutable records, access control |
| Is an occasional double charge acceptable if refunded? | No. Never | Idempotency end to end is non-negotiable |

## 2. Requirements

**Functional**

- Create a payment for an order; authorize, capture (full or partial), cancel, and refund it.
- Handle asynchronous steps: 3-D Secure challenges, delayed confirmations, webhooks.
- Record every money movement in a double-entry ledger; expose balances per seller and per platform account.
- Pay out seller balances to bank accounts on a schedule, minus holds and reserves.
- Process disputes (chargebacks) initiated by card networks.
- Reconcile internal records with PSP settlement reports and bank statements daily.

**Non-functional**

- **No double charges, no lost payments.** Exactly-once *effects* on money, even with retries, timeouts and crashes.
- **Strong consistency for the ledger.** A balance read after a posted entry must include it; entries in one journal transaction commit atomically.
- **Availability:** checkout path 99.99%. Payouts and reconciliation can tolerate hours of delay but not data loss (RPO = 0 for the ledger).
- **Latency:** our own overhead under ~150 ms p99 on top of the PSP's 300 ms–2 s authorization latency.
- **Auditability:** every state change attributable (who, when, why), append-only, retained 7+ years.
- **Security:** never store raw card numbers (PAN); minimize PCI scope.

**Out of scope:** building card acquiring, card issuing, crypto, tax calculation, and the order/catalog system.

## 3. Back-of-the-envelope estimates

**Traffic.**

$$
\frac{20 \times 10^6 \text{ attempts/day}}{10^5 \text{ s/day}} = 200 \text{ attempts/s average}
$$

Peak ≈ 3× average = **600/s**; sale-day spikes at 10× = **2,000/s**. Each attempt is ~3 API calls
(create, confirm, status reads) plus 2–3 PSP webhooks, so the API tier sees ~10K RPS at the worst peak.
That is small for stateless services. The constraint is the ledger and the PSPs, not the web tier.

**Ledger writes.** A captured marketplace payment produces ~5 entries across two journals
(debit PSP receivable, credit seller payable, credit platform fee revenue; then debit PSP fee expense
and credit PSP receivable — see the worked example in section 7.4). Authorizations, captures, refunds, fees and payouts add more journals. Say
~6 entries per payment lifecycle:

$$
20 \times 10^6 \times 6 = 1.2 \times 10^8 \text{ entries/day} \approx 1{,}200 \text{ entries/s avg},\ \sim 12{,}000/\text{s at 10x spike}
$$

12K entry inserts/s is near the limit of a single well-tuned relational primary (~5K–20K writes/s), so
plan for ledger partitioning before the first big sale day, not after.

**Storage.** An entry row with indexes is ~400 bytes:

$$
1.2 \times 10^8 \times 400 \text{ B} = 48 \text{ GB/day} \approx 17.5 \text{ TB/year}
$$

With 10-year retention, ~175 TB of ledger, plus payment intents, attempts and the raw PSP payloads
(often larger than the ledger: keep them compressed in object storage). Hot data (last 90 days) is
~4.5 TB and stays in the OLTP store; older partitions move to cheaper storage but remain queryable.

**PSP connections.** At 2,000 authorizations/s with ~1 s average PSP latency, Little's law
(\( L = \lambda W \)) says ~2,000 requests in flight. Your HTTP client pools, timeouts and bulkheads
must be sized for that, per PSP.

## 4. API design

The public API is resource-oriented and every mutating call **requires** an `Idempotency-Key` header.

```http
POST /v1/payment_intents
Idempotency-Key: 9f1c2e7a-order-88412-create
Content-Type: application/json

{
  "order_id": "ord_88412",
  "amount": 125000,                // minor units: 1,250.00
  "currency": "USD",
  "capture_method": "manual",      // authorize now, capture on shipment
  "buyer_id": "usr_123",
  "splits": [
    {"account": "seller_77", "amount": 112500},
    {"account": "platform_fee", "amount": 12500}
  ]
}

201 Created
{ "id": "pi_01HZX...", "status": "requires_payment_method", "client_secret": "pi_01HZX..._secret_..." }
```

```http
POST /v1/payment_intents/pi_01HZX.../confirm
Idempotency-Key: 9f1c2e7a-order-88412-confirm
{ "payment_method_token": "tok_psp_abc" }      // token from the PSP's hosted fields, never a PAN

200 OK
{ "id": "pi_01HZX...", "status": "requires_action",
  "next_action": {"type": "redirect_3ds", "url": "https://psp.example/3ds/..."} }
```

Other endpoints:

| Endpoint | Purpose |
| --- | --- |
| `POST /v1/payment_intents/{id}/capture` | Capture full or partial amount (`amount_to_capture`) |
| `POST /v1/payment_intents/{id}/cancel` | Void an uncaptured authorization |
| `POST /v1/refunds` | `{payment_intent, amount, reason}`; a refund is its own resource with its own lifecycle |
| `GET /v1/payment_intents/{id}` | Current state (clients poll or use webhooks) |
| `GET /v1/balances/{account}` | Derived ledger balance per currency (available, pending, reserved) |
| `POST /webhooks/psp/{psp}` | Inbound PSP events; signature-verified, deduplicated by event id |

Design notes: amounts are **integers in minor units** with an explicit ISO-4217 currency; responses to a
retried request with the same idempotency key return the **stored original response**; a retry with
the same key but a different body returns `422` (key reuse is a client bug, not a new request).

## 5. Data model

Two bounded contexts with different shapes: the **payment** context (mutable state machines) and the
**ledger** context (immutable facts).

```mermaid
erDiagram
    PAYMENT_INTENT ||--o{ PAYMENT_ATTEMPT : "has"
    PAYMENT_INTENT ||--o{ REFUND : "has"
    PAYMENT_INTENT ||--o{ OUTBOX_EVENT : "emits"
    JOURNAL_TXN ||--|{ LEDGER_ENTRY : "contains"
    LEDGER_ACCOUNT ||--o{ LEDGER_ENTRY : "posted to"
    PAYMENT_INTENT ||--o{ JOURNAL_TXN : "sourced from"
    PAYMENT_INTENT {
        string id PK
        string order_id
        bigint amount_minor
        string currency
        string status
        bigint version
        timestamp updated_at
    }
    PAYMENT_ATTEMPT {
        string id PK
        string intent_id FK
        string psp
        string psp_idempotency_key
        string psp_reference
        string status
        timestamp created_at
    }
    REFUND {
        string id PK
        string intent_id FK
        bigint amount_minor
        string status
    }
    OUTBOX_EVENT {
        bigint seq PK
        string aggregate_id
        string event_type
        string payload
        timestamp published_at
    }
    JOURNAL_TXN {
        string id PK
        string source_type
        string source_id
        string description
        timestamp effective_at
    }
    LEDGER_ENTRY {
        bigint id PK
        string journal_id FK
        string account_id FK
        string direction
        bigint amount_minor
        string currency
    }
    LEDGER_ACCOUNT {
        string id PK
        string owner_id
        string type
        string currency
        bigint posted_balance
        bigint version
    }
```

Plus an `IDEMPOTENCY_KEY` table: `(tenant_id, key) PK, request_hash, locked_at, recovery_point,
response_code, response_body, expires_at`.

**Access patterns and store choice.**

| Data | Access pattern | Store | Why |
| --- | --- | --- | --- |
| Payment intents, attempts, refunds, outbox, idempotency keys | Point reads by id, conditional updates, multi-row transactions | Relational (PostgreSQL/MySQL), sharded by `intent_id` later | ACID transactions make "state change + outbox row + idempotency response" atomic |
| Ledger | Append entries atomically, read balance, scan entries by account and time | Relational or distributed SQL (Spanner, CockroachDB) partitioned by account | Strict serializability for balances; unique constraints for dedup |
| Raw PSP payloads, settlement files | Write once, read during disputes and audits | Object storage with object lock (WORM) | Cheap, immutable, long retention |
| Events | Fan-out to risk, notifications, analytics | Kafka (from the outbox) | Decouples consumers from the money path |

Two invariants are encoded in the schema rather than in code: `UNIQUE (source_type, source_id)` on
`JOURNAL_TXN` (a business event posts at most once), and a deferred check that the entries of each
journal sum to zero per currency.

## 6. High-level design

```mermaid
flowchart LR
    Buyer["Buyer browser / app"] -->|"card data"| Hosted["PSP hosted fields<br/>(iframe / SDK)"]
    Buyer -->|"token + intent"| GW["API gateway<br/>auth, rate limits"]
    GW --> PS["Payment service<br/>state machine, idempotency"]
    PS --> Risk["Risk / fraud service"]
    PS --> Router["PSP router + adapters"]
    Router --> PSPA["PSP A"]
    Router --> PSPB["PSP B (fallback)"]
    PS --> PDB[("Payments DB<br/>intents, attempts, outbox")]
    PDB --> Relay["Outbox relay"]
    Relay --> Bus["Event log (Kafka)"]
    Bus --> Ledger["Ledger service"]
    Ledger --> LDB[("Ledger DB<br/>append-only entries")]
    PSPA -->|"webhooks"| WH["Webhook ingester"]
    WH --> PS
    Recon["Reconciliation jobs"] --> LDB
    PSPA -->|"settlement files"| Recon
    Bus --> Payout["Payout service"]
    Payout --> Bank["Bank / payout rails"]
    Resolver["Unknown-outcome resolver"] --> Router
```

**Write path (checkout).**

1. The buyer's card details go **directly from the browser to the PSP** via hosted fields; your
   servers only ever see an opaque token. This is the single biggest PCI scope reduction you can make.
   It does not remove your page from scope: a merchant that embeds the PSP's iframe must still
   [confirm that scripts on its page cannot attack it](https://blog.pcisecuritystandards.org/faq-clarifies-new-saq-a-eligibility-criteria-for-e-commerce-merchants),
   so control and monitor third-party scripts at checkout.
2. The client calls `confirm` with an idempotency key. The payment service locks the key, runs a
   synchronous risk check, writes a `PAYMENT_ATTEMPT` row in state `pending` with a freshly minted
   `psp_idempotency_key`, and commits **before** calling the PSP.
3. The PSP router picks a PSP (cost, availability, card BIN, currency) and calls it with the attempt's
   idempotency key and a strict timeout.
4. On a definitive answer, one local transaction updates the attempt and intent, appends an outbox event
   (`payment.authorized`), and stores the API response under the client's idempotency key.
5. The outbox relay publishes events; the ledger service consumes them and posts journal transactions,
   deduplicated by `(source_type, source_id)`. An authorization moves no money, so it records only a
   pending hold; posted balances change on `payment.captured` (section 7.4).

**Read path.** Intent status is read from the payments DB primary (or a replica with a version check for
the client's own writes). Balances are read from the ledger: `posted_balance` on the account row is a
cache that is updated **in the same transaction** as the entries, so it is never ahead of or behind them.

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant P as Payment service
    participant DB as Payments DB
    participant R as Risk service
    participant S as PSP
    participant L as Ledger service
    C->>P: POST confirm (Idempotency-Key K, token)
    P->>DB: lock key K, insert attempt A1 status pending
    P->>R: score(buyer, amount, device)
    R-->>P: allow (score 0.12)
    P->>S: authorize(token, amount, idem key A1)
    alt PSP answers in time
        S-->>P: authorized, psp_ref 8812
        P->>DB: one txn - attempt authorized, intent requires_capture, outbox event, response saved for K
        P-->>C: 200 requires_capture
    else timeout or connection reset
        P->>DB: attempt status unknown
        P-->>C: 202 processing
        Note over P,S: Resolver later queries PSP by idem key A1
    end
    DB-->>L: outbox relay delivers payment.authorized
    L->>L: record pending hold (unique source id), post on capture
```

## 7. Deep dives

### 7.1 The payment state machine

Model the intent as an explicit state machine and reject every transition that is not on the diagram.
Most payment bugs are illegal transitions that someone thought "could never happen" (a capture
arriving after a cancel, a late success webhook after a failure was shown to the user).

```mermaid
stateDiagram-v2
    [*] --> RequiresPaymentMethod: intent created
    RequiresPaymentMethod --> Processing: confirm with token
    Processing --> RequiresAction: 3DS challenge needed
    RequiresAction --> Processing: challenge completed
    Processing --> RequiresCapture: authorized
    Processing --> Failed: declined
    Processing --> Unknown: PSP timeout
    Unknown --> RequiresCapture: status query says authorized
    Unknown --> Failed: status query says declined
    RequiresCapture --> Succeeded: captured
    RequiresCapture --> Canceled: voided or auth expired
    Failed --> Processing: retry with new payment method
    Succeeded --> PartiallyRefunded: partial refund
    PartiallyRefunded --> Refunded: remaining refunded
    Succeeded --> Refunded: full refund
    Succeeded --> Disputed: chargeback received
    Disputed --> Succeeded: dispute won
    Disputed --> Lost: dispute lost
    Canceled --> [*]
    Refunded --> [*]
    Lost --> [*]
```

Implementation rules:

- **Transitions are conditional writes**: `UPDATE payment_intent SET status = 'requires_capture', version = version + 1
  WHERE id = ? AND status IN ('processing','unknown') AND version = ?`. Zero rows updated means someone
  else won; re-read and decide.
- **Every transition appends a history row** (who/what caused it, the PSP payload hash). The current
  status is a projection; the history is the audit trail.
- **Webhooks are just another input** to the same transition function. Because they can arrive out of
  order (a `captured` webhook before your own capture API call returns), the transition function must be
  idempotent and order-tolerant: applying "authorized" to an intent already in `succeeded` is a no-op,
  not an error.
- `Unknown` is a **first-class state**, not an exception. Section 7.3 explains why.

### 7.2 Idempotency end to end

Exactly-once delivery does not exist across a network; exactly-once **effects** do, if every hop is
idempotent. There are four hops and each needs its own mechanism:

| Hop | Duplicate source | Mechanism |
| --- | --- | --- |
| Client → payment API | User double-clicks, mobile retry after a timeout | `Idempotency-Key` header, stored with request hash and final response |
| Payment service → PSP | Our retry after a timeout | Per-attempt PSP idempotency key (attempt id), reused on every retry of that attempt |
| Payment DB → event log | Outbox relay crashes after publish, before marking sent | At-least-once relay + consumers dedupe by event id |
| Event → ledger | Redelivery of the same event | `UNIQUE (source_type, source_id)` on journal transactions |

**The idempotency key table** is the client-facing piece. A careful implementation (the approach
described in detail by Brandur Leach and in Stripe's API docs) works in **atomic phases with recovery
points**:

```python
def confirm(intent_id, idem_key, body):
    rec = upsert_key(idem_key, request_hash=hash(body))      # INSERT ... ON CONFLICT DO NOTHING
    if rec.request_hash != hash(body):
        return 422, "idempotency key reused with different parameters"
    if rec.response_code:                                    # already finished
        return rec.response_code, rec.response_body
    if not try_lock(rec, lease_seconds=60):                  # concurrent duplicate in flight
        return 409, "request in progress, retry later"

    if rec.recovery_point == "started":
        with tx():                                           # phase 1: local only
            attempt = insert_attempt(intent_id, psp_key=new_uuid())
            set_recovery_point(rec, "attempt_created", attempt.id)
    attempt = load_attempt(rec)
    if rec.recovery_point == "attempt_created":              # phase 2: foreign call
        result = psp.authorize(attempt, idempotency_key=attempt.psp_key)
        with tx():                                           # phase 3: local, atomic
            apply_transition(intent_id, result)
            append_outbox(intent_id, result)
            finish_key(rec, code=200, body=render(result))
    return rec.response_code, rec.response_body
```

The key insight is that the **foreign call (PSP) sits between two local transactions**, and the
recovery point records which side of it you are on. If the process dies after the PSP call, the retry
re-issues the PSP call with the **same** PSP idempotency key, so the PSP returns the original result
instead of charging again.

Details that separate a good answer from a great one:

- **Key scope**: keys are scoped per tenant (merchant/API key), so two clients cannot collide.
- **Retention**: keep keys at least as long as clients may retry (24 hours is the common choice; Stripe
  documents a similar window). Expire them with a TTL index, not a cron that scans the table.
- **Fingerprint the request**, so a buggy client that reuses a key for a different amount gets an
  error instead of a silent no-op.
- **Do not store a response for retryable errors** (e.g., 503 before any side effect), or the client is
  stuck with a failure forever. Store responses only once the outcome is definitive.
- **Never let the client's key flow to the PSP**. Your attempt id is the PSP key; a new payment method
  after a decline means a new attempt and a new PSP key.

### 7.3 Retries and unknown outcomes

A PSP call can end three ways: success, definitive failure, or **unknown** (timeout, connection reset,
HTTP 500 after the request was sent). The unknown case is where double charges and lost revenue live.

| Approach | What happens on timeout | Risk |
| --- | --- | --- |
| Treat timeout as failure | Show "payment failed", buyer retries with a new attempt | Double charge if the first one actually succeeded |
| Blind retry with a new PSP key | Second authorization is issued | Double charge |
| Retry with the same PSP key | PSP deduplicates and returns the original outcome | Safe, if the PSP honors keys for long enough |
| Mark `unknown`, query status asynchronously | Buyer sees "processing", resolver settles it | Safe; slightly worse UX for <1% of attempts |

**Decision:** retry once inline with the same PSP key (bounded by the user-facing latency budget), then
mark the attempt `unknown`, return `202 processing`, and let a **resolver** settle it:

1. The resolver scans `unknown` attempts with exponential backoff (5 s, 30 s, 2 min, 10 min, …).
2. It queries the PSP by our reference (or, only while the PSP still retains the idempotency key,
   typically 24 hours or more, re-sends the same idempotent request, which returns the stored outcome;
   after the key expires a re-send would be a brand-new charge).
3. If the PSP's status lookup has no record of the attempt once its reporting has caught up, the
   authorization never happened; mark it failed.
4. If it is still unknown after hours, a human queue picks it up, and the **settlement file** is the
   final arbiter (section 7.5).

Also: **never auto-retry a decline** with the same card ("insufficient funds" will not change in 200 ms and card
networks penalize excessive retries); **fail over to a second PSP only on definitive errors**, never on a
timeout, otherwise you can authorize the same card on both PSPs; and use **circuit breakers per PSP**
so a degraded PSP does not consume your whole connection pool (see
[resilience patterns](../patterns/resilience.md)).

### 7.4 The double-entry ledger

The ledger is the **source of truth for money**. Payment state says what *should* have happened; the
ledger says what *did* happen in accounting terms, and finance, auditors and payouts all read it.

**Rules:**

1. **Entries are immutable.** Never `UPDATE` or `DELETE` an entry. Mistakes are fixed with a new
   reversing journal transaction that references the original.
2. **Every journal transaction balances**: per currency, the sum of debits equals the sum of credits.
   Money is never created or destroyed, only moved between accounts.
3. **Balances are derived** from entries. A cached `posted_balance` is allowed only if it is updated in
   the same ACID transaction as the entries, and a nightly job recomputes it from entries and alarms on
   any drift.
4. **Every journal links to its cause** (`source_type`, `source_id`), which is also the dedup key.

**Worked example.** A buyer pays $100.00 for an item; the platform fee is 10%, the PSP charges $3.20.

| Journal | Account | Debit | Credit |
| --- | --- | --- | --- |
| `capture:pi_1` | PSP receivable (asset) | 10,000 | |
| | Seller 77 payable (liability) | | 9,000 |
| | Platform fee revenue | | 1,000 |
| `psp_fee:pi_1` | PSP fee expense | 320 | |
| | PSP receivable (asset) | | 320 |
| `settlement:2026-12-27` | Bank cash (asset) | 9,680 | |
| | PSP receivable (asset) | | 9,680 |
| `payout:po_9` | Seller 77 payable (liability) | 9,000 | |
| | Bank cash (asset) | | 9,000 |

After settlement, the PSP receivable for this payment is exactly zero. A non-zero receivable after the
expected settlement date is a **reconciliation break**: money the PSP owes you that did not arrive.

**Posting a journal** is one database transaction:

```sql
BEGIN;
INSERT INTO journal_txn (id, source_type, source_id, effective_at)
  VALUES ($1, 'capture', 'pi_1', now());               -- unique(source_type, source_id) dedups
INSERT INTO ledger_entry (journal_id, account_id, direction, amount_minor, currency) VALUES
  ($1, 'psp_receivable:USD', 'debit',  10000, 'USD'),
  ($1, 'seller_77:USD',      'credit',  9000, 'USD'),
  ($1, 'platform_fee:USD',   'credit',  1000, 'USD');
UPDATE ledger_account SET posted_balance = posted_balance + delta, version = version + 1
  WHERE id = ANY($accounts);                            -- lock in a fixed id order to avoid deadlocks
COMMIT;                                                  -- deferred trigger asserts sum(debit) = sum(credit)
```

**Consistency.** The ledger needs serializable semantics per account: two concurrent payouts must not
both see $90 available and each withdraw $90. Options:

=== "Single relational primary"
    Simplest and strongly consistent. Row locks on account balances serialize conflicting postings.
    Good to roughly 1K–3K journals/s (each journal is ~3–5 entry inserts plus balance-row updates,
    so that is already 5K–15K row writes/s). Plan the next step before you get there.

=== "Partition by account"
    Shard accounts across N databases. A journal touching accounts on two shards needs either a
    distributed transaction (2PC; see [distributed transactions](../distributed/distributed-transactions.md))
    or a **clearing-account design**: split the journal into per-shard legs that each balance against
    a per-shard clearing account, linked by a transfer id and reconciled. The second avoids 2PC and is
    what many ledgers do in practice.

=== "Distributed SQL"
    Spanner or CockroachDB give serializable cross-shard transactions with a latency cost (consensus
    round trips; see [consensus](../distributed/consensus.md)). Simplest code, highest per-transaction
    latency, real cost at scale.

**Hot accounts.** Every payment credits `platform_fee:USD`. At 2,000 payments/s that single row is a
lock bottleneck (each transaction holds it for a few milliseconds, so the row tops out at a few hundred
updates per second). Fixes: split the hot account into **N sub-accounts** (`platform_fee:USD:07`)
chosen by hash and summed on read; or post fee entries to a **buffer** and roll them up into the
real account every second in one batched journal. Sub-accounts preserve per-transaction traceability;
batching reduces row count. Both keep the invariant that balances are derived from entries.

**Currency.** Store `amount_minor` as a 64-bit integer with an explicit currency. Minor-unit exponents
differ: USD and EUR have 2 decimals, JPY and KRW have 0, BHD and KWD have 3. Never use floating point
(`0.1 + 0.2 != 0.3`). Never add amounts of different currencies; an FX conversion is a journal that
debits one currency's account and credits another's through an FX account, recording the **rate id**
you quoted, so that FX gains and losses are themselves visible in the ledger. For splits, decide the
rounding rule explicitly (e.g., remainder cents go to the platform) and test it with amounts like
$0.01 and ¥1.

### 7.5 Reconciliation

Reconciliation is the safety net that catches every bug the rest of the design missed. Run it daily
(and intraday for high-risk flows) as a three-way match:

```mermaid
sequenceDiagram
    autonumber
    participant PSP as PSP
    participant Ing as File ingester
    participant M as Matcher
    participant LDB as Ledger DB
    participant Ops as Finance ops queue
    PSP->>Ing: settlement report for day D (SFTP or API)
    Ing->>Ing: verify checksum, store raw file immutably
    Ing->>M: normalized rows (psp_ref, amount, fee, currency, type)
    M->>LDB: load internal journals for day D by psp_ref
    M->>M: match on psp_ref, then amount and currency
    alt all matched
        M->>LDB: post settlement journal, receivable to cash
    else breaks found
        M->>Ops: create break cases (missing, mismatched, unexpected)
        M->>LDB: auto-post known fee or FX adjustments only
    end
    Note over M,Ops: Bank statement matched against settlement payouts the same way
```

Typical break categories and what they usually mean:

| Break | Usual cause | Resolution |
| --- | --- | --- |
| In PSP file, not in our ledger | Lost webhook, `unknown` attempt never resolved, bug | Replay PSP status, post missing journal, root-cause the gap |
| In our ledger, not in PSP file | Our capture failed silently, or the settlement is delayed (cut-off times) | Age-based: wait one cycle, then investigate |
| Amount mismatch | Partial capture, FX rounding, unexpected fee | Auto-adjust within tolerance and a known fee schedule; else human |
| Duplicate in PSP file | Double charge happened | Immediate refund plus incident |

Principles: **store raw files forever and immutably** (they are evidence in disputes); make matching
rules **data-driven** so finance can tune them; measure the **break rate and break age** as SLIs; and
never "fix" a break by editing an entry, only by posting a new one.

### 7.6 Refunds, chargebacks, payouts and fraud hooks

**Refunds** are their own resources with their own idempotency keys and state machines
(`pending → succeeded | failed`). Validate `sum(refunds) <= captured` under a lock on the intent.
The ledger reverses the split proportionally: debit seller payable and platform fee revenue, credit
the PSP receivable. Decide policy explicitly: does the platform return its fee on refunds? Does the
seller bear the PSP fee?

**Chargebacks** are initiated by the buyer's bank, arrive as PSP webhooks weeks later, and pull money
back immediately. Ledger: debit a `disputes` account and credit the PSP receivable, then move the loss
to the seller's payable (which can go **negative**). Track evidence deadlines; submit evidence
(shipping proof, from the order service) through the PSP. A won dispute reverses the reversal.

**Payouts** run as a daily batch per currency:

1. Compute `available = payable − pending − reserve − negative carry-over` from the ledger.
2. Apply holds from risk (new sellers, spikes in refund rate).
3. Create a payout record with an idempotency key `payout:{seller}:{date}`, post a journal that moves
   the amount from seller payable to an "in transit" account, and **then** call the banking rail.
4. On the bank's confirmation (often next day), move from "in transit" to cash-out; on return/failure,
   reverse into seller payable and notify.

**Fraud hooks** sit at three points with different latency budgets:

| Hook | Latency budget | Example signals | On error |
| --- | --- | --- | --- |
| Pre-authorization scoring | ~50–100 ms | Device, velocity per card/IP, BIN country vs IP | Fail open below an amount threshold, fail closed above |
| Step-up (3-D Secure) | Seconds (user interaction) | Medium-risk score, regulatory requirements (e.g., SCA in Europe under PSD2) | Shifts fraud liability to the issuer in many cases |
| Post-authorization / payout | Minutes to days | Refund ratio, dispute rate, new bank account | Hold payout, manual review |

European rules are changing: the European Parliament
[adopted the PSD2 replacement](https://finreg.aoshearman.com/european-parliament-adopts-payment-services-package)
(PSD3 and the Payment Services Regulation) in December 2026. Most provisions apply 21 months after entry into
force, so PSD2 still governs today; keep SCA and exemption rules in configuration per region.

## 8. Scaling and evolution

| Stage | Load | Architecture | What breaks first |
| --- | --- | --- | --- |
| v1 | <10 payments/s | One service, one PostgreSQL holding intents, outbox and the ledger; one PSP | Nothing for throughput; the risk is coupling and missing reconciliation |
| v2 | ~100–1,000/s | Ledger split into its own service and database; outbox → Kafka; second PSP with routing; resolver and daily recon automated | Hot platform accounts; PSP connection pools; manual break handling |
| v3 | ~1,000–10,000/s | Payments DB sharded by intent id; ledger partitioned by account with clearing accounts or distributed SQL; sub-accounts for hot accounts; cell-based deployment by region | Cross-shard journals, recon volume, regulatory data residency |
| v4 | Global | Regional cells (EU data stays in EU), local acquiring per region, active-passive ledger per region with synchronous replication across zones | Organizational: many teams posting to the ledger need a schema and governance model |

The ledger replicates synchronously across **zones** (RPO = 0), but cross-**region** failover is a
controlled, manual decision for money systems: you would rather pause payouts for 10 minutes than
fork the books. See [multi-region and cells](../patterns/multi-region-cells.md).

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
| --- | --- | --- | --- |
| PSP timeout after the charge succeeded | Potential double charge or lost sale | Rate of `unknown` attempts | Same PSP idempotency key on retry; resolver; settlement file as arbiter |
| PSP outage | Checkout fails | Error rate, circuit breaker state | Route to secondary PSP for *new* attempts only; degrade gracefully |
| Webhook lost or delayed | Intent stuck in `processing` | Age of non-terminal intents | Resolver polls PSP; webhooks are a hint, not the source of truth |
| Outbox relay down | Ledger lags payments | Outbox backlog age | Relay is stateless and restartable; alert on backlog > N minutes |
| Duplicate event delivery | Double posting | Unique-constraint violations (expected, counted) | `UNIQUE (source_type, source_id)` makes it a no-op |
| Ledger primary failure | Postings blocked | Health checks | Synchronous zone replica, automatic failover with fencing; upstream events queue in Kafka |
| Cached balance drift | Wrong payout amount | Nightly recompute from entries | Treat as Sev-1; payouts halt on drift |
| Bug posts wrong amounts | Incorrect books | Recon breaks, balance invariant checks | Reversing journals; never mutate; replay from events |
| Hot account lock contention | Rising p99, timeouts | Lock wait metrics | Sub-accounts or batched roll-ups |
| Fraud attack (card testing) | Chargebacks, PSP penalties | Spike in small declined authorizations | Velocity limits, CAPTCHA, 3DS step-up, [rate limiting](../building-blocks/rate-limiting.md) |
| Clock skew between services | Wrong effective dates around cut-off | Recon timing breaks | Use one authoritative `effective_at` from the ledger; store PSP timestamps separately |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | When to switch |
| --- | --- | --- | --- |
| Card data handling | PSP hosted fields + tokens (PCI SAQ A-style scope) | Own vault (PCI DSS Level 1 scope) | Only if you route across many PSPs and network tokens are not enough, and you can afford the compliance program |
| Exactly-once | Idempotency keys + outbox + dedup constraints | Distributed transactions (2PC) across payment DB, ledger and PSP | Never across a PSP (it will not participate); 2PC only inside your own databases |
| Ledger store | Relational, then partitioned with clearing accounts | Purpose-built ledger DB (e.g., TigerBeetle) or distributed SQL | Very high transfer rates with simple semantics, or a team that cannot own sharding |
| Ledger shape | Double-entry, immutable entries | Single "balance" column with updates | Never for money; acceptable for loyalty points with low stakes |
| Capture | Manual (auth now, capture at shipment) | Automatic capture at checkout | Digital goods with immediate delivery |
| Timeout handling | `unknown` state + resolver | Synchronous retries until definitive | Never; synchronous retry chains amplify outages |
| Event sourcing | Ledger is effectively event-sourced; intents are state + history | Full event sourcing for intents too | When you need temporal queries over intent state ([event sourcing](../patterns/event-driven.md)) |

!!! tip "Principal's lens"
    - **Reconciliation is the real correctness guarantee.** Idempotency and transactions reduce how
      often you are wrong; reconciliation is how you find out that you were. Fund it as a product with
      SLIs (break rate, break age, unreconciled dollars), not as a script.
    - **The ledger is a platform with many writers.** The hardest long-term problem is governance:
      chart of accounts, who may create accounts, how new products post journals. Give teams a
      constrained "posting templates" API instead of raw entry writes.
    - **Finance and compliance are your users.** Design reports, immutability (WORM storage), and
      access logs from day one; retrofitting auditability into a mutable schema is a multi-year project.
    - **Reversibility differs by direction.** You can refund a charge; you often cannot claw back a
      payout. Put the strictest controls (holds, dual approval for manual payouts, anomaly limits) on
      money leaving the platform.
    - **Multi-PSP is a business lever, not just resilience**: routing by cost and authorization rate
      can be worth more than the engineering cost, but it multiplies reconciliation formats and dispute
      flows. Abstract PSPs behind your own canonical event model early.

## 11. Interview follow-ups

??? question "The PSP call timed out. The user hits 'Pay' again. Walk me through what happens."
    The client retries with the same `Idempotency-Key` (the SDK generated it once per checkout). Our
    key record is locked or shows recovery point `attempt_created`, so we do not create a new attempt;
    we re-issue the PSP call with the same PSP idempotency key. The PSP returns the original outcome
    (authorized or declined) without charging again. If the PSP is still unreachable, we return
    `processing` and the resolver settles the attempt. A new attempt (and new PSP key) is created only
    after a *definitive* failure, for example a decline followed by a different card.

??? question "Why not use a distributed transaction between the payment DB and the ledger?"
    You can't include the PSP in it anyway, so 2PC would cover only part of the flow, and it couples
    the availability of both databases (a slow ledger blocks checkout). The outbox pattern gives
    atomicity between "state changed" and "event will be published", and the ledger's unique
    `(source_type, source_id)` constraint makes redelivery harmless. You get exactly-once effects with
    independent failure domains.

??? question "How do you compute a seller's available balance correctly under concurrent payouts and refunds?"
    Balances derive from ledger entries. The payout job locks the seller's payable account row
    (`SELECT ... FOR UPDATE`) in the same transaction that posts the payout journal, so a concurrent
    refund either commits first (and the payout sees the lower balance) or waits. Reserves and pending
    amounts are separate accounts, so "available" is a sum over accounts in one snapshot. A nightly
    job recomputes balances from raw entries and halts payouts on drift.

??? question "A single ledger account is getting 3,000 updates per second. What do you do?"
    It is lock-bound, not CPU-bound: each transaction holds the row lock for a few ms. Split it into N
    sub-accounts chosen by hash of the journal id and sum them for reads, or buffer its entries and
    post a roll-up journal every second. Both keep balances derived from entries. Note that only
    system accounts (fees, clearing) get this hot; seller accounts rarely do.

??? question "How do you handle currencies with no minor unit, and splits that don't divide evenly?"
    Store integer amounts with a per-currency exponent table (JPY 0, USD 2, KWD 3). Splits use an
    explicit allocation algorithm: compute each share with floor division and assign the remainder to
    a designated party (often the platform), then assert that the shares sum to the total. FX
    conversions are separate journals with a recorded rate id, never implicit arithmetic.

??? question "How do you know your system has never double-charged anyone?"
    You don't know it from code; you know it from reconciliation. Daily three-way matching flags
    duplicate PSP references for the same order, and a duplicate-charge detector (same buyer, same
    order, two successful captures) runs on the event stream. Both feed an incident process. The
    idempotency design makes it rare; reconciliation makes it visible.

??? question "What changes if regulators require EU payment data to stay in the EU?"
    Move to regional cells: EU merchants' intents, ledger partitions and raw PSP payloads live in
    EU regions, with EU acquiring. Global reporting consumes aggregated, de-identified data. Cross-cell
    flows (an EU buyer paying a US seller) become explicit inter-cell transfers through clearing
    accounts, reconciled like any other counterparty.

??? question "How would you migrate from a mutable 'balance' column to a double-entry ledger without downtime?"
    Create opening-balance journals from a snapshot, then dual-write: every balance update also posts
    a journal. Run a shadow comparison (derived balance vs column) continuously until the drift is zero
    for weeks, then switch reads to the ledger, then stop writing the column. Each step is reversible
    until the last.

## References

- Stripe Engineering — [Designing robust and predictable APIs with idempotency](https://stripe.com/blog/idempotency)
- Stripe API reference — [Idempotent requests](https://docs.stripe.com/api/idempotent_requests)
- Stripe docs — [How PaymentIntents work (lifecycle)](https://docs.stripe.com/payments/paymentintents/lifecycle)
- Stripe docs — [Disputes](https://docs.stripe.com/disputes) and [Payout reconciliation report](https://docs.stripe.com/reports/payout-reconciliation)
- Brandur Leach — [Implementing Stripe-like idempotency keys in Postgres](https://brandur.org/idempotency-keys)
- Airbnb Engineering — [Avoiding double payments in a distributed payments system](https://medium.com/airbnb-engineering/avoiding-double-payments-in-a-distributed-payments-system-2981f6b070bb)
- Modern Treasury — [Accounting for developers, part I](https://www.moderntreasury.com/journal/accounting-for-developers-part-i)
- Chris Richardson — [Transactional outbox pattern](https://microservices.io/patterns/data/transactional-outbox.html)
- [PCI Security Standards Council](https://www.pcisecuritystandards.org/) and Stripe's [integration security guide](https://docs.stripe.com/security/guide)
- [TigerBeetle](https://tigerbeetle.com/) — a database purpose-built for double-entry accounting

**Related pages on this site:** [Distributed transactions](../distributed/distributed-transactions.md) ·
[Stripe architecture](../real-world/stripe.md) · [Event-driven, CQRS and event sourcing](../patterns/event-driven.md) ·
[Resilience patterns](../patterns/resilience.md) · [Queues, pub/sub and logs](../building-blocks/messaging.md) ·
[Relational databases](../building-blocks/databases-relational.md) · [Consistency models](../distributed/consistency-models.md) ·
[Security architecture](../operations/security.md) · [Ticket booking](ticket-booking.md) · [Distributed message queue](distributed-message-queue.md)
