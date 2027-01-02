# Design an Email Service (Gmail-like)

!!! abstract "The problem in one minute"
    Email is the oldest federated, store-and-forward system still in mass use, and a provider has to
    play every role in it: accept mail from any server on the internet, send mail to any server on the
    internet, store a decade of each user's messages durably, find any of them in a second, and keep a
    dozen devices per user in sync. The protocols are fixed — SMTP between servers, IMAP for legacy
    clients, SPF/DKIM/DMARC for authentication — so the design freedom is inside. Three ideas carry the
    architecture: **per-user partitioning** (a mailbox is the unit of storage, transactions, search and
    sync), **immutable messages with mutable metadata** (labels, threads and flags are small rows; bodies
    and attachments are write-once blobs, deduplicated), and a **layered abuse pipeline** that decides,
    mostly within the SMTP session, what deserves a user's attention. Outbound, the hard problem is not
    sending — it is being *trusted* by other providers, which makes IP and domain reputation a managed
    asset.

## 1. Clarify the problem

| Question | Why it matters | Assumed answer |
|---|---|---|
| Consumer, enterprise, or both? | Retention, legal hold, admin features, data residency | Both: consumer accounts plus organizations with admin policies |
| Scale? | Sizing | 1B active mailboxes, 500M daily active users |
| Mail volume? | Inbound pipeline, storage growth | ~40 delivered messages per active mailbox per day; users send ~10/day |
| Which clients? | Sync protocol design | Own web and mobile apps (primary) plus IMAP/SMTP for third-party clients |
| Storage quota? | Partition sizing, dedup economics | ~15 GB per user; mail is kept until deleted |
| Search? | Index design | Full-text plus operators (from:, has:attachment, before:, label:) over the user's own mailbox, p95 < 500 ms |
| Attachments? | Size limits, link-based sharing | Up to ~25 MB inline; larger files shared as links to file storage |
| Compliance? | Retention, holds, eDiscovery | Organization-level retention policies and legal holds |
| Multi-region? | Residency, failover | Users homed to a region; mail accepted globally |

## 2. Requirements

**Functional**

- Receive mail from the internet via SMTP; reject or quarantine spam, phishing and malware.
- Send mail to internal and external recipients with authentication (SPF, DKIM, DMARC) and retries.
- Mailbox: read, labels (folders are labels), threads (conversations), flags (read, starred), drafts, trash, spam.
- Search the user's mailbox; sync across devices with push; IMAP and SMTP submission for third-party clients.
- Attachments, including large ones via links; organization retention policies and legal holds.

**Non-functional**

- **Durability:** once the service answers `250 OK` to a sending server, the message is never lost.
  Target the same durability class as object storage.
- **Availability:** 99.99% for reading and sending; inbound acceptance must ride out regional failures
  (SMTP senders retry, which is a gift — section 8).
- **Latency:** inbound to visible-in-inbox p95 under ~10 s (attachment sandboxing can add more); mailbox list p99 < 200 ms; search p95 < 500 ms.
- **Abuse:** spam must not reach inboxes; legitimate mail must not be lost to spam (false positives are worse than false negatives).
- **Isolation:** one user's 10-million-message mailbox or bulk import must not hurt others.

**Out of scope**: calendar and contacts, the spam ML models themselves (we design the pipeline they
plug into), end-to-end encryption (S/MIME and OpenPGP; noted in follow-ups), ads.

## 3. Back-of-the-envelope estimates

### Traffic

- **Inbound delivered:** 1B mailboxes × 40 = 4 × 10¹⁰ messages/day → **400K/s average, ~1.2M/s peak**.
- **Inbound SMTP attempts:** a large share of connections are spam that is rejected before delivery.
  Assume attempts are 2× deliveries: **~800K SMTP transactions/s average**. The SMTP edge is sized by
  connections and in-session checks, not by stored messages.
- **Outbound:** 500M DAU × 10 = 5 × 10⁹ sent messages/day (50K/s average, 150K/s peak). At ~2
  recipients each, 10¹⁰ recipient deliveries/day; if half are external, **5 × 10⁹ external SMTP
  deliveries/day ≈ 50K/s**. The other half never leave the system.
- **Client API:** 500M DAU × ~50 operations/day (list, open, label, sync) = 2.5 × 10¹⁰/day →
  **250K/s average, ~750K/s peak**.
- **Search:** 500M × 2/day = 10⁹/day → **10K/s average, ~30K/s peak**, each touching one user's index.
- **Push notifications:** each delivered message notifies ~1.5 connected clients on average →
  400K × 1.5 = **600K notifications/s** average.

### Storage

- **New mail:** mean message size ~75 KB including attachments (the median is far smaller; attachments
  drive the mean). 4 × 10¹⁰ × 75 KB = **3 PB/day logical**.
- **After attachment dedup and compression:** assume ~50% saving (the same PDF sent to a team, the same
  newsletter images) → ~1.5 PB/day ≈ **550 PB/year**; at ~1.5× erasure-coding overhead, ~0.8 EB/year of
  raw disk. Mail is rarely deleted, so this compounds.
- **Per user:** 40 × 75 KB = 3 MB/day ≈ 1.1 GB/year logical — a typical user reaches a 15 GB quota in
  over a decade; heavy users far sooner.
