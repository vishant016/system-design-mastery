# Design a Live Streaming Platform with Live Comments (Twitch / YouTube Live)

!!! abstract "The problem in one minute"
    A broadcaster points an encoder at your platform and, a few seconds later, a million people watch,
    comment and react in real time. It looks like [video streaming](video-streaming.md) with the clock
    turned on, but the clock changes everything: processing becomes a **real-time pipeline with no retry
    and no second take**, and delivery becomes a synchronized thundering herd, because every viewer asks
    for the *same* newest segment at the *same* instant. Beside the video sits a second system with a
    different shape: pub/sub fan-out of comments and reactions to rooms of up to a million people, where
    no human can read 1,700 comments per second, so you sample and aggregate instead of delivering
    everything. The decisive choices are the latency tier, how fan-out is layered, and how state
    survives the death of any single box mid-stream.

## 1. Clarify the problem

| Question | Why it matters | Assumed answer |
|---|---|---|
| User-generated channels or a few premium events? | UGC means huge numbers of small streams; events mean a few giant ones | Both: ~100K concurrent channels at peak, plus events with 1M+ viewers on one stream |
| Target glass-to-glass latency? | Picks the protocol, segment sizes, CDN behavior and cost | 2–5 s by default; sub-second for an "interactive" tier (guests, auctions) |
| Concurrent viewers? | Egress, gateway fleet, CDN capacity | 15M at peak platform-wide (6M average); 1M on the largest single stream |
| Which broadcaster tools? | Ingest protocols | OBS-style encoders (RTMP/RTMPS, SRT), browsers and phones (WebRTC) |
| Transcode every channel? | Compute cost scales with channels, not viewers | Only channels with enough viewers get a full ladder; the rest get source passthrough |
| Live comments and reactions? | A second real-time system with its own fan-out | Yes: chat, reactions, viewer count, moderation |
| DVR and replay? | Recording pipeline, storage | Rewind while live; VOD kept 14 days by default |
| Paid chat highlights and moderation? | Priority delivery; takedown hooks | Yes: paid and moderator messages are never sampled away; streams and comments removable within seconds |

## 2. Requirements

**Functional**

- Broadcasters create a channel, get a stream key and ingest URLs, and go live from standard encoders.
- Viewers watch with adaptive bitrate at 2–5 s latency; an opt-in sub-second tier for small interactive sessions.
- Live chat: post, see others' comments, delete/timeout/ban by moderators, slow mode and follower-only mode.
- Reactions (hearts, emotes) shown as aggregated bursts; an approximate live viewer count.
- DVR rewind during the stream; automatic VOD when it ends, with chat replay aligned to the video.

**Non-functional**

- Glass-to-glass latency p50 ≤ 3 s, p95 ≤ 5 s on the default tier; chat delivery p95 ≤ 1 s.
- Video availability 99.95% per stream-minute; an ingest node failure causes at most a few seconds of stall.
- Rebuffer ratio under 1% of watch time even during a 1M-viewer spike.
- Chat degrades gracefully: under overload it samples, it never stalls video.
- Cost: egress and transcode are the two biggest lines; both must scale sub-linearly where possible.

**Out of scope**: recommendations and discovery, ads insertion (server-side ad stitching is a natural
extension of the packager), payments internals, copyright fingerprinting (a hook in the moderation path).

## 3. Back-of-the-envelope estimates

### Video

- **Ingest:** 100K concurrent broadcasts × 6 Mbps average source = **600 Gbps** at peak. Each stream
  is a long-lived connection, so the ingest fleet is sized by connections and bitrate, not by RPS.
- **Transcoding:** assume 20% of live channels have enough viewers to deserve a ladder: 20K channels at
  peak. A 1080p60 source to a five-rung ladder (720p60 3.5 Mbps, 720p30 2.5, 480p 1.2, 360p 0.6,
  160p 0.2 ≈ 8 Mbps of output) costs, as a rough assumption, ~16 vCPUs in software:

$$
20{,}000 \times 16 \approx 3.2 \times 10^{5}\ \text{vCPUs at peak}
$$

  The other 80K channels get passthrough plus one cheap 360p rung (~2 vCPUs each, 1.6 × 10⁵ vCPUs), so
  the total is ~4.8 × 10⁵ vCPUs — about 30% of the 1.6 × 10⁶ a full ladder for every channel would
  need. Even so, this is why large live platforms move to hardware encoders (GPUs or dedicated ASICs).

- **Egress:** 15M viewers × 3.5 Mbps average delivered bitrate ≈ **52.5 Tbps at peak**. At the 6M
  average: 6M × 3.5 Mbps = 21 Tbps, so daily egress ≈ \( 21 \times 10^{12} \times 10^{5} / 8 \approx 2.6 \times 10^{17} \) B ≈ **260 PB/day**.
- **The 1M-viewer stream:** 1M × 4 Mbps (big events skew to TVs) = **4 Tbps** for one stream. At ~70 Gbps
  of usable throughput per 100 Gbps edge server, that is ~57 servers' worth of edge capacity, spread
  across hundreds of PoPs.
- **Request rate for that stream:**
    - Classic HLS, 2 s segments: per viewer 0.5 segment + 0.5 playlist requests/s → **1M RPS**.
    - LL-HLS with 0.5 s parts: 2 part + 2 playlist requests/s → **4M RPS**. Low latency quadruples the request rate.
