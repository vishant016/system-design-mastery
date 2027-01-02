# Design a Notification System

!!! abstract "The problem in one minute"
    Many internal services need to tell users things: a one-time passcode, an order update, a friend's
    comment, a marketing campaign to 100 million people. A notification platform accepts these
    requests, decides whether and how to deliver each one (user preferences, opt-outs, quiet hours,
    frequency caps), renders it for each channel, and delivers it through third-party providers
    (Apple Push Notification service, Firebase Cloud Messaging, SMS gateways, email services) and an
    in-app inbox. The hard parts are not sending; they are **not sending** (duplicates, spam, the wrong
    time zone, an opted-out user), isolating urgent traffic from bulk traffic, surviving flaky and
    rate-limited providers, and tracking what actually happened to each message.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
|---|---|---|
| Channels? | Mobile push (iOS via APNs, Android via FCM), SMS, email, in-app inbox with real-time badge | Per-channel workers and providers |
| Who sends? | Internal services (transactional and social) and a campaign tool for marketing | Platform API plus campaign fan-out |
| Volume? | ~2 billion notifications/day across channels; 500M users, ~1.5 devices each | Throughput and storage |
| Broadcasts? | Yes, campaigns up to 100M recipients, ideally delivered within an hour | Fan-out design |
| Latency? | Security codes (OTP) within seconds; social within a minute; marketing within hours | Priority classes |
| Delivery guarantee? | At least once to the provider, with deduplication so users do not see duplicates | Idempotency design |
| Preferences? | Per user, per category, per channel; legally required opt-outs for email and SMS | Preference service on the hot path |
| Scheduling? | "Send at 9 a.m. in the user's local time"; quiet hours | Time-zone-aware scheduler |
| Tracking? | Sent, delivered (where providers report it), opened, clicked, bounced | Event pipeline |

## 2. Requirements

**Functional**

- Send a notification to one user, a list of users, or a segment, using a template and parameters.
- Respect preferences, opt-outs, quiet hours and frequency caps.
- Route to the best channel(s) per notification category, with fallback (push fails, send SMS for OTP).
- Schedule for a time, optionally in each user's time zone.
- In-app inbox: list, mark read, unread badge count, real-time updates.
- Track delivery status and engagement; expose it to senders.

**Non-functional**

- OTP and security notifications: p99 end-to-end platform latency under 5 seconds to the provider.
- Bulk traffic must never delay critical traffic.
- No duplicates visible to users for the same logical notification (best effort, near zero).
- Availability: the send API 99.99%; degraded channels must not block others.
- Auditable: for any user, answer "what did we send them and why?"

**Out of scope**

- Building our own SMS or email delivery infrastructure (we use providers).
- Content authoring UI and campaign analytics dashboards beyond event export.

## 3. Back-of-the-envelope estimates

**Throughput.** 2 billion notifications/day:

$$
\frac{2 \times 10^9}{10^5 \text{ s}} = 20{,}000/\text{s average}, \approx 60{,}000/\text{s peak}
$$

Suggested channel split: push 1.2B/day, in-app 500M, email 280M, SMS 20M.

