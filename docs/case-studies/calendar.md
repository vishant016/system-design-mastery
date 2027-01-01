# Design a Calendar & Scheduling Service (Google Calendar-like)

!!! abstract "The problem in one minute"
    Users create events, invite other people, see each other's free and busy time, book meeting
    rooms, get reminders, and sync all of it to phones and desktop clients that may be offline for
    days. The request rates are moderate. The difficulty is in the data: a weekly meeting is **one
    rule that produces an unbounded number of instances**, some of which are moved, cancelled or
    split off into a new series; each instance is a **wall-clock time in a time zone whose rules a
    government can change next month**; each meeting exists as an organizer's copy and one copy per
    attendee, inside and outside your system, and those copies must converge; reminders cluster on
    the same few seconds of every hour; and a room must never be booked twice. Get the model right and
    the rest is ordinary distributed-systems work. Get it wrong and the bugs show up twice a year, on
    the DST weekends.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
|---|---|---|
| Consumer, enterprise, or both? | Both: personal accounts and organizations (domains) with rooms and directory | Rooms, domain-wide sharing policies, group invites |
| Users? | 100 million monthly, 30 million daily active | Load and storage estimates |
| Recurring events? | Yes, full RFC 5545 recurrence rules, exceptions and "this and following" edits | The central modelling problem |
| Time zones? | Users and events in any IANA zone; all-day and floating events | Storage format and DST handling |
| External invitations? | Yes, to and from other calendar systems by email (iTIP/iMIP) | Interoperability, copies we do not control |
| Clients? | Web, mobile apps, and third-party clients via CalDAV and a REST API | Sync protocol and conflict handling |
| Free/busy? | Within an organization by default; across organizations only if shared | Privacy model |
| Rooms and resources? | Yes, with auto-accept and no double booking | Strong consistency on a small part of the data |
| Reminders? | Push, email and in-app; per event, per user | The hour-boundary spike |
| Largest meeting? | Up to 20,000 attendees (company all-hands); typical 2-8 | Fan-out design |

## 2. Requirements

**Functional**

- Create, update and delete single and recurring events; edit one instance, all instances, or this
  and following instances.
- Invite attendees (internal users, groups, external email addresses, rooms); attendees respond
  yes/no/maybe; the organizer sees responses.
- Query free/busy for a set of people and rooms over a window; suggest times.
- Reminders per event and per user through push, email and in-app channels.
- Share calendars with users, groups or the whole domain at a chosen access level.
- Sync with first-party clients and third-party clients (CalDAV), including offline edits.

**Non-functional**

- Calendar view load: p99 under 200 ms for a week view.
- Writes are durable once acknowledged; an event is never lost or duplicated by retries.
- **No room double-booking**, ever (strong consistency per room).
- Attendee copies converge with the organizer's copy within seconds internally; external copies are
  eventually consistent by nature.
- Reminders fire no earlier than scheduled and within 30 s after (push) or 2 minutes (email), including
  at the top of the hour.
- Availability 99.95% for reads and writes; sync clients tolerate short outages.
- Correct local times across DST transitions and after time zone database updates.

**Out of scope**

- Video conferencing (see [video conferencing](video-conferencing.md)), task lists, booking pages
  for the public (appointment scheduling), and calendar search and AI scheduling assistants, except
  where they consume free/busy.

## 3. Back-of-the-envelope estimates

Using 1 day ≈ 10⁵ s and peak ≈ 3× average (see
[back-of-the-envelope estimation](../foundations/estimation.md)). All usage numbers are assumptions
for this design, not figures for any real product.

**Writes.** 30 million daily users × 4 writes/day (create, edit, respond):

$$
\frac{3 \times 10^7 \times 4}{10^5} = 1{,}200 \text{ writes/s average},\ \approx 3{,}600/\text{s peak}
$$

With 4 attendees on average, each organizer write fans out to about 4 attendee-copy updates:
about 5,000 copy writes/s on average, 15,000/s at peak. Fan-out, not user writes, sets the write load.

**Calendar views.** 30 million × 15 views/day = 4.5 × 10⁸/day: 4,500/s average, about 13,500/s peak.

**Sync.** Assume 150 million connected devices and clients, each syncing about 50 times a day (on
app open, on push signals, on a timer):

$$
\frac{1.5 \times 10^8 \times 50}{10^5} = 75{,}000 \text{ sync requests/s average}
$$

Sync is the **highest request rate in the system**, and almost every request returns "nothing
changed". It needs a fast path that does not touch the event store (section 7.7).

**Storage.** Assume 1,500 stored event objects per user (a recurring series is one object plus its
exceptions, not one row per instance) at 2 KB each, including attendee copies:

$$
10^8 \times 1{,}500 \times 2 \text{ KB} = 3 \times 10^{14} \text{ B} = 300 \text{ TB}
$$

About 1 PB with three replicas. Large, but partitionable by calendar.

**Busy index.** Materialize busy intervals one year ahead: about 25 busy instances per user per week,
so 1,300 intervals × 16 bytes ≈ 21 KB per user, and \( 10^8 \times 21 \text{ KB} \approx 2.1 \) TB in total.
Small enough to keep the active part in memory.

**Reminders.** 30 million × 6 reminders/day = 1.8 × 10⁸/day, or 1,800/s on average. The average is
meaningless. Meetings start at :00 and :30, and default reminders are 10 or 30 minutes before. Assume
10% of the day's reminders fall in one region's busiest hour, and 70% of those land on two instants
(for example xx:50:00 and xx:20:00):

$$
\frac{0.7 \times 0.1 \times 1.8 \times 10^8}{2} \approx 6.3 \times 10^6 \text{ reminders due in the same second}
$$

Even spread over a 60-second window, that is about 10⁵/s, roughly 60 times the daily average.

**Free/busy.** 3 million scheduling sessions/day × 3 queries × 6 calendars ≈ 5.4 × 10⁷ calendar-window
lookups/day, about 540/s. Each reads a week of intervals, a few hundred bytes. Cheap if precomputed.

!!! info "What the numbers tell you"
    This is not a throughput problem for event writes. The load drivers are **sync polling**
    (tens of thousands of mostly-empty requests per second), **fan-out** to attendee copies, and
    **reminder spikes** that are about 60 times the average even when spread over a minute, and
    arrive at predictable instants. Storage is large but partitions cleanly by calendar. The hard part is correctness:
    recurrence, time zones and copy consistency, where a single modelling mistake corrupts many
    future instances at once.

## 4. API design