- **Origin load for that stream:** 6 renditions × (2 parts + 2 playlist versions)/s = 24 new objects/s. With
  300 edge PoPs fetching independently, the origin would see 24 × 300 ≈ 7,200 RPS; behind ~10 regional
  shields with request coalescing, 24 × 10 = **240 RPS**. Tiered caching turns 4M RPS into hundreds.
- **Recording:** at the 50K-broadcast average, sources are 50K × 6 Mbps = 300 Gbps; ladders for the
  ~10K transcoded channels add 10K × 8 Mbps = 80 Gbps, and the low rung for the other ~40K adds
  40K × 0.6 Mbps = 24 Gbps. Total ≈ 400 Gbps ≈ \( 4 \times 10^{11} \times 10^{5} / 8 = 5 \times 10^{15} \)
  B ≈ **5 PB/day**; 14-day retention keeps a rolling ~70 PB. Sources are ~75% of those bytes, so the real
  lever is retention, not dropping rungs.

### Chat and reactions

- **Comments on the 1M-viewer stream:** if 5% of viewers chat (50K) and each posts once per 30 s at hype
  moments, that is ~1,700 comments/s. Delivering every comment to every viewer:

$$
1{,}700 \times 10^{6} = 1.7 \times 10^{9}\ \text{deliveries/s}
$$

  Pointless as well as expensive: a human reads perhaps 5–10 comments per second. Capping display at
  10 comments/s per viewer gives 10⁷ comment deliveries/s; batching them into 2 frames/s gives
  **2 × 10⁶ frames/s**, at ~1.5 KB per frame ≈ 3 GB/s ≈ 24 Gbps out of the gateways.
- **Reactions:** 20% of 1M viewers tapping twice a second = **400K reactions/s**. Each gateway sums them
  over 250 ms windows: 300 gateways × 4 windows/s = 1,200 partial counts/s into the aggregator, which
  publishes one merged count 4 times a second. Aggregation turns 400K/s into ~1K/s.
- **Connections:** 15M concurrent viewers with a WebSocket or SSE connection each. At a conservative
  100K connections per gateway, that needs 150 gateways; plan ~300 for zone loss and deploys. A 1M-viewer
  room is spread across essentially all of them, so **one published batch reaches ~300 gateways, not 1M
  sockets**; each gateway does the last-hop fan-out in memory.
- **Platform-wide chat storage:** 5% of 15M = 750K chatters × 1/30 s ≈ 25K comments/s at peak; at
  ~10K/s on average that is ~10⁹ comments/day × 200 B ≈ **200 GB/day**. Small next to video.

!!! info "The shape of the problem"
    Video is a bandwidth problem solved by the CDN; its hard parts are latency and synchronized
    demand. Chat is a fan-out problem solved by hierarchy and sampling; its hard part is deciding what
    *not* to deliver. They share nothing but the stream ID, so build them as separate systems that fail
    independently: chat falling over must never stop video.

## 4. API design

```http
POST /v1/channels/ch_42/streams
Authorization: Bearer <broadcaster token>
{ "title": "Speedrun finals", "latency_mode": "low", "record": true }

201 Created
{ "stream_id": "st_9fA2", "stream_key": "live_sk_...redacted...",
  "ingest": { "rtmps": "rtmps://ingest.example.com:443/app",
              "srt":   "srt://ingest.example.com:9000?streamid=...",
              "whip":  "https://ingest.example.com/whip/st_9fA2" } }

GET /v1/streams/st_9fA2/playback
200 { "manifest_url": "https://live.cdn.example.com/st_9fA2/master.m3u8?tok=...",
      "latency_mode": "low", "dvr_window_s": 21600, "realtime_url": "wss://rt.example.com/v1" }
```

The real-time channel carries chat, reactions and counts over one WebSocket (SSE plus HTTP POST is a fine
fallback):

```json
// client -> server
{ "op": "join", "room": "st_9fA2", "resume_after": "c_7731" }
{ "op": "comment", "room": "st_9fA2", "client_msg_id": "b7e1...", "text": "GG", "video_ts_ms": 5412330 }
{ "op": "react", "room": "st_9fA2", "counts": { "heart": 6, "fire": 2 } }

// server -> client, about twice a second
{ "op": "batch", "room": "st_9fA2", "seq": 88213,
  "comments": [ { "id": "c_7735", "user": "...", "text": "...", "pri": "normal" } ],
  "deleted": ["c_7702"], "reactions": { "heart": 18402, "fire": 3910 }, "viewers": 1023000 }
```

Moderation (`POST /v1/streams/{id}/moderation` with delete, timeout or ban) and chat replay
(`GET /v1/videos/{id}/chat?from_ms=&to_ms=`) are plain HTTP. Design notes:

- Clients coalesce reactions locally and send **counts once a second**, not one message per tap.
- `client_msg_id` makes comment posting idempotent across reconnects; `video_ts_ms` (the player's position
  in the stream timeline) lets VOD chat replay line up with the video.
