# Design a Real-Time Multiplayer Game Backend

!!! abstract "The problem in one minute"
    Players click "Play", wait a few seconds, and land in a 5v5 match on a server a few tens of milliseconds
    away, with opponents of similar skill, where every shot feels instant and every hit is fair. Around that
    match sits a conventional backend (accounts, inventory, progression, store) and an unconventional one: a
    **matchmaker** that trades queue time against match quality, a **fleet of short-lived, stateful game
    servers** allocated per match and autoscaled across regions, and **netcode** that hides network latency with
    client-side prediction, server reconciliation and lag compensation while keeping the server authoritative.
    The core tensions are fairness vs wait time, responsiveness vs cheating, and an elastic fleet vs the fact
    that you can never move a match that is in progress. Persistent items and currency are money in disguise:
    they need the strong consistency of a ledger, not the eventual consistency of a stats feed.

## 1. Clarify the problem

| Question | Why it matters | Assumed answer |
|---|---|---|
| Genre and match shape? | Tick rate, players per server, netcode | Competitive team shooter, 5v5 matches of ~30 minutes; a casual 60-player mode exists but we size for 5v5 |
| Session-based or persistent world (MMO)? | Server lifetime and state | Session-based: a server lives for one match |
| Concurrent players? | Fleet size | 5M peak concurrent users (CCU), ~80% in a match at any moment (assumption) |
| Platforms? | Anti-cheat, input latency, cross-play | PC and consoles, cross-play with input-based pools |
| Ranked play? | Rating system, integrity | Yes: ranked and unranked queues |
| Regions? | Placement, latency | Global; players should be matched on servers with < ~60 ms RTT where possible |
| Economy? | Consistency requirements | Cosmetic items bought with premium currency (real money); some items tradeable |
| Leaderboards, stats, replays? | Downstream pipelines | Yes; leaderboards are a separate system ([leaderboard](leaderboard-top-k.md)) |
| Hosting? | Fleet management | Containers on Kubernetes in public cloud regions plus edge zones |

## 2. Requirements

**Functional**

- Log in, form a party, queue for a mode; get matched with players of similar skill on a nearby server.
- Join the allocated game server, play the match, and receive results: rating change, XP, rewards.
- Persist progression, inventory and currency; buy items in a store; trade items between players.
- Reconnect to an in-progress match after a disconnect; backfill a match when someone leaves (unranked).
- Report players; detect and ban cheaters; publish leaderboards and match history.

**Non-functional**

- **In-match latency:** server tick at 60–128 Hz; player-to-server RTT p50 < 40 ms, p95 < 80 ms in served regions.
- **Matchmaking:** median queue time < 60 s for most players; rating spread within a match bounded; parties of
  five never split.
- **Fairness and integrity:** the server is authoritative over game state; clients cannot grant themselves
  hits, items or currency.
- **Availability:** a game server crash affects one match; backend outages must not end running matches.
- **Consistency:** currency and items: no duplication, no loss, exactly-once grants; progression: durable once
  acknowledged; stats and leaderboards: eventually consistent.
- **Elasticity:** CCU swings ~3–5x between daily trough and peak, and spikes on patch day.

**Out of scope:** game client rendering, voice chat (see [video conferencing](video-conferencing.md) for the
media-plane pattern), payment processing internals ([payment system](payment-system.md)), and content delivery
of patches ([CDN](../building-blocks/cdn.md)).

## 3. Back-of-the-envelope estimates

**Matches and servers.**

$$
\frac{5 \times 10^{6} \times 0.8\ \text{players in match}}{10\ \text{players per match}} = 4 \times 10^{5}\ \text{concurrent matches}
$$

How many matches fit on a core depends entirely on the game simulation. Assume (illustratively) that a 5v5
match at 128 Hz uses about a third of a core, so 3 matches per core, and 32-core hosts run ~90 matches with
headroom:

$$
\frac{4 \times 10^{5}}{90} \approx 4{,}400\ \text{hosts at peak}
$$

Add a ready buffer (section 7.3) and regional imbalance: plan for ~5,000 hosts at peak, ~1,500 at the trough.
Tick budget: at 128 Hz each tick has \( 1{,}000 / 128 \approx 7.8 \) ms for input processing, simulation,
lag-compensated hit checks and snapshot serialization for all ten players; at 60 Hz, ~16.7 ms. **Frame
time, not throughput, is the constraint**: a single slow tick is a visible hitch for ten people.

**Bandwidth.** Server-to-client snapshots are delta-compressed against the last state the client acknowledged.
Assume ~250 bytes per snapshot at 64 snapshots/s ≈ 16 KB/s ≈ 128 kbps per player; client-to-server inputs at
the tick rate with redundancy (each packet repeats the last few inputs to survive loss) ≈ 30–60 kbps.

$$
4 \times 10^{6} \times 128\ \text{kbps} \approx 512\ \text{Gbps of game-server egress}
$$

Per host: 90 matches × 10 players × 128 kbps ≈ 115 Mbps: CPU runs out long before the NIC. The packet rate is
what to watch: 900 players × 64 packets/s ≈ 58K packets/s out per host.

**Matchmaking.** With 30-minute matches, players re-enter the queue at about

$$
\frac{4 \times 10^{6}}{1{,}800\ \text{s}} \approx 2{,}200\ \text{players/s} \approx 220\ \text{matches formed/s}
$$

with peaks of 2–3x, plus patch-day login storms. The matchmaker's job is not throughput; it is finding *good*
groups in a pool partitioned by region, mode, platform and party size.