A REST API for first-party clients and integrators, plus CalDAV for standard clients (see
[API design](../foundations/api-design.md)). Times are sent as local date-time plus IANA zone.

```http
POST /v1/calendars/{calendarId}/events
Idempotency-Key: 5d2e...
{
  "summary": "Team sync",
  "start": { "dateTime": "2027-03-01T09:00:00", "timeZone": "America/New_York" },
  "end":   { "dateTime": "2027-03-01T09:30:00", "timeZone": "America/New_York" },
  "recurrence": ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
  "attendees": [{ "email": "ana@corp.example" }, { "email": "room-4b@resource.corp.example" }],
  "reminders": [{ "method": "push", "minutesBefore": 10 }]
}
201 Created   ETag: "v1"
{ "id": "evt_9f2...", "uid": "9f2...@cal.example", "sequence": 0 }
```

```http
GET   /v1/calendars/{calendarId}/events?timeMin=...&timeMax=...&expand=true   // instances in window
GET   /v1/calendars/{calendarId}/events?syncToken=...                          // incremental sync
PATCH /v1/calendars/{calendarId}/events/{eventId}/instances/{originalStart}    // edit one instance
POST  /v1/calendars/{calendarId}/events/{eventId}:splitAt   { "originalStart": "...", "changes": {...} }
POST  /v1/calendars/{calendarId}/events/{eventId}:respond   { "status": "accepted" }
POST  /v1/freeBusy   { "timeMin": "...", "timeMax": "...", "items": ["ana@...", "room-4b@..."] }
PUT   /v1/calendars/{calendarId}/acl/{scope}  { "role": "freeBusyReader" }
```

Design notes:

- **Instances are addressed by their original start**, not by a generated ID. The same convention
  exists in iCalendar (`RECURRENCE-ID`) and in Google's API (`originalStartTime`, which "uniquely
  identifies the instance within the recurring event series even if the instance was moved").
- **Updates use `If-Match: <etag>`** so that two clients editing the same event get a `412` instead
  of silently overwriting each other (section 7.7).
- **Sync responses include deletions** as tombstones, and an expired token returns `410 Gone`.
- **CalDAV** (RFC 4791) exposes the same data: `PUT` of iCalendar objects with ETags, the
  `calendar-query` and `free-busy-query` reports, and WebDAV `sync-collection` (RFC 6578).

## 5. Data model

Partition everything that belongs to one calendar together, keyed by `calendar_id` (see
[partitioning](../building-blocks/partitioning.md)). A week view then reads one partition.

```sql
CREATE TABLE events (                  -- one row per single event or recurring series, per calendar
  calendar_id      BIGINT,
  event_id         TEXT,               -- local id
  uid              TEXT NOT NULL,      -- iCalendar UID, shared by organizer and attendee copies
  is_organizer     BOOLEAN NOT NULL,   -- organizer copy is authoritative for shared fields
  sequence         INT NOT NULL,       -- iTIP SEQUENCE, bumped on significant changes
  organizer_version BIGINT NOT NULL,   -- organizer row's change_seq this copy reflects
  start_local      TIMESTAMP,          -- wall time, no offset
  start_tzid       TEXT,               -- IANA zone ('Etc/UTC' for instants); NULL = floating;
                                       -- all-day uses start_date
  start_date       DATE,
  duration         INTERVAL NOT NULL,
  rrule            TEXT,               -- NULL for single events
  exdates          TIMESTAMP[],        -- excluded original starts (wall time in start_tzid)
  rdates           TIMESTAMP[],
  series_end_utc   TIMESTAMPTZ,        -- derived: end of the latest instance, RDATE or moved
                                       -- override; NULL if unbounded; recomputed on tzdata change
  summary TEXT, location TEXT, description TEXT,
  transparency     TEXT,               -- OPAQUE (blocks time) | TRANSPARENT
  visibility       TEXT,               -- default | public | private
  status           TEXT,               -- CONFIRMED | TENTATIVE | CANCELLED
  etag             TEXT NOT NULL,
  change_seq       BIGINT NOT NULL,    -- position in this calendar's change log
  PRIMARY KEY (calendar_id, event_id)
);

CREATE TABLE event_overrides (         -- exceptions to one instance of a series
  calendar_id     BIGINT,
  event_id        TEXT,
  original_start  TIMESTAMP,           -- RECURRENCE-ID: the slot in the series, wall time
  cancelled       BOOLEAN NOT NULL,
  changes         JSONB,               -- new start/end/summary/attendees...
  PRIMARY KEY (calendar_id, event_id, original_start)
);

CREATE TABLE attendees (               -- stored on the organizer copy
  calendar_id BIGINT, event_id TEXT, address TEXT,
  partstat TEXT, role TEXT, is_resource BOOLEAN, reply_sequence INT,
  PRIMARY KEY (calendar_id, event_id, address)
);

CREATE TABLE changes (                 -- per-calendar change log for sync
  calendar_id BIGINT, change_seq BIGINT, event_id TEXT, op TEXT, at TIMESTAMPTZ,
  PRIMARY KEY (calendar_id, change_seq)
);

CREATE TABLE acl (calendar_id BIGINT, scope TEXT, role TEXT, PRIMARY KEY (calendar_id, scope));
```

Derived stores, rebuilt from the tables above:

- **Busy index:** `(owner_id, day) → sorted [start_utc, end_utc)` intervals for the next 12 months,
  with the tzdata version used to compute them.
- **Reminder queue:** `(due_minute, shard) → [(calendar_id, event_id, instance_start, version)]` for
  the next 48 hours.
- **Room bookings:** `(room_id, during tstzrange, uid, original_start)` with an exclusion constraint.

The central choice is already visible: a recurring series is stored **as a rule in wall time plus a
zone**, exceptions are keyed by their original slot, and everything expressed in UTC (busy intervals,
reminders, room bookings) is **derived and recomputable**.

## 6. High-level design