- The stream key is a bearer secret: store only its hash, allow rotation, never log it.
- WHIP ([RFC 9725](https://datatracker.ietf.org/doc/html/rfc9725)) standardizes WebRTC ingest as a single
  HTTP POST of an SDP offer, which is what lets browsers and phones broadcast without plugins.

## 5. Data model

| Entity | Key | Main fields | Store | Why |
|---|---|---|---|---|
| Channel | `channel_id` | owner, stream key hash, chat settings, ladder policy | Sharded relational | Small, transactional, read on go-live |
| Stream session | `stream_id` | channel_id, state, **ingest_epoch**, ingest node, transcoder node, last media sequence, started_at | Strongly consistent store with compare-and-set (relational primary or etcd-like) | The fencing point for failover; must never have two owners |
| Media objects | `/live/{stream_id}/{rendition}/{seq}.m4s` and parts | bytes | Object storage (hot tier) + CDN | Immutable once written, cacheable forever |
| Playlists | `/live/{stream_id}/{rendition}.m3u8` | rolling list | Origin packager memory, mirrored to object storage | Changes every part; short TTL at CDN |
| Comment | (`stream_id`, hour bucket), `comment_id` | user, text, video_ts_ms, state (visible, held, deleted), priority | Wide-column store; ordered log first | Append-heavy, read by stream and time range for replay |
| Moderation state | (`channel_id`, `user_id`) | ban/timeout until, reason | KV with cache at comment service | Checked on every comment |
| Room membership | gateway memory | room → local connections | In memory only | Rebuilt on reconnect; never persisted |
| Viewer count snapshots | (`stream_id`, minute) | concurrent, unique (HLL) | Time-series store | Analytics and creator dashboards |

The stream session row is the only piece of state that needs strong consistency. Everything else is
either immutable (segments), append-only (comments), or soft state that can be rebuilt (room membership,
counts). Keeping the strongly consistent surface tiny is what makes the rest easy to scale.

## 6. High-level design

The system splits into a **video plane** and an **interaction plane** that share only the stream ID.

```mermaid
flowchart LR
    BC["Broadcaster encoder<br/>RTMPS, SRT or WHIP"]
    ING["Ingest edge PoP<br/>terminate, authenticate"]
    CTRL["Stream control plane<br/>session state, epochs"]
    TC["Real-time transcoder<br/>ladder or passthrough"]
    PKG["Packager<br/>CMAF parts, playlists"]
    ORG["Live origin<br/>holds newest parts"]
    REC["Recording store<br/>object storage"]
    SH["Regional shields<br/>request coalescing"]
    EDGE["CDN edges"]
    VW["Viewers"]
    VOD["VOD pipeline<br/>finalize, re-encode"]
    MOD["Video safety<br/>sampled frames"]

    BC -->|"media"| ING
    ING -->|"claim epoch"| CTRL
    ING -->|"backbone"| TC
    TC --> PKG
    PKG --> ORG
    PKG --> REC
    TC -->|"frames"| MOD
    MOD -->|"terminate"| CTRL
    ORG --> SH
    SH --> EDGE
    EDGE --> VW
    REC --> VOD
```

```mermaid
flowchart LR
    V["Viewers"]
    GW["Real-time gateways<br/>WebSocket, local fan-out"]
    CS["Comment service<br/>validate, rate limit"]
    MODC["Moderation<br/>rules, ML, mod actions"]
    LOG["Comment log<br/>partitioned by stream"]
    SAMP["Room sampler<br/>priority, batching"]
    PS["Pub/sub<br/>room topics"]
    RA["Reaction and viewer<br/>count aggregator"]
    CST[("Comment store<br/>for replay")]

    V <-->|"frames"| GW
    GW -->|"comments"| CS
    CS --> MODC
    MODC --> LOG
    LOG --> SAMP
    LOG --> CST
    SAMP -->|"batches"| PS
    PS -->|"subscribed gateways"| GW
    GW -->|"partial counts"| RA
    RA --> PS
```

**Video path.** The encoder connects to the nearest ingest PoP. The ingest node authenticates the stream
key, **claims the stream session with a new epoch**, and forwards media over the backbone to a transcoder,
which produces the ladder (or remuxes for passthrough) with keyframes aligned across renditions. The
packager cuts CMAF segments and sub-second parts, appends them to playlists in the live origin, and writes
them to the recording store. Players request playlists and parts from the edge, which misses to a shield,
then the origin. With LL-HLS, a request for a part that does not exist yet is **held open** and answered
the moment the part is published, so players learn about new media without polling.

**Interaction path.** A comment goes viewer → gateway → comment service (auth, rate limit, ban check,
fast rules) → comment log, partitioned by `stream_id`. A per-room sampler selects what to show and
publishes a batch every ~500 ms to the room topic; every gateway with a viewer in that room is subscribed
and pushes the batch to its local sockets. Reactions and viewer counts flow the other way: gateways
pre-aggregate, a central aggregator merges, and the totals ride the same batches.

```mermaid
sequenceDiagram
    participant BC as Broadcaster
    participant ING as Ingest node
    participant CP as Control plane
    participant TC as Transcoder
    participant PK as Packager and origin
    participant ED as CDN edge
    participant PL as Player
    BC->>ING: connect, publish with stream key
    ING->>CP: claim st_9fA2 (expected epoch 0)
    CP-->>ING: ok, epoch 1
    ING->>TC: forward media, epoch 1
    TC->>PK: encoded GOPs for 5 renditions
    PK->>PK: cut part 0.5 s, update playlists
    PL->>ED: GET 720p playlist, wait for next part
    ED->>PK: forward blocking request (coalesced per PoP)
    PK-->>ED: playlist with new part
    ED-->>PL: playlist
    PL->>ED: GET part
    ED-->>PL: part bytes (cached for all other viewers)
    Note over PL: playback about 3 s behind the broadcaster
```

## 7. Deep dives

### 7.1 Ingest and real-time transcoding

**Ingest protocols.** You will support several, because broadcasters use what their tools speak.

| Protocol | Transport | Strengths | Weaknesses | Use for |
|---|---|---|---|---|
| RTMP / RTMPS | TCP | Every encoder supports it; simple | Head-of-line blocking on lossy links; HEVC, AV1 and multitrack need [Enhanced RTMP](https://veovera.org/docs/enhanced/enhanced-rtmp-v2) on both ends | Default desktop ingest |
| [SRT](https://github.com/Haivision/srt) | UDP with ARQ retransmission and a configurable latency window | Survives packet loss on long or mobile paths; encryption built in | Fewer consumer tools; tuning the latency window matters | Professional and remote production, contribution links |
| WebRTC via WHIP | UDP (SRTP), congestion control | Browser and mobile native, sub-second | Encoder quality and bitrate control vary by browser; more CPU per stream at ingest | In-browser broadcasting, interactive guests |

The ingest node normalizes everything into one internal media format, and runs at the edge so the lossy
public-internet path is short and the long haul rides your backbone. Twitch described PoPs that terminate
streams plus a routing layer that picks the origin for each one in
[Ingesting Live Video Streams at Global Scale](https://blog.twitch.tv/en/2022/04/26/ingesting-live-video-streams-at-global-scale/).

**Keyframes.** All renditions must cut segments on keyframes at the *same* timestamps or players cannot
switch rungs cleanly. Broadcasters send arbitrary GOPs (some every 10 s), so the transcoder **forces
keyframes** every ~2 s. Passthrough channels inherit the broadcaster's GOP, one reason to publish encoder
settings guidance.

**Which channels get a ladder?** Transcode cost is per channel; benefit is per viewer. Policy options:

| Option | Cost | Viewer experience | Notes |
|---|---|---|---|
| Ladder for everyone | Highest (100K × 16 vCPU) | Best | Wastes most compute on channels nobody watches |
| Passthrough only | Near zero | Viewers on weak networks rebuffer | Fine for v1 |
| **Ladder when viewers exceed a threshold, passthrough otherwise** | ~20% of full | Good where it matters | Must add rungs mid-stream without breaking playback |
| Passthrough + one low rung for all, full ladder above threshold | ~30% | Good everywhere | A cheap 360p rung covers mobile viewers of small channels |

**Decision:** passthrough plus one cheap low rung for every channel, full ladder when concurrent viewers
cross a threshold (with hysteresis so a channel at the threshold does not flap). New players see added
rungs in the master playlist; existing players pick them up on their next master refresh.

**Real-time constraint.** A live transcoder that falls behind can never catch up — there is no backlog to
drain. Place jobs with headroom (~70% utilization per box), and under overload drop the most expensive rung
first (720p60 becomes 720p30) rather than letting every rung slip.

### 7.2 Latency tiers and delivery at 1M concurrent viewers

Latency is a product decision with a cost curve. Each tier changes the delivery mechanism.

| Tier | Glass-to-glass | Mechanism | Scales via | Relative cost per viewer (rough) | Use for |
|---|---|---|---|---|---|
| Standard HLS/DASH | 15–30 s | 4–6 s segments, player buffers ~3 segments | Any HTTP CDN | 1× | Passive viewing, maximum compatibility |
| Reduced-latency HLS/DASH | 6–10 s | 1–2 s segments | Any HTTP CDN | ~1.1× (more requests) | Safe default when the CDN lacks LL support |
| LL-HLS / LL-DASH (chunked CMAF) | 2–5 s | Sub-second parts or chunked transfer, blocking playlist reload | CDN with request holding and coalescing | ~1.3× | **Default** for interactive UGC with chat |
| WebRTC (SFU cascade) | 0.2–1 s | UDP media forwarded by selective forwarding units | Your own SFU fleet, not HTTP caches | 5–10× | Guests on stream, auctions, betting, watch parties |

**Where the seconds go (LL-HLS).** Encoder capture and encode at the broadcaster: 0.3–1 s. First mile:
0.1–0.3 s. Transcode (decode, lookahead, encode): 0.3–1 s. Packaging into a part: one part duration,
0.33–1 s. CDN propagation: 0.1–0.3 s. Player buffer: 2–3 parts, 1–1.5 s. Total: roughly 2.5–5 s. The
player buffer is the only large term you control freely, and it is also your only defense against
network jitter — latency and rebuffering trade against each other directly.

**How LL-HLS works.** The [HLS spec, RFC 8216](https://datatracker.ietf.org/doc/html/rfc8216), was
extended with low-latency features in the [second-edition draft](https://datatracker.ietf.org/doc/draft-pantos-hls-rfc8216bis/)
(in final review at the RFC Editor as of January 2027, and due to replace RFC 8216):
segments are published as smaller **partial segments**; a player can ask for a playlist version that does
not exist yet and the server **blocks** until it does; **preload hints** let the player request the next
part before it is complete, so bytes stream as they are encoded; and **rendition reports** let a player
switch rungs without an extra round trip. Apple introduced these at
[WWDC 2019](https://developer.apple.com/videos/play/wwdc2019/502/); see also Apple's guide to
[enabling low-latency HLS](https://developer.apple.com/documentation/http-live-streaming/enabling-low-latency-http-live-streaming-hls).
LL-DASH reaches the same place with chunked-transfer CMAF.

**The synchronized herd.** In VOD, a million viewers are spread across a two-hour film. In live, they all
want *part 18,402 of the 720p rendition* within the same 100 ms. Three CDN behaviors make that survivable:

1. **Request coalescing at every tier.** The first miss goes upstream; concurrent requests for the same
   key wait on that single fetch. Facebook described this live thundering-herd problem and its fix in [Under the Hood: Broadcasting Live Video to Millions](https://engineering.fb.com/2015/12/03/ios/under-the-hood-broadcasting-live-video-to-millions/).
2. **Consistent hashing inside a PoP.** Each part is cached on one (or two) servers per PoP rather than all
   of them, so the PoP fetches it once.
3. **Correct cache headers.** Parts and segments are immutable: cache for hours. Playlists change every
   part: TTL of about one part duration, and the blocking-reload query parameters must be part of the cache
   key (otherwise every viewer gets a stale version).

**Origin math with tiers.** From section 3: 7,200 RPS at origin without shields, 240 RPS with ten.
Origin load becomes independent of viewer count. The remaining limits are edge egress (4 Tbps) and ISP
peering, which is why large events are planned with CDN and ISP partners and split across several CDNs
with per-session steering; Meta has written about
[scaling live for millions of concurrent viewers](https://engineering.fb.com/2020/10/22/video-engineering/live-streaming/).

**WebRTC is a different architecture.** Sub-second delivery cannot use HTTP caches: a selective
forwarding unit (SFU) forwards each packet to its subscribers, cascaded for larger audiences, holding
per-viewer state and congestion control. **Decision:** LL-HLS for everyone by default; WebRTC only for
participants (broadcaster plus guests) and small interactive rooms. A guest panel is composed server-side
and delivered to the mass audience over LL-HLS. WHEP, the playback counterpart of WHIP, is widely
implemented but was still an [Internet-Draft](https://datatracker.ietf.org/doc/draft-ietf-wish-whep/) as of
January 2027.

**Media over QUIC (MoQ) is the one to watch.** [MoQ Transport](https://datatracker.ietf.org/doc/draft-ietf-moq-transport/)
publishes media as named objects over QUIC or WebTransport, and relays cache and fan them out, so it aims for
WebRTC-like delay with CDN-like scaling. As of January 2027 it is still an Internet-Draft, and a new
draft version can break deployed clients, although [Cloudflare runs public relays](https://developers.cloudflare.com/moq/).
Keep the packager's output (CMAF) independent of the delivery protocol so you can add MoQ later; do not make
it the only path for a mass audience yet.

**DVR and VOD.** The packager writes every part to the recording store and maintains a long "event"
playlist beside the short live-edge one; rewind traffic is spread over time and behaves like VOD. When the
stream ends, the VOD pipeline closes the playlist, generates thumbnails and, for popular recordings,
re-encodes the source more efficiently. Sequence numbers and timestamps must stay continuous across ingest
failovers (section 7.4) or the VOD has gaps and audio drift.

### 7.3 Live comments and reactions for a million-viewer room

**Layered fan-out.** Fan-out happens in two hops: the room's batch is published once to pub/sub, delivered
to every subscribed gateway (~300), and each gateway writes it to its local sockets. Gateways subscribe to
a room topic when their first viewer joins and unsubscribe when their last leaves, so a small room with 12
viewers touches one or two gateways. LinkedIn described the same shape — frontends keeping an in-memory
map of live video to connections, a dispatcher layer deciding which frontends get each event — in
[Streaming a Million Likes/Second](https://www.infoq.com/presentations/linkedin-play-akka-distributed-systems/).

```mermaid
sequenceDiagram
    participant VA as Viewer A
    participant G1 as Gateway 17
    participant CS as Comment service
    participant LG as Comment log
    participant SM as Room sampler
    participant PS as Pub/sub
    participant G2 as Gateway 203
    participant VB as Viewers on G203
    VA->>G1: comment(client_msg_id, text)
    G1->>CS: forward with user and room
    CS->>CS: dedup id, rate limit, ban check, fast rules
    CS->>LG: append (partition by stream)
    CS-->>G1: accepted as c_7735
    G1-->>VA: echo own comment immediately
    LG->>SM: consume
    SM->>SM: score, sample, build 500 ms batch
    SM->>PS: publish batch to room topic
    par to every subscribed gateway
        PS->>G1: batch
    and
        PS->>G2: batch
    end
    G2->>VB: write frame to each local socket
```

**Why sample, and how.** At 1,700 comments/s, the choice is not *whether* to drop but *which* to drop.
Options:

| Option | What viewers see | Pros | Cons |
|---|---|---|---|
| Deliver everything | Unreadable wall of text | Simple, "fair" | 1.7 × 10⁹ deliveries/s; clients choke |
| Uniform random sample to N/s | A representative trickle | Cheap, stateless | Drops paid and moderator messages; ignores relationships |
| **Priority sampling** | Paid, creator, moderator and verified messages always; the rest sampled by quality score | Matches what people value | Needs a scoring step and tuning |
| Sharded sub-rooms (each shard of ~20K viewers sees mostly its own shard's chat) | A local conversation that feels alive | Conversation is readable; work splits naturally | Viewers in different shards see different chat; screenshots disagree |

**Decision:** priority sampling for one global stream per room, with three guarantees: (1) a viewer always
sees their own comment (echoed locally by their gateway, regardless of sampling); (2) high-priority
messages (paid, creator, moderators, pinned) bypass sampling; (3) the sample rate is adaptive — below
~10 comments/s everything is delivered, which is the case for the vast majority of rooms. For the very
largest rooms, add sharded sub-rooms as an opt-in "local chat" view; the platform-wide view stays the
sampled global stream.

**Batching.** One frame per ~500 ms per room carries comments, deletions, reaction totals and the viewer
count, dividing per-message overhead (syscalls, TLS records, framing) by the batch size. Each batch has a
`seq`; a reconnecting client sends `resume_after` and the gateway replays from a ~30 s per-room ring
buffer instead of hitting storage.

**Reactions are counts, not messages.** Clients send per-second counts, gateways sum per room over 250 ms,
the aggregator merges and publishes totals, and viewers see a burst animation sized by the delta.

**Moderation hooks.** *Synchronous* checks in the comment path (< 50 ms budget): cached ban and timeout
lookups, per-user and per-room [rate limits](../building-blocks/rate-limiting.md), slow mode,
follower-only mode, blocked terms. *Asynchronous* after publish: ML classifiers and human moderators; a
removal rides the next batch as `deleted: [id]` and clients hide it. Risky channels can enable a hold mode
that sends suspicious comments to moderators before release, at the cost of latency.

The video plane has its own hook: sampled frames go to classifiers, and trust and safety can terminate a
stream — a control-plane state change (section 7.4) that drops the ingest connection and ends the playlist.

**Viewer counts are approximate by design.** Each gateway reports `(room, local count)` every 5 s; the
aggregator sums the latest report per gateway and expires reports older than ~15 s, so a crashed gateway's
viewers drop out automatically. Viewers without a chat connection are counted from playback heartbeats.
Displayed numbers are rounded ("1.02M"), so a few percent of error is invisible. Unique viewers use a
[HyperLogLog](../building-blocks/probabilistic.md) sketch per stream; numbers that drive payouts come from
batch log processing, as in [ad click aggregation](ad-click-aggregation.md).

**Chat persistence.** The comment log is the source of truth; a consumer writes comments (with
`video_ts_ms`, and deletions as tombstones) into the comment store, so VOD chat replay is a range query by
video timestamp.

### 7.4 When an ingest server dies mid-stream

In VOD, a dead worker means a retry; in live, the seconds in flight are gone. The goal is to reduce a box
failure to a short stall with continuous timestamps. Without design, the encoder reconnects to a different
node, which starts a fresh session: segment numbering restarts at zero, playlists jump backwards, players
error out, and the VOD has a hole. Options:

| Option | Recovery | Cost | Notes |
|---|---|---|---|
| Reconnect and start a new session | 5–20 s outage, players often fail | None | Acceptable only for v1 |
| **Reconnect and resume the session (epochs + continuity)** | 2–6 s stall, playback continues | Low | The default for every channel |
| Dual ingest (broadcaster sends primary and backup feeds to two PoPs) | Near-seamless switch | 2× ingest bandwidth and encoder support | Premium events |
| Redundant transcode pipelines on the same input | Near-seamless for transcoder failures | 2× transcode | Premium events; pair with dual ingest |

**Resume with fencing.** On reconnect, the new ingest node does a compare-and-set on the session row: "set
`ingest_epoch` to 2 if it is 1". Media carries its epoch, and once the packager has seen epoch 2 it
**rejects anything from a lower epoch**. That closes the dangerous race: the old node may be partitioned
rather than dead and keep pushing stale media; without fencing, two pipelines would interleave parts with
conflicting numbers in one playlist. This is the fencing-token idea used for leader leases; see
[failure modes](../distributed/failure-modes.md) and [consensus](../distributed/consensus.md).

The **packager owns sequence numbering**: it persists its last published sequence and presentation
timestamp to the session row, continues from there when a new epoch arrives, and inserts a discontinuity
marker (timestamps and encoder parameters may have changed). Players handle discontinuities; a playlist
that goes backwards they do not.

```mermaid
sequenceDiagram
    participant BC as Broadcaster
    participant N1 as Ingest node 1
    participant N2 as Ingest node 2
    participant CP as Control plane
    participant PK as Packager
    BC->>N1: media (epoch 1)
    N1->>PK: parts up to seq 18402
    Note over N1: node 1 is partitioned or crashes
    BC->>N2: reconnect after a few seconds
    N2->>CP: CAS epoch 1 to 2 for st_9fA2
    CP-->>N2: ok, epoch 2
    N2->>PK: media (epoch 2)
    PK->>PK: fence epoch 1, continue at seq 18403 with discontinuity
    N1-->>PK: late parts (epoch 1)
    PK->>PK: reject, stale epoch
```

**Grace period.** The session sits in `Reconnecting` for 60–90 s instead of ending; players keep polling
and chat stays open. Only when the window expires does the stream end and the VOD finalize.

```mermaid
stateDiagram-v2
    [*] --> Created
    Created --> Live: first media, epoch claimed
    Live --> Reconnecting: ingest lost
    Reconnecting --> Live: resume with epoch plus 1
    Reconnecting --> Ended: grace window expired
    Live --> Ended: broadcaster stops
    Live --> Terminated: safety takedown
    Ended --> VodProcessing: recording enabled
    VodProcessing --> VodReady: playlist closed, thumbnails
    Terminated --> [*]
    VodReady --> [*]
```

**Other component failures.** A dead **transcoder** is detected by missed heartbeats (1–2 s) and replaced;
the new one starts at the next forced keyframe, under the same epoch scheme. **Origins** run as an
active-standby pair per stream; the standby takes over numbering from the persisted session state, so
part names stay continuous and shields can fail over between them. If a **whole
origin region** fails, ingest PoPs route reconnecting streams to another region: a stall and a
discontinuity, not an outage.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks first |
|---|---|---|---|
| v1 | 100 channels, 10K viewers | One region; RTMP into an open-source media server that also transcodes; standard HLS with 4 s segments from one CDN; chat over a single WebSocket server with in-process rooms | Transcode CPU; one chat server holds all rooms; 20 s latency makes chat feel disconnected from video |
| v2 | 10K channels, 1M viewers, 100K on one stream | Ingest PoPs, transcoder fleet with threshold-based ladders, packager + origin + shields, LL-HLS; gateway fleet + pub/sub room topics + batching; session epochs | Chat on big rooms (deliver-everything melts clients); single CDN capacity at events; reconnect storms after gateway deploys |
| v3 | 100K channels, 15M viewers, 1M on one stream | Hardware encoders, priority sampling and aggregation, multi-CDN steering, dual ingest for events, multi-region origins, WebRTC tier for participants, regional chat clusters | Egress cost and ISP peering at event peaks; per-ASN quality issues dominate |

Invest early in **CMAF packaging**, so moving to low-latency HLS or adding DASH is a packager change, and
in **separating the interaction plane**: chat inside the media server process is the most common v1
mistake and the hardest to unwind under load.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Ingest node dies mid-stream | Few seconds of stall for one stream | Connection drop, session heartbeat | Encoder reconnect, epoch CAS resume, discontinuity marker, grace window |
| Split brain (old ingest still pushing) | Corrupted playlists | Two epochs seen at packager | Fencing: packager rejects lower epochs |
| Transcoder overload | All rungs fall behind real time | Encode speed below 1.0× | Headroom placement; shed the most expensive rung first |
| Thundering herd on newest part | Origin overload, global stalls | Shield miss rate, origin RPS | Coalescing at edge and shield, intra-PoP consistent hashing, correct cache keys |
| CDN brownout during an event | Rebuffering in some regions | Real-user metrics per CDN and ASN | Multi-CDN session steering; players fall back to alternative URLs |
| Gateway crash | ~50K viewers (up to 100K) lose chat; video unaffected | Connection count drop | Jittered reconnect, `resume_after` replay from room ring buffer |
| Reconnect storm after deploy | Auth and TLS overload | Connection rate spike | Gradual drain, randomized backoff, admission control |
| Chat spam wave or raid | Room unusable | Rate-limit trips, classifier scores | Slow mode, follower-only mode, per-room rate caps, sampling, automatic hold mode |
| Recording store slow | DVR and VOD gaps | Write latency, missing objects | Buffer locally on packager, async retries; live delivery does not depend on it |
| Harmful content live | Safety and legal exposure | Classifiers on sampled frames, user reports | Terminate via control plane in seconds; block VOD publication |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why / when to switch |
|---|---|---|---|
| Default delivery | LL-HLS over CMAF, 2–5 s | WebRTC for all | WebRTC everywhere costs several times more per viewer and cannot use HTTP caches; use it when sub-second is the product |
| Ladder policy | Threshold-based ladder + cheap low rung | Ladder for all | Ladder for all is fine when channels are few and all popular (an events platform) |
| Ingest redundancy | Resume with epochs; dual ingest for events | Dual ingest everywhere | Doubles ingest cost and requires encoder support; reserve for revenue-critical streams |
| Chat delivery | Global priority-sampled stream, batched | Deliver everything | Deliver-everything is correct and simpler below ~10 comments/s per room — most rooms |
| Large-room chat | Sampled global + optional sharded local view | Mandatory sharding | Sharding fragments the shared experience that makes live chat fun |
| Viewer count | Gateway and heartbeat aggregation, approximate | Exact per-connection registry | Exact counts need a strongly consistent registry for nothing users can perceive |
| Session state | Tiny strongly consistent record with CAS | Gossip or best-effort state | Without a fencing point, failover produces split brain on the playlist |

!!! tip "Principal's lens"
    - **Latency is a pricing tier, not a virtue.** Each step down (30 s → 5 s → 1 s) multiplies request
      rates or forces a different architecture. Ask what the product actually needs: chat-synced viewing
      needs ~3 s, betting and auctions need sub-second, a concert does not care.
    - **Keep the strongly consistent surface tiny.** One session row with an epoch is all the consensus
      the video plane needs. Everything else is immutable or soft state, which is what makes it cheap to
      replicate and safe to lose.
    - **Separate failure domains on purpose.** Chat overload, a viewer-count bug or a moderation outage
      must never stall video, and a transcoder bug must never break chat. Separate fleets, separate
      deploys, separate on-call dashboards.
    - **Measure glass-to-glass from the player**, using wall-clock timestamps embedded in the stream;
      server-side "part published" times look fine while drifted players sit 12 s behind. See
      [observability](../operations/observability.md).
    - **Big events are planned, not autoscaled.** A 1M-viewer event is a capacity reservation with CDNs and
      ISPs, a pre-warmed fleet, a game-day rehearsal and a runbook. Autoscaling reacts in minutes; the
      audience arrives in the first 60 seconds. See [capacity & cost](../operations/capacity-cost.md).

## 11. Interview follow-ups

??? question "Why not push every comment to every viewer if the infrastructure can handle it?"
    Because the client and the human cannot. Even if you could send 1.7 billion messages a second, each
    phone would receive 1,700 comments a second, burning battery and rendering an unreadable blur. The
    useful product is a readable sample with guarantees (your own message, paid and moderator messages
    always shown). Delivering everything below ~10 comments/s per room is still the right default — the
    sampler only kicks in for the few rooms that need it.

??? question "How do you get from 20 s to 3 s latency without rebuilding the CDN?"
    Shorten segments (1–2 s) first, which gets to 6–10 s on any CDN. Then move to LL-HLS or LL-DASH with
    chunked CMAF: partial segments, blocking playlist reloads and preload hints. That needs CDN support for
    holding requests, coalescing and cache keys that include the LL query parameters. Also force a short
    keyframe interval in the transcoder, and shrink the player's target buffer — which raises rebuffer
    risk, so tune it per network type.

??? question "A broadcaster's ingest server dies. Walk me through what viewers see."
    Players keep playing their 1–3 s buffer, then stall. The encoder reconnects within seconds to another
    node; that node claims the session with epoch+1, the pipeline resumes at the next media sequence and
    marks a discontinuity. Players recover after a stall of a few seconds. If the old node was only
    partitioned, the packager rejects its lower-epoch output. If no reconnect happens within the grace
    window, the stream ends and the VOD is finalized.

??? question "How would you show a live viewer count for a stream with a million viewers?"
    Do not maintain a global per-connection set. Gateways and playback heartbeats report local counts every
    few seconds; an aggregator sums the latest report per source and expires stale sources so crashed
    gateways drop out. Display a rounded value. Use HyperLogLog for unique viewers. Authoritative counts
    for payouts come from batch log processing.

??? question "When would you use WebRTC for viewers?"
    When sub-second latency is the product: live auctions, betting, interactive classes, watch parties
    with small audiences, or guests appearing on stream. It needs an SFU fleet (cascaded for larger
    audiences), costs several times more per viewer, and loses HTTP caching. A common hybrid uses WebRTC
    for participants and LL-HLS for the mass audience.

??? question "What changes for a once-a-year global event with 20M concurrent viewers?"
    The architecture stays; operations change: reserved multi-CDN capacity, ISP coordination, dual ingest
    and redundant transcode, pre-warmed shields, a waiting room to smooth the first-minute surge,
    reaction-only chat, and a rehearsal under synthetic load.

## References

- IETF, [RFC 8216: HTTP Live Streaming](https://datatracker.ietf.org/doc/html/rfc8216) and the [HLS second edition draft](https://datatracker.ietf.org/doc/draft-pantos-hls-rfc8216bis/) with low-latency extensions.
- Apple, [Enabling Low-Latency HTTP Live Streaming](https://developer.apple.com/documentation/http-live-streaming/enabling-low-latency-http-live-streaming-hls) and the [WWDC 2019 LL-HLS session](https://developer.apple.com/videos/play/wwdc2019/502/).
- IETF, [RFC 9725: WebRTC-HTTP Ingestion Protocol (WHIP)](https://datatracker.ietf.org/doc/html/rfc9725).
- Haivision, [SRT (Secure Reliable Transport) reference implementation](https://github.com/Haivision/srt).
- Twitch Engineering, [Ingesting Live Video Streams at Global Scale](https://blog.twitch.tv/en/2022/04/26/ingesting-live-video-streams-at-global-scale/).
- Meta Engineering, [Under the Hood: Broadcasting Live Video to Millions](https://engineering.fb.com/2015/12/03/ios/under-the-hood-broadcasting-live-video-to-millions/) and [Scaling Live streaming for millions of viewers](https://engineering.fb.com/2020/10/22/video-engineering/live-streaming/).
- Akhilesh Gupta (LinkedIn), [Streaming a Million Likes/Second: Real-Time Interactions on Live Video](https://www.infoq.com/presentations/linkedin-play-akka-distributed-systems/), QCon London.
- [DASH Industry Forum](https://dashif.org/) — low-latency DASH guidelines.
- Related on this site: [Video streaming](video-streaming.md), [Chat system](chat-system.md), [CDN & Edge](../building-blocks/cdn.md), [Queues, pub/sub & logs](../building-blocks/messaging.md), [Probabilistic data structures](../building-blocks/probabilistic.md), [Resilience patterns](../patterns/resilience.md), [Discord](../real-world/discord.md).
