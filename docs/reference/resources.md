# Resources

!!! abstract "In one minute"
    A deliberately short, opinionated list. Every entry is something a principal engineer would
    hand to a strong mid-level engineer, with one line on why it earns your time. Start with the
    "if you only have 20 hours" path at the bottom if you are short on time. Otherwise, read one
    book from the core shelf alongside the [12-week plan](../practice/index.md), use the free
    courses for depth on distributed systems and databases, and subscribe to three or four of the
    blogs so that real incidents and real architectures become part of your weekly diet.

## How to read this list

Resources fall into three tiers, and you should use them differently:

- **Foundations** (books, university courses) teach mechanisms that do not change for decades:
  how a B-tree page splits, why consensus needs a majority, what a lost update is. Read these
  slowly and take notes.
- **Practice of the craft** (SRE books, the AWS Builders' Library, practitioner blogs) teach
  judgment: how real systems fail and what operators learned. Read these when a topic on this site
  feels abstract.
- **Interview preparation** (interview books, primers) teach the format. They are useful but
  thin on *why*; never let them be your only source.

## Books

### The core shelf

| Book | Author(s) | Why it is worth it |
|---|---|---|
| [Designing Data-Intensive Applications](https://dataintensive.net/) | Martin Kleppmann; the 2nd edition (O'Reilly, 2026) adds [Chris Riccomini](https://martin.kleppmann.com/2026/03/24/designing-data-intensive-applications-2e.html) | The single best book on how data systems actually work: storage engines, replication, sharding, transactions, consistency and stream processing, with trade-offs explained from first principles. If you read one book, read this one, in the 2nd edition: it covers cloud-native architectures, and its chapter numbers no longer match older study guides. |
| [Site Reliability Engineering](https://sre.google/sre-book/table-of-contents/) | Edited by Betsy Beyer, Chris Jones, Jennifer Petoff, Niall Richard Murphy | Free online. How Google runs production: SLOs, error budgets, toil, monitoring, overload handling and postmortems. Chapters on handling overload and cascading failures are essential. |
| [The Site Reliability Workbook](https://sre.google/workbook/table-of-contents/) | Edited by Betsy Beyer, Niall Richard Murphy, David K. Rensin, Kent Kawahara, Stephen Thorne | Free online. The practical companion: worked SLO examples, alerting on burn rates, and case studies from several companies. |
| [Database Internals](https://www.databass.dev/) | Alex Petrov | Goes one level below DDIA: B-tree and LSM-tree implementation details, then failure detection, leader election, replication and consensus. Ideal for the [storage engine](../building-blocks/databases-relational.md) and [consensus](../distributed/consensus.md) pages. |
| [Understanding Distributed Systems](https://understandingdistributed.systems/) (2nd ed.) | Roberto Vitillo | A compact, practitioner-oriented tour of communication, coordination, scalability, resilience and operations. The fastest way to build a mental map before going deep. |
| System Design Interview: An Insider's Guide, [Volumes 1 and 2](https://bytebytego.com/) | Alex Xu (Vol. 1); Alex Xu and Sahn Lam (Vol. 2) | The most widely used interview books. Good for format and for a broad set of worked problems; pair each chapter with the matching [case study](../case-studies/index.md) here for deeper trade-off analysis. |

### AI systems

| Book | Author(s) | Why it is worth it |
|---|---|---|
| [AI Engineering](https://huyenchip.com/books/) (O'Reilly, 2025) | Chip Huyen | Building applications on foundation models: evaluation, RAG, agents, fine-tuning, inference cost and latency. Model names date quickly; the evaluation and trade-off chapters do not. Supports [RAG Platform](../case-studies/rag-platform.md) and [LLM Inference Platform](../case-studies/llm-serving.md). |
| [Generative AI System Design Interview](https://blog.bytebytego.com/p/our-new-book-generative-ai-system) (2024) | Ali Aminian, Hao Sheng | Worked interview problems for generative models. Leans toward model and training design, so pair it with the two case studies above for serving, permissions and operations. |

### Architecture and organizations

| Book | Author(s) | Why it is worth it |
|---|---|---|
| [Building Microservices](https://samnewman.io/books/building_microservices_2nd_edition/) (2nd ed.) | Sam Newman | The balanced reference on service boundaries, data ownership, deployment and when *not* to use microservices. Supports [Microservices and DDD](../patterns/microservices.md). |
| [Release It!](https://pragprog.com/titles/mnee2/release-it-second-edition/) (2nd ed.) | Michael T. Nygard | The origin of much of the vocabulary in [Resilience Patterns](../patterns/resilience.md): circuit breakers, bulkheads, timeouts, steady state. Full of production war stories. |
| [The Art of Scalability](https://www.oreilly.com/library/view/the-art-of/9780134031408/) (2nd ed.) | Martin L. Abbott, Michael T. Fisher | Scalability as an organizational and process problem as much as a technical one; source of the widely used "scale cube" (clone, split by function, split by data). |
| [Patterns of Distributed Systems](https://martinfowler.com/articles/patterns-of-distributed-systems/) | Unmesh Joshi | Catalogs the building blocks inside real systems (write-ahead log, high-water mark, leases, generation clock, quorum) with code-level explanations. The online catalog is free. |
| [Fundamentals of Software Architecture](https://www.oreilly.com/library/view/fundamentals-of-software/9781098175504/) (2nd ed., 2025) | Mark Richards, Neal Ford | Architecture characteristics, styles (layered, modular monolith, event-driven, microservices) and the soft skills of the architect role. Useful for the staff+ conversation about fitness for purpose. |
| [Software Engineering at Google](https://abseil.io/resources/swe-book) | Edited by Titus Winters, Tom Manshreck, Hyrum Wright | Free online. Not system design per se, but how a very large engineering organization manages code, testing, dependencies and change over time; useful context for principal-level judgment. |

!!! note "Reading order"
    DDIA first, alongside weeks 4–7 of the plan. Understanding Distributed Systems is a good
    warm-up if DDIA feels dense. Read the SRE book chapters on overload and cascading failures
    during week 8. Keep Database Internals for when the storage and consensus pages leave you
    wanting more.

## Free courses and lecture series

| Resource | Why it is worth it |
|---|---|
| [MIT 6.5840 (formerly 6.824) Distributed Systems](https://pdos.csail.mit.edu/6.824/) | Lecture notes and paper readings (GFS, Raft, ZooKeeper, Spanner and more), plus labs where you implement Raft and a sharded key-value store. Doing the Raft lab is the single best way to truly understand [consensus](../distributed/consensus.md). |
| [CMU 15-445/645 Intro to Database Systems](https://15445.courses.cs.cmu.edu/) | The course built by Andy Pavlo (Spring 2026 was taught with Jignesh Patel): storage, buffer pools, indexes, query execution, concurrency control and recovery. Lectures are on the [CMU Database Group YouTube channel](https://www.youtube.com/@CMUDatabaseGroup). |
| [Cambridge Concurrent and Distributed Systems (Martin Kleppmann's half)](https://www.cl.cam.ac.uk/teaching/2122/ConcDisSys/materials.html) | About eight lectures with excellent written notes covering time, broadcast, replication, consensus and CRDTs; the 2021/22 materials page links the public videos. The best short, rigorous introduction available. |
| [Stanford CS336 Language Modeling from Scratch](https://cs336.stanford.edu) | How large language models are built and served, with public materials. For system design, the lectures on GPUs, parallelism and inference explain where the numbers in [LLM Inference Platform](../case-studies/llm-serving.md) come from. The full course is a heavy commitment. |
| [The System Design Primer](https://github.com/donnemartin/system-design-primer) | A large open-source collection of topics, diagrams and practice problems. Use it as an index and a second opinion, not as your primary source. |
| [ByteByteGo system-design-101](https://github.com/ByteByteGoHq/system-design-101) | Visual one-page explainers of protocols, caching, databases and architectures. Good for quick review and for learning to draw clear diagrams. |
| [Distributed Systems for Fun and Profit](https://book.mixu.net/distsys/) | Mikito Takada's short free book on the core abstractions (time, order, replication). Readable in an afternoon. |
| [Notes on Distributed Systems for Young Bloods](https://www.somethingsimilar.com/2013/01/14/notes-on-distributed-systems-for-young-bloods/) | Jeff Hodges' classic list of hard-won lessons. Fifteen minutes that will reframe how you think about failure. |

## Practitioner writing

These are where you learn how real systems behave under load and failure.

| Resource | Why it is worth it |
|---|---|
| [Amazon Builders' Library](https://builder.aws.com/learn/topics/builders-library) | Now hosted on AWS Builder Center; old links redirect. Senior Amazon engineers on timeouts, retries and backoff with jitter, shuffle sharding, static stability, load shedding and safe deployments. Directly supports [Amazon](../real-world/amazon.md) and [Resilience](../patterns/resilience.md). |
| [Google SRE books](https://sre.google/books/) | All the free SRE books in one place, including *Building Secure and Reliable Systems*. |
| [Marc Brooker's blog](https://brooker.co.za/blog/) | Short, rigorous posts on retries, backoff, metastable failures, caching, queueing and formal methods from an AWS distinguished engineer. Unusually high signal per word. |
| [Murat Demirbas' blog (Metadata)](https://muratbuffalo.blogspot.com/) | A distributed-systems professor's summaries of papers, from Paxos variants to cloud databases. Great for keeping up with research. |
| [Aleksey Charapko's reading group](https://charap.co/category/reading-group/) | Summaries and discussions from a long-running distributed systems paper reading group. New posts are rare since 2025, but the back catalog is a curated list of papers worth knowing. |
| [The Morning Paper archive](https://blog.acolyer.org/) | Adrian Colyer's archive of hundreds of paper summaries (no longer updated). Search it before reading any classic paper. |
| [Jepsen analyses](https://jepsen.io/analyses) | Kyle Kingsbury's tests of what databases actually guarantee under network partitions and clock faults. The best antidote to marketing claims about [consistency](../distributed/consistency-models.md). |
| [High Scalability](https://highscalability.com/) | An archive of architecture write-ups of real systems (no new posts since May 2024). Useful as history of how today's patterns emerged; check dates before quoting a number. |
| [Papers We Love](https://github.com/papers-we-love/papers-we-love) | A community-curated repository of important computer science papers, organized by topic. |
| [The Paper Trail reading list](https://www.the-paper-trail.org/page/reading-list) | Henry Robinson's reading list of distributed systems, storage engine and database papers, grouped by topic. |
| [All Things Distributed](https://www.allthingsdistributed.com/) | Werner Vogels (Amazon CTO) on architecture at Amazon; home of the original Dynamo paper PDF. |
| [Martin Fowler](https://martinfowler.com/) | Clear definitions of architecture patterns (strangler fig, CQRS, event sourcing) and the distributed systems pattern catalog. |
| [Building Effective Agents](https://www.anthropic.com/engineering/building-effective-agents) | Anthropic's short guide to workflows versus agents, and why to start with the simplest thing that works. The vocabulary many AI design interviews now use. |
| [Dan Luu](https://danluu.com/) | Data-driven essays on latency, hardware, postmortems and how systems fail in practice. |

## Engineering blogs

Follow a handful. Read the posts that describe a *migration* or an *incident*; those teach more
than announcement posts.

| Company | Blog | Especially good for |
|---|---|---|
| Netflix | [Netflix Tech Blog](https://netflixtechblog.com/) | Resilience, chaos engineering, video encoding and delivery, data platforms. See [Netflix](../real-world/netflix.md). |
| Uber | [Uber Engineering](https://www.uber.com/blog/engineering/) | Geospatial indexing, real-time dispatch, schemaless storage, large-scale microservices. See [Uber](../real-world/uber.md). |
| Meta | [Engineering at Meta](https://engineering.fb.com/) | Caching at scale, social graph storage, data centers, global traffic. See [TAO and Memcache](../papers/tao-memcache.md). |
| Google | [Google Research blog](https://research.google/blog/) | Research systems, ML infrastructure, and links to published papers. |
| Cloudflare | [Cloudflare blog](https://blog.cloudflare.com/) | Networking, edge computing, DDoS mitigation and unusually detailed public incident postmortems. See [Cloudflare](../real-world/cloudflare.md). |
| Discord | [Discord engineering](https://discord.com/category/engineering) | Storing trillions of messages, Elixir and Rust at scale, database migrations. See [Discord](../real-world/discord.md). |
| Stripe | [Stripe engineering](https://stripe.dev/blog/topic/engineering) | Idempotency, API design, online migrations, reliability for payments. See [Stripe](../real-world/stripe.md). |
| Slack | [Slack Engineering](https://slack.engineering/) | Sharding with Vitess, real-time messaging, cellular architecture. See [Slack](../real-world/slack.md). |
| Shopify | [Shopify Engineering](https://shopify.engineering/) | Pods (cell-based) architecture, flash-sale scale, modular monoliths. See [Shopify](../real-world/shopify.md). |
| Figma | [Figma engineering](https://www.figma.com/blog/engineering/) | Multiplayer editing, database scaling via horizontal sharding. See [Figma](../real-world/figma.md). |
| Dropbox | [Dropbox Tech](https://dropbox.tech/) | Block storage, sync engines, large migrations. Supports [File Sync](../case-studies/file-sync.md). |
| LinkedIn | [LinkedIn Engineering](https://www.linkedin.com/blog/engineering) | Origin of Kafka; data infrastructure and streaming. See [LinkedIn](../real-world/linkedin.md) and [Kafka](../papers/kafka.md). |
| Airbnb | [Airbnb Tech Blog](https://airbnb.tech/blog/) | Service-oriented architecture migration, payments, data quality. See [Airbnb](../real-world/airbnb.md). |
| Spotify | [Spotify Engineering](https://engineering.atspotify.com/) | Developer platforms, event delivery, data pipelines. |
| Datadog | [Datadog engineering](https://www.datadoghq.com/blog/engineering/) | Time-series storage and high-volume telemetry ingestion. Supports [Metrics and Monitoring](../case-studies/metrics-monitoring.md). |
| CockroachDB | [Cockroach Labs blog](https://www.cockroachlabs.com/blog/) | Distributed SQL internals: consensus, transactions, clock uncertainty. |
| AWS | [AWS Architecture Blog](https://aws.amazon.com/blogs/architecture/) | Reference architectures and well-architected guidance. |
| ByteByteGo | [ByteByteGo newsletter](https://blog.bytebytego.com/) | Weekly visual summaries of architectures and concepts. |

## Talks and video

| Resource | Why it is worth it |
|---|---|
| [InfoQ presentations](https://www.infoq.com/presentations/) | Recordings from QCon and other conferences; search for "architecture", "resilience", or a company name. Many talks are first-person accounts of migrations. |
| [Strange Loop archives](https://www.youtube.com/@StrangeLoopConf) | The conference ended in 2023, but its archive of talks on distributed systems, databases and languages remains excellent. |
| [USENIX conferences](https://www.usenix.org/conferences) | OSDI, NSDI, ATC, FAST and SREcon. Papers are open access and most talks are recorded; SREcon talks are especially practical. |
| [CMU Database Group](https://www.youtube.com/@CMUDatabaseGroup) | Course lectures plus seminar series where database builders explain their systems' internals. |
| [Interactive latency numbers](https://colin-scott.github.io/personal_website/research/interactive_latency.html) | Shows how the classic latency numbers have changed by year. Pairs with [Latency Numbers](../foundations/latency-numbers.md). |

## Papers to read first

The [Papers](../papers/index.md) section summarizes the classics. If you want to read originals,
start with these four, which are freely available:

| Paper | Why first |
|---|---|
| [Dynamo: Amazon's Highly Available Key-value Store (2007)](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf) | Consistent hashing, sloppy quorums, hinted handoff, vector clocks and anti-entropy in one readable paper. Summary: [Dynamo](../papers/dynamo.md). |
| [Bigtable (2006)](https://research.google/pubs/bigtable-a-distributed-storage-system-for-structured-data/) | The template for LSM-based wide-column stores. Summary: [Bigtable](../papers/bigtable.md). |
| [In Search of an Understandable Consensus Algorithm (Raft)](https://raft.github.io/raft.pdf) | Written to be understood; read it with the [Raft lab](../labs/raft.md) open. More at [raft.github.io](https://raft.github.io/). |
| [The Tail at Scale](https://research.google/pubs/the-tail-at-scale/) | Why p99 latency dominates at fan-out, and techniques like hedged requests. Short and very practical. |

## Practice platforms

You need two kinds of practice beyond self-study:

- **Peer mock interviews.** Free peer-matching platforms and community groups pair you with
  another candidate; you alternate interviewer and candidate. Being the interviewer is
  surprisingly educational: you see the common mistakes from the other side.
- **Paid professional mocks.** Several platforms offer mocks with engineers from large tech
  companies, with written feedback. One or two of these near the end of your preparation is
  worth it for calibration, particularly at senior and staff levels, where feedback from someone
  who has sat on hiring committees matters most.

Whichever you use, apply the rubric and gap-list process from the [Practice](../practice/index.md)
page; the platform matters far less than the feedback loop.

## If you only have 20 hours

A focused path for someone with an interview in two to three weeks. Do it in order.

| Hours | Do this | Why |
|---|---|---|
| 1 | Read [The Design Framework](../start/framework.md) and [The 45-Minute Playbook](../interview/playbook.md) | Structure is the cheapest improvement you can make. |
| 1 | Read [Latency Numbers](../foundations/latency-numbers.md), [Estimation](../foundations/estimation.md) and this site's [Cheat Sheet](cheatsheet.md) | Fast, confident numbers signal seniority. |
| 3 | Read [Caching](../building-blocks/caching.md), [Partitioning](../building-blocks/partitioning.md), [Replication](../building-blocks/replication.md), [Messaging](../building-blocks/messaging.md) | These four blocks appear in nearly every interview question. |
| 2 | Read [CAP and PACELC](../distributed/cap-pacelc.md) and [Consistency Models](../distributed/consistency-models.md) | You will be asked "what consistency do you need?"; answer precisely. |
| 2 | Read the chapters on replication, sharding and transactions in *Designing Data-Intensive Applications* (chapters 6–8 in the 2nd edition) | The depth behind the building blocks, from the best source. |
| 1 | Read [Resilience Patterns](../patterns/resilience.md) and the Builders' Library article on timeouts, retries and backoff with jitter | Failure handling separates senior from mid-level answers. |
| 6 | Attempt cold, then compare: [URL Shortener](../case-studies/url-shortener.md), [News Feed](../case-studies/news-feed.md), [Chat System](../case-studies/chat-system.md), [Rate Limiter](../case-studies/rate-limiter.md) | Four archetypes: read-heavy, fan-out, real-time, and a shared counter. |
| 2 | Two recorded 45-minute mocks on prompts from the [Question Bank](../interview/question-bank.md), scored with the [rubric](../practice/index.md) | Rehearsal under time pressure is the skill being tested. |
| 1 | Read [Common Mistakes](../interview/common-mistakes.md) and [Signals by Level](../interview/level-signals.md); fix your top three gaps | Calibrate to the level you are interviewing for. |
| 1 | Final pass of the [Cheat Sheet](cheatsheet.md) and [Trade-off Cheat Sheet](../interview/tradeoffs-cheatsheet.md) | Load the vocabulary into short-term memory. |

!!! note "If your loop has an AI system design round"
    Swap the News Feed and Chat System attempts for the [LLM Inference Platform](../case-studies/llm-serving.md)
    and the [RAG Platform](../case-studies/rag-platform.md), and read
    [the AI system design round](../interview/index.md#the-ai-system-design-round).

!!! tip "Principal's lens"
    The resource list for a principal engineer is mostly not books. It is incident postmortems,
    design docs from other teams, and the source code and issue trackers of the systems you depend
    on. Make a habit of reading one public postmortem a week (Cloudflare, AWS, Google Cloud and
    GitHub all publish detailed ones) and asking: which assumption failed, and would my design
    have the same weakness?
