# Design a Community Chat Platform (Discord-like)

!!! abstract "The problem in one minute"
    Build a Discord: users join **servers** (called guilds internally) that contain many text and voice
    channels, governed by roles and per-channel permissions. Most servers are a handful of friends, but
    the largest have millions of members and hundreds of thousands online at once. Every client holds a
    persistent WebSocket to a **gateway** that streams messages, presence, typing and member-list changes
    for all of the user's servers. The hard problems are not storing messages; they are **fan-out to
    huge audiences** (deliveries grow with the square of the online population), **read state** for every
    user in every channel, **evaluating permissions** on every delivery, **member lists** that cannot be
    sent whole, and **presence** at the scale of a city. The design that wins runs each guild as a
    single-owner actor, sends full data only to members who are looking, stores pointers instead of
    counters, and treats the connection layer as a product of its own.

**How this differs from the [chat system](chat-system.md) case study.** That page designs WhatsApp-style
1:1 and small-group messaging: end-to-end encryption, per-conversation sequence numbers, multi-device
sync and groups capped at about 1,000 members. Here the unit is a *community*: one server can hold a
million members and hundreds of channels, content is server-readable (search, moderation and bots
depend on it), and a message's audience is decided by roles and channel permissions, not by a member
list. This page reuses that one's gateway, storage and push ideas by link and spends its time on what
changes at guild scale. For what Discord itself has published, read the [Discord](../real-world/discord.md)
page first; figures below that describe Discord's real system are labeled "reported by Discord" and
cited. Everything else is a design choice made for this page, not a claim about Discord's internals.

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
|---|---|---|
| Scale? | 200M MAU, ~70M DAU, ~15M peak concurrent gateway sessions | Gateway fleet, presence volume |
| Server sizes? | Median under 20 members; long tail to several million members with 200K+ online | Fan-out strategy must change with size |
| Channel types? | Text, voice, categories, threads, announcement channels, DMs and group DMs (DMs reuse the channel model) | One message model for everything |
| Who sees a channel? | Decided by role permissions plus per-channel overwrites | Permission checks on every delivery |
| History? | Kept indefinitely, scrollable from any point, searchable | Storage and search index |
| Unread indicators? | Unread dot per channel, mention badge counts per channel and server | Read state per user per channel |
| Presence? | Online, idle, do-not-disturb, invisible, plus "playing X" activity | Presence fan-out |
| Voice? | Voice channels anyone with permission can drop into; screen share and video in small groups | Separate media plane |
| Encryption? | TLS in transit, encrypted at rest; not end-to-end for server channels | Enables search, moderation, bots |
| Bots and integrations? | Yes, third-party bots use the same gateway and REST API | Public API contract, rate limits |
| Latency? | Message visible to online viewers of the channel within ~300 ms p99 in-region | Live push, not polling |

## 2. Requirements

**Functional**

- Create servers, channels, roles; invite and join; kick, ban, time out members.
- Send, edit, delete, react to and reply to messages; attachments and link embeds; mentions of users,
  roles and `@everyone`.
- Real-time delivery to online members who can see the channel; history paging backward from any point.
- Unread state and mention counts per channel; push notifications for mentions and DMs when offline.
- Member list per channel (online members grouped by role), presence and activities.
- Voice channels: join, speak, mute, see who is connected.
- Full-text search within a server, filtered to what the searcher may see.
- Moderation: rules that block or flag messages, audit log, bulk delete, raid protection.

**Non-functional**

- Delivery latency: p99 under 300 ms from send acknowledgment to on-screen for viewers in the same region.
- Durability: an acknowledged message is never lost.
- Availability: 99.99% for sending and receiving; presence, typing and member lists degrade first.
- Permission correctness: a member who loses access to a channel stops receiving it within seconds and
  never receives it again; this is a security property, not a freshness preference.
- Elastic to spikes: a 1M-member server announcing a launch, or a game update bringing millions back
  at once.

**Out of scope**

- Video conferencing internals (covered in [video conferencing](video-conferencing.md)), payments and
  subscriptions, the bot marketplace, live game streaming at scale (see [live streaming](live-streaming.md)).

## 3. Back-of-the-envelope estimates

Using 1 day ≈ 10⁵ s and peak ≈ 3x average (see [estimation](../foundations/estimation.md)). All inputs
are assumptions for this design.

**Messages.**

$$
\frac{4 \times 10^{9} \text{ messages/day}}{10^{5} \text{ s/day}} = 4 \times 10^{4}/\text{s average},\ \approx 1.2 \times 10^{5}/\text{s peak}
$$

**Message storage.** Average row ~300 B (text averages well under 100 B; IDs, flags, embed and mention
metadata, and store overhead make up the rest):

$$
4 \times 10^{9} \times 300 \text{ B} = 1.2 \times 10^{12} \text{ B} = 1.2 \text{ TB/day} \approx 440 \text{ TB/year}
$$

With 3 replicas, ~1.3 PB/year before compression. Large but ordinary for a wide-column store; the
problem is access shape (hot channels), not volume.

**Attachments.** If 2% of messages carry ~1 MB on average:
\( 8 \times 10^{7} \times 10^{6} \text{ B} = 8 \times 10^{13} \text{ B} = 80 \text{ TB/day} \approx 29 \text{ PB/year} \).
Attachments are about 67x the text volume (80 TB versus 1.2 TB per day), so object storage lifecycle and CDN
egress dominate storage cost.

**Gateway sessions.** A session here is heavier than a 1:1 messenger's: it tracks the user's guilds,
subscriptions and a resume buffer, plus a streaming compression context. Budget ~50K sessions per
gateway node:

$$
\frac{1.5 \times 10^{7} \text{ sessions}}{5 \times 10^{4} \text{ per node}} = 300 \text{ nodes}
$$

Plan ~500 to survive a zone loss and to drain nodes for deploys. Heartbeats every ~45 s are
\( 1.5 \times 10^{7} / 45 \approx 3.3 \times 10^{5} \)/s; they terminate at the gateway and never reach
another service.

**Average fan-out.** Most messages are sent in small servers. Assume ~30 recipient sessions per message
on average:

$$
1.2 \times 10^{5} \times 30 = 3.6 \times 10^{6} \text{ message dispatches/s at peak}
$$

Presence, typing, reactions and read-state sync roughly double that: ~7 × 10⁶ events/s leaving the
gateway fleet, ~14K/s per node across 500 nodes. At ~200 B per compressed event, that is
\( 7 \times 10^{6} \times 200 \text{ B} = 1.4 \text{ GB/s} \approx 11 \text{ Gbps} \) fleet-wide. Comfortable.

**The 1M-member server.** Now one server: 10⁶ members, 25% online (250,000 sessions), and each online
member sends one message per hour:

$$
\frac{2.5 \times 10^{5}}{3{,}600 \text{ s}} \approx 70 \text{ messages/s}
$$

| Delivery policy | Recipients per message | Deliveries/s |
|---|---|---|
| Naive: every online member gets every message | 250,000 | \( 70 \times 2.5 \times 10^{5} \approx 1.75 \times 10^{7} \) |
| Only **active** sessions (looking at this server; 10%) | 25,000 | \( 70 \times 2.5 \times 10^{4} = 1.75 \times 10^{6} \) |
| Full payload only to sessions **viewing the channel** (~8,000 at most for the busiest), plus 1/s unread hints to the other 17,000 active sessions and a 10 s summary to 225,000 passive ones | ≤ 8,000 | \( 5.6 \times 10^{5} + 1.7 \times 10^{4} + 2.25 \times 10^{4} \approx 6 \times 10^{5} \) |

The naive policy makes **one server** produce about 5x the whole platform's peak message dispatch
rate (17.5M versus 3.6M per second). And because both the senders and the recipients scale with the
online population \( n \), deliveries grow as

$$
D \approx r \cdot n \cdot n_{\text{recv}} \propto n^{2}
$$