**Persistence.** At match end each player gets a rating update, XP, stats and possibly item grants:
~2,200 players/s × a few writes ≈ **10K writes/s** to progression stores, plus store purchases and trades
(assume ~500/s at peak, each a multi-row transaction). Match records: 220 matches/s × ~20 KB summary ≈ 4.4 MB/s,
at most ~440 GB/day before replays (4.4 MB/s × 10⁵ s; the true daily figure is lower because 220/s is the peak
rate). Telemetry for anti-cheat and analytics is far larger: if each server emits ~5 KB/s
per player of events, that is 4M × 5 KB/s = 20 GB/s, which is why it is sampled and aggregated at the server.

**Login storm.** After a patch, a large share of the player base returns within the first hour. If 5M players
log in over 30 minutes, that is ~2,800 logins/s, each fetching profile, inventory and entitlements: cache
inventory snapshots and queue logins rather than let the inventory database melt. See
[rate limiting](../building-blocks/rate-limiting.md).

## 4. API design

**Backend APIs (HTTPS/gRPC).**

```http
POST /v1/matchmaking/tickets
{ "queue": "ranked-5v5", "party_id": "pty_42",
  "latencies_ms": { "us-east-1": 18, "us-east-chi-lz": 31, "us-west-2": 72 },
  "platform_pool": "pc", "client_version": "14.2.1" }
-> 202 { "ticket_id": "tkt_9f1", "estimated_wait_s": 35 }

GET  /v1/matchmaking/tickets/tkt_9f1          (or a server push over the client's session WebSocket)
-> 200 { "status": "assigned",
         "assignment": { "server": "203.0.113.24:7777", "region": "us-east-1",
                         "session_token": "<signed: match id, player id, expiry>" } }

DELETE /v1/matchmaking/tickets/tkt_9f1        (leave queue)
```

**Game server to backend (internal).**

```text
AllocateServer(fleet="ranked-5v5", region="us-east-1", match_id, roster)  -> {address, server_id}
Heartbeat(server_id, match_id, players_connected, tick_time_p99)
ReportResult(match_id, idempotency_key=match_id, outcome, per_player_stats, signed_by=server_identity)
GrantRewards(match_id, player_id, grants[])   -- idempotent by (match_id, player_id)
```

**Game protocol (UDP).** A custom, compact binary protocol, not HTTP:

```text
client -> server  every tick:  seq=8812, ack=5120, ack_bits=0xFFFFFFFF,
                               inputs=[{tick: 9410, move: (0.7,-0.1), aim: (182.4, -3.1), buttons: FIRE}, ...last 3]
server -> client  every snapshot: seq=5121, ack=8812, server_tick=9412, last_processed_input=8810,
                               baseline=5118, delta(entities changed since baseline)
```

Every packet carries its own sequence number plus an acknowledgement of the latest packet received and a
bitfield for the previous 32, so each side learns what arrived without a separate ack channel. Inputs are
repeated across packets so one lost packet loses no input; snapshots are deltas against a baseline the client
acknowledged, so a lost snapshot is simply superseded by the next one.

## 5. Data model

| Data | Key | Consistency | Store | Notes |
|---|---|---|---|---|
| Account, profile | `player_id` | Strong | Relational, sharded by player | Read on login, cached |
| Rating per queue | (`player_id`, `queue`) | Strong per player, written once per match | Relational or KV with conditional writes | Stores \( \mu, \sigma \) (or rating, RD, volatility) and match count |
| Matchmaking tickets | `ticket_id` | Ephemeral | In-memory store (e.g., Redis) per region and queue | TTL; lost tickets mean players re-queue |
| Live match registry | `match_id` | Ephemeral, single writer | In-memory + the fleet controller | Server address, roster, state |
| Inventory items | `item_instance_id`, owner `player_id` | **Strong, transactional** | Relational / distributed SQL | Each item instance has exactly one owner |
| Currency ledger | (`player_id`, `currency`) | **Strong, double-entry** | Relational ledger | Balances derived from entries ([payment system](payment-system.md)) |
| Grant log | (`source_id`, `player_id`) unique | Strong | Same shard as the player's inventory and ledger | Dedup key for exactly-once rewards, written in the same transaction as the grant |
| Match history, stats | (`player_id`, time) | Eventual | Wide-column store | Write-heavy, time-ordered reads |
| Leaderboards | (board, season) | Eventual | Sorted sets ([leaderboard](leaderboard-top-k.md)) | Fed from match results |
| Telemetry | (match, tick range) | Best effort | Log → object storage | Anti-cheat models, analytics |

```mermaid
erDiagram
    PLAYER ||--o{ RATING : "has per queue"
    PLAYER ||--o{ ITEM_INSTANCE : "owns"
    PLAYER ||--o{ LEDGER_ENTRY : "balance from"
    MATCH ||--o{ MATCH_PLAYER : "includes"
    PLAYER ||--o{ MATCH_PLAYER : "plays in"
    MATCH ||--o{ GRANT : "produces"
    PLAYER {
        string player_id PK
        string region_home
        timestamp created_at
    }
    RATING {
        string player_id PK
        string queue PK
        double mu
        double sigma
        int matches
    }
    ITEM_INSTANCE {
        string item_id PK
        string owner_id FK
        string sku
        bigint version
    }
    LEDGER_ENTRY {
        bigint entry_id PK
        string player_id FK
        string currency
        bigint amount
        string source_id
    }
    MATCH {
        string match_id PK
        string queue
        string region
        timestamp started_at
        string result
    }
    MATCH_PLAYER {
        string match_id PK
        string player_id PK
        int team
        double rating_delta
    }
    GRANT {
        string source_id PK
        string player_id PK
        string sku
        timestamp granted_at
    }
```

