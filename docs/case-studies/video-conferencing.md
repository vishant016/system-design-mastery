# Design a Video Conferencing System

!!! abstract "The problem in one minute"
    Build a Zoom or Google Meet: people join a meeting from a browser or an app and see and hear each other
    with conversational latency, from two-person calls up to meetings of a few hundred. You do not stream
    files; you move **live audio and video over UDP** with a mouth-to-ear delay budget of roughly 150–250 ms, across
    NATs and corporate firewalls, to receivers whose bandwidth changes from second to second. The design
    splits into a small, conventional **signaling plane** (who is in the meeting, offer/answer, keys) and a
    huge, unconventional **media plane** of selective forwarding units (SFUs) that route packets without
    decoding them. The decisive choices are the topology (SFU, not mesh or MCU), how each receiver gets a
    stream it can afford (simulcast or SVC plus congestion control), where media servers sit relative to
    participants (regional SFUs, cascaded for spread-out meetings), and what end-to-end encryption costs you
    in features.

## 1. Clarify the problem

| Question | Why it matters | Assumed answer |
|---|---|---|
| Meeting sizes? | Topology, per-meeting fan-out, layout | Median 3–5 participants; interactive meetings up to 300; webinars with 10K+ view-only attendees go to a [live streaming](live-streaming.md) pipeline |
| Clients? | Protocol stack | Browsers (standard WebRTC) and native desktop/mobile apps (same media stack, more control) |
| Scale? | Fleet sizing | 10M concurrent participants at the daily peak, globally (assumption for sizing) |
| Latency target? | Everything in the media path | Mouth-to-ear under ~250 ms p95 within a continent, ideally under 150 ms (section 7.3) |
| Video quality? | Bandwidth, CPU | Up to 720p for the active speaker by default, 1080p optional; thumbnails at 180p |
| Recording and transcription? | Server-side access to media | Yes, optional per meeting, stored in the cloud |
| End-to-end encryption? | Whether servers may see media | Optional per meeting; disables server-side features |
| Screen sharing, chat, reactions? | Extra tracks and data channels | Yes; screen share is a separate high-resolution, low-frame-rate track |
| Phone dial-in (PSTN)? | Gateways, codecs | Out of scope for the core design; a gateway is just another participant |

## 2. Requirements

**Functional**

- Create and schedule meetings; join by link with a token; waiting room and host controls (mute, remove, lock).
- Send and receive audio, camera video and screen share; choose layouts (speaker view, gallery of N tiles).
- Active speaker detection; mute state, raised hands, chat and reactions over a data channel.
- Optional cloud recording and live transcription; optional end-to-end encrypted (E2EE) meetings.
- Reconnect transparently after network changes (Wi-Fi to cellular) and server failures.

**Non-functional**

- **Latency:** media one-way delay p95 < 250 ms mouth-to-ear inside a continent; join time (click to first
  frame) p95 < 3 s.
- **Quality under adversity:** usable audio at 10% random packet loss and 100 kbps; video degrades by
  resolution and frame rate, never by freezing audio.
- **Availability:** 99.99% for joining meetings; an SFU crash interrupts media for at most a few seconds.
- **Scale:** 10M concurrent participants, 300 per interactive meeting, elastic with a strong daily cycle.
- **Security:** media always encrypted in transit (DTLS-SRTP); E2EE available where the trade-offs are
  acceptable; no participant learns another's IP address.
- **Cost:** media egress is the dominant cost line; the design must keep per-participant egress bounded
  regardless of meeting size.

**Out of scope:** PSTN and SIP room systems internals, the calendar/scheduling product, AI meeting summaries
(a consumer of transcripts), and billing.

## 3. Back-of-the-envelope estimates