so doubling the online crowd quadruples the work. Discord reported the same shape: 1,000 users online
each sending one message is 1 million notifications, 100,000 users is 10 billion
([Pisetsky, 2023](https://discord.com/blog/maxjourney-pushing-discords-limits-with-a-million-plus-online-users-in-a-single-server)).

**Read state.** Rows exist only for channels a user has opened: assume ~150 per MAU, so
\( 2 \times 10^{8} \times 150 = 3 \times 10^{10} \) rows at ~40 B, ~1.2 TB before replication. Small. What
is not small is the naive alternative: an unread *counter* per member per channel means a message in a
channel visible to 10⁶ members costs 10⁶ counter increments; at 70 messages/s that is 7 × 10⁷
increments/s from one server.

!!! info "What the numbers tell you"
    Storage volume and average fan-out are ordinary. The design pressure is concentrated in the tail:
    (1) one big server can generate more deliveries than the rest of the platform combined unless you
    deliver only to people who are looking, (2) any per-member counter updated per message becomes
    write amplification proportional to server size, and (3) the 15M-session connection layer
    multiplies every per-session cost, from heartbeats to compression memory to reconnect storms.

## 4. API design

Two surfaces, following the split Discord documents publicly: **REST for commands** (send, edit,
history, settings) and a **gateway WebSocket for events** (see the
[gateway documentation](https://docs.discord.com/developers/events/gateway)). Sending over REST rather than
the socket keeps writes idempotent, rate-limitable per route and independent of which gateway node a
client is attached to.

**REST (commands):**

```http
POST /v1/channels/{channel_id}/messages
Authorization: Bearer <token>
{ "content": "launch is live @everyone", "nonce": "c7f1e2a9", "attachments": [ {"upload_id": "up_31"} ],
  "message_reference": null }
-> 200 { "id": "1323817004458180608", "channel_id": "...", "author": {...}, "mentions": [...], ... }

GET  /v1/channels/{channel_id}/messages?before={message_id}&limit=50      -> history page, newest first
POST /v1/channels/{channel_id}/messages/{message_id}/ack                  -> read up to this message
POST /v1/channels/{channel_id}/attachments  { "filename", "size" }       -> pre-signed upload URL
GET  /v1/guilds/{guild_id}/messages/search?content=release&author_id=... -> permission-filtered hits
PUT  /v1/guilds/{guild_id}/roles/{role_id}  { "permissions": "1071698660929", "position": 7 }
PUT  /v1/channels/{channel_id}/permissions/{role_or_user_id}  { "allow": "1024", "deny": "2048", "type": 0 }
```

`nonce` is the client's idempotency key: a retried send returns the original message. Permission
bitsets travel as **decimal strings**, because the set is open-ended, already past 32 bits and heading
toward the 53 bits a JavaScript number can hold exactly; Discord's API has serialized permissions as
strings since v8 ([permissions docs](https://docs.discord.com/developers/topics/permissions)).

**Gateway (events).** One connection per client; frames carry an opcode, and dispatches carry a
per-session sequence number `s`:

```json
// server -> client on connect
{ "op": 10, "d": { "heartbeat_interval": 45000 } }

// client -> server: new session, or resume an old one
{ "op": 2, "d": { "token": "...", "properties": {...}, "compress": "zstd-stream" } }
{ "op": 6, "d": { "token": "...", "session_id": "9b3f...", "seq": 88123 } }

// server -> client: an event in the session's stream
{ "op": 0, "t": "MESSAGE_CREATE", "s": 88124, "d": { "id": "...", "channel_id": "...", ... } }

// client -> server: what I am looking at (this page's design, see 7.2 and 7.6)
{ "op": 37, "d": { "guild_id": "...", "focused_channel": "...",
                   "member_list": { "channel_id": "...", "ranges": [[0, 99], [100, 199]] } } }

// heartbeat carries the last seen s; the server answers with op 11 (ACK)
{ "op": 1, "d": 88124 }
```

The opcodes 0, 1, 2, 6, 10 and 11 follow Discord's public gateway; the subscription frame (`op 37` here)
is this design's own name for "tell the server what you are looking at", which sections 7.2 and 7.6
depend on.

## 5. Data model

| Entity | Key | Contents | Store |
|---|---|---|---|
| `guild` | `guild_id` | owner, name, features, home region, verification level, member count | Sharded relational or KV, strongly consistent per row |
| `channel` | `(guild_id, channel_id)` | type, parent category, position, `permission_overwrites[]`, `last_message_id`, slow-mode seconds | Same store; cached in the guild actor |
| `role` | `(guild_id, role_id)` | `permissions` bitset, position, hoisted, color, mentionable | Same store; cached in the guild actor |
| `member` | `(guild_id, user_id)` plus reverse index `(user_id, guild_id)` | role IDs, nickname, joined_at, timeout_until | Wide-column, both directions |
| `message` | partition `(channel_id, bucket)`, clustering `message_id` desc | author, content, flags, embeds, attachment refs, mention lists, edited_at | Wide-column (ScyllaDB or Cassandra class) |
| `read_state` | partition `user_id`, clustering `channel_id` | `last_read_message_id`, `mention_count`, `last_mention_id`, `updated_at` | Wide-column, fronted by an in-memory cache |
| `broadcast_mention` | partition `channel_id`, clustering `message_id` | target: `everyone`, `here` or `role_id` | Wide-column; few rows per channel, since only members with `MENTION_EVERYONE` create them |
| `notification_settings` | `(user_id, guild_id)` and overrides per channel | level (all, mentions, none), muted_until | KV |
| `session` | `session_id` | user, gateway node, last `s`, resume buffer, subscriptions | In memory on the gateway node |
| `presence` | `user_id` | status, activities, per-client status | In-memory, sharded by user |
| `audit_log` | partition `(guild_id, month)`, clustering `entry_id` | actor, action, target, before/after | Wide-column, retained per policy |
| attachments | object key `att/{channel_id}/{attachment_id}/{filename}` | blob | Object storage plus CDN |

**IDs.** Every entity uses a 64-bit Snowflake: time in the high bits, so IDs sort by creation time and a
message ID doubles as its timestamp and pagination cursor. Discord documents its layout: 42 bits of
milliseconds since its epoch (1 January 2015), 5 bits of worker, 5 bits of process and a 12-bit
per-process increment ([API reference](https://docs.discord.com/developers/reference)). See
[unique ID generation](../building-blocks/id-generation.md).

**Messages.** The partition key `(channel_id, bucket)`, where the bucket is a fixed time window derived
from the message ID, keeps "latest 50 messages in a channel" on one partition while capping partition
size. This is the key Discord reported in 2017, with buckets of about 10 days
([Vishnevskiy, 2017](https://discord.com/blog/how-discord-stores-billions-of-messages)); the
[chat system](chat-system.md#5-data-model) and [Cassandra](../papers/cassandra.md) pages explain the
mechanics and the tombstone traps. Section 7.3 covers what changes when one channel is hot.

**Why the guild's metadata is small.** Even a 1M-member server has at most a few hundred channels and
roles. The *member* table is the large one (10⁶ rows for that server), which is why sections 7.5 and 7.6
avoid ever doing per-member work on the message path.

## 6. High-level design

```mermaid
flowchart LR
    CL["Clients and bots"] -->|"WebSocket, zstd-stream"| LB["L4 load balancers"]
    LB --> GW["Gateway nodes<br/>sockets and session processes"]
    CL -->|"HTTPS"| API["API service<br/>auth, rate limits, validation"]
    API --> PERM["Permission evaluation<br/>from guild state cache"]
    API --> MOD["Moderation rules engine"]
    API --> DS["Data services<br/>routed by channel_id, coalescing"]
    DS --> MSG[("Message store<br/>channel plus bucket")]
    API --> META[("Guilds, channels, roles, members")]
    API -->|"MESSAGE_CREATE"| GR["Guild router<br/>guild_id to guild node"]
    GR --> GP["Guild actor<br/>one per server"]
    GP --> RL["Relays<br/>fan-out and permission filter"]
    RL --> GW
    GW <--> PRES["Presence service"]
    GW <--> RS["Read state service<br/>LRU cache plus store"]
    API --> BUS[["Event log"]]
    BUS --> IDX["Search indexer"]
    IDX --> ES[("Search clusters<br/>sharded by guild")]
    BUS --> NOTIF["Notification fan-out"]
    NOTIF --> PUSH["APNs and FCM"]
    CL -->|"upload via pre-signed URL"| OBJ[("Object storage")]
    OBJ --> CDN["CDN"]
    GP -->|"assign voice server"| VS["Voice servers<br/>signaling plus SFU"]
    CL -->|"UDP media"| VS
```

**Send path.** The API authenticates, applies rate limits, checks `SEND_MESSAGES` (and `ATTACH_FILES`,
`MENTION_EVERYONE` as needed) against the guild's cached permission state, runs the moderation rules,
assigns a Snowflake, and writes the message through a data service to the message store at quorum.
Only then does it acknowledge the client and publish `MESSAGE_CREATE` to the guild actor and to an
event log. The live fan-out, search indexing, mention bookkeeping and push all hang off that publish.

```mermaid
sequenceDiagram
    participant C as Sender client
    participant A as API service
    participant D as Data service
    participant S as Message store
    participant G as Guild actor
    participant R as Relays
    participant W as Gateway sessions
    participant E as Event log
    C->>A: POST message with nonce
    A->>A: rate limit, permission check, moderation rules
    A->>D: insert message (Snowflake id)
    D->>S: quorum write to channel plus bucket partition
    S-->>D: ok
    D-->>A: ok
    A-->>C: 200 with message id
    A->>G: MESSAGE_CREATE
    A-)E: append event
    G->>R: one send per relay
    R->>R: filter sessions by channel visibility and focus
    R->>W: full payload to viewers, hints to others
    W->>W: assign seq, compress, write to sockets
    Note over E: search indexer, mention counts, push fan-out consume asynchronously
```

**Read path.** Opening a channel calls history over REST through the data service; the client then
relies on the gateway for live updates. A client that reconnects with `RESUME` gets missed events
replayed from its session buffer; one that cannot resume re-identifies and refetches the open
channel's latest page.

**Why the guild actor is separate from the API.** The API is stateless and scales horizontally. The guild
actor is stateful and single-owner: it holds the member list, roles, channel overwrites, voice states
and the set of subscribed sessions for one server, so every decision about who should receive an event
is made in one place against one consistent view. Section 7.2 explains why that is a feature and where
it becomes a bottleneck.

## 7. Deep dives

### 7.1 The gateway: sessions, heartbeats, resume and compression

The gateway is a fleet of nodes that terminate WebSockets. Each connection gets a lightweight **session
process** that owns the session's state: the user, the guilds it belongs to, what it is subscribed to,
the last sequence number sent and a bounded buffer of recent events.

**Heartbeats.** On connect the server sends `HELLO` with an interval; the client heartbeats at that
interval, with the *first* heartbeat delayed by a random fraction of it so that a million clients that
connected in the same second do not heartbeat in lockstep. Discord's gateway documents exactly this
jitter, an example interval of 45,000 ms, and a rule that a client receiving no `HEARTBEAT_ACK` should
treat the connection as a zombie, close it and resume
([gateway docs](https://docs.discord.com/developers/events/gateway)). Server-side, a session that misses
heartbeats for ~1.5 intervals is closed. Neither side relies on TCP keepalive alone, because
middleboxes silently drop idle mobile connections.

**Sequence numbers and resume.** Every dispatch carries `s`, incremented per session. The client
remembers the last `s` it processed. After a network blip it reconnects and sends `RESUME(session_id,
seq)`; if the session's buffer still covers `seq + 1` onward, the server replays the gap and sends
`RESUMED`. If not (buffer overflowed, session expired, node gone), it answers `INVALID_SESSION`, and the
client starts over with `IDENTIFY`. Design parameters:

| Parameter | Choice | Reason |
|---|---|---|
| Resume buffer | Last ~2 minutes or ~1,000 events, whichever is smaller | Covers elevator and Wi-Fi-to-LTE blips; bounded memory |
| Session lifetime after disconnect | ~2 minutes | Presence and subscriptions stay intact during a resume window (section 7.7) |
| Where resume must land | The node that holds the session, advertised to the client as a resume URL | Session state is in memory; Discord's `READY` returns a `resume_gateway_url` for this purpose |

Resume matters because the alternative is expensive. `IDENTIFY` makes the server assemble a `READY`
payload with the user's guilds, channels, roles, read states and DMs. For a user in 100 servers, that is
hundreds of kilobytes before compression. So `READY` should be **lazy**: full state for small servers,
a stub (ID, name, icon, unread summary) for large ones, with details loaded when the user opens them.

**Sharding connections.** User clients connect to any gateway node through L4 load balancing; the node
then subscribes the session to the guild actors it needs. Bots are different: a bot in 300,000 servers
cannot hold one connection for all of them, so the gateway shards bot connections by guild. Discord
documents `shard_id = (guild_id >> 22) % num_shards` and a cap of 2,500 guilds per shard
([gateway docs](https://docs.discord.com/developers/events/gateway)). Because `guild_id >> 22` is the
Snowflake's timestamp, the formula spreads guilds by creation millisecond, which is close to uniform.

**Compression.** A gateway stream is highly repetitive JSON (the same keys, the same guild and channel
IDs). Streaming compression keeps one dictionary for the life of the connection, so later frames
compress against earlier ones. Discord reported zlib streaming since late 2017 making messages 2 to 10
times smaller, then a 2024 switch to streaming zstd that took a typical `MESSAGE_CREATE` from about 270
bytes to 166 bytes; combined with sending passive-session updates as deltas instead of snapshots, client
gateway bandwidth dropped by almost 40%
([Whyte, 2024](https://discord.com/blog/how-discord-reduced-websocket-traffic-by-40-percent)).

The cost is memory per connection. A streaming compressor keeps its window and match tables for as
long as the socket lives. Discord reported choosing a window log of 18 and hash and chain logs of 16 in
the same post; this page's rough estimate for those settings is a 256 KB window plus two tables of
2¹⁶ four-byte entries, ~0.75 MB per connection, so 50K sessions is ~37 GB of RAM per node for
compression alone. That is why compression parameters are a capacity decision, not a library default.

### 7.2 Guild as actor: one owner per server, fan-out through relays

**The pattern.** Each guild is an actor: a single process that owns that server's state and serializes
every change to it. Sessions subscribe to the guilds they belong to. When something happens (message,
role change, voice join, member update), the guild actor decides who must hear it and sends it on.
Discord described running each guild as an Elixir process and each connected user as a session process
that talks to its guilds
([Vishnevskiy, 2017](https://discord.com/blog/how-discord-scaled-elixir-to-5-000-000-concurrent-users)).
The pattern does not require Elixir; any runtime with cheap isolated actors and message passing
(Erlang/OTP, Akka, Orleans, or a hand-built shard-per-core service) fits.

Why single ownership:

- **One consistent view.** "Who can see channel C right now" depends on roles, overwrites and
  membership. Evaluating it in one place avoids two nodes disagreeing during a role change.
- **Natural ordering.** Events for one guild leave the actor in one order, so clients see a role
  removal before the next message in a channel that role used to unlock.
- **Cheap reads.** The actor holds members, roles and channels in memory; nothing on the hot path
  queries a database.

Placement: guild IDs are mapped to guild nodes by consistent hashing over a membership ring. Moving a
guild (node drain, rebalancing) is a **handoff**: start the new actor, copy state while the old one keeps
serving, pause briefly, replay the tail, switch routing. Discord reported using worker processes to
copy most member data during such handoffs while the old guild process keeps running
([Pisetsky, 2023](https://discord.com/blog/maxjourney-pushing-discords-limits-with-a-million-plus-online-users-in-a-single-server)).

**Where it breaks: one process per server.** A single actor is single-threaded. If it sends each event
to every session itself, the per-send cost dominates: Discord reported 30–70 µs per send in 2017, and
publishing one event from a large guild taking 0.9–2.1 s at peak
([Vishnevskiy, 2017](https://discord.com/blog/how-discord-scaled-elixir-to-5-000-000-concurrent-users)).
At that per-send cost, 250,000 sessions would take 7.5–17.5 s per event, and at 70 messages/s the actor
would need roughly 500–1,200 seconds of work per second. Three changes fix
it, each attacking one factor of \( r \cdot n \cdot n_{\text{recv}} \):

```mermaid
flowchart LR
    API["API service"] -->|"event"| G["Guild actor<br/>state and ordering"]
    G -->|"1 send per relay"| R1["Relay 1<br/>about 10K sessions"]
    G -->|"1 send per relay"| R2["Relay 2"]
    G -->|"1 send per relay"| RN["Relay 25"]
    R1 -->|"full payload"| V["Sessions viewing the channel"]
    R1 -->|"unread hint, coalesced 1 per s"| A["Other active sessions"]
    R1 -->|"summary every 10 s"| P["Passive sessions"]
    G -.->|"member-wide jobs"| WK["Worker processes<br/>shared read-only member table"]
```

1. **Relays reduce sends from the actor.** The actor sends each event once per relay; each relay owns a
   slice of the guild's sessions (here ~10,000) and does the per-session filtering and sending. With
   250,000 online sessions that is 25 relays, so 70 messages/s become \( 70 \times 25 = 1{,}750 \)
   sends/s from the actor instead of 17.5M. Discord reported relays handling up to 15,000 sessions each,
   including the permission checks
   ([Pisetsky, 2023](https://discord.com/blog/maxjourney-pushing-discords-limits-with-a-million-plus-online-users-in-a-single-server)).
2. **Passive sessions reduce \( n_{\text{recv}} \).** A session connected to a server the user is not
   looking at is **passive**: it gets a periodic summary (unread flags, mention counts, voice occupancy)
   rather than every event. Discord reported that about 90% of user-guild connections in large servers
   were passive, cutting fan-out work by about 90%
   ([Pisetsky, 2023](https://discord.com/blog/maxjourney-pushing-discords-limits-with-a-million-plus-online-users-in-a-single-server)).
3. **Channel focus reduces it further.** Among active sessions, only those whose subscription frame
   names this channel as focused get the full message; the rest get a coalesced "channel C has new
   messages up to ID X" hint at most once per second. This is this page's design, and it is what takes
   the 1M-member server from 1.75 × 10⁶ to ~6 × 10⁵ deliveries/s in section 3.

Heavy member-wide work (an `@everyone` mention that must find every eligible member, a role edit that
changes visibility for 400,000 members) runs on **worker processes** over a shared, read-only copy of
the member table, so the actor never blocks on an O(members) loop. Discord reported that iterating all
members for an everyone ping could take "many seconds" before they moved such work off the guild
process.

**Product limits are part of the design.** No one can read 70 messages per second. Slow mode
(per-member send interval per channel), announcement channels that only moderators can post in, and
threads that split busy conversations reduce \( r \) for the busiest channels. Shipping those features is
as much a scaling decision as adding relays.

### 7.3 Message storage, hot partitions and data services

The message table design is settled by the access pattern and is covered on the
[chat system](chat-system.md#72-storage-layout-and-the-read-path) and [Discord](../real-world/discord.md)
pages: partition by `(channel_id, bucket)`, cluster by Snowflake descending, never write nulls, budget
for tombstones. What a community platform adds is **hot channels**: after an `@everyone` ping in a big
server, tens of thousands of clients open the same channel within seconds and all ask for the same
latest page.

Discord reported this problem on Cassandra (hot partitions slowing every query on their replicas,
compaction backlogs, JVM pauses), and two responses
([Ingram, 2023](https://discord.com/blog/how-discord-stores-trillions-of-messages)):

- **Data services** between the API and the database, routed by consistent hash on `channel_id`, that
  **coalesce** identical in-flight reads: the first request queries the database and the rest attach to
  it. One query per hot channel per moment replaces a thundering herd.
- **A migration to ScyllaDB** (Cassandra-compatible, C++, no JVM garbage collection), reported to go
  from 177 Cassandra nodes to 72 ScyllaDB nodes and from 40–125 ms to 15 ms p99 for historical reads.

Design consequences for this page:

| Concern | Decision |
|---|---|
| Hot latest page | Data service caches the latest page per active channel for a few seconds, invalidated by the channel's own writes (it sees them, since writes route by `channel_id` too) |
| Bucket width | Sized from the busiest channel's write rate. At 70 messages/s and 300 B, one channel writes ~1.8 GB/day, so a 10-day bucket would be ~18 GB; the hottest channels need hour-scale buckets, or the bucket width becomes a per-channel attribute recorded in the channel row |
| Empty buckets | A quiet channel's history spans many empty buckets; keep `first_message_id` and a sparse bucket index in the channel row so backward paging skips them |
| Ordering | Snowflake order is per-server-clock, so two messages sent milliseconds apart through different API nodes can invert. In a community channel nobody can tell; the client sorts by ID. Unlike the [chat system](chat-system.md#71-message-ids-and-ordering-per-conversation), no per-channel sequencer is needed. Two consequences: `last_message_id` is updated as a max, never overwritten, and a gap fetch by `after=` starts a few seconds before the last seen ID (the time bits make that easy) and de-duplicates by ID, because a message with a slightly older ID can commit after a newer one |
| Raid cleanup | Bulk deletes of thousands of messages create thousands of tombstones in one partition; mark messages deleted in place where possible and compact hot partitions after a purge (see [Cassandra tombstones](../papers/cassandra.md#tombstones-and-gc_grace_seconds)) |

The general lesson: fix the **traffic shape** (route by key, coalesce, cache the latest page) before
reaching for a different database. See [caching](../building-blocks/caching.md) for single-flight and
[partitioning](../building-blocks/partitioning.md) for hot keys.

### 7.4 Read states, unread dots and mention counts

Every user needs, for every channel they can see: "is there anything new?" and "how many times was I
mentioned?" Across 200M users and their channels, this is the biggest table nobody thinks about, and
the one most designs get wrong.

**Store a pointer, not a counter.** A read state is `(user_id, channel_id) -> last_read_message_id,
mention_count`. Unread is computed, not stored: the channel is unread if
`channel.last_message_id > read_state.last_read_message_id`. Snowflakes make this a single integer
comparison. A new message updates exactly **one** row (the channel's `last_message_id`), no matter how
many members can see it. The per-member counter design would cost 10⁶ writes per message in the big
server (section 3).

```mermaid
flowchart TB
    MSG["New message in channel C"] --> LM["Update C.last_message_id<br/>one write"]
    MSG --> MT{"Mentions?"}
    MT -->|"direct user mentions, a few"| INC["Increment mention_count<br/>for those users only"]
    MT -->|"everyone, here, or a role"| BM["Append to broadcast_mention list for C<br/>one write"]
    MT -->|"none"| DONE["Nothing else"]
    LOAD["Client loads read states"] --> CMP["unread = last_message_id greater than last_read"]
    LOAD --> CNT["mentions = mention_count plus broadcast mentions after last_read<br/>that target this member"]
```

**Mentions are where amplification hides.** Direct `@user` mentions touch a handful of rows, so
increment them eagerly and record the message as each row's `last_mention_id`. An `@everyone` or `@role` mention in a 1M-member server would touch up to 10⁶
rows; instead, append one row to the channel's `broadcast_mention` list and let each reader count
entries after its `last_read_message_id` whose target applies to it (everyone, or a role it holds) when
it loads read states (a channel with no read state row counts from the member's join time). The cost
moves from the writer (once, for everyone) to the readers when they load read states, which is the
right trade because only members who come back pay it, and most members of a giant server do not come
back before the broadcast scrolls out of relevance.

**Acks race with mentions and with each other.** A user's read states live on one owner partitioned by
`user_id` (below), so acks and mention increments for that user are applied in one order. Apply an ack
as `last_read = max(last_read, acked_id)`, so a late ack from a second device cannot move the pointer
backward. Reset `mention_count` only if the ack covers `last_mention_id`; an ack for an older message
leaves the count alone, because zeroing it would erase a mention that arrived after the message being
acked. Over-counting until the next ack is harmless; under-counting hides a mention.

**Acks are the write load.** Clients ack as the user reads: on opening a channel and as new messages
scroll into view. If 5M users are actively reading at peak and each acks every ~20 s, that is
\( 5 \times 10^{6} / 20 = 2.5 \times 10^{5} \) acks/s. Most acks overwrite the same few rows repeatedly, so:

- Keep read states in an **in-memory cache** partitioned by `user_id`; apply acks there and sync them to
  the user's other sessions (read on desktop, badge clears on phone).
- **Coalesce writes**: persist a dirty read state at most once per ~30 s, and on eviction. That alone
  caps a reader parked in one channel at one write per 30 s (\( 5 \times 10^{6} / 30 \approx 1.7 \times 10^{5} \)
  writes/s if every reader stayed dirty); the larger saving comes from bursts, since scrolling through a
  backlog or flipping between a few channels fires many acks into one window. If the average reader
  ends up costing one write per ~100 s, the store sees \( 5 \times 10^{6} / 100 = 5 \times 10^{4} \)
  writes/s instead of 2.5 × 10⁵.

These numbers line up with what Discord reported for its Read States service: hot-path access on every
connection, message send and read; tens of millions of read states per cache; hundreds of thousands of
cache updates and tens of thousands of database writes per second, each update scheduling a commit 30
seconds later. Discord rewrote that service from Go to Rust because Go's forced collection every two
minutes scanned the huge cache and caused regular latency spikes
([Howarth, 2020](https://discord.com/blog/why-discord-is-switching-from-go-to-rust)).

**What can be lossy.** Losing the last 30 s of acks after a crash shows a channel as unread that the
user had read. Annoying, harmless, and self-correcting on the next ack. Make that an explicit decision;
do not pay for synchronous durable writes on the hottest path in the system.

### 7.5 Permissions: role bitsets, channel overwrites, caching and revocation

**Model.** A permission is one bit in a bitset (`VIEW_CHANNEL`, `SEND_MESSAGES`, `MANAGE_MESSAGES`,
`MENTION_EVERYONE`, `CONNECT`, `ADMINISTRATOR`, and dozens more). Roles carry a bitset. Channels carry
**overwrites**: `(role_or_member, allow_bits, deny_bits)`. Discord's documented algorithm
([permissions docs](https://docs.discord.com/developers/topics/permissions)), which this design adopts:

```mermaid
flowchart TB
    S["Member M, channel C"] --> OWN{"Server owner?"}
    OWN -->|"yes"| ALL["All permissions"]
    OWN -->|"no"| BASE["base = everyone role bits OR each of M's role bits"]
    BASE --> ADM{"ADMINISTRATOR in base?"}
    ADM -->|"yes"| ALL
    ADM -->|"no"| O1["Apply everyone overwrite on C:<br/>remove deny, then add allow"]
    O1 --> O2["Apply role overwrites on C:<br/>remove OR of denies, then add OR of allows"]
    O2 --> O3["Apply member overwrite on C:<br/>remove deny, then add allow"]
    O3 --> IMP["Implicit rules: no VIEW_CHANNEL means no other channel permission"]
    IMP --> EFF["Effective permissions"]
```

Note what the model implies: roles combine by OR, so role *position* does not matter for permissions
(it matters only for who may manage whom), and a member-level allow beats any role-level deny.

**Evaluating it on every delivery.** The relay must answer "can session S see channel C?" for every
recipient of every event, hints included (a hint about a hidden channel leaks that it exists and is
active): ~6 × 10⁵ checks/s in the big server alone. Computing the flowchart each
time is wasteful because members are not unique: a 1M-member server may have only a few thousand
distinct **role combinations**. So:

- Key the cache by `(role_set_id, channel_id)`, where `role_set_id` is an interned ID for a sorted set of
  role IDs. 2,000 role sets × 500 channels = 10⁶ entries × ~16 B ≈ 16 MB, computed lazily on first use.
  Members with member-specific overwrites (rare: moderators, bots) bypass the cache, as do timed-out
  members, who keep only `VIEW_CHANNEL` and `READ_MESSAGE_HISTORY` until the timeout ends.
- Precompute, per relay, a **visibility index**: channel → sessions that can view it. Fan-out iterates
  that list instead of testing every session.
- Version everything with a **permission epoch** per guild. Any change to roles, a member's roles or a
  channel's overwrites bumps the epoch; caches built for an older epoch are discarded.

**Invalidation is a security problem.** Granting access late is a usability bug; revoking it late leaks
messages. So the guild actor treats revocation as a synchronous, ordered event:

1. Apply the change and bump the epoch inside the actor, and publish the new epoch to the API's
   permission caches. A send that races the update may pass one stale check; that lets a message in,
   but it cannot leak one out, because delivery is filtered by the relays in step 3.
2. Send the change to every relay **before** any further message events, in the actor's single order.
3. Relays recompute the visibility index for affected channels and send `CHANNEL_DELETE` (from that
   member's point of view) to sessions that lost access, before forwarding anything newer.
4. History and search requests check permissions at read time against the current epoch (the API
   confirms its cached epoch with the guild actor before serving a read, a cheap integer compare), so
   even a client that cached a channel ID cannot page it after losing access.

A role edit that affects 400,000 members is a worker-process job (section 7.2), but the *ordering*
guarantee stays with the actor. For a general treatment of permission systems, including relationship
models like Zanzibar, see [authorization service](authorization-service.md); a guild is small enough that
evaluating in memory beats a remote authorization check by orders of magnitude.

### 7.6 Member lists for huge servers

The sidebar shows the members who can see the current channel, online first, grouped under hoisted
roles, sorted by name. For a 1M-member server with 250,000 online, sending the list is impossible, and
keeping every client's copy in sync with every status change is worse.

**Lazy, range-based subscription (this page's design).** The client says which channel's list it is
showing and which rows are on screen (the `ranges` in the subscription frame, for example rows 0–99).
The server sends:

- `SYNC` for each subscribed range: the group headers with counts ("Moderators — 12", "Online — 249,873")
  and the members in those rows.
- Then incremental `INSERT`, `UPDATE`, `DELETE` and `INVALIDATE` operations on row indexes as members
  come online, change status or move between groups.

Scrolling moves the window and triggers a new `SYNC`; rows outside every client's windows cost nothing.

```mermaid
sequenceDiagram
    participant C as Client
    participant W as Gateway session
    participant R as Relay
    participant L as Member list worker
    C->>W: subscribe channel general, rows 0 to 99
    W->>R: subscription
    R->>L: list id for general, range 0 to 99
    L-->>R: SYNC groups, counts, 100 members
    R-->>W: SYNC
    W-->>C: render sidebar
    Note over L: a moderator comes online
    L->>R: INSERT at row 3
    R->>W: only sessions whose window covers row 3
    C->>W: scroll to rows 600 to 699
    W->>R: update ranges
    R-->>W: SYNC for new range
```

**One list per visibility class, not per channel.** Most channels in a big server are visible to the
same people (everyone can see #general, #help and #off-topic). Hash each channel's effective
visibility (its overwrites resolved against the roles that matter) into a **list ID**; channels with the
same hash share one sorted list. A server with 500 channels typically has a handful of distinct lists.

**Data structure.** Each list is an order-statistics structure (a balanced tree or skip list keyed by
`(group, sort_name, user_id)` with subtree counts), so "what is at row 600" and "what row is this member
now" are both O(log n). Discord reported that sorted member lists of hundreds of thousands of entries
were too slow as immutable Elixir lists and moved that structure to a Rust native function
([Nowack, 2019](https://discord.com/blog/using-rust-to-scale-elixir-for-11-million-concurrent-users)),
and later that relays held only the small subset of members they needed instead of full copies
([Pisetsky, 2023](https://discord.com/blog/maxjourney-pushing-discords-limits-with-a-million-plus-online-users-in-a-single-server)).

**Cap what is shown.** Past some size, show only online members, or only hoisted roles plus a count, and
let search ("find member") replace scrolling. Nobody scrolls to row 180,000.

### 7.7 Presence at guild scale

Presence is per user, but its audience is per guild: a status change matters to friends and to whoever
can see that user in a member list or a voice channel.

**Pipeline.** Each session reports its client's state (online, idle after inactivity, game activity).
The presence service, sharded by `user_id`, merges a user's sessions into one presence (online if any
client is online; the most "present" status wins) and publishes only **changes**. Then:

- **Friends and DMs**: delivered to the friends' sessions directly.
- **Small servers** (under a threshold, say 1,000 members): the guild actor fans out to active sessions;
  the volume is bounded by the server size.
- **Large servers**: the presence change is used to update the member lists (section 7.6) and is delivered
  only to sessions whose subscribed **ranges** contain that member, plus sessions viewing a voice channel
  the member is in. Nobody else needs it.

The volume without that rule: 15M online users changing status or activity about every 5 minutes is
\( 1.5 \times 10^{7} / 300 = 5 \times 10^{4} \) changes/s; members of ~20 servers each, that is 10⁶
guild-presence events/s, and in a 250,000-online server each event naively goes to every active
session. Discord reported a significant performance win from changing how the big guild process
handled presence updates
([Pisetsky, 2023](https://discord.com/blog/maxjourney-pushing-discords-limits-with-a-million-plus-online-users-in-a-single-server)).

**Presence storms.** When a gateway node with 50,000 sessions crashes, those users go offline and come
back within a minute: 50,000 × 20 servers × 2 transitions = 2 × 10⁶ presence events from one node's
failure, landing on the same guild actors that are also absorbing the reconnect. Mitigations:

- **Grace period.** Do not publish "offline" until the session's resume window (~2 minutes) expires
  with no other session online. The presence service, not the gateway node, holds that timer, so it
  also covers a node crash where the user re-identifies elsewhere. A resumed session never flaps.
- **Coalesce per user.** Offline then online within the window cancels out.
- **Shed presence first.** Under load, guild actors drop presence fan-out for large servers to periodic
  batches; messages keep priority. See [chat system](chat-system.md#75-presence-at-scale) for the basic
  heartbeat and debounce model.

### 7.8 Notifications and push for offline users

Live delivery goes to connected sessions. Everything else (mobile in the background, desktop closed)
is the push path, which consumes `MESSAGE_CREATE` from the event log:

1. **Candidate set.** For a DM or small server, members whose notification level for that channel is
   "all messages". For large servers the default level is "mentions only" (this design), so candidates
   are the mentioned users plus members with an explicit "all messages" override on that channel, kept
   as a small per-channel index. This turns "who might get a push" from O(members) into O(interested).
2. **Filter.** Drop members who cannot view the channel (permission cache), who muted the server or
   channel, and who have a focused desktop session (they already saw it).
3. **Send.** Collapse per channel ("12 new messages in #general"), respect per-user rate limits, and
   hand off to APNs and FCM through the [notification system](notification-system.md).

`@everyone` in a 1M-member server is the pathological case: up to 10⁶ candidates at once. Limit who may
do it (`MENTION_EVERYONE` is a permission), resolve the candidate set on worker processes, and shape the
send over tens of seconds to a few minutes at lower priority than DMs, so one announcement cannot delay
everyone else's direct messages.

### 7.9 Search

Search is a separate system fed asynchronously, as in [search](../building-blocks/search.md): the event
log carries creates, edits and deletes to indexers that bulk-write to Elasticsearch-class clusters.

Discord reported its 2017 design ([Heinz, 2017](https://discord.com/blog/how-discord-indexes-billions-of-messages)):
application-level sharding of servers onto a pool of smaller Elasticsearch clusters (so a cluster outage
affects only its servers), a queue with workers that bulk-index, **lazy indexing** of a server's history
only after someone first searches it (the last 7 days first, then the full history at lower priority),
and refreshing an index only when a search needed it rather than every second. Choices for this design:

- **Shard by guild**, with very large guilds getting dedicated indexes. Searches are always scoped to one
  server or one DM channel, so a query hits one shard.
- **Filter by permission at query time.** The search API computes the channels the caller can view
  (from the permission cache) and passes them as a filter. Never index per-user visibility; it changes
  too often.
- **Deletes are a privacy promise.** A deleted message must leave the index within seconds, so deletes
  travel the same log with priority, and the API re-checks hits against the message store before
  returning them.
- **Eventual freshness is fine.** A message becoming searchable a few seconds after it was sent is
  acceptable; that is what allows bulk indexing.

### 7.10 Voice channels

Voice splits into a **state plane** and a **media plane**, the same split as
[video conferencing](video-conferencing.md):

- **State** (who is in which voice channel, muted, deafened, streaming) lives in the guild actor and
  reaches clients as gateway events, because the channel list shows voice occupancy to everyone who can
  see the channel. Joining is a gateway command; the guild actor checks `CONNECT` and the channel's user
  limit.
- **Media** never touches the gateway. The guild actor picks a voice server and returns its endpoint and
  a token; the client opens a separate signaling connection to that voice server and sends audio over
  UDP to its SFU, which forwards packets without mixing.

Discord reported this shape in 2018: each voice server runs a signaling component and a C++ SFU;
voice servers report load to service discovery; the guild service assigns the least-utilized server in
the guild's region when the first person joins, and all voice channels of a guild share that server.
They reported more than 850 voice servers in 13 regions, more than 2.6 million concurrent voice users,
and more than 220 Gbps of egress at 120 million packets per second. On a voice server failure, clients
notice the dropped voice connection, ask through the gateway for a new server and reconnect
([Vass, 2018](https://discord.com/blog/how-discord-handles-two-and-half-million-concurrent-voice-users-using-webrtc)).

Since March 2026 every Discord voice and video call outside stage channels is
[end-to-end encrypted](https://discord.com/blog/every-voice-and-video-call-on-discord-is-now-end-to-end-encrypted),
so the SFU forwards media it cannot decrypt and clients without support cannot join. Text stays
server-readable.

Design notes beyond that:

- **Region selection** should follow participants, not the guild's home: pick the region with the lowest
  median RTT for current participants, and re-home when the room changes, as the
  [video conferencing](video-conferencing.md#74-global-placement-and-cascading-sfus) page discusses.
- **Voice rooms are small.** Most are under 10 people, so audio is cheap (each sender's ~64 kbps
  forwarded to the others). Large "stage" events with a few speakers and thousands of listeners are a
  broadcast problem: cascade SFUs, or move listeners onto a [live streaming](live-streaming.md) path.

### 7.11 Rate limiting, anti-spam, raids and moderation

**Rate limits as an API contract.** Discord documents per-route buckets keyed by the route and its
**major parameter** (channel, guild or webhook ID), so hitting the limit on one channel does not block
another; a global cap of 50 requests per second per bot; `X-RateLimit-*` headers including a bucket ID;
429 bodies with `retry_after`; and a temporary IP block after 10,000 invalid requests (401, 403, 429) in
10 minutes ([rate limits docs](https://docs.discord.com/developers/topics/rate-limits)). On the socket, a
client may send 120 gateway events per 60 seconds
([gateway docs](https://docs.discord.com/developers/events/gateway)). Copy that structure: key buckets by
`(route, major_id, caller)`, and enforce them with the local-first design from the
[rate limiter](rate-limiter.md) case study and the algorithms in
[rate limiting](../building-blocks/rate-limiting.md).

**Layers of spam and raid defense** (this design):

| Layer | Signal | Action |
|---|---|---|
| Per account | Messages per second, identical content across channels, links from new accounts | Throttle, require captcha, hold messages for review |
| Per channel | Slow mode, configured by moderators | Per-member send interval |
| Per server | Join rate far above baseline (for example 500 joins/min against a baseline of 5), many accounts created minutes ago, similar names | "Raid mode": pause invites, raise verification level, hold first messages of new members, alert moderators |
| Per platform | Account clusters across servers, DM spam patterns | Classifier scores, phone verification, bans |

**Moderation tooling.**

- A **rules engine** on the send path (keyword and regex lists, mention-spam limits, link filters) with a
  strict latency budget of a few milliseconds and a defined failure policy: keyword rules fail open (do
  not block chat because the rules engine is slow), safety-critical rules fail closed. Discord ships
  this kind of feature as AutoMod.
- Asynchronous classifiers on the event log for images and text, feeding a human review queue.
- An **audit log** per server for every moderator action, and a bulk delete for raid cleanup (which, see
  7.3, must be gentle with tombstones).
- Time-outs and bans enforced by the guild actor's permission state, so they take effect on the next
  event, not the next login.

### 7.12 Attachments and media

- **Upload**: the client asks the API for a pre-signed URL scoped to the channel, uploads directly to
  [object storage](../building-blocks/object-storage.md), then sends the message referencing the upload ID.
  The API verifies the upload exists, its size fits the server's tier, and the sender has
  `ATTACH_FILES`.
- **Scanning** before the message is visible: perceptual-hash matching against known-abuse databases and
  malware scanning; the message waits a moment rather than distributing something you must later
  claw back.
- **Serving** through a [CDN](../building-blocks/cdn.md) with **signed, expiring URLs**, so a link copied
  out of a private channel stops working after some hours and access tracks permissions. Clients refresh
  URLs when they render old messages.
- **Link embeds and remote images** go through a **media proxy** that fetches and resizes them, so
  third-party sites never see users' IP addresses and a viral link is fetched once, not by every client.

### 7.13 Deploying gateways without reconnect storms

A gateway deploy touches 15M connections. Done naively (restart nodes), it causes the same storm as an
outage: mass `IDENTIFY`, heavy `READY` payloads, presence storms and guild actors swamped by
resubscriptions.

```mermaid
sequenceDiagram
    participant O as Deploy controller
    participant N as Old gateway node
    participant P as New gateway node
    participant C as Client
    participant G as Relays
    O->>N: drain
    N->>N: stop accepting new connections
    loop batches over 10 to 30 minutes
        N->>N: freeze the batch's sessions, no more dispatches
        N->>P: hand off session state (seq, buffer, subscriptions)
        P->>G: re-point subscriptions to P, no full resubscribe
        N->>P: forward events that reached N before the switch
        N->>C: RECONNECT with resume URL on new node
        C->>C: wait random jitter
        C->>P: RESUME session_id and seq
        P-->>C: replay gap, then RESUMED
    end
    O->>N: terminate when empty
```

The rules: drain gradually (a node at a time per zone, sessions in batches), **resume rather than
re-identify** (handing session state to a peer makes `RESUME` succeed even though the node goes away;
the new node takes over the relay subscriptions and the old one forwards whatever reached it in the
meantime, so the handed-off buffer has no gap and the new node, now the only one assigning `s`,
continues the sequence),
**jitter** every client reconnect, and **rate-limit identifies** at the gateway with admission control,
much as Discord documents identify concurrency limits (`max_concurrency` per 5 seconds) for bots. The
presence grace period (7.7) keeps the deploy invisible to other users. Guild nodes deploy by the actor
handoff from 7.2, which clients never see. Treat a full-fleet reconnect as a scenario you rehearse; see
[deployment](../operations/deployment.md).

### 7.14 Multi-region

- **Edge gateways in many regions** terminate TLS and WebSockets close to users, so heartbeats, resumes
  and compression happen locally.
- **Each guild has a home region** where its actor, relays and message partitions live. A user far from
  the home region pays one long-haul hop (70–150 ms) per event from the actor to the regional gateway;
  that is inside the 300 ms budget. Relays can live in the user's region, subscribed to the home actor, so
  the long-haul hop is paid once per relay, not once per session.
- **DMs** are homed with the conversation's creator, or with whichever region most of its traffic comes
  from.
- **Voice** chooses its region per room (7.10), independent of the guild home.
- **Disaster recovery**: the message store replicates asynchronously to a second region (RPO of seconds);
  guild actors rebuild from metadata and members there. Pick consciously between that and a synchronous
  multi-region store whose write latency would hit every send. See
  [multi-region and cells](../patterns/multi-region-cells.md).

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks next |
|---|---|---|---|
| v1 | 100K MAU, servers up to a few thousand members | Monolith with WebSockets, one relational DB, every online member gets every event, unread counters per member | Message table outgrows the DB; per-member counters; one hot server pegs a core |
| v2 | 10M MAU, servers up to ~100K | Gateway fleet with resume, guild actors on a hash ring, wide-column message store keyed by channel plus bucket, read states as pointers, lazy `READY`, search cluster, push service | Big servers: quadratic fan-out in one actor, member lists, presence volume; Cassandra-class operational load and hot partitions |
| v3 | 200M MAU, servers with millions of members | Relays, passive sessions, channel focus, range-subscribed member lists, data services with coalescing, permission cache by role set, streaming zstd, staged gateway deploys, regional edges with homed guilds | Cost of compression memory and egress; trust and safety at scale; regulatory data residency for server data |

The first real wall is usually not storage; it is **one large community** on a design that treats all
servers alike. Discord's public history follows that order: the message store migrations
([Discord](../real-world/discord.md)) and, separately, years of work to raise the ceiling on single-server
size.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Gateway node crash | ~50K sessions drop; presence flaps; resubscriptions | Connection count drop, identify rate spike | Jittered reconnect, presence grace period, identify admission control, lazy `READY` |
| Guild node crash | Live events stop for its guilds until actors restart elsewhere | Actor heartbeat to the ring, publish failures | Restart actors on ring successors; rebuild from store (large guilds take longest, so restart them first with priority); clients fetch the gap by `after=last_message_id`, with the overlap from 7.3 |
| Hot server event (launch, `@everyone`) | Actor mailbox grows; delivery latency rises for that server | Mailbox length, actor busy time per message type | Relays, passive sessions, slow mode, shed presence and typing first, push shaped over minutes |
| Hot channel partition | Slow history loads, neighbors on the same replicas slowed | Per-partition latency, coalescing hit rate | Data service coalescing and latest-page cache, narrower buckets for the hottest channels |
| Stale permission cache | Messages delivered to someone who just lost access | Audit: deliveries whose epoch is older than the actor's | Epoch on every cache entry; revocation ordered before later events; read-time checks for history and search |
| Read state service slow | Unread badges stale; acks back up | Ack latency, cache eviction rate | Acks are fire-and-forget from the client; coalesced writes; accept lossy last 30 s |
| Presence storm after mass reconnect | Guild actors saturated by presence work | Presence events per second per actor | Grace period, per-user coalescing, degrade to periodic presence for large servers |
| Resume buffer overflow (slow client) | Session cannot resume; full identify | Buffer evictions | Close slow consumers early with `RECONNECT` instead of buffering unboundedly |
| Search cluster down | Search fails for servers on that cluster | Per-cluster error rate | Cluster-per-shard-group isolation; rebuild lazily from the message store |
| Voice server failure | Voice drops for its guilds for seconds | Health check, client reports | Reassign through the guild actor; clients reconnect to the new server |
| Raid or spam wave | Channels flooded, members leave | Join rate and message-rate anomalies per server | Raid mode, holds on new members, bulk delete, account-level throttles |
| Region outage | Guilds homed there unavailable | Region health | Promote replicas in the DR region; rebuild actors; regional edges reconnect clients |

## 10. Trade-offs and alternatives

| Decision | Option A | Option B | Choice here and why |
|---|---|---|---|
| Who owns guild state | Single actor per guild | Stateless services reading shared stores | **Actor**: one ordered view makes permission changes and fan-out consistent; scale it with relays and workers |
| Fan-out audience | Everyone online in the server | Only sessions looking (active, focused) | **Looking only**, with summaries for the rest: the only way to escape \( n^{2} \) |
| Unread state | Counter per member per channel | Last-read pointer plus channel's last message ID | **Pointer**: one write per message instead of one per member |
| Broadcast mention counts | Increment per eligible member | One list entry, counted by readers | **Lazy count**: cost scales with readers who return, not with server size |
| Permission checks | Compute per check | Cache by role set and channel with an epoch | **Cache**: a few thousand role sets instead of a million members; epochs make invalidation simple |
| Message ordering | Per-channel sequencer | Snowflake order | **Snowflake**: no single writer per channel; millisecond inversions are invisible in group chat |
| Send transport | Over the WebSocket | Over REST | **REST**: idempotent, per-route rate limits, independent of gateway placement |
| Encryption | End-to-end | TLS plus encryption at rest | **Server-readable** for server channels: search, moderation, bots and lazy loading depend on it; see [chat system](chat-system.md#76-end-to-end-encryption-at-a-high-level) for what E2EE would take away |
| Gateway compression | zlib stream | zstd stream | **zstd stream**: better ratio and speed, at the cost of per-connection memory you must budget |

!!! tip "Principal's lens"
    - **Design for the tail community, not the median one.** The median server needs none of relays,
      passive sessions or range-subscribed member lists. The platform's reputation is made by whether the
      largest community's launch day works. Size-tiered behavior (small servers get everything, big ones
      get what they look at) is the central architectural idea.
    - **Attention is a scaling input.** Most members of a big server are not looking at it. Making
      "what is the user looking at" part of the protocol is what turns an \( n^{2} \) problem into an
      \( n \times \text{viewers} \) one. It is a product and client change as much as a backend one.
    - **Prefer pointers to counters.** Any per-member value updated on every message is write
      amplification proportional to community size. Store the watermark, compute the difference, and
      push the cost to readers who actually return.
    - **Permission revocation is a security boundary inside a performance system.** Caching is
      mandatory and staleness on grants is fine; staleness on revocation is a data leak. Make the
      ordering guarantee explicit and test it.
    - **The connection layer is a product.** Resume, jitter, drains, identify admission and compression
      memory decide reliability more than the message database. Rehearse a full-fleet reconnect the way
      you rehearse a region failover.
    - **Product limits are capacity controls.** Slow mode, announcement channels, threads, and who may
      ping everyone are features that cap \( r \) and \( n_{\text{recv}} \). Bring them to the design review.

## 11. Interview follow-ups

??? question "A server has 1M members and 250K online. Walk me through one message."
    The API checks rate limits and `SEND_MESSAGES` against the guild's cached state, writes the message
    to the `(channel_id, bucket)` partition through a data service and acknowledges. It publishes to the
    guild actor, which sends one copy to each of ~25 relays. Each relay uses its visibility index for the
    channel and its subscription state: full payload to the sessions viewing the channel (at most ~8,000), a
    coalesced unread hint to other active sessions, nothing immediate to passive ones. Asynchronously, the
    event log feeds search, mention bookkeeping and push. Full-payload deliveries drop from ~250,000 to at
    most ~8,000 per message.

??? question "Why not keep an unread counter per member per channel? It makes the badge trivial."
    Because a message in a channel visible to a million members would update a million rows, and at
    tens of messages per second that is tens of millions of writes per second from one server. Storing
    `last_read_message_id` makes unread a comparison with the channel's `last_message_id`. Only direct
    mentions are counted eagerly; broadcast mentions are stored once and counted by readers.

??? question "A moderator removes a role that grants access to #staff. How do you make sure the member stops receiving it?"
    The guild actor applies the change and bumps the guild's permission epoch, then sends the change
    to every relay ahead of any later events. Relays recompute visibility for affected channels, tell the
    member's sessions the channel is gone, and stop forwarding. History and search check permissions at
    read time against the current epoch. Ordering through the single actor is what makes "no message
    after the revocation" a guarantee rather than a race.

??? question "A gateway node with 50,000 sessions dies. What happens over the next two minutes?"
    Clients detect the dead socket by missing heartbeat ACKs, wait a random jitter and reconnect
    elsewhere. Their sessions were in memory on the dead node, so resume fails and they re-identify;
    admission control spreads identifies over time and lazy `READY` keeps each one cheap. Presence does
    not flap because "offline" is published only after the grace period. Messages sent in between are
    in the store; clients fetch the gap for open channels by `after=last_message_id`, starting a few
    seconds early and de-duplicating by ID, since Snowflakes from different API nodes can commit out of
    order.

??? question "How do you size and protect a single guild actor?"
    Measure busy time per message type. The actor itself should only order state changes and send one
    copy per relay; per-session work belongs in relays and member-wide loops in workers over a shared
    read-only member table. Bound its mailbox: shed presence and typing first when it grows, and rely on
    product limits (slow mode, announcement channels) for the busiest channels. If one guild still
    exceeds a core, split read-heavy subsystems (member lists, voice state) into their own actors keyed
    by guild.

??? question "Why is message ordering by Snowflake acceptable here when the chat-system page used a per-conversation sequencer?"
    Snowflakes from different API nodes are ordered only within clock skew, so two messages sent
    milliseconds apart can invert. In a 1:1 conversation that is visible and confusing, and gap detection
    helps multi-device sync. In a busy community channel, nobody can perceive a millisecond inversion
    between different authors, and a per-channel sequencer would funnel every write for a hot channel
    through one owner. Clients sort by ID and repair from history on resume.

??? question "How does search avoid leaking messages from channels the searcher cannot see?"
    The index stores channel IDs with each message; the search API computes the caller's viewable
    channels from the permission cache and passes them as a filter, then re-checks returned hits against
    the message store (which also hides messages deleted since indexing). Per-user visibility is never
    indexed, because role changes would require reindexing.

## References

- Vishnevskiy (2017). [How Discord Stores Billions of Messages](https://discord.com/blog/how-discord-stores-billions-of-messages) —
  the `(channel_id, bucket)` key, Snowflake clustering, tombstone lessons.
- Ingram (2023). [How Discord Stores Trillions of Messages](https://discord.com/blog/how-discord-stores-trillions-of-messages) —
  hot partitions, data services with request coalescing, the ScyllaDB migration.
- Vishnevskiy (2017). [How Discord Scaled Elixir to 5,000,000 Concurrent Users](https://discord.com/blog/how-discord-scaled-elixir-to-5-000-000-concurrent-users) —
  guild and session processes, per-send fan-out cost.
- Pisetsky (2023). [Maxjourney: Pushing Discord's Limits with a Million+ Online Users in a Single Server](https://discord.com/blog/maxjourney-pushing-discords-limits-with-a-million-plus-online-users-in-a-single-server) —
  quadratic fan-out, passive sessions, relays, worker processes for member-wide work.
- Nowack (2019). [Using Rust to Scale Elixir for 11 Million Concurrent Users](https://discord.com/blog/using-rust-to-scale-elixir-for-11-million-concurrent-users) —
  sorted member lists.
- Howarth (2020). [Why Discord is Switching from Go to Rust](https://discord.com/blog/why-discord-is-switching-from-go-to-rust) —
  the Read States service.
- Whyte (2024). [How Discord Reduced Websocket Traffic by 40%](https://discord.com/blog/how-discord-reduced-websocket-traffic-by-40-percent) —
  zlib to zstd streaming compression, passive session deltas.
- Heinz (2017). [How Discord Indexes Billions of Messages](https://discord.com/blog/how-discord-indexes-billions-of-messages) —
  Elasticsearch sharded by server, lazy indexing.
- Vass (2018). [How Discord Handles Two and Half Million Concurrent Voice Users using WebRTC](https://discord.com/blog/how-discord-handles-two-and-half-million-concurrent-voice-users-using-webrtc) —
  voice servers, SFU, region assignment, failover.
- Discord developer documentation: [Gateway](https://docs.discord.com/developers/events/gateway),
  [Permissions](https://docs.discord.com/developers/topics/permissions),
  [Rate limits](https://docs.discord.com/developers/topics/rate-limits),
  [API reference (Snowflakes)](https://docs.discord.com/developers/reference).
- [RFC 6455: The WebSocket Protocol](https://datatracker.ietf.org/doc/html/rfc6455) and
  [RFC 8878: Zstandard Compression](https://datatracker.ietf.org/doc/html/rfc8878).
- Related pages: [chat system](chat-system.md), [Discord](../real-world/discord.md),
  [Cassandra](../papers/cassandra.md), [video conferencing](video-conferencing.md),
  [live streaming](live-streaming.md), [notification system](notification-system.md),
  [authorization service](authorization-service.md), [rate limiter](rate-limiter.md),
  [unique ID generation](../building-blocks/id-generation.md),
  [rate limiting](../building-blocks/rate-limiting.md), [search](../building-blocks/search.md),
  [partitioning](../building-blocks/partitioning.md), [caching](../building-blocks/caching.md).