The split is deliberate: **anything a player could sell, trade or pay for lives in a strongly consistent,
transactional store**; anything that is a statistic lives in stores optimized for write volume and can be
rebuilt from match results.

## 6. High-level design

```mermaid
flowchart LR
    CL["Game client"] -->|"HTTPS / WebSocket"| GW["Edge gateway<br/>auth, sessions"]
    CL -->|"UDP pings"| BEA["Ping beacons<br/>per region"]
    GW --> MM["Matchmaker<br/>per region and queue"]
    MM --> TK[("Ticket pool")]
    MM --> ALLOC["Allocator<br/>fleet controller"]
    ALLOC --> F1["Game server fleet<br/>us-east"]
    ALLOC --> F2["Game server fleet<br/>eu-west"]
    CL -->|"UDP game traffic"| F1
    F1 -->|"results, signed"| RQ["Results queue"]
    RQ --> PROG["Progression and rating"]
    RQ --> INV["Inventory and ledger"]
    RQ --> LB["Leaderboards"]
    F1 -->|"telemetry"| AC["Anti-cheat pipeline"]
    GW --> INV
    GW --> STORE["Store service"]
    STORE --> INV
```

**Queue-to-match path.**

1. Before queueing, the client pings UDP beacons in candidate regions and attaches the measured RTTs to its
   ticket. Measured latency beats IP geolocation, especially for players near region boundaries.
2. The matchmaker for the player's region group and queue holds tickets in a pool and runs a match function
   every second or so, grouping tickets by rating, latency, party size and platform pool (section 7.1).
3. For each proposed match it asks the allocator for a game server in the best region for that group. The
   allocator atomically moves a warm, ready server to "allocated" and returns its address (section 7.3).
4. The matchmaker pushes the assignment (address plus a signed session token) to each client. Clients connect
   over UDP; the game server validates tokens against the roster it was given.

**Match-end path.** The server reports a signed result once, keyed by `match_id`, to a durable queue.
Consumers update ratings, XP, leaderboards and match history; the reward consumer grants items and currency
idempotently by `(match_id, player_id)`. The server then shuts down and the fleet replaces it with a fresh one.
Nothing in the backend is on the in-match path: if the progression service is down, matches keep running and
results wait in the queue.

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant M as Matchmaker
    participant A as Allocator
    participant G as Game server
    participant Q as Results queue
    participant P as Progression
    C->>M: create ticket with region RTTs
    M->>M: match function groups 10 tickets
    M->>A: allocate ranked-5v5 in us-east
    A->>G: Ready to Allocated, roster
    A-->>M: 203.0.113.24 port 7777
    M-->>C: assignment and session token
    C->>G: UDP connect with token
    loop every tick
        C->>G: inputs with sequence numbers
        G-->>C: delta snapshots with acks
    end
    G->>Q: signed result, key match_id
    Q->>P: rating, XP, rewards, idempotent
    G->>A: shutdown, server recycled
