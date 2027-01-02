# WhatsApp

!!! abstract "Why read this"
    WhatsApp is the standard example of a **tiny team running a messaging system for hundreds of millions
    of people**. In early 2014 its Erlang team was about ten engineers who handled both development and
    operations, while the service carried tens of billions of messages a day on a few hundred FreeBSD
    servers. Two later changes are just as instructive: the 2016 rollout of **end-to-end encryption with
    the Signal Protocol** to every user, and the 2021 **multi-device architecture**, which made the phone
    stop being the single source of truth. Read this page for three lessons: vertical efficiency beats
    horizontal sprawl, contention is the real scaling enemy, and putting the security boundary in the
    client changes the whole server design.

## Context: the problem they faced

WhatsApp is a mobile-first messenger. Each phone holds a long-lived connection to a chat server. The core
job is to deliver small messages to the right connection quickly, or store them until the recipient
comes back online.

The scale, from WhatsApp engineer Rick Reed's talks at Erlang Factory:

| | March 2012 ([slides](https://www.erlang-factory.com/upload/presentations/558/efsf2012-whatsapp-scaling.pdf)) | March 2014 ([slides](https://www.erlang-factory.com/static/upload/media/1394350183453526efsf2014whatsappscaling.pdf)) |
|---|---|---|
| Users | not stated | 465M monthly users |
| Message volume | not stated | 19B messages in and 40B out per day |
| Peak rates | not stated | 342K messages in per second, 712K out; 230K logins per second |
| Concurrent connections | ~200K per server initially, goal 1M per server | 147M concurrent connections |
| Servers | dual hex-core Westmere (24 logical CPUs), 100 GB RAM, SSD | ~550 servers plus standby; ~150 chat servers at ~1M phones each; >11,000 cores |
| Software | FreeBSD 8.3, Erlang/OTP R14B03 | FreeBSD 9.2, Erlang R16B01 plus WhatsApp patches |
| Team | not stated | "Small (~10 on Erlang)", handling development and operations |

The constraints were unusual: very spiky load (the 2012 deck shows message-rate spikes from a Mexican
earthquake and from goals during soccer matches), a tiny operations team, and a design goal of
"non-stop operations."

Treat the table as history: WhatsApp has published no comparable server figures since. By January 2026 Meta
put its reach at more than 3 billion people
([Meta, 2026](https://engineering.fb.com/2026/01/27/security/rust-at-scale-security-whatsapp/)).

## Key ideas and architecture

### Erlang on big FreeBSD boxes

WhatsApp's backend was written in **Erlang** on the BEAM virtual machine and ran on **FreeBSD**. Erlang
was built for telephone switches: millions of lightweight processes, message passing instead of shared
memory, supervision trees that restart failed parts, and hot code loading for upgrades without downtime.
A chat connection maps naturally to one Erlang process.

Rather than running thousands of small instances, WhatsApp pushed each server as far as it would go. The
January 2012 blog post [1 million is so 2011](https://blog.whatsapp.com/1-million-is-so-2011) reported
over 2 million TCP connections on a single 24-CPU FreeBSD box. The 2012 talk explains how they got there:

- Bottlenecks appeared at around 425K connections. The first round of fixes reached 1M, and further fixes
  reached 2M about a month later. In February 2012, a server peaked at 2.8M connections, about 571K
  packets per second, before the team intervened.
- **"From 200k to 2M were all contention fixes."** Most required patches to the BEAM VM, for example a
  hot `timeofday` lock and timer-wheel contention. Others required application changes, especially
  **partitioning the workload correctly**: splitting ETS and Mnesia tables and limiting how many processes
  touch each one.
- The OS side involved FreeBSD tuning (socket limits, a larger TCP hash table) and backported kernel
  features such as a cheaper time source and a newer network driver.
- They measured everything: BEAM lock counting ("invaluable"), hardware performance counters, dtrace, and
  per-process message-queue statistics. For tuning they used real production traffic, tee'd or diverted
  onto a test server, because synthetic load had "limited value for user-facing systems."

### The 2014 system: decouple, parallelize, partition

```mermaid
flowchart LR
    PH["Phones<br/>persistent connections"] --> CH["Chat servers<br/>~150, ~1M phones each"]
    CH --> OFF["Offline storage<br/>per-user mailboxes"]
    CH --> ACC["Account and profile"]
    CH --> GRP["Group service"]
    CH --> PUSH["Push notifications"]
    PH --> MMS["Multimedia servers<br/>~250"]
    subgraph DB["Mnesia, partitioned"]
        ISL["Islands of ~2 nodes<br/>primary and secondary"]
    end
    OFF --> ISL
    ACC --> ISL
    MMS --> ISL
```

*Simplified, based on the 2014 Erlang Factory slides.*

The 2014 talk organizes the scaling work under four verbs: **decouple, parallelize, optimize/patch,
monitor/measure**. The concrete techniques:

- **Partitioned services.** Most back-end services were split into 2 to 32 partitions, addressed through
  Erlang's `pg2` process groups, with primary/secondary pairs for availability.
- **Spread work across processes.** One `gen_server` process is a serialization point. WhatsApp built
  `gen_factory` (many workers) and `gen_industry` (many dispatchers) to spread load, selecting a worker by
  key for database work or FIFO for I/O.
- **Mnesia, used loosely.** Mostly `async_dirty` operations (no distributed transactions). Each record is
  hashed so that it is read and written on only one node and one process. Mnesia clusters were kept small,
  as "islands" of usually two nodes.
- **Avoid head-of-line blocking.** Separate read and write queues and separate inter-node queues, so one
  sick node does not block traffic to healthy ones. Use asynchronous casts unless a reply is needed, and
  always put timeouts on calls.
- **Write-back cache for offline messages.** Writing to mailboxes was an I/O bottleneck, but most messages
  are picked up very quickly. A write-back cache with a variable sync delay let most reads be served from
  memory, and the delay could stretch to absorb overload. The slide's sample shows a cache hit rate
  of about 78%.
- **Meta-clustering.** To limit the size of any single Erlang cluster and to span data centers, they built
  `wandist`, a distribution transport over TCP, plus a routing layer above `pg2` that publishes local
  group members to the far end, so every message is single-hop.
- **Monitor backlog, not just CPU.** Alerts fired on process message-queue backlog (usually above 500K
  messages). The stated philosophy was to remove all back pressure so that bottlenecks show up as visible
  backlogs.

### End-to-end encryption with the Signal Protocol

On April 5, 2016, Signal's developers announced that the integration of the Signal Protocol into WhatsApp
was complete, covering chats, group chats, attachments, voice notes and calls on all of WhatsApp's
platforms, for over a billion monthly users ([Signal blog](https://signal.org/blog/whatsapp-complete/)).
WhatsApp's [Encryption Overview white paper](https://www.whatsapp.com/security/WhatsApp-Security-Whitepaper.pdf)
describes the design:

- **Keys published at registration.** Each client uploads a long-term **identity key**, a medium-term
  **signed pre-key** (rotated periodically), and a batch of **one-time pre-keys** (all Curve25519). The
  server stores only public keys.
- **Asynchronous session setup.** To message someone, a client fetches their public keys (the server hands
  out each one-time pre-key only once) and computes a shared master secret from several Diffie-Hellman
  agreements. It can start sending immediately, even if the recipient is offline.
- **Ratchets for forward secrecy.** Each message gets a fresh message key derived from a chain key that
  "ratchets" forward with every message (a hash ratchet). A new Diffie-Hellman exchange on every round trip
  creates a new chain (a DH ratchet). Stolen keys cannot decrypt past messages.
- **Groups use Sender Keys.** Each member distributes a sender key to every other member once, over
  pairwise sessions. After that, each group message is encrypted once and the **server fans it out**.
- **Media** is encrypted on the device with a random key, uploaded as an opaque blob, and the key travels
  inside a normal encrypted message.
- **Transport** between client and server is a separate encrypted channel built with Noise Pipes. Clients
  authenticate with key pairs, so the server stores no client secrets.

```mermaid
sequenceDiagram
    participant A as Alice device
    participant S as WhatsApp server
    participant B as Bob device
    B->>S: Upload identity key, signed pre-key, one-time pre-keys
    A->>S: Request Bob's public key bundle
    S-->>A: Identity key, signed pre-key, one one-time pre-key
    Note over A: Derive master secret from several DH agreements, then root and chain keys
    A->>S: Ciphertext plus session setup header
    S->>B: Store and forward when Bob is online
    Note over B: Rebuild the same master secret and decrypt
    Note over A,B: Every message uses a new message key, ratcheted forward
```

*Simplified, based on the WhatsApp Encryption Overview white paper.*

The system-design consequence: **the server becomes a router and a mailbox for opaque bytes.** It cannot
search, index, filter or render message content. Every feature that used to be server-side (link previews,
backups, history on new devices) has to be redesigned to work on the client or on encrypted data.

### Multi-device (2021)

Originally the phone was the **source of truth**. WhatsApp Web and Desktop mirrored the phone through a
persistent connection to it, so they stopped working when the phone was offline, low on battery, or killed
by the OS, and only one companion could be active at a time. In July 2021, Meta described the new design
([How WhatsApp enables multi-device capability](https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/)):

- Users can use **up to four non-phone devices** at once, without the phone being online.
- **Each device has its own identity key.** The server keeps a **device list** per account, and the primary
  phone signs which companions belong to the account.
- **Client fan-out.** The sender encrypts each message separately for every device of the recipient and
  every other device of the sender, using pairwise Signal sessions. Groups still use Sender Keys.
- **History transfer.** When a companion is linked (by scanning a QR code), the phone sends an encrypted
  bundle of recent messages. The decryption key goes in an end-to-end encrypted message and is deleted
  after use.
- **App state sync.** Contact names, archived and muted chats, and starred messages are synced as
  encrypted state stored on the server. Only the user's devices hold the keys.
- **Automatic Device Verification.** Devices of the same account trust each other through signatures, so
  contacts need to re-verify security codes only when the whole account is re-registered, not every time a
  new device is linked.

```mermaid
flowchart LR
    A1["Alice phone"] -->|"encrypt per device"| SRV["Server<br/>device lists + mailboxes"]
    SRV -->|"copy 1"| B1["Bob phone"]
    SRV -->|"copy 2"| B2["Bob laptop"]
    SRV -->|"copy 3"| A2["Alice desktop"]
```

*Simplified, based on the 2021 Meta engineering post: one sender, N separately encrypted copies.*

## What was clever

- **Picking a runtime that fits the problem.** One lightweight process per connection, supervision, and
  hot code upgrades in Erlang/OTP match a switchboard workload. A small team could own both code and
  operations.
- **Scaling up before scaling out.** A server holding about a million phones means fewer machines, smaller
  clusters and fewer failure combinations. The 2014 system had ~550 servers.
- **Treating contention as the main enemy.** The 2012 finding that all the progress from 200K to 2M
  connections came from contention fixes is a general truth about many-core servers.
- **Exploiting the access pattern.** Most offline messages are fetched almost immediately, so a write-back
  cache avoids disk for most of them and turns the sync delay into an overload absorber.
- **Encryption without breaking store-and-forward.** Pre-keys let a sender establish a secure session with
  an offline recipient in one step, preserving the asynchronous messaging model.
- **Sender Keys for groups.** Encrypt once and let the server fan out, rather than N pairwise encryptions per
  group message.

## What they got wrong or what changed later

- **Cluster-wide coupling hurt.** The 2014 deck describes a February 22 outage that began with a back-end
  router glitch. A mass disconnect and reconnect of nodes left the cluster (especially `pg2`) in a novel
  unstable state that they could not stabilize, forcing a full stop and restart, "first time in years." It
  also uncovered an overly coupled subsystem. The fixes included a `pg2` patch and, more broadly, the
  meta-clustering work to limit the size of any single cluster.
- **Database load and recovery.** The same deck lists multimedia database load times and unrecoverable
  backlogs (bottlenecked on more than 700 MB/s of disk writes) as open challenges.
- **Phone as source of truth** made companions fragile. The 2021 redesign replaced it with per-device
  identities and client fan-out, at the cost of more encryption work on the sender and more complex key
  management ([Meta, 2021](https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/)).
- **The white paper keeps changing.** It has been revised many times since 2016 to cover multi-device,
  backups and business APIs. Its current definition explicitly excludes communication with businesses that
  use Meta's Cloud API from what WhatsApp calls end-to-end encrypted.
- **Trusting the key server became checkable.** The server hands out public keys, so a malicious one could
  swap them. Since 2023 WhatsApp has run a **key transparency** directory with a public audit log, and the
  app verifies a contact's keys against it automatically, with no QR code to compare
  ([Meta, 2023](https://engineering.fb.com/2023/04/13/security/whatsapp-key-transparency/)).
- **Encryption is being upgraded for quantum computers.** In December 2026 Meta began rolling out hybrid
  (classical plus post-quantum) protection, starting with one-to-one messages
  ([Meta, 2026](https://engineering.fb.com/2026/12/21/security/accelerating-metas-migration-to-post-quantum-cryptography/)).
  It guards against traffic recorded now and decrypted later.
- **Memory safety on the client.** With encryption in the client, the client is the attack surface. WhatsApp
  replaced about 160,000 lines of C++ media-handling code with about 90,000 lines of Rust
  ([Meta, 2026](https://engineering.fb.com/2026/01/27/security/rust-at-scale-security-whatsapp/)).

## Lessons you can reuse

1. **Measure contention first.** On many-core machines, lock and queue contention usually caps throughput
   long before CPU does. Instrument locks and per-process queues before adding hardware.
2. **Partition inside the process, not just across machines.** Split hot tables and hot single-process
   servers by key so that each piece is touched by a bounded number of workers.
3. **Avoid distributed transactions on the hot path.** Hash each record to one owner and use asynchronous,
   eventually consistent replication between small primary/secondary pairs.
4. **Keep clusters small and compose them.** Membership protocols and global process groups get fragile as
   clusters grow, so federate many small clusters with a thin routing layer.
5. **Tune on real traffic.** Tee or divert production load onto a canary server, because synthetic load
   misses the shape of user behavior.
6. **Design for the common access pattern.** If most stored items are read soon after they are written, put
   a write-back cache in front of durable storage.
7. **Alert on backlog.** Message-queue length is the earliest sign of a bottleneck in an asynchronous system.
8. **If you adopt end-to-end encryption, redesign the server as a blind router.** Plan how search, backup,
   multi-device sync and moderation will work without plaintext on the server.
9. **Give every device its own identity** and fan out per device. Then the multi-device problem becomes a
   key-distribution problem instead of a mirroring problem.

## Where it shows up in interviews

- **"Design a chat system / WhatsApp"** is one of the most common prompts. Use this page alongside
  [Chat System](../case-studies/chat-system.md): persistent connections on stateful gateway servers, a
  per-user offline mailbox, at-least-once delivery with acknowledgments, group fan-out, and presence.
- **Connection-count estimates.** With the 2014 numbers, 147M concurrent connections on ~150 chat servers
  is about 1M connections per server. Quoting a sourced number like this and explaining the memory per
  connection is a strong signal. See [Back-of-the-Envelope Estimation](../foundations/estimation.md).
- **End-to-end encryption follow-up**: "How do group messages work if the server can't read them?" Answer
  with Sender Keys and server-side fan-out of a single ciphertext. "How does a new laptop see history?"
  Answer with an encrypted history bundle sent from the primary device.
- **Small-team operations**: why fewer, bigger servers and a fault-tolerant runtime reduce operational load.

!!! tip "Principal's lens"
    WhatsApp's architecture is a bet on **depth over breadth**: one language and runtime, one OS, deep
    expertise down to patching the VM and the kernel. That bet only pays when a small team owns everything
    and the workload is narrow and uniform. If the product sprawls, the cost of that specialization rises.
    The encryption rollout shows the other principal-level move: a product promise (no one, including
    WhatsApp, can read your messages) that becomes a hard architectural constraint and reshapes every
    later feature.

## Check yourself

??? question "What did WhatsApp find was the main obstacle to going from 200K to 2M connections per server?"
    Contention. The 2012 talk says all the fixes between 200K and 2M connections were contention fixes:
    mostly BEAM VM patches (time-of-day locking, timers, allocation), plus application changes that
    partitioned ETS and Mnesia tables so fewer processes contended for each.

??? question "Why did WhatsApp put a write-back cache in front of offline message storage?"
    Most messages are fetched by the recipient very quickly, so persisting each one to disk immediately
    wastes I/O. A write-back cache with a variable sync delay avoids disk writes for messages that are
    delivered quickly, and stretching the delay lets the system absorb overload.

??? question "How can Alice send an encrypted message to Bob while Bob is offline?"
    Bob uploaded public pre-keys at registration. Alice fetches Bob's identity key, signed pre-key and a
    one-time pre-key from the server, derives a shared secret locally, and sends ciphertext with the
    session setup data in the header. When Bob comes online, he derives the same secret from his private
    keys and decrypts.

??? question "Why use Sender Keys for groups instead of pairwise encryption for every message?"
    With pairwise encryption, a message to a 200-person group means 200 encryptions and uploads from the
    sender's phone. With Sender Keys, the sender distributes its sender key once over pairwise sessions,
    then encrypts each group message once, and the server fans out the single ciphertext.

??? question "What was the architectural problem with WhatsApp Web before 2021, and how did multi-device fix it?"
    The phone was the only source of truth and the only device that could encrypt messages, and companions
    mirrored it over a connection to the phone. If the phone was offline, the companion stopped working.
    Multi-device gave each device its own identity key, added server-side device lists, and switched to
    client fan-out (encrypting each message once per device), so companions work independently.

## Sources

- Rick Reed, [Scaling to Millions of Simultaneous Connections](https://www.erlang-factory.com/upload/presentations/558/efsf2012-whatsapp-scaling.pdf), Erlang Factory SF, March 2012 (slides).
- Rick Reed, [That's 'Billion' with a 'B': Scaling to the Next Level at WhatsApp](https://www.erlang-factory.com/sfbay2014/rick-reed), Erlang Factory SF, March 2014 ([slides PDF](https://www.erlang-factory.com/static/upload/media/1394350183453526efsf2014whatsappscaling.pdf)).
- WhatsApp, [1 million is so 2011](https://blog.whatsapp.com/1-million-is-so-2011), WhatsApp blog, January 2012.
- WhatsApp, [WhatsApp Encryption Overview: Technical white paper](https://www.whatsapp.com/security/WhatsApp-Security-Whitepaper.pdf) (first published April 2016, revised many times since).
- Moxie Marlinspike, [WhatsApp's Signal Protocol integration is now complete](https://signal.org/blog/whatsapp-complete/), Signal blog, April 2016.
- Meta Engineering, [How WhatsApp enables multi-device capability](https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/), July 2021.
- Meta Engineering, [Deploying key transparency at WhatsApp](https://engineering.fb.com/2023/04/13/security/whatsapp-key-transparency/), April 2023.
- Meta Engineering, [Rust at Scale: An Added Layer of Security for WhatsApp](https://engineering.fb.com/2026/01/27/security/rust-at-scale-security-whatsapp/), January 2026.
- Meta Engineering, [Accelerating Meta's Migration to Post-Quantum Cryptography](https://engineering.fb.com/2026/12/21/security/accelerating-metas-migration-to-post-quantum-cryptography/), December 2026.
