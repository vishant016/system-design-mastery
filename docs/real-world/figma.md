# Figma

!!! abstract "Why read this"
    Figma is a design tool that runs in the browser and lets many people edit the same file at the same
    time. Its public engineering posts answer two questions that come up constantly in system design.
    First, **how do you build real-time collaboration without the complexity of operational
    transformation?** Figma's answer is a server-authoritative design inspired by CRDTs, with
    last-writer-wins per property. Second, **how do you scale Postgres about 100x without leaving it?**
    The answer was a sequence: bigger instance and replicas, then vertical partitioning, then horizontal
    sharding behind a custom proxy. Read this page for a worked example of "the simplest thing that works,"
    and for a migration story that is all about reversibility.

## Context: the problem they faced

A Figma file is a tree of objects (pages, frames, shapes, text) that several people edit at once, with
everyone's changes appearing in near real time. Two very different kinds of data are involved:

- **Document data**: the design itself, edited at high frequency through the multiplayer system.
- **Metadata**: users, teams, files, comments, permissions. This lives in Postgres and is shown in
  real time through a separate system called LiveGraph.

Both grew fast. Database traffic grew about 3x a year, and in 2020 the main Postgres database, then on
AWS's largest physical instance, peaked above 65% CPU
([Liang, 2023](https://www.figma.com/blog/how-figma-scaled-to-multiple-databases/)). Figma's database stack
grew almost 100x from 2020 to 2024 ([Steele, 2024](https://www.figma.com/blog/how-figmas-databases-team-lived-to-tell-the-scale/)).
In LiveGraph, client sessions tripled from 2021 to 2024, and view requests grew 5x in a single year
([Bandi, 2024](https://www.figma.com/blog/livegraph-real-time-data-at-scale/)).

## Key ideas and architecture

```mermaid
flowchart LR
    BR["Browser client"] -->|"WebSocket"| MP["Multiplayer service<br/>one process per document"]
    MP -->|"checkpoints"| S3["S3<br/>file checkpoints"]
    MP -->|"journal"| DDB["DynamoDB<br/>write-ahead log"]
    BR -->|"subscriptions"| LG["LiveGraph<br/>real-time metadata"]
    BR -->|"API calls"| API["Application servers"]
    API --> DBP["DBProxy<br/>query routing"]
    DBP --> PG["Postgres<br/>vertically and horizontally sharded"]
    PG -.->|"replication stream"| LG
```

*Simplified, based on public posts.*

### Multiplayer: CRDT-inspired, server-authoritative

Evan Wallace's [How Figma's multiplayer technology works](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/)
(2019) is the key source.

**Why not OT.** Operational transformation, the approach Google Docs uses for text, was judged overkill for a
design tool. It is hard to implement correctly and produces many hard-to-reason-about states. Figma wanted
the simplest system that would work.

**Why not a "real" CRDT either.** CRDTs are designed for systems with no central authority, and that
generality costs metadata and complexity. Figma has a central server, so it borrowed CRDT ideas (grow-only
sets, last-writer-wins registers) and dropped the parts it didn't need.

The design:

- **One process per document.** Clients connect over WebSockets. Every editor of a file connects to the
  same server process, and that process is the **authority**: it decides the order of events and can
  reject invalid changes.
- **The document is a map of maps**: `Map<ObjectID, Map<Property, Value>>`. Each object has an ID and a
  set of properties.
- **Last-writer-wins per property.** The server stores the latest value received for each (object, property)
  pair. Two people changing *different* properties, or the same property on *different* objects, never
  conflict. Only simultaneous writes to the same property on the same object conflict, and then the last
  one to reach the server wins. Values are atomic, so two simultaneous edits to the same text property
  do not merge character by character.
- **Optimistic local edits without flicker.** Clients apply their own edits immediately. While an edit is
  unacknowledged, the client ignores incoming server values for that property. Otherwise an older value from
  someone else could briefly overwrite the user's newer local change.
- **Client-generated IDs.** Object IDs include a unique client ID, so offline clients can create objects
  without collisions.
- **Creation and deletion are explicit.** Deleting an object removes its data from the server. The deleting
  client keeps it in its undo buffer, so undo can restore it and the server's document doesn't grow forever.
- **Tree moves.** Each child stores its parent link and its position as a single property, so they always
  change together. Order among siblings uses **fractional indexing**: a position is a fraction between 0 and
  1, and inserting between two siblings takes the midpoint. The server rejects any reparenting that would
  create a cycle. A client that briefly creates a cycle locally hides those objects until the server's answer
  arrives.
- **Offline.** On reconnect, the client downloads a fresh copy of the file, reapplies its offline edits on
  top, and resumes syncing.

```mermaid
sequenceDiagram
    participant A as Client A
    participant S as Document process
    participant B as Client B
    A->>A: Set rect.color = red locally
    B->>B: Set rect.color = blue locally
    A->>S: rect.color = red
    B->>S: rect.color = blue
    Note over S: Last write to arrive wins: blue
    S-->>A: ack, then rect.color = blue
    S-->>B: ack
    Note over A: After the ack A accepts blue. Before it, A ignores conflicting values
```

*Simplified, based on public posts.*

**The server implementation changed.** The multiplayer server was originally TypeScript on Node.js, single
threaded, so one slow operation (such as encoding a huge document) stalled every file on that worker.
Figma moved the performance-critical part to **Rust**: Node.js still handles WebSockets and HTTP, but each
document runs in its own Rust child process, talking over stdin and stdout. Serialization became more than
10x faster ([Wallace, 2018](https://www.figma.com/blog/rust-in-production-at-figma/)).

### Durability: checkpoints plus a journal

Because the document process holds the live file in memory, durability needs its own design. Originally,
multiplayer wrote a full checkpoint of the file to S3 every 30 to 60 seconds, so a crash could lose up to
about a minute of work. Figma then added a **journal**, a write-ahead log
([Tsung, 2022](https://www.figma.com/blog/making-multiplayer-more-reliable/)):

- Every change gets an incrementing **sequence number** and is written asynchronously to **DynamoDB**.
  Postgres was considered and rejected because the write volume needed horizontal scaling.
- Each checkpoint records the sequence number it includes. Recovery means loading the latest checkpoint and
  replaying newer journal entries.
- Clients send updates roughly every 33 ms, so entries are batched with start and end sequence numbers.
- A **lock table** in DynamoDB ensures only one multiplayer process writes a given file's journal, which
  prevents split brain.
- Result: 95% of edits are saved within 600 ms, and the journal handles over 2.2 billion changes per day.

This is the same pattern a database uses (see
[Relational Databases and Storage Engines](../building-blocks/databases-relational.md)): a periodic snapshot
plus a log of everything since the snapshot.

### LiveGraph: real-time metadata on top of Postgres

Everything that isn't document content, such as file lists, comments, team membership, needs to update live
too. [LiveGraph](https://www.figma.com/blog/livegraph-real-time-data-fetching-at-figma/) (Chen and Kim, 2021)
lets frontend code subscribe to GraphQL-like queries over Postgres data:

- Instead of polling the database, LiveGraph **tails the Postgres replication stream** (the write-ahead log),
  so it sees every committed write without adding query load.
- Views are broken into simple subqueries without joins. Results are cached in memory and shared between
  users who subscribe to the same subquery, and incoming row changes are applied to affected cached results.
- At the time, each instance processed a replication stream on the order of 10,000 writes per second.

That design assumed a single, globally ordered update stream, and database sharding broke that assumption.
The 2024 redesign, "LiveGraph 100x" ([Bandi, 2024](https://www.figma.com/blog/livegraph-real-time-data-at-scale/)),
switched from **applying mutations** to cached results to **invalidating** them:

- An **edge** tier expands client views into queries and refetches them when they are invalidated.
- A **read-through cache** is sharded by query hash.
- An **invalidator**, sharded like the databases, tails the replication streams and computes which cached
  queries a row change affects.
- Each query is a **query shape** with parameters, and the invalidator works out which keys to invalidate
  from the schema alone, so it is stateless. Range-style "hard" queries were rare (11 of about 700) and are
  handled with coarser invalidation.

Invalidation makes ordering matter much less: a re-query always returns the latest data. The cost is more
database reads after writes.

### Scaling Postgres: vertical partitioning, then horizontal sharding

```mermaid
flowchart LR
    V0["2020<br/>one Postgres on the<br/>largest instance"] --> V1["Short-term fixes<br/>replicas, PgBouncer,<br/>new DBs for new features"]
    V1 --> V2["2022<br/>vertical partitioning<br/>~a dozen databases"]
    V2 --> V3["2023-2024<br/>horizontal sharding<br/>colos + DBProxy"]
```

*Simplified, based on public posts.*

**Vertical partitioning** ([Liang, 2023](https://www.figma.com/blog/how-figma-scaled-to-multiple-databases/)).
Groups of related tables were moved to their own databases. Candidates were chosen by **impact** (load
measured in average active sessions) and **isolation** (how rarely they were joined with other tables),
using runtime validators that logged real query patterns. Each move followed the same steps:

1. Split PgBouncer into separate services so the new routing could be verified before moving any data.
2. Copy tables with Postgres logical replication. Dropping indexes during the initial copy cut it to hours.
3. Pause new connections, revoke access to the moving tables, cancel stragglers, confirm the replica has
   caught up using log sequence numbers, promote it, and set up reverse replication for rollback.

Each move had about 30 seconds of partial impact, with roughly 2% of requests dropped. The first move
covered two tables and the last, in October 2022, moved 50.

**Horizontal sharding** ([Steele, 2024](https://www.figma.com/blog/how-figmas-databases-team-lived-to-tell-the-scale/)).
Vertical partitioning stops at one table: some tables had reached several terabytes and billions of rows,
causing vacuum problems, and the busiest were approaching the maximum IOPS of Amazon RDS. Figma evaluated
CockroachDB, TiDB, Spanner and Vitess, but switching stores meant a risky data migration and rebuilding
expertise with only months of runway. NoSQL was rejected because the data model is relational. So Figma
sharded Postgres itself:

- **Colos.** Tables that share a shard key are grouped into a "colo" and sharded the same way, so joins and
  transactions within one shard key still work.
- **Several shard keys**, such as UserID, FileID and OrgID, rather than forcing one key on everything. Keys
  are **hashed** to avoid hot spots from auto-incrementing or time-ordered IDs, which makes range scans on
  the key less efficient.
- **Logical before physical.** The application first ran against **logical shards** implemented as Postgres
  views over the still-unsharded tables, each view filtering one hash range. Rollout was a percentage
  config flag and could be rolled back instantly. Only after that worked did data move to separate physical
  databases.
- **DBProxy**, a Go service between the application and PgBouncer, parses each query, determines the logical
  shard(s) from the shard key, maps them to physical databases and rewrites the query. Queries without a
  shard key are scatter-gathered across all shards, which is expensive. DBProxy also does load shedding and
  request hedging.
- **Shadow readiness testing.** Before committing to keys, Figma ran the planner against live production
  traffic and logged plans for analysis. This shaped a supported query subset that covers about 90% of
  common queries.

The first horizontally sharded table shipped in September 2023, about nine months after the project
started. Its physical failover caused about ten seconds of partial availability on primaries and no impact
on replicas.

## What was clever

- **Choosing the weakest consistency model the product could accept.** Property-level last-writer-wins is
  far simpler than OT or a full CRDT, and for a design tool, concurrent edits to the exact same property are
  rare and easy for people to see and fix.
- **Using the central server instead of fighting it.** Server ordering removes most of the hard cases that
  decentralized CRDTs must handle, such as tombstones and causal metadata.
- **Fractional indexing plus atomic parent-and-position** turns tree moves into single property writes.
- **Snapshot plus log, again.** The multiplayer journal reuses the oldest durability pattern in databases
  to cut potential loss from about a minute to under a second.
- **Reversible migrations.** Every database move had a rollback path: reverse replication for vertical
  moves, a config flag for logical shards, and physical moves only after the logical routing was proven.
- **Staying on Postgres.** Figma kept its relational model and operational expertise, and built only the
  missing piece (routing) itself.

## What they got wrong or what changed later

- **Node.js was too slow for the multiplayer server.** A single-threaded server let one heavy document
  stall others. The fix was a Rust process per document ([Wallace, 2018](https://www.figma.com/blog/rust-in-production-at-figma/)).
- **Checkpoint-only durability risked losing up to about 60 seconds of edits**, and redeploys caused spikes
  of checkpoint load. The journal fixed both ([Tsung, 2022](https://www.figma.com/blog/making-multiplayer-more-reliable/)).
- **LiveGraph's original design assumed one ordered update stream.** Vertical partitioning broke that, a
  stopgap merged all replication streams into one, and then the 2024 redesign replaced mutation-based
  caching with invalidation ([Bandi, 2024](https://www.figma.com/blog/livegraph-real-time-data-at-scale/)).
  The old design also lost its cache on every deploy, causing a thundering herd on the database.
- **Known gaps after sharding.** The 2024 post lists what is still missing: atomic cross-shard transactions
  (partial failures are handled in product logic), globally unique IDs, distributed unique indexes, sharded
  schema changes and automated resharding. The team says it will reassess the in-house approach once it has
  runway.
- **PgBouncer became the bottleneck.** It is single-threaded, cannot prioritize traffic and protects Postgres
  poorly from connection churn. Figma replaced it with **PGKeeper**, a Go service between DBProxy and
  Postgres that admits queries by priority, sheds load when queues stop draining and limits the rate of new
  connections. Figma credits it with preventing more than 20 user-visible incidents in the fourth quarter
  of 2025 ([He et al., 2026](https://www.figma.com/blog/pgkeeper-building-the-bouncer-we-needed-for-postgres/)).
- **Redis needed the same treatment.** Connection counts approached hard limits, so Figma put **FigCache**, a
  stateless proxy that multiplexes connections, in front of its Redis clusters
  ([Lin, 2026](https://www.figma.com/blog/figmas-next-generation-data-caching-platform/)). In both cases the
  fix was a proxy the team controls, not a different datastore.

## Lessons you can reuse

1. **Pick the simplest conflict model your product can tolerate.** Ask what concurrent edits users actually
   make. Per-field last-writer-wins with a central authority is often enough. Reserve OT and CRDTs for
   character-level text merging or peer-to-peer systems.
2. **Route all editors of one document to one process.** It gives you a natural place to order events,
   validate changes, and keep the hot state in memory.
3. **Apply local edits optimistically and suppress server echoes for unacknowledged fields** to avoid
   flicker.
4. **Generate IDs on the client** (with a client ID prefix) when you need offline creation.
5. **Pair in-memory state with snapshot plus write-ahead log** and assign sequence numbers so recovery is a
   replay.
6. **For real-time metadata, tail the database's replication log** rather than polling, and prefer
   invalidate-and-refetch over applying deltas once data is sharded.
7. **Scale relational databases in stages**: tactical fixes, then vertical partitioning by impact and
   isolation, then horizontal sharding only for tables that need it.
8. **Shard logically before you shard physically**, behind a config flag, so routing bugs can be rolled
   back in seconds without moving data.
9. **Choose shard keys from real query logs**, group tables that share a key, and hash keys to avoid hot
   spots.

## Where it shows up in interviews

- **"Design Google Docs / Figma / a collaborative whiteboard."** See
  [Collaborative Editor](../case-studies/collaborative-editor.md) and
  [CRDTs and Conflict Resolution](../distributed/crdts.md). Strong candidates explain why they would or
  would not use OT or CRDTs, and describe Figma's per-property last-writer-wins as a deliberate trade-off.
- **"How do you scale a relational database that's running out of headroom?"** Walk through Figma's stages
  and emphasize reversibility, routing at the proxy layer, colos, and the cost of scatter-gather. See
  [Partitioning](../building-blocks/partitioning.md) and [Replication](../building-blocks/replication.md).
- **Real-time updates for non-document data**: change data capture from the WAL feeding a subscription
  service. See [Event-Driven, CQRS and Event Sourcing](../patterns/event-driven.md).
- **Durability of in-memory state**: snapshot plus log, sequence numbers and a single-writer lock.

!!! tip "Principal's lens"
    The common thread in Figma's posts is **buying runway and keeping options open**. Each database step was
    chosen because it could ship in months with a rollback path, not because it was the ideal end state.
    The posts are explicit that the in-house sharding will be reassessed later. That is the right shape for
    a migration plan: a sequence of reversible steps, each giving enough headroom to plan the next one
    calmly.

## Check yourself

??? question "Why did Figma avoid operational transformation, and why isn't its system a true CRDT?"
    OT was judged overly complex for a design tool, with many hard-to-reason-about states. A true CRDT is
    built to converge without a central authority, which costs extra metadata and complexity. Figma has an
    authoritative server that orders events, so it borrowed CRDT ideas such as last-writer-wins registers
    and dropped the decentralization overhead.

??? question "Two designers change the same rectangle at the same time: one changes its color, the other its width. What happens? What if both change its color?"
    Different properties do not conflict, so both changes apply. If both change the color, the server keeps
    the last value it receives and broadcasts it. Each client ignores conflicting server values until its
    own change is acknowledged, then converges on the server's value.

??? question "How does Figma keep sibling order and support moving objects between parents without conflicts?"
    Each child stores its parent link and a fractional-index position as one property, so a move is a single
    atomic last-writer-wins write. Inserting between two siblings uses a position between theirs. The server
    rejects any move that would create a cycle.

??? question "What problem did the multiplayer journal solve, and how does recovery work?"
    With only checkpoints to S3 every 30 to 60 seconds, a crash could lose up to about a minute of edits.
    The journal writes every change with a sequence number to DynamoDB. Recovery loads the latest checkpoint,
    which records its sequence number, and replays newer journal entries.

??? question "Why did Figma shard logically with Postgres views before moving any data?"
    To test routing, query compatibility and performance on production traffic while all data still lived in
    one database. The rollout was a percentage config flag, so problems could be rolled back instantly. Only
    after logical sharding worked did they physically split data, which is much harder to reverse.

??? question "Why did LiveGraph switch from updating cached results to invalidating them?"
    Applying mutations to cached results requires a single, globally ordered update stream, and sharding the
    database broke that. Invalidate-and-refetch always reads the latest data, so ordering across streams
    matters much less, and the cache and invalidator can be sharded independently.

## Sources

- Evan Wallace, [How Figma's multiplayer technology works](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/), Figma blog, October 2019.
- Evan Wallace, [Rust in production at Figma](https://www.figma.com/blog/rust-in-production-at-figma/), Figma blog, May 2018.
- Darren Tsung, [Making multiplayer more reliable](https://www.figma.com/blog/making-multiplayer-more-reliable/), Figma blog, October 2022.
- Rudi Chen and Slava Kim, [LiveGraph: real-time data fetching at Figma](https://www.figma.com/blog/livegraph-real-time-data-fetching-at-figma/), Figma blog, October 2021.
- Arushi Bandi, [Keeping it 100(x) with real-time data at scale](https://www.figma.com/blog/livegraph-real-time-data-at-scale/), Figma blog, May 2024.
- Tim Liang, [The growing pains of database architecture](https://www.figma.com/blog/how-figma-scaled-to-multiple-databases/), Figma blog, April 2023.
- Lihao He, Tim Goh and Mehant Baid, [PGKeeper: building the bouncer we needed for Postgres](https://www.figma.com/blog/pgkeeper-building-the-bouncer-we-needed-for-postgres/), Figma blog, May 2026.
- Kevin Lin, [Figma's next-generation data caching platform](https://www.figma.com/blog/figmas-next-generation-data-caching-platform/), Figma blog, March 2026.
- Sammy Steele, [How Figma's databases team lived to tell the scale](https://www.figma.com/blog/how-figmas-databases-team-lived-to-tell-the-scale/), Figma blog, March 2024.