```

## 7. Deep dives

### 7.1 Matchmaking: skill, latency and the queue-time trade-off

**Skill ratings.** A rating system estimates each player's skill from match outcomes and predicts win
probabilities. The options:

| System | Models | Strengths | Weaknesses |
|---|---|---|---|
| Elo | One number per player | Simple, well understood | No uncertainty: new players and returning players move too slowly or too fast; built for 1v1 |
| [Glicko-2](http://www.glicko.net/glicko/glicko2.pdf) | Rating, rating deviation (RD) and volatility | Uncertainty shrinks as you play; RD grows during inactivity | Designed for 1v1 in rating periods; team games need adaptation |
| [TrueSkill](https://www.microsoft.com/en-us/research/publication/trueskilltm-a-bayesian-skill-rating-system/) (Herbrich, Minka, Graepel, 2007) | Gaussian belief per player (\( \mu, \sigma \)), team performance as a sum | Built for teams and many players; handles draws | More complex; per-game tuning (performance variance, draw margin); outcome-only, ignores individual contribution |

Glickman's document gives the defaults for an unrated Glicko-2 player: rating 1500, RD 350, volatility 0.06,
with a 95% interval of rating ± 2 RD. Whatever the system, the matchmaker uses a **conservative skill estimate**
for display and seeding (for example \( \mu - 3\sigma \)) and the mean for balancing teams, and it needs a
placement strategy for new accounts (high uncertainty, matched against similarly uncertain players) because
smurfs and returning players are where rating systems leak.

**Latency.** A player 20 ms from us-east and 70 ms from us-west should play in us-east. Each ticket carries
measured RTTs per region; the match function only considers regions where every member is under a latency
ceiling (say 60 ms), and prefers the region that minimizes the worst player's RTT. Latency buckets also bound
the search: a player in Chicago is matched within the "North America" pool, not globally.

**The trade-off: queue time vs match quality.** Every constraint you add (tight rating spread, low latency,
same platform, same party size) shrinks the pool. The standard technique is **expansion over time**: start
strict and relax as a ticket waits. Amazon GameLift Servers FlexMatch documents exactly this as rule-set
[expansions](https://docs.aws.amazon.com/gameliftservers/latest/flexmatchguide/match-rulesets-components-expansion.html):
its example requires all players within 5 skill levels, relaxes to 10 after 15 seconds without a match, then to
20 ten seconds later.

```text
wait  0-15 s:  rating spread <= 100,  max RTT 40 ms,  same platform pool
wait 15-30 s:  rating spread <= 200,  max RTT 60 ms
wait 30-60 s:  rating spread <= 350,  max RTT 80 ms,  allow cross-platform pool if opted in
wait 60 s+  :  widest acceptable; surface "searching wider" to the player
```

**Why the pool size matters so much.** Match quality is a function of how many tickets are available within
the constraints at any instant. By Little's law (\( L = \lambda W \)), a queue receiving 20 players/s with a 30 s
wait holds ~600 tickets; at 3 a.m. with 1 player/s the same wait yields only 30, so either quality drops or waits
grow. This is the real reason not to split the player base into too many regions, modes and platform pools: each
split divides \( \lambda \). Top-ranked players have the same problem (few peers), so their expansions start
earlier or their queues accept longer waits. See [queueing](../foundations/concurrency-queueing.md) and the
[queueing lab](../labs/queueing.md).

**Matchmaker architecture.** Partition by (region group, queue): each partition is an independent matchmaker
with its own ticket pool, so a busy queue cannot slow another. Within a partition, run a **batch match function**
every ~1 s over the current pool rather than matching ticket by ticket: batching sees more candidates and makes
better groups. Google's open-source [Open Match](https://open-match.dev/site/docs/) framework structures this as
a game frontend that creates tickets, a director that requests matches, match functions that propose them, and an
[evaluator](https://open-match.dev/site/docs/guides/evaluator/) that receives all concurrent proposals and
guarantees "no overlapping Tickets in the result Matches". That last part matters: proposals are computed
concurrently, so **all tickets of a match must be claimed together, atomically**, before allocation:

- **All or nothing.** Claim the ten tickets in one step (a multi-key transaction or a server-side script that
  checks every ticket is still `searching` and marks them all `claimed` by this proposal), or run one evaluator
  per pool as the single writer. Claiming one ticket at a time leaves half-claimed matches to unwind.
- **Compare-and-set on status.** A cancel (`DELETE` ticket) and a claim race on the same field; whichever commits
  first wins, so a player who left the queue is never placed.
- **Claims are leases.** A claim expires after a few seconds unless the assignment is written, so a matchmaker
  that crashes between claim and allocation returns its tickets to the pool; if allocation fails, release the
  claim explicitly.

Without this, one player is sent to two matches.

**Parties and backfill.** A party is one ticket with several players and an aggregated rating (often the mean
weighted toward the highest, because a strong player carries a weak one less than the mean suggests). A full
five-stack should be matched against other parties or given a quality penalty. When a player leaves an unranked
match, the game server opens a **backfill ticket** for one slot; ranked modes usually do not backfill, they
compensate rating instead.

### 7.2 Netcode: authoritative servers, ticks, prediction and lag compensation

**The authoritative server.** The server owns the true game state. Clients send **inputs** (move, aim, fire), never
results ("I hit him for 100"). Gabriel Gambetta's
[Fast-Paced Multiplayer](https://www.gabrielgambetta.com/client-server-game-architecture.html) series states the rule
as "don't trust the player", and it is your first and most effective anti-cheat measure: a modified client can
send bad inputs, but cannot teleport, give itself health or spawn items.

**Tick rate.** The server advances the simulation in fixed steps. Higher tick rates reduce the delay between an
input arriving and its effect, and make hit registration more precise, at a linear cost in CPU and bandwidth.

| Tick rate | Tick interval | Typical use (general practice) |
|---|---|---|
| 10–20 Hz | 50–100 ms | MMOs, strategy, mobile casual |
| 30 Hz | 33 ms | Battle royale with many players per server |
| 60–64 Hz | 15.6–16.7 ms | Most shooters (fighting games also simulate at 60 Hz, but usually peer to peer with rollback) |
| 128 Hz | 7.8 ms | Competitive tactical shooters |

Snapshot send rate can be lower than tick rate (simulate at 128 Hz, send at 64 Hz) to save bandwidth.

**Hiding latency on the client.** With a 60 ms RTT, a player who waited for the server before moving would feel
60 ms of input lag on every keypress. Three techniques, all covered in Gambetta's series:

1. **Client-side prediction.** The client applies its own inputs immediately, running the same movement code as
   the server. It tags each input with a sequence number and keeps the ones the server has not acknowledged.
2. **Server reconciliation.** Each snapshot says which input the server processed last. The client resets its
   own player to the server's authoritative state and **re-applies the unacknowledged inputs** on top
   ([client-side prediction and server reconciliation](https://www.gabrielgambetta.com/client-side-prediction-server-reconciliation.html)).
   If the prediction was right (usually), nothing visible happens; if not (you were stunned, blocked), the client
   corrects, ideally smoothed over a few frames.
3. **Entity interpolation.** Other players are drawn slightly **in the past**, interpolated between the two most
   recent snapshots, so their motion is smooth despite discrete updates
   ([entity interpolation](https://www.gabrielgambetta.com/entity-interpolation.html)). The buffer must survive a
   lost snapshot: Glenn Fiedler's
   [snapshot interpolation](https://gafferongames.com/post/snapshot_interpolation/) article suggests a buffer of
   roughly three send intervals plus a little jitter margin (about 350 ms at 10 snapshots/s, ~85 ms at 60/s),
   which is one reason high send rates matter.

**Lag compensation.** Interpolation means you aim at where an enemy *was* (your RTT/2 plus the interpolation
delay ago; by the time your shot reaches the server, a full RTT plus the interpolation delay ago). If the
server checked your shot against the enemy's *current* position you would miss shots that looked perfect.
So the server keeps a short history of every player's hitbox positions (say the last 500 ms to 1 s), and when
a fire input arrives it **rewinds** the other players to the moment the shooter saw, tests the hit, then restores
the present
([lag compensation](https://www.gabrielgambetta.com/lag-compensation.html)):

```python
def on_fire(shooter, cmd, now_ms):
    # time the shooter was looking at: their command time minus their interpolation delay
    view_time = cmd.client_time_ms - shooter.interp_delay_ms
    view_time = max(view_time, now_ms - MAX_REWIND_MS)      # cap rewind: high-ping players don't rewind forever
    for target in players_except(shooter):
        hitbox = target.history.sample(view_time)           # interpolated past position
        if ray_hits(cmd.origin, cmd.direction, hitbox):
            apply_damage(target, weapon_damage(cmd))         # authoritative, in the present
            break