```mermaid
flowchart LR
    C["Web / mobile apps"] --> GW["API gateway"]
    CD["CalDAV clients"] --> DAV["CalDAV front end"]
    GW --> EV["Event service"]
    DAV --> EV
    GW --> FB["Free/busy service"]
    GW --> SYNC["Sync service"]
    EV --> ES[("Event store<br/>partitioned by calendar_id<br/>events, overrides, attendees,<br/>change log, outbox")]
    ES --> CDC["Outbox / CDC stream"]
    CDC --> FAN["Invitation fan-out<br/>(attendee copies)"]
    FAN --> ES
    FAN --> IMIP["iMIP gateway<br/>(email in/out)"]
    CDC --> EXP["Expander<br/>(rule -> instances, tzdata)"]
    EXP --> BI[("Busy index<br/>per user, per day")]
    EXP --> RQ[("Reminder buckets<br/>next 48 h")]
    CDC --> ROOM["Room agents<br/>(per resource partition)"]
    ROOM --> RB[("Room bookings<br/>exclusion constraint")]
    RQ --> REM["Reminder workers"]
    REM --> NS["Notification system"]
    CDC --> PUSH["Change signals<br/>(push / webhooks)"]
    SYNC --> SEQ[("Latest change_seq<br/>per calendar, cached")]
    SYNC --> ES
    FB --> BI
    TZ["tzdata releases"] --> EXP
```

**Create a meeting with attendees and a room.**

1. The event service validates the rule, checks the caller's ACL on the calendar, and in one
   transaction on the organizer's partition writes the event row, its attendees, a change-log entry
   and an outbox message. It returns `201` with an ETag.
2. The fan-out worker reads the outbox and writes an **attendee copy** into each internal attendee's
   calendar partition (same UID and SEQUENCE, attendee-specific fields such as reminders and colour),
   and sends an iMIP email with a `METHOD:REQUEST` iCalendar object to each external address.
3. The room is an attendee too. Its room agent, which owns that room's partition, tries to insert the
   instances into the room's booking table and replies accept or decline (section 7.8).
4. The expander turns the rule into instances for the next 12 months and updates the busy index of
   every internal participant, and the reminder buckets for the next 48 hours.
5. Each affected calendar gets a new `change_seq`; push signals tell online clients to sync.

**Read a week view.** The event service reads the calendar's partition: single events overlapping the
window, and series whose start is before the window end and whose `series_end_utc` is after the
window start (or unbounded). It expands the series in the window, applies overrides and exdates, and
returns instances. A week has few instances, so expansion on read is cheap; the busy index exists for
queries across many people, not for one person's view.

## 7. Deep dives

### 7.1 Recurring events: store the rule, expand on demand

A recurrence in RFC 5545 is a `DTSTART` plus rules: `RRULE` (for example
`FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20271231T235959Z`), `RDATE` (extra dates), and `EXDATE` (excluded
dates). The recurrence set is DTSTART, plus rule and RDATE instances, minus EXDATE instances.

| Option | How | Good | Bad |
|---|---|---|---|
| Store only the rule, expand on read | One row per series; expand in the query window | Compact; infinite series are fine; edits to "all" are one write | Every query across many users expands many rules; hard to index by time |
| Materialize all instances | One row per occurrence | Simple time-range queries and joins | Infinite series impossible; editing "all" rewrites thousands of rows; a tzdata change rewrites them again |
| **Hybrid (chosen)** | Rule is the source of truth; instances materialized only into derived stores, for a bounded horizon | Compact truth, fast cross-user queries, recomputable | Two representations to keep in step; horizon must roll forward |

**Expansion.** The expander iterates the rule in the **local time of DTSTART's zone**: Monday 09:00,
next Monday 09:00, and so on. It converts each local time to UTC with the tz database for that date,
then applies overrides and exdates. Because the iteration is in local time, a weekly 09:00 meeting
stays at 09:00 local across DST changes, and its UTC time moves by an hour. That is the behaviour
people expect.

**Bounding the work.**

- **Windows.** Reads expand only inside the query window. Derived stores expand 12 months ahead
  and a daily job rolls the horizon forward.