**Per-participant bitrates (assumptions, consistent with public vendor guidance).** Opus audio at ~32–40 kbps
plus packet overhead; camera video sent as three simulcast layers: 720p at ~1.5 Mbps, 360p at ~500 kbps, 180p
at ~150 kbps, so ~2.2 Mbps up. Zoom's own
[bandwidth guide](https://library.zoom.com/admin-corner/network-management/quality-of-service-and-network-best-practices-explainer/calculating-bandwidth-usage-for-zoom-meetings-and-phone)
lists 2.6 Mbps up and 1.8 Mbps down for 720p group meetings, and 60–80 kbps for voice. Upload exceeding download
is what you expect when senders publish several layers and each receiver takes one.

**Fleet egress.** Assume 60% of participants have cameras on and each receiver downloads on average ~1.5 Mbps
(one large tile plus several thumbnails):

$$
\text{SFU ingress} \approx 10^{7} \times 0.6 \times 2.2\ \text{Mbps} \approx 13\ \text{Tbps}
$$

$$
\text{SFU egress} \approx 10^{7} \times 1.5\ \text{Mbps} = 15\ \text{Tbps}
$$

That is the same order as a large video-on-demand service, but without CDN caching: every byte is unique to
one receiver and generated in real time.

**Per-meeting fan-out.** In a meeting of \( N \) people where everyone receives everyone, the SFU sends
\( N(N-1) \) video streams. For \( N = 10 \): 90 streams; for \( N = 100 \): 9,900 streams, which no client
could decode anyway. So receivers subscribe to a bounded set: the active speaker at high quality plus at most
\( k \) thumbnails (say 24 on desktop, 4–9 on mobile). Egress per meeting becomes \( O(N \cdot k) \), not
\( O(N^2) \).

**Servers.** SFUs forward packets without decoding, so they are bound by packets per second and NIC bandwidth,
not codec CPU. A public data point: Jitsi's
[Videobridge performance evaluation](https://jitsi.org/jitsi-videobridge-performance-evaluation) forwarded
1,056 audio/video stream pairs (550 Mbps in plus out) at about 20% CPU on a quad-core Xeon E5-1620 v2. mediasoup's
[scalability notes](https://mediasoup.org/documentation/v3/scalability/) say one worker (one core) typically
handles "over ~500 consumers". Assume a 32-core server with a 25 Gbps NIC that you run at ~10 Gbps of egress
to keep headroom for failover and packet bursts:

$$
\frac{10\ \text{Gbps}}{1.5\ \text{Mbps per receiver}} \approx 6{,}700\ \text{participants per server}
\quad\Rightarrow\quad \frac{10^{7}}{6{,}700} \approx 1{,}500\ \text{servers}
$$

Double that for N+1 per zone, regional imbalance and cascade links: **~3,000 SFU servers** at peak, *if* each
box really sustains 10 Gbps. Check the other limits before trusting that:

- **Packets.** 1.5 Mbps of ~1,100-byte video packets is ~170 packets/s per receiver, and three forwarded audio
  streams at 50 packets/s each add another 150. At 6,700 receivers that is ~2M packets/s out of one box,
  which needs kernel-bypass or carefully batched socket I/O (`sendmmsg`, GSO) and one process or thread per core.
- **CPU.** If each receiver gets ~10 forwarded tracks (audio plus tiles), 6,700 receivers are ~67,000
  mediasoup-style consumers, ~2,100 per core on 32 cores: four times mediasoup's "over ~500" guidance, while the
  Jitsi figures (~0.7 Gbps per core) fit comfortably. The answer depends on your SFU's packet path, so benchmark
  it and size the fleet by whichever of bandwidth, packets/s or CPU binds first. An SFU that tops out at 500
  consumers per core would need about four times as many boxes.

**TURN relays.** Clients that cannot reach the SFU over UDP directly fall back to TURN over TCP or TLS on
port 443. If, as an illustrative assumption, 10% of participants need a relay, that is 1M participants ×
~2.8 Mbps (1.3 Mbps average up with 60% of cameras on, plus 1.5 Mbps down) ≈ **2.8 Tbps** through TURN, which
deserves its own fleet colocated with SFUs.

**Signaling.** If the average participant stays 30 minutes, Little's law gives joins at \( 10^{7} / 1{,}800 \approx 5{,}600 \)
per second at peak, each producing ~10–30 messages (token check, offer/answer, ICE candidates, roster
updates). Roster updates fan out to every participant: a 300-person meeting where people join and leave
generates far more messages than the joins themselves, which is why roster events are batched.

**Recording.** If 3% of meeting-hours are recorded as a 720p composite at ~1 Mbps (~0.45 GB/hour) and the
platform carries ~2.4 × 10⁷ meeting-hours/day (1M concurrent meetings averaged over the day):

$$
2.4 \times 10^{7} \times 0.03 \times 0.45\ \text{GB} \approx 320\ \text{TB/day}
$$

Lifecycle policies (delete after N days, move to cold storage) matter more than the write path. See
[object storage](../building-blocks/object-storage.md).

## 4. API design

The control plane is plain HTTPS; the session plane is a WebSocket per participant; media is SRTP over UDP.

```http
POST /v1/meetings
{ "title": "Design review", "settings": { "waiting_room": true, "e2ee": false, "recording": "host_only" } }
-> 201 { "meeting_id": "mtg_8Qx2", "join_url": "https://meet.example/j/8Qx2" }

POST /v1/meetings/mtg_8Qx2/join
{ "display_name": "Asha", "client": { "type": "web", "codecs": ["VP8","VP9","AV1","H264"] } }
-> 200 { "participant_id": "p_71", "join_token": "<JWT, 60 s>",
         "signaling_url": "wss://sig-eu-west.meet.example/v1/session",
         "ice_servers": [ {"urls": ["turns:turn-eu-west.meet.example:443?transport=tcp"],
                           "username": "1735550000:p_71", "credential": "<HMAC>"} ] }
```

**Signaling messages (JSON over WebSocket).**

```json
{"type": "join",       "token": "<JWT>"}
{"type": "offer",      "sdp": "v=0 ... a=simulcast:send h;m;l ..."}
{"type": "answer",     "sdp": "v=0 ..."}
{"type": "candidate",  "candidate": "candidate:1 1 udp 2122260223 192.0.2.10 54400 typ host"}
{"type": "subscribe",  "tracks": [{"track": "p_12/cam", "max_height": 720}, {"track": "p_19/cam", "max_height": 180}]}
{"type": "roster",     "joined": [...], "left": [...], "version": 412}
{"type": "speakers",   "active": ["p_12", "p_44", "p_03"]}
{"type": "e2ee_key",   "epoch": 7, "wrapped_keys": {...}}
```

Design notes:

- **The signaling transport is your choice.** WebRTC standardizes the offer/answer model
  ([JSEP, RFC 9429](https://datatracker.ietf.org/doc/html/rfc9429)) but leaves how offers travel "entirely up
  to the application". A WebSocket gives ordered, low-latency, bidirectional messages and a liveness signal.
- **Subscriptions are declarative.** The client says what it is displaying and at what size; the SFU decides
  which simulcast layer fits the receiver's bandwidth. Clients never ask for "layer 2 of stream X".
- **TURN credentials are ephemeral**: a time-limited username and an HMAC of it with a secret shared between
  the API and the TURN fleet, so leaked credentials expire in minutes.
- **The roster is versioned** so a reconnecting client asks for "changes since version 412" instead of the
  full list.

## 5. Data model

Most media state is **ephemeral and lives in memory on the SFU**; losing it is recoverable by renegotiating.
Durable state is small.

| Data | Key | Store | Lifetime | Notes |
|---|---|---|---|---|
| Meetings, settings, schedules | `meeting_id` | Relational DB | Months | Low write rate; read on join |
| Live meeting state: roster, host, which SFUs serve it | `meeting_id` | In-memory store with replication (e.g., Redis), owned by one signaling shard | Duration of meeting | Single writer per meeting avoids conflicting roster updates |
| Participant session | `participant_id` | Signaling server memory + the live meeting record | Minutes to hours | Holds negotiated codecs, subscriptions, assigned SFU |
| Media server registry | `sfu_id` | Service discovery (etcd/Consul) | Seconds (heartbeats) | Region, zone, load (bandwidth, pps, CPU), version, draining flag |
| Per-stream forwarding state | SSRC / track id | SFU memory | Duration of stream | Layer selection, bandwidth estimate, NACK history, keyframe state |
| Recordings | `recording_id` | Object storage + metadata row | Policy (days to years) | Per-track or composite files, transcripts |
| Quality telemetry | (meeting, participant, minute) | Time-series / OLAP | Weeks | Loss, jitter, RTT, freeze counts, MOS estimate |

Store choice follows the access pattern: the live meeting record is read and written on every roster change
by one owner, so a fast in-memory store with a single writer per meeting is enough; the meeting catalog is
classic relational data; telemetry is append-only analytics ([metrics and monitoring](metrics-monitoring.md)).

## 6. High-level design

```mermaid
flowchart LR
    C1["Client A<br/>browser"] -->|"HTTPS join"| API["Meeting API"]
    C1 -->|"WebSocket"| SIG["Signaling service<br/>sharded by meeting"]
    SIG --> ALLOC["Media allocator"]
    ALLOC --> REG[("SFU registry<br/>load, region")]
    SIG --> STATE[("Live meeting state")]
    C1 -->|"SRTP over UDP"| SFU1["SFU eu-west"]
    C2["Client B<br/>mobile"] -->|"TURN over TLS 443"| TURN["TURN relay eu-west"]
    TURN --> SFU1
    C3["Client C<br/>New York"] -->|"SRTP over UDP"| SFU2["SFU us-east"]
    SFU1 <-->|"cascade link"| SFU2
    SFU1 --> REC["Recording workers"]
    REC --> OBJ[("Object storage")]
    SFU1 --> TEL["Quality telemetry"]
    API --> DB[("Meetings DB")]
```

**Join path (control plane).**

1. The client calls `join`. The API authenticates the user, checks meeting policy (waiting room, lock), and
   returns a short-lived join token, the signaling URL for the meeting's shard, and TURN credentials.
2. The client opens a WebSocket to the signaling shard that owns the meeting (meetings are consistent-hashed
   to shards; see [partitioning](../building-blocks/partitioning.md)). The shard holds the roster in memory
   and persists it to the live state store.
3. The signaling service asks the **media allocator** for an SFU. For the first participant it picks a healthy,
   lightly loaded SFU in the participant's nearest region; later participants in other regions may get their
   own nearby SFU connected by a cascade link (section 7.4).
4. Offer/answer and ICE run through signaling; the client then talks to the SFU directly.

**Media path (data plane).** Each client sends one upstream connection to its SFU carrying audio, simulcast
camera layers and screen share, multiplexed on one UDP 5-tuple (BUNDLE). The SFU terminates DTLS-SRTP for
each participant (hop-by-hop encryption), reads RTP headers, and forwards each packet to the subscribers that
want it, rewriting sequence numbers and timestamps when it switches layers. It never decodes video. Signaling
is not in the media path: if the signaling service hiccups, ongoing calls keep flowing.

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant A as Meeting API
    participant S as Signaling
    participant M as Allocator
    participant F as SFU
    C->>A: POST join
    A-->>C: join token, signaling URL, TURN credentials
    C->>S: WebSocket join(token)
    S->>M: allocate(meeting, client region)
    M-->>S: sfu-eu-west-17
    S->>F: create transport for p_71
    F-->>S: ICE ufrag, DTLS fingerprint, candidates
    S-->>C: SDP offer from SFU
    C->>S: SDP answer plus trickled candidates
    S->>F: client answer and candidates
    C->>F: STUN connectivity checks
    F-->>C: STUN responses, pair selected
    C->>F: DTLS handshake, SRTP keys derived
    C->>F: SRTP audio and simulcast video
    F-->>C: SRTP streams the client subscribed to
    S-->>C: roster and active speaker events
```

(Here the SFU generates the offer, which simplifies adding and removing remote tracks; either side may offer.)

## 7. Deep dives

### 7.1 Topology: mesh vs MCU vs SFU

[RFC 7667 (RTP Topologies)](https://datatracker.ietf.org/doc/html/rfc7667) names the options precisely: a
**mesh** of unicast flows between every pair, a **mixer** (the classic MCU) that decodes and composes, and a
**selective forwarding middlebox** that chooses which sources to forward to each endpoint.

| Topology | Client upload | Client download | Server CPU | Latency | Per-receiver layout | E2EE possible | Fit |
|---|---|---|---|---|---|---|---|
| Mesh (P2P) | \( (N-1) \times \) bitrate | \( (N-1) \times \) bitrate | None (TURN only when needed) | Lowest | Yes | Yes, natively | 1:1 calls, maybe 3–4 people |
| MCU (decode, mix, re-encode) | 1 stream | 1 composite stream | Very high: decode N, encode per layout | +50–200 ms for decode, compose and encode | Only if you encode per receiver | No: server must see media | Legacy room systems, PSTN, very weak clients |
| SFU (selective forwarding) | 1 stream (plus simulcast layers) | k chosen streams | Low: packet routing only | Low: one extra network hop | Yes, client composes | Yes, with SFrame | Default for 3 to a few hundred |

**Decision: SFU for every meeting of three or more, P2P optional for 1:1** (P2P reveals each side's IP address
to the other, which breaks the privacy requirement in section 2 unless you force media through TURN). The
numbers decide it. In a
10-person mesh each client uploads nine copies of its 1.5 Mbps stream (13.5 Mbps), and encodes it nine
times if each peer needs a different bitrate; consumer uplinks and phone batteries cannot sustain that. An
MCU fixes client bandwidth but costs a full decode and encode per participant on the server, adds
transcoding delay, forces one layout on everyone unless you encode per receiver, and makes end-to-end
encryption impossible. An SFU keeps the server cheap (no codecs), keeps latency low, and lets each receiver
pick its own layout and quality. Its costs: the client must decode several streams (mobile clients limit
tiles), and the server needs per-receiver bandwidth logic (section 7.3).

Production systems converge here. Discord described its voice and video backend in 2018 as a C++ SFU fleet
of more than 850 voice servers in 13 regions forwarding media between participants, explicitly because
peer-to-peer "becomes prohibitively expensive" as participants grow
([Discord engineering](https://discord.com/blog/how-discord-handles-two-and-half-million-concurrent-voice-users-using-webrtc)).
MCU-style mixing survives at the edges: a PSTN gateway mixes audio for phone callers, and the recording
service composes a single file.

**Audio is special.** Forwarding every participant's audio to everyone in a 300-person meeting wastes
bandwidth on silence. Clients attach an audio-level header extension
([RFC 6464](https://datatracker.ietf.org/doc/html/rfc6464)) to every packet, so the SFU can rank speakers
without decoding and forward only the top three or so loudest streams; the receiver mixes them locally. The
same levels drive active-speaker events in signaling.

### 7.2 Getting packets through: ICE, STUN and TURN

Most clients sit behind NATs and firewalls. WebRTC solves connectivity with
[ICE (RFC 8445)](https://datatracker.ietf.org/doc/html/rfc8445): each side gathers **candidates** (host
addresses, **server-reflexive** addresses learned from a [STUN](https://datatracker.ietf.org/doc/html/rfc8489)
server, and **relayed** addresses allocated on a [TURN](https://datatracker.ietf.org/doc/html/rfc8656) server),
exchanges them via signaling, and runs STUN connectivity checks on candidate pairs in priority order. The
controlling agent then nominates a working pair. Candidates are "trickled" as they are discovered rather than
gathered up front, which shaves hundreds of milliseconds off join time.

For an SFU the problem is simpler than for P2P, and you should exploit that:

- **SFUs have public IPs, so they run ICE-lite.** RFC 8445 (section 2.5) defines a "lite" implementation for
  agents that always have a public address: they use only host candidates, run no state machines and only
  respond to connectivity checks; the client, as the full agent, is controlling. Because the client sends the
  first packets to the SFU's public address, its own NAT opens a mapping, and the SFU learns the client's
  address from those checks (a peer-reflexive candidate). That works through most NATs, symmetric ones
  included, without a STUN server or relay.
- **One UDP port per SFU, demultiplexed by ICE username.** Instead of a port per participant, the SFU listens on
  one or a few ports and routes by the STUN username fragment, then by the 5-tuple. That keeps firewall rules
  simple ("allow UDP 10000 to our ranges").
- **TURN is for the hostile networks.** Corporate firewalls often block all UDP and allow only TCP 443 through
  a proxy. TURN over TLS on port 443 ([RFC 8656](https://datatracker.ietf.org/doc/html/rfc8656) defines 3478
  for UDP/TCP and 5349 for TLS by default; you configure 443 because firewalls allow it) gets through, at a cost:
  media now runs over TCP, so a lost packet blocks everything behind it (head-of-line blocking) and latency
  spikes under loss. Some SFUs also accept ICE-TCP directly, skipping the relay hop.
- **Place TURN next to SFUs.** A relay in a different region from the SFU adds a cross-region hop to every
  packet. Allocate the TURN server from the same region as the participant's SFU.
- **ICE restart on network change.** When a phone moves from Wi-Fi to cellular, the client gathers new
  candidates and performs an ICE restart over signaling; the SFU keeps the participant's subscriptions, so
  media resumes in about a round trip plus a keyframe.

### 7.3 Adapting to every receiver: simulcast, SVC, congestion control and jitter buffers

Receivers differ by 100x in available bandwidth (fiber desktop vs a train), and bandwidth changes second to
second. The SFU cannot transcode, so the sender must offer choices and the SFU must pick.

**Simulcast vs SVC.**

=== "Simulcast"
    The sender encodes the same camera **two or three times** at different resolutions and bitrates, for
    example 720p, 360p and 180p ([RFC 8853](https://datatracker.ietf.org/doc/html/rfc8853) defines simulcast
    as "simultaneously sending multiple different encoded streams of the same media source"). The SFU forwards
    one of them to each receiver and switches between them as bandwidth changes. Works with every codec
    (VP8 and H.264 included) and every browser. Costs: extra uplink (with the section 3 bitrates, ~2.2 Mbps instead of 1.5 Mbps for the top layer alone), more encode
    CPU on the sender, and **switching to a different layer requires a keyframe** from the sender on that
    layer, because the streams are independent.

=== "SVC"
    Scalable video coding produces **one stream with layered dependencies**: temporal layers (drop frames to go
    from 30 to 15 to 7.5 fps), spatial layers (higher resolutions predicted from lower ones). The SFU drops
    layers per receiver without asking the sender for anything, and can step down instantly. VP9 and AV1
    support it; the [W3C SVC extension](https://www.w3.org/TR/webrtc-svc/) exposes it via a `scalabilityMode`
    string such as `L1T3` (one spatial layer, three temporal layers) or `L3T3`. Costs: codec support varies,
    encoding is more complex, and the forwarding logic must understand each codec's dependency descriptors.

**Decision:** simulcast with three temporal layers per simulcast stream (`L1T3` inside each) as the
baseline, because it works everywhere; SVC (VP9/AV1, typically the `L3T3_KEY` "K-SVC" mode, where spatial
layers depend on each other only at keyframes) for clients that support it, because it gives finer steps and
instant down-switches. Up-switches still wait for a keyframe or switch point in either scheme. The SFU
abstracts both behind "available layers for this track".

**Bandwidth estimation and congestion control.** The SFU must know how much each receiver can take, and each
sender must know how much it can push. WebRTC's widely deployed answer is Google Congestion Control (GCC),
described in [draft-ietf-rmcat-gcc-02](https://datatracker.ietf.org/doc/html/draft-ietf-rmcat-gcc-02) (2016;
the draft expired without becoming an RFC and implementations have evolved since, so read its constants as
illustrations of the design, not a specification):

- A **delay-based controller** watches the one-way delay *gradient* between packet groups. Rising delay means
  a queue is building at the bottleneck before any packet is lost. A Kalman-filtered estimate is compared with
  an adaptive threshold; sustained over-use cuts the rate to 85% of the measured incoming rate, under-use
  (queues draining) holds it, and the normal state lets it grow (multiplicatively, at most ~8% per second).
- A **loss-based controller** runs on loss reports: below 2% loss the estimate grows by 5%, between 2% and 10%
  it holds, above 10% it shrinks by half the loss fraction.
- The send rate is the minimum of the two. Modern stacks run the estimator at the **sender** using
  **transport-wide congestion control** feedback: every packet carries a transport-wide sequence number and the
  receiver simply reports arrival times
  ([draft-holmer-rmcat-transport-wide-cc-extensions](https://datatracker.ietf.org/doc/html/draft-holmer-rmcat-transport-wide-cc-extensions-01)).

In an SFU there are two control loops. **Upstream**, the client's estimator decides how many simulcast layers it
can send (a congested uplink drops the 720p layer first). **Downstream**, the SFU runs a sender-side estimator
per receiver and allocates that budget across the receiver's subscriptions by priority: active speaker first,
then screen share, then thumbnails, then everything else. When the budget shrinks it steps a thumbnail down a
temporal layer before touching the speaker. When it grows, it probes with padding or retransmissions before
switching up, because switching up and immediately back down causes visible flicker.

**Loss recovery has a latency price.** Options, from cheapest in latency to most expensive:

| Mechanism | How | Latency cost | Use |
|---|---|---|---|
| Opus in-band FEC | Low-bitrate copy of the previous frame inside the next packet ([RFC 6716](https://datatracker.ietf.org/doc/html/rfc6716)) | Small: recovery needs the next packet, which the jitter buffer usually holds already | Audio under moderate loss |
| RED / FlexFEC | Redundant or parity packets | None, costs bandwidth | Audio; video under high RTT |
| NACK + retransmission | Receiver asks for the missing packet | One RTT | Video when RTT is small (SFU to nearby client) |
| Keyframe request (PLI/FIR) | Decoder gives up and asks for a full frame | Large burst, visible stall | Last resort, and on layer switches |

Because the SFU is close to each client, a lost packet on the last mile is retransmitted from the SFU's buffer
within a short RTT instead of from a sender on another continent: one of the quiet advantages of terminating
transport at the SFU.

**Keyframe storms.** When 50 receivers each lose a packet in the same burst, 50 keyframe requests hit one
sender, whose uplink then sends a series of large keyframes and congests itself. The SFU must **aggregate and
rate-limit keyframe requests per sender** (at most one per few hundred milliseconds), and serve late joiners by
switching them to a lower layer that has a recent keyframe.

**Jitter buffers.** Packets arrive with variable delay. The receiver holds them briefly so playout is smooth.
WebRTC's audio jitter buffer, NetEq, is adaptive: it continuously estimates a target delay from inter-arrival
statistics and time-stretches the buffered audio (accelerates or decelerates playout) to move toward it, and
conceals lost packets ([NetEq design notes](https://webrtc.googlesource.com/src/+/HEAD/modules/audio_coding/neteq/g3doc/index.md)).
The video jitter buffer waits for complete frames and keeps video in sync with audio. The trade-off is direct:
a deeper buffer survives more jitter but adds delay to every word.

**The latency budget (same continent, typical):**

| Stage | Typical |
|---|---|
| Capture + encode (20 ms audio frames, video encoder) | 20–40 ms |
| Client to SFU network | 10–40 ms |
| SFU forwarding | < 1 ms |
| SFU to receiver network | 10–40 ms |
| Jitter buffer | 20–80 ms |
| Decode + render / playout | 10–30 ms |
| **Mouth-to-ear** | **~70–230 ms** |

[ITU-T G.114](https://www.itu.int/rec/T-REC-G.114) ("One-way transmission time", 2003) is the standard
reference: if mouth-to-ear delay stays below about 150 ms, "most applications, both speech and non-speech, will
experience essentially transparent interactivity", and 400 ms is the upper limit for general network planning.
The network legs dominate, which is why SFU placement (next section) matters more than any server optimization.

### 7.4 Global placement and cascading SFUs

**Where does a meeting live?** The naive rule, "put the meeting on an SFU near the first joiner", fails for
distributed teams. If the first joiner is in Sydney and the other eight people are in New York, all eight pay
a trans-Pacific round trip for every packet. Boris Grozev of Jitsi described this failure (his example: an
Australian caller joins first, two US East Coast callers follow) and the cascading fix in
[Improving Scale and Media Quality with Cascading SFUs](https://webrtchacks.com/sfu-cascading/). He also
reports the cost: an extra server hop raises end-to-end RTT, offset by the short first hop, which lets packet
loss be repaired hop by hop with lower latency.

| Placement strategy | Latency for a spread-out meeting | Complexity | Notes |
|---|---|---|---|
| One SFU per meeting, near first joiner | Poor for everyone far from that region | Lowest | Fine when most meetings are local (they usually are) |
| One SFU per meeting, at the "centroid" | Mediocre for all; requires knowing participants in advance | Low | Breaks as people join |
| **Cascade: each participant on a nearby SFU, SFUs linked** | Each user has a short first hop; long haul runs on your backbone | Higher: inter-SFU routing, state sync | Also scales meetings beyond one server |

**Decision: cascade.** Each participant connects to an SFU in their nearest region (GeoDNS or latency probes at
join). The meeting's signaling shard keeps the set of SFUs serving the meeting and tells them to open
**relay links** to each other. A sender's packets cross a long-haul link **once per remote SFU**, not once per
remote receiver, and the remote SFU fans out locally. Jitsi's
[relay design](https://github.com/jitsi/jitsi-videobridge/blob/master/doc/relay.md) connects bridges pairwise
over ICE and DTLS/SRTP and selects bridges by matching each client's region to bridge regions.

```mermaid
flowchart TB
    subgraph EU["Region eu-west"]
        E1["SFU eu-1"]
        UE1["Speaker in London"]
        UE2["Viewer in Paris"]
    end
    subgraph US["Region us-east"]
        U1["SFU us-1"]
        U2["SFU us-2"]
        UU1["Viewers in New York"]
        UU2["Viewers in Boston"]
    end
    subgraph AP["Region ap-south"]
        A1["SFU ap-1"]
        UA1["Viewers in Mumbai"]
    end
    UE1 -->|"one upstream"| E1
    E1 --> UE2
    E1 -->|"one copy per remote SFU"| U1
    E1 -->|"one copy per remote SFU"| A1
    U1 -->|"intra-region"| U2
    U1 --> UU1
    U2 --> UU2
    A1 --> UA1
```

Details that matter:

- **What crosses the cascade link.** Forwarding all simulcast layers across the link makes downstream switching
  instant but multiplies long-haul bandwidth; forwarding only the layers some remote receiver currently wants
  saves bandwidth but makes switching wait on the remote SFU. A common compromise: always forward the lowest
  layer plus whatever is subscribed.
- **Topology among SFUs.** A full mesh of SFUs is simple for a few regions; very large meetings use a tree
  (origin SFU per sender, fan-out SFUs per region) so no single SFU sends to dozens of others.
- **Large meetings.** One server can typically fan out to a few hundred to a few thousand receivers depending on
  bitrate. A 1,000-person all-hands with 5 speakers is really a broadcast: speakers on interactive SFUs, viewers
  on fan-out SFUs fed by cascade links, and beyond a few thousand viewers, hand off to an LL-HLS pipeline
  ([live streaming](live-streaming.md)), accepting 2–5 s latency for passive viewers.
- **Bound the receiver's work.** Clients render at most \( k \) tiles; the SFU forwards video only for visible
  tiles ("last-N" or pagination), and signaling only announces the streams a receiver can actually see. Jitsi
  found that signaling *every* source to every participant made signaling grow quadratically in large calls and
  moved to a fixed pool of reusable stream identifiers per receiver
  ([SSRC rewriting](https://jitsi.org/blog/improving-performance-on-very-large-calls-introducing-ssrc-rewriting/)).
- **Allocation is bin packing with a twist.** Pack meetings onto SFUs to keep the fleet efficient, but a meeting
  grows after allocation. Reserve headroom per server, track load in packets/s and egress (not CPU), and let a
  growing meeting spill onto a second SFU in the same region via a cascade link rather than migrate.

### 7.5 Recording and end-to-end encryption

**Recording** is a server-side participant. A recording worker joins the meeting as a hidden subscriber,
receives the streams it needs from the SFU, and either:

- **Stores per-track files** (each participant's audio and video, plus timing metadata). Cheap: no decoding at
  record time; compose later on demand. Enables per-speaker transcripts.
- **Composes a single file** (decode, lay out, mix, encode), like an MCU for one virtual viewer. Expensive in
  CPU, but what most users want to download.

**Decision:** record per-track by default (cheap, flexible) and compose asynchronously in a batch pipeline when
the meeting ends; use live composition only for live-streaming to an external platform. Recordings are
assembled into chunks and uploaded continuously so a worker crash loses seconds, not the meeting.

**Encryption layers.** All WebRTC media is encrypted **hop by hop** with DTLS-SRTP: client to SFU, SFU to client.
The SFU decrypts packets to read headers and re-encrypts them per receiver, so it *could* see media. That is
fine for most meetings and necessary for recording, transcription and phone dial-in.

**End-to-end encryption** adds an inner layer that the SFU cannot remove:

- [SFrame (RFC 9605)](https://datatracker.ietf.org/doc/html/rfc9605) encrypts media frames with keys only the
  participants hold. The SFU still sees what it needs to route: RTP headers, the SFrame header (key id and
  counter), and any metadata the application deliberately exposes, such as the dependency descriptor that tells
  it which SVC layers a packet belongs to. SFrame leaves key management to the application, and its section 5.2
  shows how to derive per-epoch SFrame keys from an MLS group
  ([RFC 9420](https://datatracker.ietf.org/doc/html/rfc9420)), which handles membership changes.
- In browsers, the [WebRTC Encoded Transform](https://www.w3.org/TR/webrtc-encoded-transform/) API exposes
  encoded frames between the encoder and the packetizer so a worker can encrypt them (the specification cites
  the "untrusted JavaScript cloud conferencing" use case and defines SFrame processing).
- **Rekey on membership change.** When someone leaves, a new epoch key must be distributed so the departed
  participant cannot decrypt future media; when someone joins, a new key prevents them decrypting recorded
  earlier traffic.

**What E2EE costs.** Anything that needs plaintext on the server stops working. Zoom's December 2026 post on
[post-quantum E2EE](https://www.zoom.com/en/blog/post-quantum-encryption-zoom-meetings/) lists AI features,
cloud recording, live streaming, live transcription, polling, apps and whiteboard as unavailable in E2EE
meetings and says participants cannot join by phone dial-in or the web app. You also lose server-side
MCU composition and keyframe help that requires inspecting payloads. Zoom publishes its cryptographic design in
an [open whitepaper](https://github.com/zoom/zoom-e2e-whitepaper). The cost depends on the product: Discord,
which needs few server-side media features, made E2EE
[standard for all voice and video calls](https://discord.com/blog/every-voice-and-video-call-on-discord-is-now-end-to-end-encrypted)
except stage channels in March 2026.

**Decision:** for a business product that sells recording and transcription, E2EE is a per-meeting option, off by default, with the UI stating plainly which features it
disables. The SFU's forwarding logic is written to work only from headers and exposed metadata, so turning
E2EE on does not change the media path.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks first |
|---|---|---|---|
| v1 | 1K concurrent participants | One region; a handful of SFUs (an open-source SFU such as mediasoup, Janus, Jitsi or LiveKit); signaling in one service with a database; coturn for TURN; random SFU per meeting | Meetings that outgrow one SFU; users far from the region; no quality telemetry to know what is wrong |
| v2 | 100K concurrent | Several regions; GeoDNS to the nearest signaling; allocator with load-aware placement; TURN per region; simulcast with per-receiver layer selection; per-call quality telemetry | Spread-out meetings, large meetings, regional failover |
| v3 | 10M concurrent | Cascaded SFUs across regions on a private backbone; sharded signaling with a single owner per meeting; SVC where supported; recording pipeline; E2EE option; capacity planned per region per hour of day | Egress cost, packet-rate limits per box, operating thousands of SFUs, the daily peak |

The growth path is almost entirely **media-plane** work. Signaling and the meeting API at 10M concurrent
participants are a modest web service; the hard engineering is packet I/O, congestion control, placement and
cost. Plan capacity per region per hour, because the peak follows the sun: Asia's morning peak and the US
morning peak need different fleets, and some providers burst into public cloud for the peak and keep a base on
their own hardware. See [capacity and cost](../operations/capacity-cost.md).

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| SFU process or host crash | Media stops for that SFU's participants | Heartbeat loss in registry, clients see RTP timeout | Signaling reallocates participants to another SFU in the zone; clients ICE-restart; subscriptions replayed from signaling state; a few seconds of freeze |
| Signaling shard down | No joins, roster or mute changes for its meetings; media continues | WebSocket disconnects, health checks | Shard failover from replicated live state; clients reconnect with roster version; media path unaffected |
| Region outage | Participants in that region lose media | Synthetic calls per region | Re-join to next-nearest region; cascades rebuild; join API steers new meetings away |
| Network congestion on a user's link | Freezes, robotic audio | Receiver reports: loss, jitter, RTT | Congestion control steps down layers; audio has priority; FEC for audio |
| UDP blocked (corporate network) | Cannot connect | ICE failure with no UDP pairs | TURN over TLS 443 fallback; ICE-TCP to SFU |
| Keyframe storm | Sender uplink saturates, everyone freezes | Rate of PLI/FIR per sender | Aggregate and rate-limit keyframe requests at the SFU; layer fallback |
| Hot SFU (meeting grew past capacity) | Packet drops for all meetings on the host | Egress and pps per host | Headroom reservation; spill new participants to a cascaded SFU; drain and stop placing on hot hosts |
| TURN fleet overloaded | Firewalled users cannot join | Allocation failures, bandwidth | Separate autoscaled fleet; capacity alerts; prefer ICE-TCP to SFU where possible |
| Clock or timestamp bugs at layer switch | Video stutters, A/V drift | Freeze and sync metrics | Rewrite RTP sequence numbers and timestamps continuously per receiver; test switching paths |
| Recording worker crash | Lost portion of recording | Chunk upload gaps | Continuous chunked upload; second worker for important meetings; per-track files are independent |
| E2EE key distribution lag | New participant sees black tiles | Decrypt failures counted per receiver | Send keys before announcing the participant; keep previous epoch briefly for in-flight frames |
| DDoS on SFU public IPs | Packet loss for many meetings | Ingress pps anomalies | Only accept packets for known ICE credentials; upstream scrubbing; anycast front for TURN |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | When to switch |
|---|---|---|---|
| Topology | SFU | Mesh / MCU | Mesh for 1:1 to save server cost; MCU only for weak endpoints, PSTN and composition |
| Layering | Simulcast baseline, SVC when supported | SVC only | When all clients support VP9/AV1 SVC and your SFU parses their descriptors |
| Placement | Cascade nearby SFUs | One SFU per meeting | Meetings are overwhelmingly regional and you want the simplest system |
| Transport | UDP, TURN-TLS fallback | WebSockets/TCP for media | Never for interactive media; head-of-line blocking ruins latency under loss |
| Congestion control | Sender-side GCC-style with transport-wide feedback | Receiver-side REMB | Legacy clients only |
| Recording | Per-track, compose later | Live composition | When the recording must be streamed out live |
| Encryption | Hop-by-hop always, E2EE optional | E2EE always | When the product promises that the operator can never access content, and accepts losing server-side features |
| Large audiences | SFU fan-out tree up to a few thousand, then LL-HLS | WebRTC for everyone | Sub-second latency for every viewer is worth 5–10x the cost (auctions, betting) |
| Build vs buy | Own SFU fleet at this scale | CPaaS (managed WebRTC) | Below ~100K concurrent participants, or when media is not your core product |

!!! tip "Principal's lens"
    - **Egress is the business model.** At 15 Tbps of unique, uncacheable traffic, a 10% reduction in average
      receiver bitrate (better layer selection, fewer invisible tiles forwarded) is worth more than any server
      optimization. Make "bits forwarded that nobody displayed" a metric.
    - **Measure experience, not uptime.** A meeting can be "up" while audio is robotic. Collect per-call quality
      telemetry (loss, jitter, freezes, concealment events) and alert on the percentage of call-minutes that are
      poor, per region and ISP. That dataset also drives placement decisions.
    - **Audio is sacred.** Users forgive frozen video, not broken audio. Every priority decision (bandwidth
      allocation, packet scheduling, CPU) puts audio first.
    - **Signaling and media fail independently; design them to.** If the control plane is down, existing calls
      must continue. If one SFU dies, only its participants reconnect. Keep meeting state small, replicated and
      owned by one shard.
    - **E2EE is a product decision with an engineering cost.** It removes recording, transcription, AI features
      and phone access. Write the forwarding plane so that E2EE changes nothing in it, and let the product choose.

## 11. Interview follow-ups

??? question "Why not just use peer-to-peer for everything? It is free."
    It is free for you, not for the clients. In a mesh each participant uploads one copy per peer, so a
    10-person call needs ~13.5 Mbps of uplink at 720p and nine encodes (or one encode at the bitrate the weakest
    peer can take). Mobile uplinks, batteries and CPUs cannot sustain it, and every participant learns every
    other's IP address. Use P2P for 1:1 calls if you like; switch to an SFU at three participants.

??? question "A participant on a slow train connection joins a meeting with people on fiber. What happens?"
    Nothing for the others. The train user's uplink estimator drops their 720p simulcast layer, so others
    receive 360p or 180p from them. Downstream, the SFU's per-receiver estimator gives the train user the active
    speaker at a low layer and drops thumbnails to low frame rates or pauses them. Audio keeps top priority with
    Opus FEC. The fiber users' streams are untouched, because the SFU adapts per receiver.

??? question "How does the SFU switch a receiver from 720p to 360p without a glitch?"
    With simulcast, it waits for a keyframe on the 360p stream (requesting one if needed), then starts
    forwarding that stream at the keyframe and rewrites RTP sequence numbers and timestamps so the receiver sees
    one continuous stream. With SVC it just stops forwarding the higher spatial layer at the next frame boundary.
    It also smooths decisions so it does not oscillate between layers.

??? question "An SFU host dies mid-meeting. Walk me through recovery."
    The registry notices missed heartbeats in a few seconds; clients notice RTP and DTLS timeouts. The signaling
    shard, which owns the meeting's state, asks the allocator for a replacement SFU in the same region and sends
    each affected client a new offer (ICE restart to the new SFU). It replays each client's published tracks and
    subscriptions from its state, and other SFUs in a cascade re-link to the new one. Users see a few seconds of
    frozen video and "reconnecting", then media resumes. Nothing durable was lost because the SFU holds only
    soft state.

??? question "How would you support a 5,000-person all-hands with 4 speakers?"
    Treat it as a broadcast. Speakers and panelists join interactive SFUs. Viewers attach to fan-out SFUs in
    their region fed by cascade links from the speakers' SFUs, receive only the speakers' streams and audio,
    and send nothing (their chat and reactions go through signaling or a data service with sampling). Past a few
    thousand viewers, or if they do not need sub-second latency, publish a composed stream to an LL-HLS pipeline
    and serve it from a CDN.

??? question "Can you build end-to-end encryption and still use an SFU?"
    Yes. Encrypt frames with SFrame using keys distributed among participants (for example with MLS), and let
    the SFU forward based on RTP headers and explicitly exposed metadata (layer information, audio levels).
    The SFU cannot decrypt, so you lose cloud recording, transcription, server-side composition and PSTN, and
    you must rekey when membership changes.

??? question "How do you decide which SFU a new meeting goes to, and what if the meeting grows?"
    Choose a region from the first participant's location (GeoDNS or measured latency), then the least-loaded
    healthy SFU in that region measured by egress and packet rate with headroom reserved for growth. When later
    participants join from other regions, give them nearby SFUs and cascade. When the meeting outgrows its SFU,
    spill new participants onto a second SFU in the same region linked by a cascade rather than migrating anyone.

??? question "Where does your latency go, and what would you cut first?"
    Network legs to and from the SFU (tens of milliseconds each) and the jitter buffer dominate; encoding and
    forwarding are small. Cut the network first with nearby SFUs and a private backbone between cascaded SFUs;
    then reduce jitter (better paths, pacing) so the adaptive jitter buffer can shrink. Never "fix" latency by
    forcing a tiny jitter buffer: you trade delay for audible glitches.

## References

- IETF, [RFC 7667: RTP Topologies](https://datatracker.ietf.org/doc/html/rfc7667) — mesh, mixers (MCU) and selective forwarding middleboxes.
- IETF, [RFC 9429: JavaScript Session Establishment Protocol (JSEP)](https://datatracker.ietf.org/doc/html/rfc9429).
- IETF, [RFC 8445: ICE](https://datatracker.ietf.org/doc/html/rfc8445), [RFC 8489: STUN](https://datatracker.ietf.org/doc/html/rfc8489) and [RFC 8656: TURN](https://datatracker.ietf.org/doc/html/rfc8656).
- IETF, [RFC 8853: Using Simulcast in SDP and RTP Sessions](https://datatracker.ietf.org/doc/html/rfc8853) and W3C, [Scalable Video Coding (SVC) Extension for WebRTC](https://www.w3.org/TR/webrtc-svc/).
- S. Holmer et al., [A Google Congestion Control Algorithm for Real-Time Communication](https://datatracker.ietf.org/doc/html/draft-ietf-rmcat-gcc-02) (IETF draft) and [RTP Extensions for Transport-wide Congestion Control](https://datatracker.ietf.org/doc/html/draft-holmer-rmcat-transport-wide-cc-extensions-01).
- IETF, [RFC 6716: Opus Audio Codec](https://datatracker.ietf.org/doc/html/rfc6716) and [RFC 6464: Client-to-Mixer Audio Level Indication](https://datatracker.ietf.org/doc/html/rfc6464).
- WebRTC project, [NetEq design notes](https://webrtc.googlesource.com/src/+/HEAD/modules/audio_coding/neteq/g3doc/index.md); ITU-T, [Recommendation G.114: One-way transmission time](https://www.itu.int/rec/T-REC-G.114) (2003; 150 ms mouth-to-ear for transparent interactivity, 400 ms planning limit).
- IETF, [RFC 9605: Secure Frame (SFrame)](https://datatracker.ietf.org/doc/html/rfc9605), [RFC 9420: Messaging Layer Security](https://datatracker.ietf.org/doc/html/rfc9420), and W3C, [WebRTC Encoded Transform](https://www.w3.org/TR/webrtc-encoded-transform/).
- Boris Grozev, [Improving Scale and Media Quality with Cascading SFUs](https://webrtchacks.com/sfu-cascading/), webrtcHacks, 2018; Jitsi, [Videobridge relays](https://github.com/jitsi/jitsi-videobridge/blob/master/doc/relay.md), [performance evaluation](https://jitsi.org/jitsi-videobridge-performance-evaluation) and [SSRC rewriting for very large calls](https://jitsi.org/blog/improving-performance-on-very-large-calls-introducing-ssrc-rewriting/).
- mediasoup, [Scalability](https://mediasoup.org/documentation/v3/scalability/).
- Discord Engineering, [How Discord Handles Two and Half Million Concurrent Voice Users using WebRTC](https://discord.com/blog/how-discord-handles-two-and-half-million-concurrent-voice-users-using-webrtc), 2018.
- Zoom, [Calculating bandwidth usage for Zoom Meetings](https://library.zoom.com/admin-corner/network-management/quality-of-service-and-network-best-practices-explainer/calculating-bandwidth-usage-for-zoom-meetings-and-phone), [post-quantum E2EE in Zoom Meetings](https://www.zoom.com/en/blog/post-quantum-encryption-zoom-meetings/) and the [E2EE whitepaper repository](https://github.com/zoom/zoom-e2e-whitepaper).

**Related pages on this site:** [Networking](../foundations/networking.md) ·
[Latency numbers](../foundations/latency-numbers.md) · [Live streaming](live-streaming.md) ·
[Chat system](chat-system.md) · [Video streaming](video-streaming.md) · [Load balancing](../building-blocks/load-balancing.md) ·
[Multi-region and cells](../patterns/multi-region-cells.md) · [Resilience patterns](../patterns/resilience.md) ·
[Observability](../operations/observability.md) · [Capacity and cost](../operations/capacity-cost.md) ·
[Security](../operations/security.md) · [Discord](../real-world/discord.md) · [Multiplayer game backend](multiplayer-game.md) ·
[Queueing lab](../labs/queueing.md)