```

The cost is "shot behind cover": the victim, already safe on their screen, dies because the shooter saw them a
moment earlier. Gambetta calls it "somewhat unfair, but ... the most agreeable solution for everyone
involved", because missing a shot that visibly hit would be worse. The
**rewind cap** limits how much a high-ping player can impose on others; above it, players must lead their shots.
Lag compensation also enables a class of cheat (faked timestamps to rewind further), so the server validates
command times against its own RTT measurements.

**UDP vs TCP vs QUIC.** Game state is time-critical and superseded every tick; old data is worthless.

| Transport | Behavior on a lost packet | Fit |
|---|---|---|
| TCP | Everything after the lost segment waits for a retransmission (head-of-line blocking): a visible stall | Login, store, chat; not gameplay. Glenn Fiedler's [UDP vs TCP](https://gafferongames.com/post/udp_vs_tcp/) makes the classic argument |
| UDP + custom reliability | Lost snapshots are skipped; inputs are made redundant; only events that must arrive (a kill feed, a purchase) get acks and resends | **The industry default for gameplay** |
| QUIC streams | Per-stream ordering, so no cross-stream blocking, but each stream is still reliable | Good for reliable side channels |
| QUIC DATAGRAM frames | Unreliable, not retransmitted, congestion controlled ([RFC 9221](https://datatracker.ietf.org/doc/html/rfc9221), which names gaming as a use case) | A reasonable modern choice: encryption and connection migration for free |

**Decision:** UDP with a custom protocol (sequence numbers, ack bitfields, redundant inputs, delta snapshots,
encryption and a session token in the handshake), with QUIC datagrams as a viable alternative for a new engine.
Players behind hostile networks or targeted by DDoS can be routed through a **relay network**: Valve's Steam
Datagram Relay, for example, documents that relaying hides server and player IP addresses and that incoming
traffic is "authenticated, encrypted, and rate-limited"
([Steamworks: Steam Datagram Relay](https://partner.steamgames.com/doc/features/multiplayer/steamdatagramrelay)).

### 7.3 Session allocation, fleets and region selection

**Game servers are cattle with a pet's lifetime.** A server is stateless before a match and holds irreplaceable
state during it: you cannot live-migrate a 128 Hz simulation without a hitch, so a running match must be left
alone until it ends. That one fact shapes fleet management.

**Lifecycle (Agones-style).** [Agones](https://agones.dev/site/docs/reference/gameserverallocation/) runs dedicated
game servers on Kubernetes and models each as a resource with states. A `GameServerAllocation` "atomically"
selects a `Ready` server matching label selectors and moves it to `Allocated`; the server stays up until the game
calls `Shutdown()`.

```mermaid
stateDiagram-v2
    [*] --> Scheduled: fleet scales up
    Scheduled --> Ready: process started, SDK Ready
    Ready --> Allocated: allocation request wins this server
    Ready --> Shutdown: scale down removes idle server
    Allocated --> Shutdown: match over, SDK Shutdown
    Allocated --> Unhealthy: missed health pings
    Ready --> Unhealthy: missed health pings
    Unhealthy --> Shutdown: replaced
    Shutdown --> [*]