**Push fan-out.** Each push targets ~1.5 devices: \( 1.2 \times 10^9 \times 1.5 = 1.8 \times 10^9 \)
provider requests/day, about 18K/s average and 50K/s+ at peak. That exceeds the default FCM quota of
600,000 messages per minute (10K/s) per project, so a
[quota increase](https://firebase.google.com/docs/cloud-messaging/throttling-and-quotas) is a launch
dependency: Firebase asks for at least 15 days' notice for larger raises.

**Campaign burst.** 100M recipients in one hour on top of normal load:

$$
\frac{10^8}{3{,}600 \text{ s}} \approx 28{,}000 \text{ notifications/s}
$$

So a big campaign alone roughly doubles average load. Campaigns must be throttled and scheduled around
peaks, not fired all at once.

**SMS cost.** SMS is priced per message by providers and varies widely by country; assuming roughly
one US cent per message for illustration, 20M SMS/day is on the order of $200K/day, or ~$70M/year. That
single number explains why SMS is reserved for OTP and critical alerts, and why a bug that duplicates
SMS is a finance incident, not just a user-experience bug.

**Storage.**

- Notification records (ID, user, template, params, per-channel status): ~1 KB each.
  \( 2 \times 10^9 \times 1 \text{ KB} = 2 \text{ TB/day} \); keep 30 days hot (60 TB), archive the rest.
- Delivery and engagement events: ~4 per notification x 200 B = 1.6 TB/day into the analytics store.
- In-app inbox: 500M/day x ~500 B = 250 GB/day; keep 90 days per user (~22 TB) with per-user caps.
- Device tokens: 750M devices x ~300 B = 225 GB. Preferences: 500M users x ~1 KB = 500 GB. Both fit a
  replicated KV store with a cache in front.

**Preference lookups.** Every notification needs preferences and device tokens: 60K/s peak reads, each a
point lookup by user. With an in-memory cache (90%+ hit rate), the backing store sees a few thousand
reads/s.

## 4. API design

```http
POST /v1/notifications
Idempotency-Key: order-981274-shipped
Content-Type: application/json

{
  "category": "order_updates",              // drives preferences, priority, caps
  "recipients": { "user_ids": ["u_123"] },  // or { "segment_id": "seg_spring_promo" }
  "template": { "id": "order_shipped", "version": 7,
                "params": { "order_id": "981274", "eta": "2026-12-28" } },
  "channels": ["push", "in_app", "email"],  // optional override; default from category policy
  "schedule": { "at": "2026-12-27T09:00:00", "timezone": "recipient" },  // optional
  "ttl_seconds": 86400,                     // do not deliver after this
  "collapse_key": "order-981274"            // newer replaces older on the device
}

202 Accepted
{ "notification_id": "ntf_7281937465012345856", "status": "accepted" }
```

```http
GET  /v1/notifications/{id}                     -> per-recipient, per-channel status
GET  /v1/users/{user_id}/inbox?cursor=...       -> in-app inbox page
POST /v1/users/{user_id}/inbox/read             { "ids": [...] }
PUT  /v1/users/{user_id}/preferences            { "marketing": { "email": false, "push": true } }
POST /v1/devices                                { "user_id", "platform": "ios", "token", "app_version" }
```

The send API is asynchronous (`202`): the caller gets an ID and checks status or subscribes to status
events. A synchronous API that waits for provider responses would couple every producer to the slowest
provider.

## 5. Data model

| Entity | Key | Notable fields | Store |
|---|---|---|---|
| `notification` | `notification_id` | category, sender, template ref, params, schedule, ttl, created_at | Wide-column / KV, partitioned by ID |
| `idempotency` | `(sender, idempotency_key)` | notification_id, expires_at (72 h) | KV with TTL, conditional insert |
| `delivery` | `(notification_id, user_id, channel, device_id)` | state, provider, provider_message_id, attempts, timestamps | Wide-column, partitioned by notification or user |
| `send_ledger` | `(notification_id, user_id, channel, device_id)` | sent_at | KV with conditional write; dedup guard |
| `user_prefs` | `user_id` | per-category per-channel flags, quiet hours, timezone (IANA name), locale | KV + cache |
| `device` | `(user_id, device_id)` | platform, token, app_version, last_seen, status | KV + cache; secondary index on token |
| `template` | `(template_id, version, locale, channel)` | subject, body, variables schema | Relational (low volume, needs review workflow) |
| `inbox_item` | `(user_id, created_at desc)` | notification_id, rendered title and body, read flag | Wide-column partitioned by user |
| `suppression` | `(channel, address)` | reason (bounce, complaint, STOP reply), since | KV; checked before email and SMS |

Templates are versioned and immutable once published: a notification references `(template_id,
version)`, so the audit trail can always reproduce what the user saw.

## 6. High-level design

```mermaid
flowchart LR
    SVC["Internal services"] --> API["Notification API<br/>auth, validation, idempotency"]
    CAMP["Campaign tool"] --> SEG["Segment expander<br/>chunked user lists"]
    SEG --> API
    API --> SCH["Scheduler<br/>time buckets, time zones"]
    API --> Q[["Priority topics<br/>critical, high, normal, bulk"]]
    SCH --> Q
    Q --> ORCH["Orchestrator<br/>prefs, caps, dedup, render, route"]
    ORCH <--> PREF[("Prefs, devices, suppression<br/>KV plus cache")]
    ORCH --> CQ[["Per-channel queues"]]
    CQ --> PUSH["Push workers"]
    CQ --> SMS["SMS workers"]
    CQ --> MAIL["Email workers"]
    CQ --> INAPP["In-app writer"]
    PUSH --> APNS["APNs and FCM"]
    SMS --> SMSP["SMS providers A and B"]
    MAIL --> ESP["Email providers"]
    INAPP --> INBOX[("Inbox store")]
    INAPP --> RT["Realtime gateway<br/>WebSocket badge update"]
    APNS -.->|"responses"| TRK["Tracking pipeline"]
    SMSP -.->|"delivery webhooks"| TRK
    ESP -.->|"bounces, opens"| TRK
```

**Accept.** The API authenticates the sender, checks its quota, enforces idempotency with a conditional
insert on `(sender, idempotency_key)`, persists the notification, and publishes it to the topic for its
priority class (or hands it to the scheduler if it is for later). It returns `202`.

**Orchestrate.** Orchestrator workers consume per priority. For each recipient they load preferences,
devices and suppression entries (cached), drop the notification for channels the user opted out of,
apply frequency caps and quiet hours (deferring if needed), check TTL, collapse or digest duplicates,
render the template per channel and locale, and emit one message per channel per device to channel
queues.

**Deliver.** Channel workers call providers with tight timeouts, record outcomes, retry transient
failures, fail over between providers where safe, and update device tokens on permanent errors.

**Track.** Provider responses, webhooks (SMS delivery reports, email bounces and complaints) and client
events (push opened, inbox read) flow into a tracking pipeline that updates delivery state and feeds
analytics.

```mermaid
sequenceDiagram
    participant S as Order service
    participant A as Notification API
    participant Q as Priority topic
    participant O as Orchestrator
    participant P as Prefs cache
    participant L as Send ledger
    participant W as Push worker
    participant X as APNs
    S->>A: POST /v1/notifications (Idempotency-Key)
    A->>A: insert idempotency key if absent
    A->>Q: publish to high-priority topic
    A-->>S: 202 notification_id
    Q->>O: consume
    O->>P: prefs, devices, quiet hours for u_123
    P-->>O: push on, 2 iOS devices, not in quiet hours
    O->>O: render template v7 in user locale
    O->>W: 2 push messages (one per device)
    W->>L: conditional insert (ntf, u_123, push, dev1)
    L-->>W: inserted (first attempt)
    W->>X: send with collapse id and expiration
    alt accepted
        X-->>W: 200
        W->>W: mark sent
    else token no longer valid
        X-->>W: 410 Unregistered
        W->>P: mark device token inactive
    else transient error
        X-->>W: 503
        W->>Q: requeue with backoff and jitter
    end
```

## 7. Deep dives

### 7.1 Priority classes and isolation

If a 100M-recipient campaign and a password-reset code share a queue, the code waits behind the
campaign. Isolation has to exist at every layer, not just the first queue:

| Class | Examples | Target latency | Isolation |
|---|---|---|---|
| Critical | OTP, security alerts, fraud warnings | Seconds | Dedicated topic, dedicated orchestrator and channel worker pools, reserved provider capacity |
| High | Transactional: order shipped, payment received, ride arriving | Under a minute | Own topic and pools |
| Normal | Social: comments, likes, mentions | Minutes | Shared pool, digestible |
| Bulk | Marketing campaigns, newsletters | Hours | Own pool, throttled, paused automatically under pressure |

Weighted consumption is not enough on its own: provider rate limits are shared. Reserve part of each
provider's throughput (for example, SMS sender capacity) for critical traffic, and let bulk use only what
is left. When the system is under pressure, shed bulk first (see
[resilience patterns](../patterns/resilience.md)).

### 7.2 Preferences, opt-outs and compliance

Preferences are evaluated at send time, not at request time, because a scheduled notification must
respect an opt-out that happened after it was scheduled.

- **Hierarchy:** global channel switches (all email off) override category settings, which override
  defaults per category. Some categories (security, legally required transactional messages) cannot be
  disabled on every channel; make that explicit in the category definition, not in code paths.
- **Suppression lists** are separate from preferences: hard bounces, spam complaints and SMS `STOP`
  replies suppress an address regardless of what the user's settings say, until re-verified.
- **One-click unsubscribe** in marketing email via the `List-Unsubscribe` and `List-Unsubscribe-Post`
  headers ([RFC 8058](https://www.rfc-editor.org/rfc/rfc8058)); major mailbox providers now expect this
  from bulk senders, along with SPF, DKIM and DMARC and a spam-complaint rate under 0.3% (see Google's
  [email sender guidelines](https://support.google.com/mail/answer/81126); Yahoo and Microsoft have similar
  rules). Mail that fails them can be rejected outright, not just filed as spam.
- **Consent records:** store when and how consent was given for SMS and marketing email; anti-spam and
  telemarketing laws in many countries require proof and honoring opt-outs promptly (in the US, FCC rules
  allow at most 10 business days for calls and texts; aim for minutes).
- **Caching:** preferences are read at 60K/s and change rarely, so cache aggressively, but invalidate on
  change (publish an event) rather than waiting for TTL. An opt-out that takes an hour to apply is a
  compliance problem.

### 7.3 Idempotency and deduplication

There are three different kinds of duplicates; each needs its own mechanism.

1. **Duplicate requests** (a producer retries after a timeout). The API stores `(sender, idempotency_key)`
   with a conditional insert and returns the original `notification_id` on repeats. Keep keys for at least
   the producer's maximum retry window (72 hours here).
2. **Duplicate processing** (the queue redelivers after a worker crash; queues are at-least-once). Before
   calling a provider, the worker does a conditional insert into the **send ledger** keyed by
   `(notification_id, user_id, channel, device_id)` with state `attempting` and a timestamp, and updates
   it to `sent` once the provider accepts (or deletes it on a clear, retryable failure such as a `503`).
   If a `sent` row exists, skip. If an `attempting` row is younger than the provider call timeout, another
   worker is still in flight (a redelivery overlapping a slow worker); requeue rather than send. The gap:
   if a worker crashes *after* the provider accepted but before recording `sent`, the retry finds a stale
   `attempting` row and cannot know the outcome. For that case prefer provider-side dedup where it exists (collapse identifiers make a repeated push replace rather
   than stack on the device) and otherwise accept a rare duplicate for push, but not automatically for
   SMS: re-sending an SMS whose first attempt is in an unknown state requires checking the provider's
   message status API first.
3. **Semantically duplicate content** (ten "X liked your photo" in a minute). The orchestrator collapses
   them: hold normal-priority social notifications for a short window per user and category, then send a
   digest ("X and 9 others liked your photo"), and use collapse keys so the device shows only the latest.

See [distributed transactions](../distributed/distributed-transactions.md) for why exactly-once delivery to
an external system is not achievable in general, and why idempotency plus a ledger is the practical answer.

### 7.4 Rate limiting and frequency caps per user

Users who get too many notifications disable them all or uninstall the app. Caps protect the long-term
value of the channel:

- Per user per category per period: at most 3 marketing pushes per day, 1 promotional SMS per week.
- Per user global: at most N pushes per hour across categories, excluding critical.
- Quiet hours in the user's local time: defer non-critical notifications until the window ends (and drop
  them if their TTL expires first).

Implement caps with counters in a fast store (per-user sliding windows; see
[rate limiting](../building-blocks/rate-limiting.md) and the [rate limiter](rate-limiter.md) case study).
The cap check and counter increment happen in the orchestrator after preference filtering, so suppressed
notifications do not consume budget.

There is also outbound rate limiting toward providers: FCM returns `429` above a per-project quota, APNs
returns `429` when one device token gets too many requests, SMS throughput is limited per sender number or short code, and email providers throttle new IPs
and domains. Each channel worker pool runs a token bucket per provider account and per sender identity.

### 7.5 Retries and provider failover

Classify every provider response; the right reaction depends on the class.

| Class | Examples | Action |
|---|---|---|
| Success | APNs `200`, FCM success, SMS accepted | Mark sent; wait for delivery receipt where available |
| Permanent, recipient | APNs `410`, FCM `404 UNREGISTERED`, email hard bounce, invalid phone number | Do not retry; deactivate token or add to suppression list. APNs sends a timestamp with `410`: keep the token if the app re-registered it after that time |
| Permanent, request | Payload too large, bad template | Do not retry; alert the sender (it is a bug) |
| Throttled | HTTP `429`, provider-specific quota errors | Retry after the indicated delay; slow the token bucket |
| Transient | `5xx`, timeouts, connection resets | Retry with exponential backoff and jitter, within TTL |

**Failover** between providers (SMS provider A to B, email provider X to Y) is driven by health: track
error rate and latency per provider and region, open a circuit breaker on sustained failures, and route
new traffic to healthy providers. Two cautions:

- **Timeouts are ambiguous.** A request that timed out may have been delivered. Failing over immediately
  to a second SMS provider risks two identical OTP messages. For OTP that is tolerable (the codes are the
  same); for paid marketing SMS it costs money. Fail over on clear failures immediately, on timeouts only
  after checking status or for idempotent-tolerant categories.
- **Failover capacity must be real.** A second provider that has never carried 100% of traffic will
  throttle you the day you need it. Keep a meaningful share of traffic flowing through every provider
  continuously so capacity and configuration are proven.

### 7.6 Scheduling and time zones

"Send at 9:00 a.m. local time" for a global campaign means many send waves across the day: time zones span
from UTC-12 to UTC+14 and include half-hour and 45-minute offsets.

- Store each user's IANA time zone name (`Europe/Berlin`), never a fixed offset: offsets change with
  daylight saving time and with law.
- The **segment expander** groups recipients by time zone and computes each group's UTC send time. For
  user-local scheduling of a 100M campaign, that produces a few dozen waves, which also spreads the load
  naturally. Offset each wave a few minutes from the hour and ramp it up: everyone sends at 9:00 sharp, and
  FCM's [scaling guide](https://firebase.google.com/docs/cloud-messaging/scale-fcm) asks senders to avoid the
  two minutes around each hour mark and to ramp over at least 60 seconds.
- The **scheduler** stores due items in time buckets (for example, a table partitioned by due minute, or
  a delay queue). Pollers claim the current bucket with a lease, publish items to the priority topics, and
  mark the bucket done. This is the same shape as the [distributed job scheduler](job-scheduler.md).
- **DST edge cases:** 2:30 a.m. may not exist (spring forward) or may happen twice (fall back). Pick a
  rule (next valid time; first occurrence) and test it.
- **Late or catch-up delivery:** if the scheduler falls behind, items past their TTL are dropped rather
  than sent late (a "lunch deal" push at midnight is worse than none).

### 7.7 Delivery tracking

States progress per channel and device:

```mermaid
stateDiagram-v2
    [*] --> Accepted
    Accepted --> Suppressed: opted out or capped
    Accepted --> Scheduled: future send time
    Scheduled --> Queued: due
    Accepted --> Queued: immediate
    Queued --> Sent: provider accepted
    Queued --> Failed: permanent error or TTL expired
    Sent --> Delivered: delivery receipt
    Sent --> Bounced: bounce or undeliverable
    Delivered --> Opened: client event
    Opened --> Clicked: link click
    Suppressed --> [*]
    Failed --> [*]
    Clicked --> [*]
```

What each channel can actually tell you:

- **Push:** the provider accepting a request does not mean the device displayed it. Use a client-side
  acknowledgment from the app (on receipt where the OS allows, and on open) as the delivery signal.
- **SMS:** carriers return delivery reports through the provider's webhooks, with varying reliability by
  country.
- **Email:** bounces and complaints come back through provider webhooks or feedback loops; "opens" based
  on tracking pixels are unreliable because many mail clients prefetch or block images.

All of these are events written to a log and aggregated by a stream processor into per-notification and
per-campaign counters (see [data pipelines](../patterns/data-pipelines.md)). Webhooks must be idempotent
and verified (signatures), since providers retry them.

### 7.8 Fan-out for broadcast campaigns

A campaign to 100M users is a batch job disguised as a notification:

1. **Snapshot the segment.** Evaluate the segment query against the user data warehouse at a defined
   time and write recipient IDs to chunked files (for example, 10,000 users per chunk). Snapshotting makes
   the campaign reproducible and resumable.
2. **Process chunks as jobs.** Each chunk becomes a job on the bulk topic. Workers expand a chunk into
   per-user notifications, reusing the normal orchestrator path so preferences, caps and suppression all
   apply. Progress is tracked per chunk, so a crash restarts only unfinished chunks.
3. **Throttle at the campaign level.** Cap the campaign's send rate (for example, 30K/s) to protect
   providers and leave headroom for other traffic.
4. **Protect your own backend from the response.** 100M pushes sent in ten minutes can bring tens of
   millions of users into the app at once, a self-inflicted thundering herd on your API and databases.
   Spread sends over the target window and coordinate big campaigns with capacity planning (see
   [capacity, performance and cost](../operations/capacity-cost.md)).
5. **Kill switch.** A wrong-audience or wrong-content campaign must be stoppable within seconds: workers
   check a campaign status flag before each chunk and before each provider call.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks next |
|---|---|---|---|
| v1 | 1M notifications/day | Each service calls providers directly from a shared library | Duplicated logic, no global preferences, no visibility |
| v2 | 50M/day | Central service with one queue, preferences, templates, retries | Campaigns delay transactional messages; provider outages cascade |
| v3 | 2B/day | Priority topics and pools, orchestrator, send ledger, provider failover, scheduler, tracking pipeline | Campaign spikes on backend; preference cache invalidation lag |
| v4 | Global, multi-region | Regional deployments near users and providers, data residency for user data, campaign capacity planning, ML-driven send-time and channel optimization | Cross-region consistency of preferences and suppression |

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| APNs or FCM degraded | Push delays | Provider error rate and latency per pool | Retry with backoff within TTL; for critical categories fall back to SMS |
| SMS provider outage | OTP failures, logins blocked | Provider health checks, OTP success rate | Circuit breaker, failover to secondary provider with proven capacity |
| Campaign floods the system | Transactional latency rises | Per-class queue lag | Separate pools, reserved provider capacity, automatic bulk pause |
| Duplicate sends after crash | Users annoyed; SMS cost | Duplicate rate from ledger audits and user reports | Idempotency keys, send ledger, collapse keys, careful failover on timeouts |
| Stale preferences cache | Messages sent to opted-out users | Compliance audits, complaint rate | Event-driven invalidation, short TTL as backstop |
| Wrong campaign audience or content | Mass incident, possibly legal | Real-time send monitoring, seed-list previews | Approval workflow, test sends, kill switch, gradual ramp |
| Scheduler stuck or behind | Late notifications | Due-but-unsent backlog age | Leased buckets with takeover, TTL drop, catch-up with rate limits |
| Device token churn | Wasted sends, provider throttling | Unregistered error rate | Deactivate on permanent errors, refresh tokens on app start, drop tokens unseen for months ([FCM expires](https://firebase.google.com/docs/cloud-messaging/manage-tokens) Android tokens after 270 inactive days) |
| Email domain reputation damage | Mail goes to spam for all users | Bounce and complaint rates, inbox placement tests | Suppression lists, separate sending domains for marketing vs transactional, warm-up |
| Webhook storms from providers | Tracking pipeline overload | Ingestion lag | Buffer webhooks into a log, process asynchronously, idempotent handlers |

## 10. Trade-offs and alternatives

- **Central platform vs per-team integrations:** central gives consistent preferences, compliance and
  dedup; the cost is a shared dependency that must be extremely reliable and a team that owns it.
- **Synchronous vs asynchronous API:** asynchronous decouples senders from providers; senders that need
  "did it send?" use status callbacks.
- **Evaluate preferences at send time vs at request time:** send time is correct for scheduled and
  deferred messages; it costs a lookup per recipient (cached).
- **Exact vs approximate dedup:** a ledger gives near-exact dedup at the cost of a write per message;
  collapse keys and digests handle the human-perceived duplicates more cheaply.
- **Build vs buy:** managed notification services and customer-engagement platforms cover much of this.
  Build when volume, cost (especially SMS), compliance or product differentiation justify a team.

!!! tip "Principal's lens"
    - **The most important feature is restraint.** Notification fatigue destroys the channel; caps,
      digests and relevance matter more to long-term engagement than delivery speed. Measure opt-out and
      uninstall rates alongside sends.
    - **Isolation is a design property, not a queue property.** Priority must hold through orchestrators,
      worker pools, provider quotas and sender identities, or the bulk tier will find a shared bottleneck.
    - **SMS is a cost center with a security role.** Watch for SMS pumping fraud (attackers triggering OTPs
      to premium numbers they profit from): rate-limit OTP by phone number prefix and country, and alert on
      unusual destinations.
    - **Campaigns are capacity events.** A big push can generate more backend traffic than your daily peak.
      Treat large campaigns like launches, with capacity review and a ramp.
    - **Auditability pays off in every incident and every regulator question.** Keep immutable template
      versions and per-recipient decision logs ("suppressed: quiet hours").

## 11. Interview follow-ups

??? question "How do you guarantee a user never gets the same notification twice?"
    You cannot guarantee it with external providers, because a timeout leaves the outcome unknown. You make
    it rare: idempotency keys at the API, a send ledger with conditional writes before each provider call,
    collapse keys so the device replaces repeats, and status checks before re-sending SMS in an unknown
    state.

??? question "How do you deliver a time-sensitive OTP when push is unreliable?"
    First ask whether you need an SMS code at all. Passkeys and authenticator apps remove the delivery problem
    and the cost, and NIST's 2025 guidelines
    ([SP 800-63B-4](https://pages.nist.gov/800-63-4/sp800-63b.html)) class SMS and voice codes as a restricted
    authenticator because of SIM-swap and interception risk. Keep SMS as a fallback.

    Send OTP through the critical class with reserved capacity, primarily by SMS (or push if the user has a
    verified app session and you support in-app codes), with a short TTL. If the first channel fails
    clearly, fall back to another; let the user request a resend after a delay rather than auto-sending
    many.

??? question "How would you implement 'send at 9 a.m. local time' for 100M users?"
    Expand the segment once, group users by IANA time zone, compute UTC send times per group, and schedule
    each group as a wave in a time-bucketed scheduler. Each wave is chunked and throttled. Users whose time
    zone is unknown get a default based on their country or a fallback time.

??? question "The email provider starts rejecting 30% of messages. What do you do?"
    Determine whether it is the provider (outage, throttling) or you (reputation: high bounce or complaint
    rates). For an outage, fail over to a second provider. For reputation, pause bulk email, keep
    transactional on a separate domain and IP pool, clean lists via suppression, and investigate the
    campaign that caused it.

??? question "How is the in-app inbox different from push?"
    It is a durable, queryable store you own: a per-user, time-ordered partition with read state and an
    unread counter. Real-time updates go through the app's WebSocket connection when the user is online;
    otherwise the inbox is fetched on app open. Push is fire-and-forget through a third party with no
    history.

??? question "How do you test changes to this system safely?"
    Template rendering tests per locale, preference-evaluation unit tests from a table of cases, shadow
    evaluation of new routing rules against real traffic (log decisions, do not send), seed lists of
    internal recipients for every campaign, and gradual ramps with automatic pause on anomaly.

??? question "How would you add WhatsApp or another messaging channel?"
    Add a channel adapter: a worker pool with its own provider client, error classification, rate limits,
    templates (often pre-approved templates are required by the channel), and preferences entries. The
    orchestrator's routing policy decides when to use it. The rest of the pipeline is unchanged, which is
    the payoff of the channel-queue design.

## References

- Apple: [Sending notification requests to APNs](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns)
  and the [User Notifications documentation](https://developer.apple.com/documentation/usernotifications).
- Firebase Cloud Messaging: [documentation](https://firebase.google.com/docs/cloud-messaging),
  [throttling and quotas](https://firebase.google.com/docs/cloud-messaging/throttling-and-quotas) and
  [sending at scale](https://firebase.google.com/docs/cloud-messaging/scale-fcm).
- [RFC 8030: Generic Event Delivery Using HTTP Push](https://www.rfc-editor.org/rfc/rfc8030) — the Web Push protocol.
- [RFC 8058: One-Click Unsubscribe for email](https://www.rfc-editor.org/rfc/rfc8058).
- Google: [Email sender guidelines](https://support.google.com/mail/answer/81126).
- Amazon SES: [email deliverability concepts](https://docs.aws.amazon.com/ses/latest/dg/send-email-concepts-deliverability.html).
- [Amazon Builders' Library: Avoiding insurmountable queue backlogs](https://aws.amazon.com/builders-library/avoiding-insurmountable-queue-backlogs/).
- [Amazon Builders' Library: Timeouts, retries and backoff with jitter](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/).
- Related pages: [messaging](../building-blocks/messaging.md), [rate limiting](../building-blocks/rate-limiting.md),
  [event-driven architecture](../patterns/event-driven.md), [resilience patterns](../patterns/resilience.md),
  [chat system](chat-system.md), [distributed job scheduler](job-scheduler.md).