- **`series_end_utc`.** Computed at write time from `UNTIL` or `COUNT` (and any later RDATE or
  override that moves an instance past the rule's end), so queries skip series that ended long ago
  without expanding them. `COUNT` cannot be evaluated from the middle of a series, so computing the
  end once at write time also avoids repeated counting from DTSTART. It is a UTC value derived with
  tzdata, so the tzdata job in section 7.3 recomputes it too.
- **Limits.** Reject `FREQ=SECONDLY`, `MINUTELY` and `HOURLY` for user events (a design decision for
  this product; the RFC allows them) and cap instances per expansion (for example 1,000 per window),
  so one hostile rule cannot consume a worker.
- **Fast skip.** For long-running series, starting every expansion from a DTSTART ten years ago is
  wasteful. For simple rules (no `COUNT`, no `BYSETPOS`), jump directly to the first period at or
  before the window start; otherwise cache an iteration checkpoint.

**Invalid instances.** RFC 5545 says that instances with an invalid date (such as February 30) "MUST
be ignored and MUST NOT be counted as part of the recurrence set", so
`FREQ=MONTHLY;BYMONTHDAY=31` skips months with fewer days. Users often mean "last day of the month",
which is `BYMONTHDAY=-1`. The UI should offer that choice, not guess. RFC 7529 adds an `RSCALE` rule
part and, only together with it, `SKIP=OMIT|BACKWARD|FORWARD`, which makes the behaviour for invalid
dates explicit (`OMIT`, the default, is the RFC 5545 behaviour).

### 7.2 Exceptions and "this and following" edits

Four kinds of edit, four mechanisms:

| User action | Stored as |
|---|---|
| Cancel one instance | `EXDATE` on the series (or an override row with `cancelled = true`) |
| Move or edit one instance | Override keyed by the instance's **original start** (`RECURRENCE-ID`), holding only the changed fields |
| Change all instances | Update the series row; decide what happens to existing overrides |
| Change this and following | **Split** the series into two |

**Why overrides are keyed by the original start.** If Monday's meeting moves to Tuesday, the
override is still keyed by Monday 09:00. Expansion produces Monday 09:00, finds the override and
replaces it with Tuesday's instance. Keying by the new time would make the override unreachable the
moment it moves.

**What happens to overrides when "all" changes?** If the series moves from 09:00 to 10:00, an
override keyed by "Monday 09:00" no longer matches any generated instance. Options: re-key overrides
to the new slot (09:00 → 10:00 on the same date) if only the time changed; keep overrides that changed
other fields (a different room that week); drop overrides that only changed the time. Tell the user
what you will do, because silently losing a moved instance is a classic calendar bug.

**Splitting for "this and following".** RFC 5545 defines `RANGE=THISANDFUTURE` on `RECURRENCE-ID`
for this case, but client support varies, so this design splits the series into two objects, which
every client understands.

```mermaid
flowchart TB
    A["Series A<br/>DTSTART 2027-01-04 09:00 America/New_York<br/>RRULE FREQ=WEEKLY;BYDAY=MO"] --> S{"Edit 'this and following'<br/>at 2027-03-15 09:00"}
    S --> A2["Series A (truncated)<br/>RRULE ...;UNTIL = 2027-03-15 09:00 local,<br/>converted to UTC, minus 1 s<br/>SEQUENCE + 1"]
    S --> B["Series B (new UID)<br/>DTSTART 2027-03-15 10:00 America/New_York<br/>RRULE FREQ=WEEKLY;BYDAY=MO"]
    S --> O["Overrides and EXDATEs<br/>with original start ≥ split point"]
    O -->|"re-key and move"| B
    A2 --> N["iTIP REQUEST for A to all attendees"]
    B --> N2["iTIP REQUEST for B; RSVPs reset if time changed"]
```

Details that trip people up:

- RFC 5545 requires `UNTIL` to be a UTC date-time when DTSTART has a TZID, so compute the split point
  in UTC from the local time and the zone.
- If the original rule had `COUNT`, convert it to `UNTIL` for the truncated part, and give series B
  `COUNT` minus the number of instances the rule generated before the split point. Count what the
  rule generates (DTSTART included), before EXDATEs are removed and without RDATEs, because that is
  what `COUNT` limits.
- B's `DTSTART` must be an instance of B's rule: if the edit moves Monday meetings to Tuesday, rewrite
  `BYDAY` too. RFC 5545 calls a recurrence set whose DTSTART does not match its rule "undefined".
- Overrides and exdates at or after the split point move to series B, re-keyed to B's slots. If the
  chosen instance is the first one, there is nothing to split: it is an "all" edit.
- Carry attendee state across. Series B has a new UID, so each internal attendee's B copy is a new
  object: copy their personal fields (reminders, colour) and their per-instance overrides after the
  split point from their A copy, and keep their response if the time did not change. External
  attendees receive B as a new invitation and usually have to respond again.
- Link the two series (a `RELATED-TO` property or an internal `split_from` field) so that the UI can
  offer "edit all events in the series" later.
- The split is one transaction on the organizer's partition; fan-out then updates both series in each
  attendee copy. Until that completes, an attendee may briefly see the old series (section 7.5).

### 7.3 Time zones, DST and tzdata updates

**Store what the human meant.** The right representation depends on intent:

| Event type | Store | Example |
|---|---|---|
| Recurring or future meeting planned in local time | Wall time + IANA zone (`09:00`, `Europe/London`) | Weekly stand-up |
| An absolute instant | UTC instant (+ zone for display) | A rocket launch, a deadline at 17:00 UTC |
| All-day event | A `DATE`, no time and no zone | A birthday or public holiday |
| Floating time | Wall time, no zone (RFC 5545 "floating") | "Take medication at 08:00 wherever I am" |

Never store a fixed offset like `-05:00` for a future local event. Offsets are the output of zone
rules at a given instant, not a property of the meeting. In the schema of section 5, an absolute
instant is a wall time with `start_tzid = 'Etc/UTC'`. All-day and floating events have no UTC time
until a zone is applied: the busy index places them in the owner's current zone and must recompute
them when the owner's zone changes.

**DST gaps and overlaps.** On the spring-forward day in New York, 02:30 does not exist; on the
fall-back day, 01:30 happens twice. RFC 5545 section 3.3.5 resolves a single date-time: in an overlap
it "refers to the first occurrence", and in a gap it is "interpreted using the UTC offset before the
gap", so 02:30 becomes 03:30 EDT. For recurrence instances the RFC text points both ways, within the
same section: 3.3.10 says instances with a nonexistent local time "MUST be ignored", and a few
paragraphs later that the time of an instance that "does not exist, or occurs more than once" is
interpreted as in section 3.3.5. Pick one rule (shifting forward
matches user expectations for meetings), document it, and test it with a suite of DST fixtures. The
same problem exists in any scheduler: see the note in the
[job scheduler](job-scheduler.md#74-missed-schedules-catch-up-and-the-thundering-herd).

**Attendees in different zones.** The series follows the **organizer's** zone. The United States
starts daylight saving time on the second Sunday of March and the European Union on the last Sunday
of March, so for about two weeks a New York 09:00 meeting is at 13:00 in London instead of 14:00.
The same happens for one week in autumn (the EU ends DST on the last Sunday of October, the US on the
first Sunday of November). That is correct, and it surprises people every year; the UI should show it.

**tzdata updates change the future.** The IANA time zone database is updated whenever governments
change offsets or DST rules, sometimes with only days of notice. For example, release 2026f
(27 October 2026) records that Cuba would not fall back on 1 November 2026, five days later, and
would stay at UTC−4 through 7 November 2027. Every Havana meeting instance between 1 November 2026
and the spring-forward previously due in March 2027, computed before that release, was now an hour
off in UTC. Because the source of truth is wall
time plus zone, the event rows are still right; only derived UTC data is wrong. So, on each tzdata
release:

1. Deploy the new tzdata to every service that converts times, in a controlled rollout (services on
   different versions disagree about UTC instants).
2. Diff the old and new rules to find zones whose **future** transitions changed.
3. Find events with those TZIDs (an index on `start_tzid`; include link names, such as `Cuba`, a
   link to `America/Havana`) and recompute their `series_end_utc`, busy intervals, reminder entries
   and room bookings. Each derived row stores the tzdata version that produced it,
   so the job is restartable and verifiable.
4. Bump `change_seq` on affected calendars, so clients resync and recompute locally.

Two subtleties. Room bookings recomputed in UTC may now **overlap** where they did not before: the
room agent must re-validate and resolve conflicts (usually by notifying organizers). And external
iCalendar objects carry `VTIMEZONE` definitions written by the sender's software, which may be
stale; this design resolves the `TZID` to the current IANA rules when the name matches an IANA zone,
and falls back to the embedded definition otherwise.

Time zones are about civil time, not clock accuracy; for clocks, see
[time, clocks and ordering](../distributed/time-clocks.md#physical-clocks-and-why-they-disagree).

### 7.4 Free/busy across many users

"Find a time for these eight people next week" needs every participant's busy intervals, fast, and
without revealing what they are doing.

**Precompute.** The busy index holds, per user and per day, the sorted, merged UTC intervals of
instances that block time: status not cancelled, `transparency = OPAQUE`, and the user's own response
not declined. It is updated by the expander on every change (through the change stream) and rolled
forward daily. A week for one user is about 25 intervals, a few hundred bytes.

**Query.** For \( k \) participants over a window, fetch \( k \) sorted lists, merge them with a
min-heap in \( O(N \log k) \) for \( N \) total intervals into one union of busy time, and walk the gaps:

```python
def free_slots(busy_lists, window_start, window_end, duration):
    merged = heapq.merge(*busy_lists)           # each list sorted by start, clipped to the window
    cursor, slots = window_start, []
    for start, end in merged:
        if start - cursor >= duration:
            slots.append((cursor, start))
        cursor = max(cursor, end)
    if window_end - cursor >= duration:
        slots.append((cursor, window_end))
    return slots                                 # then intersect with working hours
```

Then intersect with each participant's **working hours** (stored in their own zone, converted to UTC
per day) and rank candidates (fewest conflicts with optional attendees, preferred times).

**Sorted arrays or interval trees?** Per-user, per-day lists are tiny, so sorted arrays with binary
search win on simplicity and cache behaviour. An interval tree pays off when one entity has many
intervals and you ask arbitrary overlap queries, for example all bookings of a busy room over years.
For room search ("any free room for 10 people with video in building 4, Tuesday 14:00-15:00"), use
**slot bitmaps**: 96 bits per room per day for 15-minute slots. Finding free rooms is a bitwise AND
over a few hundred candidate rooms selected by attributes.

**Privacy.** Free/busy shows **when**, not **what**. Access is a separate ACL level
(`freeBusyReader` in Google's API), domain policy decides the default inside an organization, and
private events show only as busy even to readers of the calendar. Bound the query size as well: an
unbounded query over a large group is both expensive and a way to map an organization's schedule.
Google's free/busy API, for example, caps group expansion at 100 members and the number of calendars
at 50 per query.

**Large groups.** Querying a group of 5,000 people is a different product ("when is the all-hands
least disruptive?"). Answer it with aggregated, approximate data (counts of busy people per slot),
computed offline, never by listing individual intervals.

### 7.5 Invitations, RSVPs and keeping copies consistent

A meeting with five internal attendees exists as **six objects**: the organizer's copy and one copy
in each attendee's calendar. Why copies rather than one shared row? Each attendee has private state
(response, reminders, colour, personal notes), the attendee's calendar must render from one partition,
and the same model must work for attendees in other systems, where a copy is the only option.

**Who owns what.** The organizer copy is authoritative for shared fields (time, rule, location,
attendee list). Each attendee copy is authoritative for that attendee's response and personal fields.
This is the iTIP model (RFC 5546), which defines the messages between them: `REQUEST` (organizer
creates or updates), `REPLY` (attendee responds), `CANCEL`, `ADD`, `REFRESH`, `COUNTER` and
`DECLINECOUNTER`, and `PUBLISH`.

```mermaid
sequenceDiagram
    participant O as Organizer copy
    participant F as Fan-out worker
    participant A as Attendee copy (internal)
    participant M as iMIP gateway
    participant X as External calendar
    O->>O: update time, SEQUENCE 3 -> 4, outbox
    O-)F: change event (uid, sequence 4)
    F->>A: upsert copy if organizer version > stored version
    F->>M: METHOD:REQUEST (uid, SEQUENCE:4)
    M->>X: email with text/calendar
    A->>O: REPLY partstat=ACCEPTED, sequence 4
    O->>O: store PARTSTAT if reply sequence = current sequence
    X-->>M: email METHOD:REPLY
    M->>O: REPLY partstat=DECLINED, sequence 4
```

**Ordering with SEQUENCE.** RFC 5546 requires the organizer to increment `SEQUENCE` when it changes
`DTSTART`, `DTEND`, `DURATION`, `DUE`, `RRULE`, `RDATE`, `EXDATE` or `STATUS`; other changes, such as
moving to a distant location, may also warrant it. Receivers order revisions of the same UID and
`RECURRENCE-ID` by `SEQUENCE`, then by `DTSTAMP`: a higher sequence wins, and at equal sequence the
later `DTSTAMP` wins (RFC 5546 section 2.1.5). The tie-break matters, because a new title or
description need not bump `SEQUENCE`; a receiver that compares `SEQUENCE` alone silently drops those
edits. Internally there is a simpler key: fan-out carries the organizer row's `change_seq`, which
grows on every write, and an attendee copy applies an update only if that value is higher than its
`organizer_version`. Either way, fan-out is safe to retry and tolerant of reordering: an old `REQUEST`
arriving late is ignored. Replies carry the sequence they answer; a reply to sequence 3 after a
reschedule to sequence 4 is stale. This design **resets responses
to "needs action" when the time changes**, because "yes" to Monday is not "yes" to Tuesday.

**Internal consistency.** Fan-out is asynchronous through the outbox, so an attendee can see the old
time for a few seconds. That is acceptable. What is not acceptable is a copy that never converges, so:
fan-out is idempotent (keyed by uid, calendar and organizer version), retried from a durable queue (see
[idempotency and deduplication](notification-system.md#73-idempotency-and-deduplication)), and a daily
reconciler compares organizer and attendee copies for events changed recently.

**External attendees (iMIP, RFC 6047).** iTIP messages travel as email with a `text/calendar` part.
Outbound is a `REQUEST` email; inbound replies are parsed from email, matched by `UID`, and checked for
sequence. Email is unauthenticated by default, so accept a `REPLY` only if the sender's address
matches the attendee address and the message passes the domain's authentication checks; otherwise
anyone could mark someone else as attending. External copies are eventually consistent at best: the
other system may ignore updates, and you cannot repair it.

**Very large meetings.** A 20,000-person all-hands means 20,000 copy writes per change, and 20,000
replies hitting one organizer row. Treat it like the celebrity problem (see
[hot partitions](../building-blocks/partitioning.md#hot-partitions-and-the-celebrity-problem)):

- Invite a **group**, store one reference, and let each member's calendar view resolve group events at
  read time (fan-out on read) instead of writing 20,000 copies.
- Store responses in a separate, sharded response table keyed by `(uid, attendee)`, aggregated
  asynchronously into counts for the organizer.
- Do not send updated attendee lists to every attendee.

### 7.6 Reminders and the top-of-the-hour spike

A reminder is a scheduled job with a fixed fire time. The general machinery is in the
[job scheduler](job-scheduler.md#71-finding-due-jobs-four-options); what is specific here is the shape
of the load and the fact that the job's definition can change until the moment it fires.

**Materialize a short horizon.** The expander writes reminder entries for instances in the next 48
hours into time buckets (`due_minute`, `shard`). A longer horizon wastes work on events that change,
and tzdata updates would invalidate more of them. A job rolls the window forward hourly.

**Validate at fire time, not at every edit.** Each entry carries the event's version. When it fires,
the worker checks the current version (and that the instance still exists, is not declined, and the
reminder was not removed). A stale entry is dropped. Moving a meeting writes new entries; cleaning up
old ones is optional. This is simpler and more robust than trying to delete every affected entry on
every edit.

**The spike.** About 6 million reminders due at xx:50:00 (section 3):

- **Prefetch.** Workers load the bucket for minute \( m \) during minute \( m - 2 \), sorted by due time,
  and hold them in memory. At the due second they only send.
- **Shard by hash of user**, not by time, so each worker handles a slice of every minute.
- **Move work to devices.** Mobile and desktop clients already have the synced events; they can
  schedule **local** notifications themselves. The server then sends push reminders only to users
  without a capable client online, and email reminders, which tolerate a minute of delay. This
  removes most of the spike from the server (a design choice; measure how many users it covers).
- **Priority.** Hand reminders to the notification system with a high priority class and a deadline:
  a reminder delivered after the meeting has started is useless, so drop it rather than send it late
  (see [priority classes](notification-system.md#71-priority-classes-and-isolation)).
- **Never early.** Fire at or after the due time. An early reminder for a meeting that was cancelled
  one second later is a visible bug; a reminder 5 seconds late is not.

Reminders fire in the user's own notification settings and quiet hours, but the due time is always
relative to the instance's UTC start; see
[scheduling and time zones](notification-system.md#76-scheduling-and-time-zones).

### 7.7 Sync: CalDAV, sync tokens and ETags

Clients keep a local copy and must get only what changed since their last sync.

**Change log and tokens.** Each calendar partition has a monotonically increasing `change_seq`; every
write appends a `changes` row. Allocate the number inside the write transaction by incrementing a
per-calendar counter row, so that sequence order is commit order. Numbers from a global sequence or
a clock are assigned before commit: a slow transaction can commit `1,871` after a client has already
synced up to `1,872`, and that client never sees the change. A sync token encodes `(calendar_id, change_seq, epoch)`. Incremental sync
returns rows with `change_seq` greater than the token's, including deletions as tombstones, then a new
token. Google's Calendar API documents the same contract: the `nextSyncToken` appears only on the last
page of results, deleted entries are always returned, and an invalidated token returns `410 Gone`, which
"should trigger a full wipe of the client's store and a new full sync". WebDAV `sync-collection`
(RFC 6578) gives CalDAV clients the same model, with a `DAV:valid-sync-token` precondition for
expired tokens.

```mermaid
sequenceDiagram
    participant D as Device
    participant S as Sync service
    participant K as change_seq cache
    participant E as Event store
    D->>S: GET events?syncToken=(cal 42, seq 1870)
    S->>K: latest seq for cal 42?
    K-->>S: 1870
    S-->>D: 200, no items, same token (no store read)
    Note over D,S: later, after a change
    D->>S: GET events?syncToken=(cal 42, seq 1870)
    S->>K: latest seq?
    K-->>S: 1875
    S->>E: changes where seq > 1870
    E-->>S: 4 updates, 1 tombstone
    S-->>D: 200, items, nextSyncToken=(cal 42, seq 1875)
    Note over D,S: token older than tombstone retention
    D->>S: GET events?syncToken=(cal 42, seq 12)
    S-->>D: 410 Gone -> full resync
```

**The fast path.** At 75,000 sync requests per second, most answering "nothing changed", the service
compares the token with the latest `change_seq` for that calendar held in a cache, and returns
without reading the store. Push signals (Google's push notifications carry no body and "do not contain
specific information about updated resources"; they only prompt the client to sync) reduce polling but
cannot replace it, because signals are lost.

**Tombstone retention.** Keep tombstones for, say, 60 days. A device offline longer gets `410` and does a
full sync. Also invalidate tokens (bump the epoch) when the user's **access** changes, because a client
that lost access to some events must not keep deriving deltas from a state it should no longer see.
Google notes ACL changes as one reason for `410`.

**Conflicts.** Each event has an ETag. Clients update with `If-Match: "<etag>"`; if another device
changed the event first, the server returns `412 Precondition Failed`. CalDAV uses the same HTTP
mechanism, and `If-None-Match: *` on create so that two clients cannot create the same resource name.
On `412` the client refetches and merges: field-level merging is safe for independent fields (a title
change and a reminder change), while conflicting changes to time go to the user. Do not apply
last-writer-wins to organizer fields: it silently reverts a reschedule.

**Scheduling over CalDAV.** RFC 6638 adds server-side scheduling: the server sends iTIP messages when a
client saves an event with attendees, and `Schedule-Tag` lets clients avoid conflicts caused by the
server updating attendee responses.

### 7.8 Meeting rooms and double-booking

Rooms are the one place the product needs **strong consistency**: two teams in the same room at the
same time is a visible failure. The same core problem appears in
[ticket booking](ticket-booking.md#71-preventing-double-booking); here the inventory is time ranges
instead of seats.

**Rooms are attendees.** A room is a resource calendar with an automatic agent. Inviting it sends it a
`REQUEST`; the agent accepts or declines with a `REPLY`. This reuses the invitation machinery and fits
iTIP, so external clients see room responses like any other attendee.

**Serialize per room.** Each room's bookings live in one partition (grouped by building), and its agent
processes requests for that room in order. Inside that partition, the database enforces
non-overlap. PostgreSQL's documentation shows exactly this pattern:

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;   -- GiST support for the = on room_id
CREATE TABLE room_booking (
  room_id        BIGINT NOT NULL,
  during         TSTZRANGE NOT NULL,         -- built as '[start, end)', so back-to-back meetings fit
  uid            TEXT NOT NULL,
  original_start TIMESTAMP,
  EXCLUDE USING GIST (room_id WITH =, during WITH &&)
);
```

An insert that overlaps an existing booking for the same room fails; the agent replies `DECLINED`. No
application-level check-then-insert race is possible. (`NOT NULL` matters: a NULL in either column
never conflicts, so it would slip past the constraint.)

**Recurring bookings.** A weekly series with no end has infinitely many instances. The agent books
instances within a **booking horizon** (for example 18 months) in one transaction, and a rolling job
extends bookings as the horizon moves. Policy for conflicts: decline the whole series, or accept with
exceptions and tell the organizer which dates failed. This design accepts with exceptions, but
declines if more than 10% of instances conflict. In PostgreSQL one conflicting insert aborts the whole
transaction, so insert each instance with `INSERT ... ON CONFLICT DO NOTHING RETURNING original_start`
(with no conflict target, `DO NOTHING` also covers exclusion constraints); the instances not returned
are the conflicts, and the agent rolls back if they exceed the threshold.

**Cross-partition consistency.** The event lives in the organizer's partition; the booking lives in the
room's. There is no distributed transaction: the organizer's write records the room as an attendee with
"needs action", and the room's reply updates it. Until the reply arrives, the UI shows the room as
pending. That is a small saga, and it is honest about the state.

**Holds and ghost meetings.** Holding a room while a user fills in the form is rarely worth it (unlike
[holds with a TTL for tickets](ticket-booking.md#72-holds-with-ttl)); room contention per second is low.
A bigger waste is booked rooms nobody uses: release bookings that nobody checks into within 10 minutes
(badge, tablet or sensor check-in), and release future instances of series whose organizer has left
the company.

### 7.9 Sharing and ACLs

Calendars are shared with a **role** and a **scope**. Google's API, for example, defines roles
`none`, `freeBusyReader`, `reader`, `writerWithoutPrivateAccess`, `writer` and `owner`, and scopes
`default` (public), `user`, `group` and `domain`. This design uses the same shape:

- **Calendar ACL** decides what a principal can see or change. Group scopes are resolved through the
  directory; cache group membership with a short TTL.
- **Event visibility** refines it: a private event in a calendar shared with `reader` appears as busy
  without details.
- **Organization policy** caps sharing: for example, "external users can see free/busy only".
- **Delegation**: an assistant with `writer` on an executive's calendar can respond to invitations on
  their behalf; record "sent by" separately from "organizer" (iCalendar has a `SENT-BY` parameter).

Every read path enforces the ACL, including sync, free/busy and the iMIP gateway. Cache ACL decisions
per `(principal, calendar)` and invalidate on ACL change. See
[authorization models](../operations/security.md#authorization-rbac-abac-and-rebac).

## 8. Scaling and evolution

| Stage | Load | Design | What breaks next |
|---|---|---|---|
| v1 | One organization, 10K users | One PostgreSQL; rule expansion on read; attendee rows joined at read time instead of copies; cron job for reminders; rooms with an exclusion constraint | Cross-user queries expand too many rules; reminders late at the hour; no external interop |
| v2 | 1M users, many organizations | Events partitioned by calendar; attendee copies with outbox fan-out; busy index and reminder buckets from the change stream; sync tokens with a cached `change_seq`; CalDAV front end; iMIP gateway | Sync polling load; reminder spikes; tzdata updates handled by hand |
| v3 | 100M users, global | Multi-region with each calendar homed in one region; group fan-out on read for huge meetings; prefetched reminder workers and device-local reminders; automated tzdata pipeline with versioned derived data; room partitions per building | Cross-region meetings (attendees homed in different regions) and cross-region room booking latency |

**Multi-region.** Home each calendar (and its partition) in one region, near its owner. Fan-out to an
attendee in another region is an asynchronous cross-region write, which is fine because copies are
eventually consistent anyway. Rooms are homed in the region of their building, so booking stays local
to the people using the room.

## 9. Failure modes and mitigations

| Failure | Symptom | Detection | Mitigation |
|---|---|---|---|
| tzdata update not applied | Meetings in one zone an hour off after a rule change | Synthetic events per zone checked against reference conversions; tzdata version metric per service | Automated tzdata pipeline; derived rows store tzdata version; recompute job |
| Services on different tzdata versions | Busy index and reminders disagree with the view | Version skew metric | Roll out tzdata before recompute; block recompute until rollout completes |
| DST edge case in expansion | Instance missing or duplicated on DST weekends | Fixture tests for every zone transition in the next two years | Documented gap/overlap rule; property-based tests of the expander |
| Fan-out lag | Attendees see stale times | Outbox age, copy-vs-organizer reconciler | Scale fan-out workers; sequence-based idempotent upserts; daily reconciler |
| Reordered updates | Old version overwrites new in a copy | Version regressions rejected (metric) | Apply only if the incoming organizer version (externally, SEQUENCE then DTSTAMP) is higher |
| Reminder spike overload | Reminders late at :50 and :20 | Fire delay p99 per minute | Prefetch buckets, shard by user, device-local reminders, drop after meeting start |
| Stale reminder fires | Reminder for a moved or cancelled meeting | User reports; validation drop rate | Version check at fire time |
| Sync token storm after outage | Many full resyncs | 410 rate | Long tombstone retention; rate-limit full syncs; do not invalidate tokens during failover |
| Lost push signals | Clients miss changes until next poll | Sync freshness metric | Periodic polling fallback; signals are hints |
| Room double-booking | Two meetings in one room | Constraint violations, overlap audit | Exclusion constraint; single agent per room partition |
| tzdata change causes room overlaps | Previously fine bookings now overlap in UTC | Recompute job reports conflicts | Notify organizers; keep earlier booking |
| Spoofed iMIP reply | External "accept" from a forged address | Authentication failures on inbound mail | Require sender match and domain authentication |
| Hostile recurrence rule | Expander CPU spike | Instances per expansion, expansion latency | Reject sub-daily FREQ; cap instances per window |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why |
|---|---|---|---|
| Recurrence storage | Rule as truth, instances derived for a horizon | Materialize every instance | Infinite series, cheap "edit all", recomputable after tzdata changes |
| Time representation | Wall time + IANA zone for local events; UTC for instants; dates for all-day | UTC everywhere | UTC for a future local meeting breaks when DST rules change |
| "This and following" | Split into two series | `RANGE=THISANDFUTURE` | Works with every client |
| Attendee model | Organizer copy + attendee copies (iTIP) | Single shared row | Per-attendee state, partition locality, external interop |
| Fan-out for huge meetings | Group reference, resolved on read | Write every copy | 20,000 writes per change is wasteful |
| Free/busy | Precomputed per-user, per-day intervals | Expand on every query | Cross-user queries would expand thousands of rules |
| Reminders | 48 h materialized buckets, validate at fire time | Materialize all, delete on edit | Fewer writes, no delete races |
| Sync | Per-calendar change log and tokens, cached latest seq | Timestamp-based "updated since" | Timestamps skew and tie; sequence numbers do not |
| Conflicts | ETags with `If-Match` | Last writer wins | LWW silently reverts reschedules |
| Rooms | Per-room serialization + exclusion constraint | Distributed lock | The database enforces the invariant; no lock expiry races |

!!! tip "Principal's lens"
    - **Model intent, derive the rest.** "09:00 in London every Monday" is the fact. UTC instants,
      busy intervals, reminders and even room bookings are computations over that fact and a tzdata
      version. Once derived data is versioned and recomputable, tzdata releases and bug fixes become
      batch jobs, not incidents.
    - **Pick the consistency per object.** Attendee copies can lag seconds; external copies may
      never converge; rooms must never double-book. One system, three consistency levels, each
      chosen on purpose.
    - **The biggest load is the quietest.** "Did anything change?" at 75,000 requests per second
      costs more than all the writes. Design the no-change path first.
    - **Spikes you can predict are spikes you can pre-compute.** Reminders land on the same seconds
      every hour; prefetch them, and move what you can to devices.
    - **Standards are the integration contract.** RFC 5545, 5546, 6047, 4791 and 6578 are why your
      calendar interoperates with everyone else's. Deviate only where you can translate back.

## 11. Interview follow-ups

??? question "Why not store each instance of a recurring event as its own row?"
    An unbounded series has infinitely many instances, editing "all" would rewrite thousands of rows,
    and a tzdata change would force rewriting every future row. Store the rule in wall time with a zone
    as the source of truth, key exceptions by original start, and materialize instances only into
    derived, bounded-horizon stores (busy index, reminders, room bookings).

??? question "A weekly meeting is at 09:00 New York time. What happens to London attendees in March?"
    The series follows the organizer's zone, so it stays at 09:00 in New York. The US starts DST on the
    second Sunday of March and the EU on the last Sunday, so for about two weeks the meeting is at 13:00
    in London instead of 14:00. The expander handles this by iterating in the organizer's local time
    and converting each instance to UTC with the rules in force on that date.

??? question "A government changes its DST rules with three weeks' notice. What do you do?"
    Deploy the new tzdata everywhere, diff the rules to find zones with changed future transitions,
    find events with those TZIDs, and recompute their derived data (busy intervals, reminders, room
    bookings), tagging each row with the new tzdata version. Bump the calendars' change sequence so
    clients resync. Check rooms for new overlaps and notify organizers.

??? question "How do you implement 'edit this and all following instances'?"
    Split the series: truncate the original with an UNTIL just before the chosen instance (in UTC,
    computed from the local time), create a new series starting at that instance with the changes, move
    overrides and exdates after the split point to the new series, link the two, and send iTIP
    REQUESTs for both. Reset responses if the time changed.

??? question "How do you make sure attendee copies converge with the organizer's copy?"
    Fan-out through an outbox to an idempotent upsert keyed by UID, calendar and the organizer row's
    version; apply an update only if that version is higher. (Over iTIP the order is SEQUENCE, then
    DTSTAMP, because minor edits need not bump SEQUENCE.) Replies carry the sequence they answer and
    stale replies are ignored. A reconciler compares recently changed organizer and attendee copies. External copies
    follow the same iTIP rules over email but cannot be forced to converge.

??? question "How do you find a free slot for ten people quickly?"
    Keep a precomputed busy index per user per day (merged UTC intervals of opaque, non-declined
    instances, one year ahead). Fetch ten sorted lists, k-way merge them, walk the gaps, intersect with
    each person's working hours, and rank. The ACL allows free/busy without details, and query size is
    capped to protect both the system and people's privacy.

??? question "How do you prevent double-booking a room, including recurring bookings?"
    Make the room an attendee served by an agent that owns the room's partition, and enforce
    non-overlap in the database with an exclusion constraint on `(room_id, time range)`. For recurring
    series, insert all instances within an 18-month horizon in one transaction, with a policy for
    partial conflicts, and extend bookings as the horizon moves.

??? question "Millions of reminders fire at 08:50. How do you keep them on time?"
    Materialize 48 hours of reminders into per-minute buckets sharded by user, prefetch each bucket
    two minutes early, validate the event version at fire time, and hand off to the notification system
    with a deadline. Let apps schedule local notifications from synced data so the server only handles
    users without a capable client, and email.

## References

- [RFC 5545: Internet Calendaring and Scheduling Core Object Specification (iCalendar)](https://www.rfc-editor.org/rfc/rfc5545) —
  RRULE, EXDATE, RDATE, RECURRENCE-ID and RANGE, date-time resolution across DST gaps and overlaps
  (sections 3.3.5, 3.3.10, 3.8.5).
- [RFC 7529: Non-Gregorian Recurrence Rules in iCalendar](https://www.rfc-editor.org/rfc/rfc7529) —
  RSCALE and SKIP for invalid dates.
- [RFC 5546: iCalendar Transport-Independent Interoperability Protocol (iTIP)](https://www.rfc-editor.org/rfc/rfc5546) —
  REQUEST, REPLY, CANCEL, COUNTER and SEQUENCE rules.
- [RFC 6047: iCalendar Message-Based Interoperability Protocol (iMIP)](https://www.rfc-editor.org/rfc/rfc6047) —
  iTIP over email.
- [RFC 4791: Calendaring Extensions to WebDAV (CalDAV)](https://www.rfc-editor.org/rfc/rfc4791) —
  calendar-query, free-busy-query, ETag preconditions; and
  [RFC 6638: Scheduling Extensions to CalDAV](https://www.rfc-editor.org/rfc/rfc6638) — server-side
  scheduling and Schedule-Tag.
- [RFC 6578: Collection Synchronization for WebDAV](https://www.rfc-editor.org/rfc/rfc6578) —
  sync-collection and sync tokens.
- [IANA Time Zone Database](https://www.iana.org/time-zones) — releases and the rule changes they
  record.
- [Google Calendar API: Synchronize resources efficiently](https://developers.google.com/workspace/calendar/api/guides/sync),
  [Recurring events](https://developers.google.com/workspace/calendar/api/guides/recurringevents),
  [Freebusy: query](https://developers.google.com/workspace/calendar/api/v3/reference/freebusy/query),
  [Push notifications](https://developers.google.com/workspace/calendar/api/guides/push) and
  [ACL resource](https://developers.google.com/workspace/calendar/api/v3/reference/acl).
- [PostgreSQL: Range types, constraints on ranges](https://www.postgresql.org/docs/current/rangetypes.html) —
  the exclusion-constraint reservation pattern.
- Related on this site: [job scheduler](job-scheduler.md), [notification system](notification-system.md),
  [ticket booking](ticket-booking.md), [time, clocks and ordering](../distributed/time-clocks.md),
  [partitioning](../building-blocks/partitioning.md), [security architecture](../operations/security.md).