```

**Warm buffers, not reactive scaling.** Starting a pod, loading a map and warming caches takes tens of seconds to
minutes; a player waiting in a lobby will not tolerate that. So you keep a **buffer of Ready servers** sized to the
allocation rate times the time it takes to bring up a replacement. Agones'
[FleetAutoscaler](https://agones.dev/site/docs/reference/fleetautoscaler/) has a Buffer policy for exactly this
(maintain N ready, or a percentage), plus webhook, schedule and chain policies for predictive scaling.

$$
\text{buffer} \approx \text{allocations/s} \times \text{replacement time} \times \text{safety factor}
= 22\ \text{per s} \times 60\ \text{s} \times 2 \approx 2{,}600\ \text{ready servers}
$$

per region for a region forming 22 matches/s at peak (10% of 220). That buffer is ~6% of the region's 40K running
matches: real money, and the reason buffer size is tuned per region and hour, and why predictable peaks (evenings,
patch day, an esports final) are scaled ahead with schedules rather than reactively (the [autoscaling lab](../labs/autoscaling.md) shows why a reactive loop lags a ramp).

**Bin packing and scale-down.** Scaling up is easy; scaling down is where cost leaks, because a node cannot be
removed while any match on it is running. Agones' **Packed** scheduling fills nodes that are already in use, and on
scale-down removes `Ready` servers from the nodes with the fewest Ready and Allocated servers, so that whole nodes
empty and can be returned to the cloud
([scheduling and autoscaling](https://agones.dev/site/docs/advanced/scheduling-and-autoscaling/)). Allocation should
also prefer the fullest nodes. Expect the trough fleet to lag the player count by about one match length as nodes
drain.

**Region selection.** More regions mean lower latency for players at the edges but a fragmented matchmaking pool
(section 7.1) and more fleets to keep warm. Riot, for instance, runs latency-sensitive game servers in 17 AWS
Local Zones and reports sub-35 ms latency for VALORANT players in supported metro areas
([AWS case study](https://aws.amazon.com/solutions/case-studies/riot-games-local-zones-case-study/)). A pragmatic
structure: a few large **home regions** where most matches run, plus **edge zones** near dense player populations
that are offered to the match function only when enough of the group would benefit, so the pool is not split for
everyone.

**Multi-cluster allocation.** A matchmaker in a region group can allocate across several clusters: try the
preferred cluster, then fall back to another in the same region if it has no Ready servers. Keep the allocator
regional so that a regional outage does not stop matchmaking elsewhere.

### 7.4 Persistence: progression, inventory and the economy

Players tolerate a stats page that lags by a minute. They do not tolerate losing a skin they paid for, and you
cannot tolerate an item duplication exploit, which inflates the economy and is often exploited at scale within
hours of discovery. So the data splits into two consistency classes.

**Eventually consistent:** match history, stats, achievements progress, leaderboards. Written from the results
queue, rebuilt from match records if needed.

**Strongly consistent:** currency balances, item ownership, entitlements, trades, store purchases. A player's
inventory, ledger and grant log live in the **same shard, keyed by `player_id`**, so one local transaction can
cover all three. Rules:

- **Currency is a ledger.** Premium currency is purchased with real money, so model it as a double-entry ledger
  with balances derived from entries, exactly as in the [payment system](payment-system.md) and
  [digital wallet](digital-wallet.md) case studies. Spending is a journal transaction that debits the player and
  credits a revenue account, deduplicated by an idempotency key from the client. Two concurrent purchases must
  not both see the same balance: keep a per-player balance row updated in the same transaction with a guard
  (`UPDATE balance SET amount = amount - 100 WHERE player_id = ? AND amount >= 100`, zero rows means
  insufficient funds), or run the transaction at serializable isolation.
- **Items have exactly one owner.** An item instance row has `owner_id` and a `version`; a trade is a single
  transaction that moves both items (or item and currency) with conditional updates on both versions. If either
  version changed, the trade fails and nothing moves. Never implement a trade as "remove from A, then add to B" in
  two services.
- **Rewards are exactly-once by construction.** The game server reports a result once, but the queue may deliver
  it twice and a consumer may crash midway. The grant consumer inserts into a `GRANT` table with a unique key
  `(source_id = match_id, player_id)` in the same transaction as the item and ledger changes; a redelivery hits
  the unique constraint and becomes a no-op. Rating updates need the same treatment: insert the `MATCH_PLAYER`
  row (unique on `match_id, player_id`) and write the new rating with a conditional update on its version in one
  transaction, so a redelivery does nothing and two results for the same player cannot overwrite each other.
- **The game server is not trusted with the economy.** It reports *outcomes* (who won, what happened); the backend
  decides *grants* from rules. A compromised or modded server should not be able to mint currency. Results are
  signed with the server's identity and validated (roster matches the allocation, duration plausible).
- **Partition by player.** Most economy operations touch one player; shard inventory and ledger by `player_id`. Trades
  between players on different shards need a cross-shard transaction: distributed SQL, or an escrow pattern
  (move items into an escrow account in one shard, then release into the other, with a saga that can reverse). See
  [distributed transactions](../distributed/distributed-transactions.md).

**Reading inventory at scale.** Inventory is read on every login and every menu visit; cache a per-player snapshot
with a version and invalidate on every write. Writes always go to the database first.

### 7.5 Anti-cheat basics

Anti-cheat is defense in depth; no single layer is enough.

| Layer | What it stops | Cost / limitation |
|---|---|---|
| Server authority and validation | Speed hacks, teleporting, impossible actions, fake hits, item minting | Must validate every input: movement speed, fire rate, cooldowns, line of sight |
| Interest management (only send what the player could see or hear) | Wallhacks and radar hacks lose their data | CPU to compute visibility per player per tick; must account for sounds and latency |
| Lag-compensation limits | Rewind abuse via fake timestamps | Rewind cap penalizes high-ping honest players slightly |
| Client integrity (anti-tamper, kernel or user-mode drivers) | Memory readers, injected aimbots | Privacy and stability concerns; an arms race; never sufficient alone |
| Statistical detection on telemetry | Aimbots and triggerbots that look humanly possible per event but not in aggregate | Needs large data pipelines and careful false-positive control; delayed bans |
| Player reports and review | Griefing, toxicity, subtle cheats | Noisy; needs triage and reputation weighting |

Two architectural rules carry most of the weight. First, **never send the client what it should not know**:
if a client receives enemy positions behind walls, a wallhack is just a renderer. Second, **ban in waves**,
not instantly: instant bans tell cheat developers which detection triggered; delayed waves keep detections
useful longer. Ranked integrity also needs rating rollback for matches against detected cheaters.

## 8. Scaling and evolution

| Stage | Scale | Design | What breaks first |
|---|---|---|---|
| v1 (beta) | 10K CCU | One region; a simple matchmaker (one process, in-memory pool); game servers on a few VMs, allocated by a script; one relational DB for everything | Allocation races; slow server startup; the single DB during login spikes |
| v2 (launch) | 500K CCU | Several regions; Agones-style fleets with Ready buffers; matchmaker per region and queue with expansions; results queue; inventory and ledger split from stats; ping beacons | Pool fragmentation in small regions; patch-day login storms; cost at the trough |
| v3 (global hit) | 5M+ CCU | Edge zones; multi-cluster allocation; predictive scaling by schedule; sharded inventory with cross-shard trades; anti-cheat telemetry pipeline; relay network for DDoS protection | Organizational: many teams shipping modes, events and store items against shared fleets and the economy |

The first thing that breaks is rarely the game server. It is the **backend around the match** at moments of
synchronized demand: a launch, a patch, a free weekend. Queue logins at the edge, serve inventory from caches,
pre-scale fleets, and rehearse launch traffic with load tests built from real client behavior.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| Game server crash mid-match | One match lost | Allocated server missed health pings | Rating protection (no loss) for affected players; reconnect not possible; fix crash from core dumps; match-end grants for time played |
| Tick overrun (slow frame) | Rubber-banding for ten players | Tick time p99 per server | Headroom per core; bin packing by CPU not count; profile hot paths; isolate noisy neighbors |
| Player network blip | Player freezes or warps | Missing input packets | Redundant inputs; server keeps simulating last input briefly; reconnect within the match using the session token |
| Matchmaker partition down | Players cannot queue in that region and mode | Ticket age, match rate | Stateless matchmaker replicas over a replicated ticket store; tickets expire and clients re-queue |
| No Ready servers | Matches formed but not allocated; queue times spike | Allocation failures | Buffer autoscaling; fallback cluster or region; prefer slightly worse latency over no match |
| Double allocation of a ticket | One player in two matches | Allocation audit | All-or-nothing, leased claim of every ticket in a match before allocation; servers reject tokens not in their roster |
| Results queue backlog | Delayed XP and rewards | Consumer lag | Matches unaffected; consumers scale out; idempotent processing allows replay |
| Duplicate reward delivery | Economy inflation | Unique constraint violations (expected, counted) | `(match_id, player_id)` unique grant key in the same transaction |
| Item duplication exploit | Economy damage | Ledger and item-count reconciliation, anomaly detection on trades | Single-owner invariant, versioned conditional updates, trade freeze kill switch, rollback tooling |
| DDoS on game servers | Matches lag out | Ingress pps anomalies per server | Relay network hiding server IPs, upstream scrubbing, short-lived tokens |
| Patch-day login storm | Auth and inventory overload | Login latency, error rates | Login queue with position display, cached inventory, pre-scaled backends ([resilience patterns](../patterns/resilience.md)) |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | When to switch |
|---|---|---|---|
| Authority | Dedicated authoritative servers | Peer-to-peer / listen server (a player hosts) | Co-op or casual games where cheating matters less and server cost dominates |
| Netcode model | Prediction + reconciliation + interpolation + lag compensation | Deterministic lockstep (RTS) or rollback (fighting games) | Lockstep when state is huge but inputs are tiny (RTS); rollback for 1v1 fighting games |
| Transport | UDP with custom reliability | TCP / WebSockets | Turn-based or slow-paced games where head-of-line blocking is invisible |
| Matching | Batch match function with time-based expansion | First-come greedy matching | Tiny player base or casual mode where speed is everything |
| Rating | TrueSkill-style \( \mu, \sigma \) | Elo | 1v1 games with a simple, explainable ladder |
| Fleet | Kubernetes + Agones-style warm buffers | Managed service (e.g., Amazon GameLift Servers) or bare metal | Managed when the team is small; bare metal when steady-state utilization is high and predictable |
| Economy store | Relational ledger, sharded by player | Document store with counters | Never for real-money currency |
| Regions | Home regions plus selective edge zones | A server in every metro | Only when the player population per metro is large enough not to fragment pools |

!!! tip "Principal's lens"
    - **The matchmaker is a product, not a utility.** Its parameters (rating spread, latency ceiling, expansion
      timing) directly set retention and fairness. Make them data-driven, A/B testable and observable (queue time
      and match quality distributions per segment), and own them jointly with design.
    - **Fragmentation is the silent killer.** Every new mode, region, platform split or rank restriction divides the
      arrival rate. Ask "how many tickets are in this pool at 4 a.m. local time?" before adding one.
    - **You cannot migrate a running match, so design for draining.** Deploys, scale-down and node maintenance all
      wait for matches to end. Version fleets side by side; never kill Allocated servers to save money.
    - **Treat the economy like a bank.** Exactly-once grants, single-owner items, reconciliation jobs and a kill switch
      for trading are cheaper than a duplication exploit, which can take months of rollbacks and community damage.
    - **Server authority is the anti-cheat you control.** Client-side anti-cheat is an arms race; what the server
      refuses to send or accept is permanent.

## 11. Interview follow-ups

??? question "Why does a 128-tick server cost roughly twice as much as a 64-tick one?"
    Simulation, hit registration and snapshot serialization run every tick, so CPU per match scales roughly
    linearly with tick rate, as does bandwidth if snapshots are sent every tick. Matches per core halve, so the fleet
    doubles. You buy lower input-to-effect delay and more precise hit registration; decide per mode whether players
    can feel the difference.

??? question "A player with 150 ms ping shoots someone who already ducked behind a wall. Who wins?"
    With lag compensation, the server rewinds the target to where the shooter saw them, so the shot hits and the
    victim dies "behind cover". That is the deliberate trade-off: favor the shooter's view. A rewind cap (for
    example a couple of hundred milliseconds) limits how far back high-ping players can reach; beyond it they have
    to lead shots, which protects low-ping players.

??? question "How do you keep queue times reasonable at 4 a.m. or for the top 0.1% of players?"
    Expand constraints over time (wider rating spread, higher latency ceiling, larger region group), start expansions
    earlier for sparse segments, merge small pools at off-peak hours, and accept longer waits for ranked top tiers
    where match quality matters more than speed. Measure the pool size per segment; it is the input that decides
    everything else.

??? question "Two match proposals include the same ticket. What happens?"
    Proposals are computed concurrently, so an evaluator or the ticket store must resolve the conflict before any
    server is allocated: claim all of a proposal's tickets in one atomic step (compare-and-set on each ticket's
    status, as a lease that expires if the matchmaker dies). The proposal that loses is discarded and its other
    tickets stay in the pool; nothing was half-claimed. Without this, one player is assigned to two servers and
    both matches start a player short.

??? question "How do you scale the fleet down at night without killing matches?"
    Never delete Allocated servers. Use packed scheduling so matches concentrate on fewer nodes, allocate onto the
    fullest nodes first, and remove only Ready servers from the emptiest nodes so whole nodes drain and can be
    released. Expect a lag of about one match length between player decline and node release.

??? question "Rewards were granted twice after a consumer crashed. How do you prevent that?"
    Make the grant idempotent by construction: insert a row keyed by `(match_id, player_id)` with a unique constraint
    in the same transaction as the inventory or ledger change. A redelivered result hits the constraint and does
    nothing. Count those violations as a metric; they are expected, not errors.

??? question "Why not use TCP for gameplay, since it is reliable?"
    Reliability is the problem. After a loss, TCP holds every later byte until the lost segment is retransmitted, at
    least one RTT, so the game freezes and then fast-forwards. Gameplay data is superseded every tick; UDP lets you
    skip a lost snapshot and use the next one. Use TCP (or QUIC streams) for login, store and chat.

??? question "How would you add a persistent open world (MMO) to this design?"
    The world outlives any single server, so you partition space into zones or shards owned by servers, hand players
    off between them at boundaries, persist world state continuously (not just at match end), and replicate or
    checkpoint so a server crash does not roll back the world. Tick rates drop (10–20 Hz) and interest management
    becomes the main scaling tool.

## References

- Gabriel Gambetta, [Fast-Paced Multiplayer](https://www.gabrielgambetta.com/client-server-game-architecture.html): [client-side prediction and server reconciliation](https://www.gabrielgambetta.com/client-side-prediction-server-reconciliation.html), [entity interpolation](https://www.gabrielgambetta.com/entity-interpolation.html), [lag compensation](https://www.gabrielgambetta.com/lag-compensation.html).
- Glenn Fiedler, [UDP vs. TCP](https://gafferongames.com/post/udp_vs_tcp/) (2008) and [Snapshot Interpolation](https://gafferongames.com/post/snapshot_interpolation/) (2014), Gaffer On Games.
- Timothy Ford, ['Overwatch' Gameplay Architecture and Netcode](https://gdcvault.com/play/1024001), GDC 2017.
- R. Herbrich, T. Minka, T. Graepel, [TrueSkill: A Bayesian Skill Rating System](https://www.microsoft.com/en-us/research/publication/trueskilltm-a-bayesian-skill-rating-system/), Advances in Neural Information Processing Systems, MIT Press, 2007; Mark Glickman, [Example of the Glicko-2 system](http://www.glicko.net/glicko/glicko2.pdf).
- AWS, [Amazon GameLift Servers FlexMatch: allow requirements to relax over time](https://docs.aws.amazon.com/gameliftservers/latest/flexmatchguide/match-rulesets-components-expansion.html).
- [Open Match](https://open-match.dev/site/docs/) — open-source matchmaking framework; see its [Evaluator and Synchronizer](https://open-match.dev/site/docs/guides/evaluator/) guide.
- Agones docs: [GameServerAllocation](https://agones.dev/site/docs/reference/gameserverallocation/), [FleetAutoscaler](https://agones.dev/site/docs/reference/fleetautoscaler/), [Scheduling and autoscaling](https://agones.dev/site/docs/advanced/scheduling-and-autoscaling/).
- IETF, [RFC 9221: An Unreliable Datagram Extension to QUIC](https://datatracker.ietf.org/doc/html/rfc9221).
- Valve, [Steam Datagram Relay](https://partner.steamgames.com/doc/features/multiplayer/steamdatagramrelay).
- AWS, [Riot Games case study: AWS Local Zones](https://aws.amazon.com/solutions/case-studies/riot-games-local-zones-case-study/).

**Related pages on this site:** [Leaderboard and top-K](leaderboard-top-k.md) · [Payment system](payment-system.md) ·
[Digital wallet](digital-wallet.md) · [Video conferencing](video-conferencing.md) · [Networking](../foundations/networking.md) ·
[Concurrency and queueing](../foundations/concurrency-queueing.md) · [Distributed transactions](../distributed/distributed-transactions.md) ·
[Partitioning](../building-blocks/partitioning.md) · [Rate limiting](../building-blocks/rate-limiting.md) ·
[Resilience patterns](../patterns/resilience.md) · [Multi-region and cells](../patterns/multi-region-cells.md) ·
[Borg](../papers/borg.md) · [Capacity and cost](../operations/capacity-cost.md) · [Autoscaling lab](../labs/autoscaling.md) · [Queueing lab](../labs/queueing.md) ·
[Load balancer lab](../labs/load-balancer.md)