- **Metadata:** ~1 KB per message (header summary, labels, thread, flags, blob references) → 40 TB/day ≈
  15 PB/year logical, replicated 3× for fast access ≈ 45 PB/year. Metadata must live on fast storage;
  bodies need not.
- **Search index:** ~8 KB of text per message, index ≈ 30% of text → 4 × 10¹⁰ × 2.4 KB ≈ **100 TB/day**.

!!! info "The shape of the problem"
    The volume is enormous, but every operation a user triggers touches **one mailbox**. There are no
    cross-user joins on the hot path (except abuse signals, which are aggregated separately). That is
    what makes per-user partitioning work: a billion small databases, each with local transactions, a
    local change log and a local index, scheduled onto a shared fleet.

## 4. API design

The native API is resource-oriented over HTTPS; IMAP and SMTP submission are compatibility front ends
over the same model.

```http
GET  /v1/users/me/threads?label=INBOX&page_size=50&page_token=...
GET  /v1/users/me/messages/{message_id}?format=full        -> headers, parts, attachment refs
GET  /v1/users/me/messages/{message_id}/raw                -> exact RFC 5322 bytes (for clients and DKIM re-checks)
POST /v1/users/me/messages/{message_id}/modify
{ "add_labels": ["Label_Work"], "remove_labels": ["UNREAD"] }

POST /v1/users/me/drafts      { "raw": "<base64url RFC 5322>", "attachments": ["att_91"] }
POST /v1/users/me/drafts/{id}/send
Idempotency-Key: 4f0c...
202 { "message_id": "...", "thread_id": "...", "status": "QUEUED" }

POST /v1/users/me/attachments/uploads       -> resumable upload session for large files
GET  /v1/users/me/search?q=from:alice has:attachment before:2026/01/01&page_token=...
GET  /v1/users/me/history?start_history_id=88123001&page_token=...
200 { "history": [ { "id": 88123007, "messages_added": ["m_..."] },
                   { "id": 88123010, "labels_removed": [ { "message_id": "m_...", "labels": ["UNREAD"] } ] } ],
      "history_id": 88123010 }
POST /v1/users/me/watch     { "channel": "push" }      -> register for change notifications
```

Design notes:

- **`history_id` is the sync contract.** Every mailbox mutation gets a per-user monotonically increasing
  ID; clients ask for changes since the last ID they saw. Gmail's public API uses this model
  ([synchronization guide](https://developers.google.com/workspace/gmail/api/guides/sync)), with push notifications
  delivered through Cloud Pub/Sub ([push guide](https://developers.google.com/workspace/gmail/api/guides/push)).
- **Send is idempotent.** A mobile client that retries after a timeout must not send the email twice; the
  idempotency key is stored with the queued message.
- **Raw access is byte-exact.** The stored message must be reconstructible to the original bytes, or DKIM
  signatures fail on re-verification and IMAP clients see changed content (section 7.2).

## 5. Data model

```mermaid
erDiagram
    MAILBOX ||--o{ MESSAGE : "contains"
    MAILBOX ||--o{ LABEL : "defines"
    MAILBOX ||--o{ THREAD : "groups"
    MAILBOX ||--o{ HISTORY : "logs changes"
    THREAD ||--|{ MESSAGE : "includes"
    MESSAGE }o--o{ LABEL : "tagged with"
    MESSAGE }o--|{ BLOB : "references"
    MAILBOX {
        bigint user_id
        string home_region
        bigint next_history_id
        bigint quota_used
    }
    MESSAGE {
        bigint user_id
        bigint message_id
        bigint thread_id
        string label_ids
        string flags
        string skeleton_blob
        timestamp internal_date
    }
    LABEL {
        bigint user_id
        string label_id
        bigint next_imap_uid
        bigint unread_count
    }
    THREAD {
        bigint user_id
        bigint thread_id
        string subject_norm
        timestamp last_date
    }
    HISTORY {
        bigint user_id
        bigint history_id
        string change
    }
    BLOB {
        string content_hash
        bigint size
        string storage_tier
    }
```

| Data | Key | Store | Why |
|---|---|---|---|
| Mailbox metadata (messages, labels, threads, history, label UID maps) | Row key prefixed by `user_id` | Range-partitioned store with multi-row transactions within a user's key range (Spanner-like; plain Bigtable offers only single-row transactions) | One user is a contiguous key range: atomic multi-row updates within a mailbox, cheap range scans, automatic splitting of huge mailboxes |
| Message bodies and attachments | `content_hash` | Blob store, erasure coded, tiered | Immutable, large, deduplicable |
| Per-user search index | `user_id` segments | Index segments in the blob store, cached on search servers | Small per user, loaded on demand |
| Directory (address → user → home region, aliases, groups) | address | Replicated KV, globally readable | Every RCPT TO looks it up |
| Inbound and outbound queues | message ID | Replicated durable log/queue | Store-and-forward with retries |
| Reputation (IPs, domains, senders) | entity | Feature store fed by streaming aggregates | Read in the SMTP session |

**Why a range-partitioned store keyed by user.** Range partitioning keeps a user's rows together, so
"list INBOX threads newest first" is one range scan, and a label change on 500 messages plus the label's
unread counter plus 500 history rows is one transaction over a single user's key range. A mailbox with 10
million messages simply becomes several splits; the store still commits a transaction that spans them
atomically (with an internal two-phase commit, so such transactions cost more), and nothing else in the
system notices. Note that this requires multi-row transactions: a Bigtable-style store with only
single-row atomicity would force you to pack a mailbox's mutable state into few rows. See
[Bigtable](../papers/bigtable.md), [Spanner](../papers/spanner.md) and [partitioning](../building-blocks/partitioning.md).

## 6. High-level design

```mermaid
flowchart LR
    EXT["Internet mail servers"]
    MX["SMTP edge<br/>MX, TLS, in-session checks"]
    DIR[("Directory<br/>address to home region")]
    INQ[["Inbound queue<br/>replicated"]]
    ABUSE["Abuse pipeline<br/>spam, phishing, malware"]
    DEL["Delivery service<br/>parse, thread, label"]
    MBX[("Mailbox store<br/>per-user partitions")]
    BLOB[("Blob store<br/>bodies, attachments")]
    IDX["Indexer<br/>per-user index"]
    SYNC["Sync and push<br/>history, notifications"]
    CL["Web, mobile, IMAP clients"]
    API["Mail API<br/>and IMAP gateway"]
    SUB["Submission<br/>API and SMTP 587"]
    OUTQ[["Outbound queue<br/>by destination"]]
    MTA["Outbound MTAs<br/>DKIM, IP pools"]

    EXT -->|"SMTP"| MX
    MX --> DIR
    MX --> INQ
    INQ --> ABUSE
    ABUSE --> DEL
    DEL --> BLOB
    DEL --> MBX
    MBX --> IDX
    MBX --> SYNC
    SYNC -->|"push"| CL
    CL --> API
    API --> MBX
    CL --> SUB
    SUB -->|"internal recipients"| DEL
    SUB --> OUTQ
    OUTQ --> MTA
    MTA -->|"SMTP"| EXT
```

**Inbound path.** A sending server looks up the domain's MX records and connects to the SMTP edge (anycast
or many addresses across regions). The edge runs connection-level and envelope-level checks, streams the
message body to staging storage, authenticates it, and writes it to a replicated inbound queue **before**
answering `250 OK`. Delivery workers then run the full abuse pipeline, parse MIME, extract attachments to
the blob store, assign a thread, apply user filters and labels, write the message rows and a history entry
in one mailbox transaction, and trigger indexing and push notifications.

**Read path.** Clients list threads by label (a range scan on the user's partition), open messages (metadata
plus body from the blob store, cached), and sync using `history_id`. IMAP clients go through a gateway that
translates labels into folders.

**Outbound path.** A client submits through the API (or authenticated SMTP submission on port 587,
[RFC 6409](https://datatracker.ietf.org/doc/html/rfc6409)). Outbound policy checks rate limits and abuse
signals; internal recipients are handed straight to the delivery service; external recipients go to an
outbound queue sharded by destination domain, from which MTAs DKIM-sign, choose an IP pool, and deliver.

```mermaid
sequenceDiagram
    participant S as Sending MTA
    participant E as SMTP edge
    participant D as Directory
    participant R as Reputation
    participant Q as Inbound queue
    participant W as Delivery worker
    participant M as Mailbox store
    S->>E: connect, EHLO, STARTTLS
    E->>R: IP reputation, rate limits
    R-->>E: ok
    S->>E: MAIL FROM sender at example.org
    E->>E: SPF check for envelope domain
    S->>E: RCPT TO alice
    E->>D: lookup alice
    D-->>E: user 42, home region eu
    S->>E: DATA (streamed to staging)
    E->>E: DKIM verify, DMARC alignment, malware scan
    alt DMARC reject policy failed or malware
        E-->>S: 550 rejected
    else acceptable
        E->>Q: durable write, replicated across zones
        Q-->>E: committed
        E-->>S: 250 OK queued
    end
    Q->>W: deliver (at least once)
    W->>W: spam model, filters, thread, dedup check
    W->>M: one mailbox transaction, rows + history
```

## 7. Deep dives

### 7.1 Inbound: authentication and the abuse pipeline

**The 250 rule.** Under [RFC 5321](https://datatracker.ietf.org/doc/html/rfc5321), replying `250` to the
end of DATA transfers responsibility for the message to you. Two consequences shape the pipeline:

1. **Persist before acknowledging.** The message must be durably replicated (across zones) before the
   `250`. A crash after acknowledging and before persisting is silent data loss.
2. **Decide inside the session when you can.** If you accept and later decide to refuse, you must send a
   bounce to the envelope sender — who for spam is usually forged, so your bounce becomes spam to an
   innocent third party ("backscatter"). So: reject in-session (5xx) when confident, and for
   post-acceptance decisions, **file to Spam rather than bounce**.

**Authentication standards.** Three mechanisms work together, and they answer different questions:

| Mechanism | Question it answers | How | Limitation |
|---|---|---|---|
| SPF ([RFC 7208](https://datatracker.ietf.org/doc/html/rfc7208)) | Is this IP allowed to send for the envelope sender's domain? | DNS TXT record listing permitted senders | Checks the envelope domain, not the visible From; breaks on forwarding |
| DKIM ([RFC 6376](https://datatracker.ietf.org/doc/html/rfc6376)) | Was this message signed by domain d=, and is it unmodified? | Signature over selected headers and body; public key in DNS | Says nothing about the visible From unless aligned; mailing lists that modify messages break it |
| DMARC ([RFC 9989](https://datatracker.ietf.org/doc/html/rfc9989), which obsoletes [RFC 7489](https://datatracker.ietf.org/doc/html/rfc7489)) | Does the visible From domain pass SPF or DKIM **in alignment**, and what does its owner want done on failure? | DNS policy (none, quarantine, reject) plus aggregate reporting | Needs SPF or DKIM alignment, so forwarding and mailing lists can break it |
| ARC ([RFC 8617](https://datatracker.ietf.org/doc/html/rfc8617), experimental) | What did authentication look like before an intermediary modified the message? | Intermediaries add signed authentication results | Only as trustworthy as the intermediary |

Treat ARC as a local hint, not a foundation. It never left experimental status, and an IETF working-group
[draft](https://datatracker.ietf.org/doc/draft-ietf-dmarc-arc-to-historic/) in 2026 proposed retiring it; the group
judged that premature and expects the DKIM2 work to take it up. [DKIM2](https://datatracker.ietf.org/doc/draft-ietf-dkim-dkim2-spec/),
which lets each hop sign and describe its changes, was still a draft as of January 2027.

For transport security, receivers and senders use STARTTLS, with MTA-STS
([RFC 8461](https://datatracker.ietf.org/doc/html/rfc8461)) to publish "require TLS for my domain" and
TLS-RPT ([RFC 8460](https://datatracker.ietf.org/doc/html/rfc8460)) for failure reports.

**Layered filtering.** Cheap checks run first and reject the most volume; expensive checks run on less.

| Layer | When | Signals | Cost | Typical action |
|---|---|---|---|---|
| Connection | TCP accept, EHLO | IP reputation, blocklists, connection rate per IP/subnet, reverse DNS | Microseconds (cached) to milliseconds (DNS lookups) | Reject or tarpit (slow down) |
| Envelope | MAIL FROM, RCPT TO | SPF, sender domain age and reputation, unknown recipients (directory harvest attacks) | Milliseconds | 5xx for unknown users and bad actors |
| Content in session | End of DATA | DKIM/DMARC, AV signatures, known-bad URL and attachment hashes, campaign fingerprints | Tens of ms | Reject on DMARC reject policy or malware |
| Classification | After acceptance | ML on content, URLs, sender reputation, user relationship (contact? replied before?) | Tens of ms | Inbox, Spam, or category tab |
| Deep inspection | Risky attachments and links | Sandbox detonation, URL crawling | Seconds to minutes | Hold attachment, warn, or quarantine |
| Retroactive | Minutes to hours later | Campaign-level signals: many users reporting the same fingerprint | Batch | Move already delivered copies from Inbox to Spam (clawback) |
| Personal | At delivery | User filters, blocked senders, "not spam" history | Microseconds | Per-user labels |

The most powerful signal is **cross-user**: a campaign sends the same (or near-same) message to a million
mailboxes in minutes. Fingerprint messages (normalized body hashes, URL sets), aggregate per fingerprint in
a streaming job, and when early recipients report spam, filter the later copies and claw back the earlier
ones. This is why per-user partitioning stops at storage: abuse detection is a global streaming system fed
by every delivery. See [data pipelines](../patterns/data-pipelines.md).

**False positives are the expensive error.** A job offer lost to Spam is worse than one spam message in
the inbox. Let relationship signals (a contact, a thread you replied to) override global verdicts, and
track the "not spam" rate as an SLI beside catch rate.

**Duplicates.** If the connection drops after your durable write but before the sender reads `250`, the
sender retries and the message arrives twice. Keep a per-mailbox dedup key — `(Message-ID, body hash)` —
for a few days; Message-ID alone is not enough, since some senders omit or reuse it.

### 7.2 Mailbox storage: partitions, immutability, labels, threads and dedup

**Immutable message, mutable metadata.** The raw message is never edited. Everything a user changes —
labels, read/starred flags, thread membership, trash — is metadata in the mailbox partition. Benefits:
bodies cache forever, replicate simply, and can be deduplicated; metadata is small enough to keep on fast
storage. Drafts are the one mutable thing, implemented as a chain of immutable versions with a moving
pointer; superseded versions are garbage-collected.

**Labels, not folders.** A message carries a set of label IDs; "Inbox", "Sent", "Spam" and "Trash" are
system labels; folders in IMAP are a projection. The mailbox keeps per-label index rows
(`user_id, label_id, internal_date desc, message_id`) so "list label X newest first" is one range scan, plus
per-label counters (total, unread) updated in the same transaction as the label change. Every change also
writes a history row with the next `history_id` — all inside one single-partition transaction, so sync
can never observe a label change without its history entry (or vice versa).

**Threads.** At delivery, look up the message's `In-Reply-To` and `References` headers in a per-user
`Message-ID → thread_id` index; if found, join that thread. If not, fall back to a normalized subject plus
participants within a time window, or start a new thread. Threads are **per mailbox** — the sender and
recipient may thread the same message differently, which is fine because no cross-user structure exists.

**Byte-exact storage with attachment dedup.** At delivery, parse the MIME tree
([RFC 2045](https://datatracker.ietf.org/doc/html/rfc2045)). Store each large part (say > 64 KB) as a blob
addressed by its SHA-256 hash, and store a **skeleton**: the original header bytes, MIME boundaries and
part encodings, with pointers to blobs. Reassembling the skeleton yields the exact original bytes, so
DKIM verification and IMAP `BODY[]` fetches are unaffected. Identical attachments — the same deck mailed to
a 200-person team — are then stored once.

| Dedup option | Saving | Complexity | Risks |
|---|---|---|---|
| None | 0 | None | Storage grows with every copy |
| Whole-message dedup | Only identical messages (rare: most bulk mail is personalized) | Low | Little benefit |
| **Attachment and large-part dedup by content hash** | Large for team and bulk attachments | Skeleton storage, garbage collection | Cross-user side channels if observable |
| Block-level dedup | Highest | High; fragments reads | Read amplification |

**Garbage collection without reference counts.** Reference counting across billions of mailboxes breaks on
partial failures (a crash between "delete message" and "decrement count" leaks or, worse, double-decrements
and deletes a blob still in use). Prefer **mark-and-sweep**: a periodic job scans mailbox metadata and emits
the set of live blob hashes; blobs absent from the live set *and older than a grace period* are deleted. The
grace period closes the race where a delivery writes a blob before its metadata row exists.

**Dedup as a side channel.** If a user could tell that an upload "completed instantly" or did not consume
quota, they could test whether *someone else* holds a given file. Keep dedup invisible: always charge
logical size to quota, never skip uploads client-side, and keep timings uniform. Organizations with
customer-managed keys get dedup only within their own key domain. See
[security architecture](../operations/security.md).

**Large attachments.** SMTP servers advertise a size limit (`SIZE`,
[RFC 1870](https://datatracker.ietf.org/doc/html/rfc1870)), and base64 encoding inflates binary
attachments by a third, so a 25 MB file is ~33 MB on the wire. Many receivers reject large messages. For
large files, upload to file storage with a resumable session and send a link with access control (see
[file sync](file-sync.md)); the recipient gets a pointer, not bytes. Inbound, the edge streams DATA straight
to staging storage rather than buffering whole messages in memory.

**Retention and legal hold.** User deletion is a state change (Trash, purge after 30 days); purge is where
policy lives. Organization **retention policies** force deletion after N years or require keeping mail for
N years even if the user deletes it (hidden, but retained). **Legal holds** freeze mail for named
custodians or queries, overriding both. The purge job evaluates holds **at purge time**, not delete time,
so a hold placed after a deletion still preserves the message; mark-and-sweep GC then keeps its blobs
alive automatically. Account deletion uses **crypto-shredding** — destroying the mailbox's data keys —
which also makes copies in backups unreadable.

### 7.3 Search and sync

**Search over one user's mailbox.**

| Option | Query latency | Cost | Fit |
|---|---|---|---|
| Scan the mailbox (grep) | Fine for 1K messages, seconds for 100K | No index storage | Small mailboxes only |
| Global inverted index sharded by term | Every query fans out or hits hot terms; must filter by user | Shared, efficient | Wrong shape: users only search their own mail |
| **Per-user inverted index co-located with the mailbox** | One partition per query; small postings lists | ~30% of text size, most of it rarely read | Natural fit |

**Decision:** a per-user index, built incrementally by an indexer consuming the mailbox change stream
(index lag of seconds is acceptable). The index is written as immutable segments (an LSM-style design like
Lucene's; see [search & inverted indexes](../building-blocks/search.md)) stored in the blob store. Most users
search rarely, so search servers load a user's segments on first query and cache them for active users;
cold users pay a slower first query. Operators like `from:`, `has:attachment`, `label:` and date ranges are
answered from metadata fields in the same index. Ranking is mostly recency plus match quality. Deletions
and label changes are applied as tombstones in a newer segment and merged on compaction; purged messages
must disappear from the index too, or search becomes a retention leak.

At 10K–30K queries/s, each touching one user, the index fleet scales like any per-key service: hash users
onto search servers with [consistent hashing](../building-blocks/partitioning.md), replicate hot ones.

**Sync protocols.**

| Protocol | Model | Push | Strengths | Weaknesses |
|---|---|---|---|---|
| POP3 ([RFC 1939](https://datatracker.ietf.org/doc/html/rfc1939)) | Download and (often) delete | No | Trivial | No multi-device state |
| IMAP4 ([RFC 3501](https://datatracker.ietf.org/doc/html/rfc3501), now [IMAP4rev2, RFC 9051](https://datatracker.ietf.org/doc/html/rfc9051)) | Stateful session per folder; per-folder UIDs | IDLE ([RFC 2177](https://datatracker.ietf.org/doc/html/rfc2177)) watches one folder per connection | Universal client support; CONDSTORE/QRESYNC ([RFC 7162](https://datatracker.ietf.org/doc/html/rfc7162)) give efficient resync | Folder model, chatty, long-lived connections, labels map awkwardly |
| JMAP ([RFC 8620](https://datatracker.ietf.org/doc/html/rfc8620), [RFC 8621](https://datatracker.ietf.org/doc/html/rfc8621)) | Stateless JSON over HTTP, state strings for delta sync, batching | Push via event source or web push | Modern, mobile-friendly, standardized | Smaller client ecosystem |
| **Native API with history IDs** | Stateless HTTP, delta sync since `history_id` | Platform push (APNs, FCM) and web streaming connection | Full control; matches the label model; cheap on mobile | Proprietary |

**Decision:** the native API (JMAP-like semantics) for first-party clients, and an IMAP gateway for
everyone else. The sync loop: the client stores `history_id`; a push says "something changed" (it carries
no content — just a nudge, which keeps push small and private); the client calls
`history?start_history_id=...` and applies the delta. If its ID is older than the retained history window
(say 7–30 days), the server says so and the client does a full resync. Because the history row is written in
the same transaction as the change, a client that fetches history can never miss an update, and a lost or
duplicated push is harmless.

```mermaid
sequenceDiagram
    participant DW as Delivery worker
    participant MB as Mailbox store
    participant SY as Sync service
    participant PN as Push provider
    participant APP as Mobile app
    DW->>MB: txn: add message, labels, history 88123011
    MB-->>SY: change event for user 42
    SY->>SY: coalesce events for 1 s per user
    SY->>PN: nudge user 42 devices
    PN->>APP: silent push (no content)
    APP->>SY: GET history since 88123007
    SY->>MB: range scan history rows
    MB-->>SY: changes 88123008 to 88123011
    SY-->>APP: deltas + history_id 88123011
    APP->>APP: apply, store new cursor
```

**The IMAP gateway.** IMAP requires strictly increasing **UIDs per folder** and a `UIDVALIDITY` value that
changes only if UIDs are renumbered. Since folders are labels, the mailbox stores, per label, a
`next_imap_uid` counter and a `(label, uid) → message_id` mapping, assigned in the same transaction that
adds the label. "Copy to folder" is "add label"; "move" is add plus remove; "expunge from folder" is
"remove label". IMAP connections are long-lived and stateful, so the gateway fleet is sized by concurrent
connections (tens of millions of IDLE sessions), and it must drain connections gracefully on deploys, as
in the [chat system](chat-system.md).

### 7.4 Outbound: queues, retries and reputation

**The outbound pipeline.** Submission → policy (per-user rate limits, recipient caps, outbound abuse
classifier for compromised accounts) → DKIM signing with the sender domain's key → outbound queue
partitioned by destination domain → MTA pools. Queuing by destination lets you apply per-destination
concurrency and rate limits, because large receivers throttle senders (temporary `421`/`4xx` replies) and
punish those who push harder.

```mermaid
stateDiagram-v2
    [*] --> Queued
    Queued --> Sending: MTA picks up
    Sending --> Delivered: 250 from receiver
    Sending --> Deferred: 4xx or timeout
    Deferred --> Sending: backoff elapsed
    Deferred --> Bounced: max age about 5 days
    Sending --> Bounced: 5xx permanent
    Bounced --> [*]: DSN to sender
    Delivered --> [*]
```

**Retries.** Temporary failures retry with exponential backoff and jitter for several days, then give up
with a delivery status notification ([RFC 3464](https://datatracker.ietf.org/doc/html/rfc3464)) to the
sender. Retry state lives with the queued message, so an MTA crash only delays delivery. There is a
duplicate window here too: if your MTA's connection breaks after the receiver accepted but before you
read `250`, you will retry and the recipient gets two copies — inherent to SMTP, minimized by short timeouts
on the final reply.

**Reputation is the real capacity limit.** Receivers judge every connection by the sending IP's and DKIM
domain's history: volume patterns, complaint rates, bounce rates, spam-trap hits, authentication. A new IP
with no history that suddenly sends at full volume looks exactly like a spammer.

- **IP warming.** Bring new IPs into service gradually — a small, high-quality share of traffic at first,
  increasing over days to weeks while watching deferral and complaint rates per receiver. Capacity
  planning for outbound therefore has a lead time measured in weeks.
- **Pool separation.** Route traffic classes through different IP pools: person-to-person mail, verified
  transactional mail, and anything that the outbound classifier finds suspicious (a newly compromised
  account blasting phishing). A bad actor then damages only the quarantine pool's reputation, not
  everyone's deliverability.
- **Sizing.** As an assumption, if each IP is kept to ~50 messages/s across receivers to spread reputation
  and stay under throttles, 50K external deliveries/s needs ~1,000 IPs on average and ~3,000 at peak,
  plus warmed spares.
- **Feedback.** Process complaint feedback loops and DMARC aggregate reports; watch receiver dashboards.
- **Bulk-sender rules.** Gmail's [sender guidelines](https://support.google.com/mail/answer/81126) have applied
  since February 2024 to anyone sending more than 5,000 messages a day to Gmail accounts: SPF, DKIM and an
  aligned DMARC record (`p=none` is enough), TLS, one-click unsubscribe for marketing mail
  ([RFC 8058](https://datatracker.ietf.org/doc/html/rfc8058)), and a user-reported spam rate below 0.3%.
  Microsoft's consumer domains require SPF, DKIM and DMARC from high-volume senders too, and refuse failing mail with
  [`550 5.7.515`](https://support.microsoft.com/en-us/outlook/fix-ndr-error-550-5-7-515-in-outlook-com).
  Enforce these at submission, per sending domain, so that a misconfigured tenant fails in your UI and not
  at the receiver.

**Outbound abuse.** Your users' accounts will be compromised. Signals: sudden volume, new recipients,
login from unusual locations, content that matches phishing campaigns. Responses escalate: route to the
quarantine pool, require re-authentication, hold the queue, suspend sending. Protecting outbound reputation
protects every other user's ability to reach anyone.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks first |
|---|---|---|---|
| v1 | 10K mailboxes | Off-the-shelf MTA + IMAP server on one machine with Maildir on local disk, a spam filter plugin | Disk and single-node durability; IMAP server memory with many IDLE connections |
| v2 | 10M mailboxes | Separate SMTP edge, replicated inbound queue, mailbox metadata in a sharded database, bodies in object storage, per-user search index, native API with history IDs | Shard rebalancing of huge mailboxes; spam pipeline becomes the main investment; outbound reputation incidents |
| v3 | 1B mailboxes | Range-partitioned per-user store with automatic splits, attachment dedup with mark-and-sweep GC, global abuse streaming with clawback, cells by user, regional homes with global MX, managed IP pools | Storage cost compounding; compliance features (holds, residency) shaping every data path |

**Multi-region.** Each user is homed to a region (closest, or required by residency); MX records point to
SMTP edges everywhere, and an edge forwards mail for users homed elsewhere over the backbone. If the home
region is down, the edge queues durably and forwards later, or answers `4xx` so the sender retries —
**SMTP's store-and-forward retry is free disaster recovery** for inbound mail. Mailboxes replicate
synchronously across zones and asynchronously to a standby region (RPO of seconds). Users are grouped
into cells of a few million, and failover happens per cell, bounding the blast radius of a bad deploy. See
[multi-region & cells](../patterns/multi-region-cells.md) and [replication](../building-blocks/replication.md).

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Crash between `250` and durable write | Silent message loss | Reconciliation of accepted vs stored counts | Never acknowledge before the replicated queue commit |
| Inbound queue backlog | Delayed delivery | Queue age SLO | Autoscale delivery workers; skip deep inspection for trusted senders under load; tempfail new connections (`4xx`) before the queue overflows |
| Spam wave / new campaign | Spam in inboxes | Report-spam rate spike per fingerprint | Campaign clustering, retroactive clawback, tighter in-session limits for the sending infrastructure |
| False-positive spike after model deploy | Legitimate mail in Spam | "Not spam" rate SLI | Canary models on shadow traffic, fast rollback, relationship-based overrides |
| Duplicate inbound delivery | Two copies in mailbox | Dedup hit metrics | Per-mailbox `(Message-ID, body hash)` dedup window |
| Hot mailbox (bulk importer, 10M messages) | Slow partition, neighbors affected | Per-partition latency | Automatic range splits, per-user rate limits on API and import |
| Blob GC deletes a live blob | Missing attachment | Read errors on blob fetch | Mark-and-sweep with grace period; soft-delete blobs for a further window before physical removal |
| Search index lag | New mail not searchable | Indexer lag per cell | Query falls back to scanning the last few minutes of messages; alert on lag |
| Outbound IP blocklisted | Mail to some providers bounces or is deferred | Deferral and bounce rate per destination and IP | Move traffic to other warmed IPs, find and stop the abusive source, request delisting |
| Home region outage | Users in that region cannot read; inbound would bounce | Regional health | Edges queue or `4xx` inbound; promote standby region per cell |
| Push provider outage | Clients not notified | Provider errors | Clients also poll history on app open; sync is cursor-based, so nothing is lost |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why / when to switch |
|---|---|---|---|
| Partitioning | Per-user key range | Per-message hash | Per-message spreads load but destroys mailbox-local transactions, scans and sync |
| Message model | Immutable message + mutable metadata | Mutable rows | Mutable bodies complicate caching, dedup and legal hold |
| Organization | Labels with folder projection for IMAP | Folders | Folders are simpler if IMAP compatibility is the main goal |
| Post-acceptance spam | File to Spam | Bounce | Bouncing creates backscatter to forged senders |
| Dedup | Attachment-level by content hash, invisible to users | None, or block-level | None is fine at small scale; block-level costs read amplification |
| Search | Per-user index, loaded on demand | Global sharded index | A global index fits cross-user search (enterprise eDiscovery), which is a separate vault system |
| Sync | Native delta API + push nudges, IMAP gateway | IMAP only | IMAP-only is viable for a small provider; mobile battery and labels favor a native API |
| Garbage collection | Mark-and-sweep with grace period | Reference counting | Refcounts are faster to reclaim but fragile under partial failure |

!!! tip "Principal's lens"
    - **The mailbox is the unit of everything.** Storage, transactions, sync, search, quotas, holds,
      migration and even failover operate on mailboxes. Choosing that boundary early makes a billion users
      look like a billion small, independent systems — the most scalable shape there is.
    - **You inherit fixed protocols; design the inside.** SMTP, IMAP and DMARC are not changing for you.
      Respect their contracts exactly (the meaning of `250`, byte-exact messages, monotonic UIDs) and put
      your innovation behind them.
    - **Reputation is infrastructure.** Outbound IPs and domains take weeks to warm and minutes to burn.
      Treat them like capacity: plan, monitor per receiver, isolate risky traffic, and staff an on-call
      for deliverability.
    - **Compliance is a data-path property.** Legal hold and retention cannot be bolted on; they decide
      how deletion, GC, backups and indexes work. A system that deletes immediately cannot honor a hold.
    - **False positives cost trust.** Users forgive spam; they do not forgive a missed interview or
      invoice. Make spam-folder precision an SLO with the same seriousness as availability. See
      [availability, SLIs & SLOs](../foundations/availability-slos.md).

## 11. Interview follow-ups

??? question "When exactly may the server answer 250 to an incoming message, and why does it matter?"
    Only after the message is durably stored with replication, because `250` transfers responsibility to
    you; the sender will discard its copy. Answering earlier risks silent loss on a crash. It also means
    filtering decisions should happen before `250` where possible: after acceptance, rejecting requires a
    bounce to a possibly forged sender (backscatter), so you file to Spam instead.

??? question "SPF passed but the email is still phishing. How?"
    SPF validates the envelope sender's domain against the connecting IP, not the From header the user
    sees. An attacker can pass SPF for their own domain while showing your bank's name in From. DMARC fixes
    this by requiring that SPF or DKIM pass *for a domain aligned with the visible From*, and lets the
    domain owner ask receivers to reject failures. Look-alike domains still pass everything, which is why
    content and URL classification remain necessary.

??? question "How do you implement Gmail-style labels for IMAP clients that expect folders?"
    Each label appears as a folder. Per label, keep a UID counter and a `(label, uid) → message_id` map,
    assigned in the same transaction that adds the label, so UIDs are strictly increasing per folder. Copy
    is add-label, move is add plus remove, expunge removes the label. Changing the mapping scheme requires a
    new `UIDVALIDITY`, which forces clients to resync, so design it once.

??? question "How does a phone stay in sync without draining the battery?"
    No polling and no long-lived connection on mobile: the server sends a silent push nudge (no content)
    through the platform push service, coalesced per user. The app wakes, calls the history endpoint with
    its last `history_id`, and applies the deltas. Lost or duplicate pushes are harmless because the cursor,
    not the push, defines correctness.

??? question "How would you deduplicate attachments safely?"
    Store large MIME parts by content hash and keep a byte-exact skeleton of each message. Reclaim storage
    with mark-and-sweep plus a grace period rather than reference counts. Keep dedup invisible (charge
    logical size to quotas, no client-side skipping) to avoid cross-user side channels, and restrict dedup
    to a single key domain for customers who manage their own keys.

??? question "A user deletes a message that is under legal hold. What happens?"
    It disappears from the user's view (labels removed, moved to Trash, then marked purged from the user's
    perspective), but the purge job checks holds at purge time and keeps the message and its blobs. It
    remains available to authorized eDiscovery search. When the hold is released, normal retention
    applies and GC reclaims it.

??? question "How would you add end-to-end encryption?"
    With S/MIME or OpenPGP, bodies are encrypted on the client, so the server stores ciphertext: server-side
    search, spam content classification, attachment dedup and previews stop working for those messages.
    Headers needed for routing stay visible. Search moves to the client (a local index), and abuse
    detection relies on metadata and reputation. It is a product trade-off, typically opt-in for consumers
    and policy-driven for enterprises.

??? question "Your outbound mail to one large provider starts getting deferred. How do you respond?"
    Look for what changed: a compromised account blasting spam, an unwarmed IP, a broken DKIM rotation.
    Slow down to that destination, move risky traffic to the quarantine pool, stop the source, and let
    reputation recover. Never push harder; receivers punish it.

## References

- IETF, [RFC 5321: Simple Mail Transfer Protocol](https://datatracker.ietf.org/doc/html/rfc5321) and [RFC 5322: Internet Message Format](https://datatracker.ietf.org/doc/html/rfc5322).
- IETF, [RFC 7208: SPF](https://datatracker.ietf.org/doc/html/rfc7208), [RFC 6376: DKIM](https://datatracker.ietf.org/doc/html/rfc6376), [RFC 9989: DMARC](https://datatracker.ietf.org/doc/html/rfc9989) (obsoletes [RFC 7489](https://datatracker.ietf.org/doc/html/rfc7489)), [RFC 8617: ARC](https://datatracker.ietf.org/doc/html/rfc8617).
- IETF, [RFC 8461: MTA-STS](https://datatracker.ietf.org/doc/html/rfc8461), [RFC 8460: SMTP TLS Reporting](https://datatracker.ietf.org/doc/html/rfc8460), [RFC 8058: One-click unsubscribe](https://datatracker.ietf.org/doc/html/rfc8058).
- IETF, [RFC 9051: IMAP4rev2](https://datatracker.ietf.org/doc/html/rfc9051), [RFC 7162: CONDSTORE and QRESYNC](https://datatracker.ietf.org/doc/html/rfc7162), [RFC 8620: JMAP](https://datatracker.ietf.org/doc/html/rfc8620), [RFC 8621: JMAP for Mail](https://datatracker.ietf.org/doc/html/rfc8621).
- Google, [Gmail API synchronization guide](https://developers.google.com/workspace/gmail/api/guides/sync) and [push notifications](https://developers.google.com/workspace/gmail/api/guides/push).
- Google, [Email sender guidelines](https://support.google.com/mail/answer/81126).
- Related on this site: [Bigtable](../papers/bigtable.md), [Search & inverted indexes](../building-blocks/search.md), [Queues, pub/sub & logs](../building-blocks/messaging.md), [Notification system](notification-system.md), [Chat system](chat-system.md), [File sync](file-sync.md), [Rate limiting](../building-blocks/rate-limiting.md), [Security architecture](../operations/security.md).
