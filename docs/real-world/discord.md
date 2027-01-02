# Discord

!!! abstract "Why read this"
    Discord's engineering blog documents one storage problem across eight years, which is rare. Messages
    moved from a single MongoDB replica set (2015) to Cassandra (2017) to ScyllaDB (2022), and each post is
    candid about what broke: indexes that outgrew RAM, tombstones that froze a cluster, hot partitions and
    garbage collection pauses. The fix that mattered most in the last migration was not the database: it was
    a thin layer of **Rust data services** that coalesce duplicate reads and route by channel. On the
    real-time side, Discord runs each community ("guild") as an Elixir process and had to fight quadratic
    fan-out to support servers with over a million people online. Read this page for a complete, honest
    example of partition-key design, hot-key mitigation and fan-out at scale, which is the core of any chat
    system interview.

## Context: the problem they faced

**2015: ship fast.** Discord's first version, built in under two months in early 2015, stored messages in
one MongoDB replica set, indexed on channel and creation time. By November 2015, at about 100 million stored
messages, the data and index no longer fit in RAM and latency became unpredictable
([Vishnevskiy, 2017a](https://discord.com/blog/how-discord-stores-billions-of-messages)).

**Read and write patterns were not what you would guess.** Discord's 2017 analysis found very different
server types: voice-heavy servers that send almost no messages, small private text servers whose data is
rarely in cache, and large public servers that send a lot. Reads were extremely random and the read/write
ratio was about 50/50. The
team set requirements: linear scalability, automatic failover, low maintenance, proven technology,
predictable performance (alerts on API p95 above 80 ms) without a Redis or Memcached cache in front, not a
blob store, and open source. They concluded only Cassandra met all of them
([Vishnevskiy, 2017a](https://discord.com/blog/how-discord-stores-billions-of-messages)).

**Growth since.** In 2017 the messages cluster was 12 Cassandra nodes holding billions of messages, with
about 4 backend engineers and no dedicated operations staff. By early 2022 it was 177 nodes holding
trillions of messages ([Ingram, 2023](https://discord.com/blog/how-discord-stores-trillions-of-messages)).
On the real-time side, Discord served nearly 5 million concurrent users in 2017
([Vishnevskiy, 2017b](https://discord.com/blog/how-discord-scaled-elixir-to-5-000-000-concurrent-users)),
and by 2023 the Midjourney server alone had over 10 million members with more than 1 million online
([Pisetsky, 2023](https://discord.com/blog/maxjourney-pushing-discords-limits-with-a-million-plus-online-users-in-a-single-server)).

## Key ideas and architecture

### The message data model

Cassandra (and ScyllaDB) store rows by **partition key** (which node holds the data) and sort them within the
partition by **clustering key**. Discord's access pattern is "the latest N messages in a channel, then page
backward", so channel ID is the natural partition key and message ID the clustering key. Message IDs are
**Snowflakes**: 64-bit IDs with a timestamp in the high bits, so sorting by ID sorts by time (see
[Unique ID Generation](../building-blocks/id-generation.md)).

Partitioning by channel alone fails for busy channels: a partition grows forever. Discord added a **time
bucket** to the partition key, sized at about 10 days of messages, to keep partitions under roughly 100 MB
([Vishnevskiy, 2017a](https://discord.com/blog/how-discord-stores-billions-of-messages)):

```sql
-- Illustrative, following the key design described in Discord's 2017 post
CREATE TABLE messages (
  channel_id bigint,
  bucket     int,        -- derived from the Snowflake timestamp, ~10 days wide
  message_id bigint,     -- Snowflake: time-ordered
  author_id  bigint,
  content    text,
  PRIMARY KEY ((channel_id, bucket), message_id)
) WITH CLUSTERING ORDER BY (message_id DESC);
```

To load recent messages, the service computes buckets from "now" back to the channel's creation and queries
them in order until it has enough rows. A quiet channel may need several empty-bucket queries, so Discord
later tracked empty buckets per channel and skipped them.

**Two eventual-consistency traps** from the 2017 post are worth memorizing:

- **Upsert races.** Cassandra writes are upserts. When one user edited a message while another deleted it,
  the edit could recreate a row containing only the key and the new text. Discord detected such rows (a
  required field, the author, was null) and deleted them.
- **Tombstones from nulls.** Writing a null creates a tombstone. Messages had 16 columns but averaged about
  4 non-null values, so each insert wrote about 12 unnecessary tombstones. The fix was to write only
  non-null fields.

### The tombstone incident

About six months after launch, Cassandra started showing roughly 10-second stop-the-world GC pauses. The
cause was one public server where millions of messages had been deleted, leaving one. Loading that channel
meant scanning millions of tombstones and generating garbage faster than the JVM could collect it, taking
about 20 seconds. Discord cut tombstone lifetime from 10 days to 2, which was safe because repairs ran
nightly on that cluster, and skipped empty buckets
([Vishnevskiy, 2017a](https://discord.com/blog/how-discord-stores-billions-of-messages)). The general rule:
in LSM-based stores, deletes are writes, and a read must step over every tombstone in its range until
compaction removes it. See [NoSQL Databases](../building-blocks/databases-nosql.md) and
[Cassandra](../papers/cassandra.md).

### Why Cassandra stopped being enough

By 2022 the 177-node cluster had become the hardest system Discord operated. The 2023 post lists three
recurring problems ([Ingram, 2023](https://discord.com/blog/how-discord-stores-trillions-of-messages)):

- **Hot partitions.** A large server's busy channel concentrates reads and writes on one `(channel, bucket)`
  partition, so on its three replicas. Because reads and writes used quorum consistency, a slow node slowed
  every query that needed it, including unrelated channels on the same nodes.
- **Compaction backlogs.** When compaction fell behind, reads touched more SSTables and got more expensive,
  which caused cascading latency. Operators cleared backlogs with a manual "gossip dance" of taking nodes out
  of rotation and back.
- **JVM garbage collection.** GC pauses caused latency spikes, and some needed manual reboots.

### Rust data services and request coalescing

Before swapping the database, Discord inserted a layer between its API monolith and the database: **data
services** written in Rust, roughly one gRPC endpoint per query, with no business logic. They do two things
([Ingram, 2023](https://discord.com/blog/how-discord-stores-trillions-of-messages)):

1. **Request coalescing.** If many users ask for the same row at the same time, only the first request goes
   to the database. The others subscribe to that in-flight query and share its result.
2. **Consistent-hash routing.** Requests are routed by channel ID, so every request for one channel reaches
   the same data service instance. That is what makes coalescing effective: concurrent identical requests
   land in the same process.

```mermaid
sequenceDiagram
    participant U1 as API worker 1
    participant U2 as API worker 2
    participant U3 as API worker 3
    participant DS as Data service owning channel 42
    participant DB as ScyllaDB
    U1->>DS: get messages for channel 42
    DS->>DB: one query (in flight)
    U2->>DS: get messages for channel 42
    Note over DS: same key in flight, subscribe instead of querying
    U3->>DS: get messages for channel 42
    DB-->>DS: rows
    DS-->>U1: rows
    DS-->>U2: rows
    DS-->>U3: rows
```

*Simplified, based on "How Discord Stores Trillions of Messages" (2023).*

This is exactly the situation after an `@everyone` ping in a big server: thousands of clients open the
channel at once and request the same recent messages. Coalescing turns a thundering herd into one query.
It is the same idea as cache "single-flight" or request collapsing (see [Caching](../building-blocks/caching.md)),
applied in front of the database instead of a cache.

```mermaid
flowchart LR
    CL["Clients"] --> GWY["Gateway<br/>Elixir, WebSockets"]
    CL --> API["API monolith"]
    API -->|"gRPC, routed by channel_id"| DS1["Rust data service 1"]
    API -->|"gRPC, routed by channel_id"| DS2["Rust data service 2"]
    API -->|"gRPC, routed by channel_id"| DS3["Rust data service 3"]
    DS1 --> SC["ScyllaDB messages cluster<br/>72 nodes (2023)"]
    DS2 --> SC
    DS3 --> SC
```

*Simplified, based on Discord's 2023 post. The API-to-gateway path for real-time events is omitted.*

### The migration to ScyllaDB

ScyllaDB is a Cassandra-compatible database written in C++, which removes JVM garbage collection. Discord
first named it as a long-term option in 2017, and by 2020 had moved every other database to it; messages was
last ([Ingram, 2023](https://discord.com/blog/how-discord-stores-trillions-of-messages)).

- **Dual writes** to old and new clusters, starting from a cutover point, so only historical data needed
  copying.
- **Migrator rewrite.** The initial Spark-based migrator was estimated at about three months. The team
  rewrote it in Rust in an afternoon, reading token ranges and checkpointing progress in SQLite; the new
  estimate was nine days, at up to 3.2 million rows per second.
- **The last 0.0001%.** The migration stalled at 99.9999% because the final token ranges held huge numbers
  of uncompacted tombstones. Compacting those ranges let it finish.
- **Validation.** A small percentage of reads was sent to both clusters and compared automatically before
  cutover. Scylla became the primary in May 2022.

| Metric (Discord, 2023) | Cassandra | ScyllaDB |
|---|---|---|
| Nodes in messages cluster | 177 | 72 |
| Disk per node | ~4 TB average | ~9 TB |
| p99 historical message read | 40–125 ms | 15 ms |
| p99 message insert | 5–70 ms | 5 ms (steady) |

The post ends with the 2022 World Cup final: each goal and the penalty shootout appear as spikes in message
sends, and the system absorbed them ([Ingram, 2023](https://discord.com/blog/how-discord-stores-trillions-of-messages)).

### Real-time: guilds as Elixir processes

Messages are stored by the data tier but delivered by the **gateway**. Each connected client has a
**session** process (an Elixir GenServer), and each guild has one **guild process** that receives events and
fans them out to the sessions of its members. With nearly 5 million concurrent users in 2017, three fixes
stand out ([Vishnevskiy, 2017b](https://discord.com/blog/how-discord-scaled-elixir-to-5-000-000-concurrent-users)):

- **Manifold.** Sending to each session from the guild process took 30–70 µs per send, so a big guild's
  publish took 0.9–2.1 s. Manifold groups recipients by remote node, sends once per node, and lets a
  partitioner on that node do the local fan-out in parallel.
- **FastGlobal.** Session-to-node lookups used a consistent-hash ring held in one process. During reconnect
  storms, lookups took about 30 seconds in total. Storing the ring as constant data in the VM's shared heap
  cut each lookup to about 0.3 µs and the total to about 750 ms.
- **A semaphore instead of a circuit breaker.** About 5 million sessions called around ten guild-registry
  processes; timed-out calls stayed queued and exhausted memory. A counter-based semaphore made callers give
  up early when too many requests were outstanding. Discord rejected a circuit breaker because a burst of
  timeouts would have stopped all attempts.

**Quadratic fan-out** is the core scaling problem for a big server: if n members are online and each sends
messages, total deliveries grow with n². Discord's example: 1,000 online users each sending one message
produce 1 million notifications; 100,000 users produce 10 billion
([Pisetsky, 2023](https://discord.com/blog/maxjourney-pushing-discords-limits-with-a-million-plus-online-users-in-a-single-server)).
The 2023 fixes:

- **Passive sessions.** About 90% of user-guild connections in large servers belong to users not looking at
  that server. They receive far less data, cutting fan-out work by about 90%.
- **Relays.** Intermediate processes, each handling up to 15,000 sessions, take over fan-out and permission
  checks from the guild process.
- **Worker processes with shared ETS tables** for the member list, so expensive operations and guild
  hand-offs do not stall the guild process.

```mermaid
flowchart LR
    G["Guild process<br/>one per server"] -->|"event"| R1["Relay 1<br/>up to 15K sessions"]
    G -->|"event"| R2["Relay 2"]
    G -->|"event"| RN["Relay N"]
    R1 -->|"permission check, fan-out"| SA["Active sessions"]
    R1 -->|"reduced updates"| SP["Passive sessions"]
    G -.->|"heavy work"| WP["Worker processes<br/>member list in ETS"]
```

*Simplified, based on Discord's 2017 and 2023 Elixir posts.*

## What was clever

- **Partition key equals the access pattern.** `(channel_id, bucket)` makes the dominant query, recent
  messages in one channel, a single-partition sequential read, and the bucket bounds partition size.
- **Fix the traffic shape before the database.** Coalescing and channel-affine routing reduce hot-partition
  load whatever the storage engine is. The database swap removed GC pauses; the data services removed
  duplicate work.
- **Measure, then rewrite the slow tool.** A migrator rewrite took the estimate from months to days.
- **Validate with shadow reads.** Comparing a sample of reads across both clusters caught divergences before
  any user saw them.
- **Treat attention as a scaling input.** Passive sessions exploit the fact that most members of a big
  server are not looking at it right now.

## What they got wrong or what changed later

- **MongoDB as the first store** was fine for speed but had a known ceiling; it lasted months, not years
  ([Vishnevskiy, 2017a](https://discord.com/blog/how-discord-stores-billions-of-messages)).
- **Writing nulls and mass deletes** created tombstone problems the team had not anticipated.
- **Cassandra's operational load** grew with node count: compaction babysitting, GC tuning and hot-partition
  firefighting. Discord replaced it with ScyllaDB in 2022.
- **Garbage-collected runtimes on hot paths.** Beyond Cassandra, Discord rewrote its Read States service
  from Go to Rust in 2019 because Go's forced GC (at least every two minutes) scanned a large LRU cache and
  caused regular latency spikes ([Howarth, 2020](https://discord.com/blog/why-discord-is-switching-from-go-to-rust)).
- **Immutable data structures at extreme sizes.** Elixir's immutable lists made sorted member lists of
  hundreds of thousands of entries too slow; Discord moved that structure to a Rust native function
  ([Nowack, 2019](https://discord.com/blog/using-rust-to-scale-elixir-for-11-million-concurrent-users)).
- **Message search outgrew its first design.** The Redis indexing queue dropped messages when it backed up,
  one failed Elasticsearch node broke bulk writes that spanned many nodes, and clusters of 200+ nodes were
  too fragile to upgrade. The 2025 redesign uses a durable queue (Pub/Sub), groups each batch by destination
  index so it touches one node, and runs 40 smaller clusters in **cells**. Servers near Lucene's limit of
  about two billion documents per index get their own multi-shard indexes. Median latency fell from 500 ms
  to under 100 ms ([Niu, 2025](https://discord.com/blog/how-discord-indexes-trillions-of-messages)).

## Lessons you can reuse

1. **Design the partition key from the top query, then bound partition size with a time bucket.** Pick the
   bucket width from the write rate of your busiest key and a target partition size.
2. **Never write nulls to an LSM store, and budget for deletes.** Tombstones cost reads until compaction;
   mass deletes need explicit handling.
3. **Coalesce identical in-flight reads and route by key so they meet.** One query per hot key per moment is
   the cheapest hot-partition fix you can build.
4. **Put a thin data-access service between applications and the database.** It gives you one place for
   coalescing, concurrency limits and later migrations.
5. **Migrate with dual writes, a fast backfill and automated shadow comparison.** Cut over only when the
   comparison is clean.
6. **Fail fast under overload.** Bounded queues and semaphores protect memory; letting timed-out requests
   wait in queues leads to cascading failure.
7. **Model fan-out cost as online members times message rate, and reduce both terms.** Send less to
   inattentive users and add a relay tier so no single process owns all deliveries.

## Where it shows up in interviews

- **"Design a chat system / Discord / Slack"**: message storage keyed by `(channel, time bucket)`,
  Snowflake IDs, pagination backward by ID, a WebSocket gateway, and fan-out per channel or server. See
  [Chat System](../case-studies/chat-system.md).
- **Hot-key follow-ups**: "a celebrity posts and a million clients read the same thing." Strong answers
  mention request coalescing, key-affine routing, caching and rate limiting. See
  [Partitioning & Consistent Hashing](../building-blocks/partitioning.md).
- **Database choice**: why a wide-column store fits append-heavy, time-ordered data, and what it costs
  (tombstones, compaction, limited secondary indexes).
- **Migrations**: dual writes, backfill and shadow reads come up whenever an interviewer asks how you
  would move to a new store with zero downtime.

## Check yourself

??? question "Why does Discord include a time bucket in the partition key instead of just channel_id?"
    With channel alone, an active channel's partition would grow forever, creating huge partitions that are
    slow to read, compact and repair. A bucket of about 10 days caps partition size (Discord aimed for under
    about 100 MB). The cost is that reading recent messages may need several partition queries, which
    Discord reduced by skipping known-empty buckets.

??? question "Why did a single server with mass-deleted messages cause 10-second GC pauses?"
    Deletes in Cassandra are tombstones that remain until compaction after the grace period. Loading that
    channel's recent messages meant scanning millions of tombstones to find a few live rows, producing
    massive garbage on the JVM. Shortening tombstone lifetime and skipping empty buckets fixed it.

??? question "Request coalescing works only if identical requests reach the same process. How does Discord ensure that?"
    The API routes data service calls by consistent hashing on channel ID, so all requests for a channel
    land on the same data service instance. That instance can see that a query for the same key is already
    in flight and attach new callers to it.

??? question "Discord rejected a circuit breaker for overload between sessions and the guild registry. Why, and what did it use?"
    A circuit breaker trips on failures and then blocks all calls for a while. A burst of timeouts would have
    stopped every session from reaching the registry at once. A semaphore bounds outstanding requests and
    makes extra callers fail fast while others still get through, which protects memory without a full stop.

??? question "Why does fan-out in a big server grow quadratically, and what are two ways to reduce it?"
    Messages sent grow with the number of active members, and each message must reach every online
    member, so work grows roughly with n². Discord reduces the per-message audience (passive sessions get
    much less data) and spreads delivery across relay processes so no single guild process does all the
    work.

## Sources

- Vishnevskiy (2017a). [How Discord Stores Billions of Messages](https://discord.com/blog/how-discord-stores-billions-of-messages).
- Ingram (2023). [How Discord Stores Trillions of Messages](https://discord.com/blog/how-discord-stores-trillions-of-messages).
- Vishnevskiy (2017b). [How Discord Scaled Elixir to 5,000,000 Concurrent Users](https://discord.com/blog/how-discord-scaled-elixir-to-5-000-000-concurrent-users).
- Pisetsky (2023). [Maxjourney: Pushing Discord's Limits with a Million+ Online Users in a Single Server](https://discord.com/blog/maxjourney-pushing-discords-limits-with-a-million-plus-online-users-in-a-single-server).
- Nowack (2019). [Using Rust to Scale Elixir for 11 Million Concurrent Users](https://discord.com/blog/using-rust-to-scale-elixir-for-11-million-concurrent-users).
- Niu (2025). [How Discord Indexes Trillions of Messages](https://discord.com/blog/how-discord-indexes-trillions-of-messages).
- Howarth (2020). [Why Discord is Switching from Go to Rust](https://discord.com/blog/why-discord-is-switching-from-go-to-rust).
