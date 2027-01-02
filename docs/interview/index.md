# The System Design Interview

!!! abstract "In one minute"
    A system design interview is a 45–60 minute simulation of the most valuable thing a senior
    engineer does: turning an ambiguous problem into a design that a team could build, run and
    evolve. Interviewers are not grading whether you reach "the right architecture"; there isn't
    one. They are grading *how you think*: whether you scope before you build, quantify before you
    choose, name the trade-off behind every choice, anticipate failure, and communicate so clearly
    that a colleague could pick up your diagram and run with it. This section teaches that
    performance explicitly, from the first minute of the interview to the habits that make Staff+
    engineers effective long after it.

## What the interview actually evaluates

Most large tech companies publish little about their rubrics, but across companies the expectations
converge on roughly the same dimensions. Treat the list below as widely shared practice, not any
one company's scorecard.

| Dimension | What the interviewer is looking for | A red flag |
|---|---|---|
| **Problem scoping** | You turn a one-line prompt into explicit functional requirements, non-functional targets and out-of-scope items | Drawing boxes in minute two |
| **Quantitative reasoning** | Estimates of QPS, storage, bandwidth and memory that drive real decisions | Numbers computed and then never used |
| **Architecture** | A coherent high-level design whose components each earn their place | A box per buzzword, no data flow |
| **Depth** | At least one or two components taken down to data structures, protocols or algorithms | Everything stays at "and then a service handles it" |
| **Trade-offs** | Every major decision states an alternative and why you rejected it | "We'll use Kafka" with no reason |
| **Reliability and operations** | Failure modes, blast radius, monitoring, deployment and recovery | The happy path is the only path |
| **Communication** | Structured, audible thinking; you drive but invite steering | Long silences or a monologue that ignores hints |

The weight shifts with level. At mid level the bar is a working, sensibly scaled design. At senior
level the interviewer expects you to drive and to go deep. At staff level and above the
interviewer is looking for judgment: what you *chose not to build*, how the system evolves, how it
fails, and what it costs. The [Signals by Level](level-signals.md) page breaks this down in a
rubric.

## The four formats you will meet

### 1. Classic "design X"

"Design a URL shortener", "Design a chat system", "Design a rate limiter". The prompt is deliberately
short. You are expected to clarify, estimate, sketch, deep dive and discuss scaling. This is the
format the [45-Minute Playbook](playbook.md) is built around, and the one the
[case studies](../case-studies/index.md) mirror section by section.

### 2. Product design vs infrastructure design

Many companies split the classic format into two flavors, and preparing for the wrong one is a
common way to underperform.

=== "Product design"
    *Design Instagram Stories, design a food-delivery checkout, design Google Docs comments.*

    The weight is on user-facing behavior, APIs, data models and the read/write paths that serve
    product features. Interviewers want you to reason about the user experience: what is shown
    when, what latency the user perceives, what happens when the phone is offline. Expect to spend
    more time on [API design](../foundations/api-design.md) and data modeling, and less on
    consensus protocols. Good preparation: [News Feed](../case-studies/news-feed.md),
    [Chat System](../case-studies/chat-system.md), [Ticket Booking](../case-studies/ticket-booking.md).

=== "Infrastructure design"
    *Design a distributed message queue, a metrics system, a key-value store, a job scheduler.*

    The "user" is another engineer or service. The weight is on storage engines, replication,
    partitioning, consistency guarantees, throughput and operability. Expect questions like "what
    happens when a broker dies mid-write?" or "how do you rebalance partitions without downtime?".
    Good preparation: [Key-Value Store](../case-studies/key-value-store.md),
    [Distributed Message Queue](../case-studies/distributed-message-queue.md),
    [Metrics & Monitoring](../case-studies/metrics-monitoring.md), and the
    [Distributed Systems](../distributed/index.md) section.

### 3. Deep dive on a past project

"Walk me through the most complex system you've built." This looks easier because you know the
material, and it is where many strong engineers stumble. The interviewer is probing for *your*
decisions, the alternatives you rejected, the numbers, what broke in production and what you would
change. Prepare two projects. For each, have a one-minute summary, an architecture diagram you can
draw from memory, the three hardest decisions with their trade-offs, one incident and what it
taught you, and what you would do differently with hindsight. Use "I" for what you did and "we" for
what the team did; interviewers notice when every sentence is "we".

### 4. Design review or critique

You are handed an existing design, sometimes deliberately flawed, and asked to review it. This
format is more common for staff and principal roles because it mirrors their day job. The signal
is whether you find the issues that matter (a single point of failure on the write path, a
consistency bug in a money flow, an unbounded fan-out) before the cosmetic ones, and whether you
can explain the fix and its cost. The [25 questions a principal asks in design
review](staff-principal.md#reviewing-others-designs) are the best preparation.

## The AI system design round

Since about 2025, prompts built around a language model ("design a support assistant over our docs", "design an
inference platform", "design an agent that can issue refunds") have spread from ML roles into general software
loops. Some companies run them as a separate round; others simply use one as the "design X" prompt. Ask your
recruiter which to expect. Prep guides agree on this trend, but companies publish little, so treat any claimed
"official" question list with caution.

It is still a system design interview: queues, caches, tenancy and failure handling all apply. What is added:

| What is new | What a strong answer covers | Study |
|---|---|---|
| Output is probabilistic | How you would know it works: a golden set, calibrated judges, a release gate, online signals | [RAG: evaluation](../case-studies/rag-platform.md#75-evaluation-is-the-answer-better) |
| Cost scales with tokens | Tokens per request × price, prompt caching, a smaller model for easy requests, token budgets per tenant | [LLM Inference Platform](../case-studies/llm-serving.md) |
| Latency has two parts | Separate targets for time to first token and inter-token latency; streaming | [LLM Inference Platform](../case-studies/llm-serving.md) |
| Knowledge comes from retrieval | Hybrid search, reranking, permission filtering before the model sees text | [RAG Platform](../case-studies/rag-platform.md), [Vector Database](../case-studies/vector-database.md) |
| The model can act | Least-privilege tools, idempotent calls, step and spend limits, approval for irreversible actions | [Workflow Engine](../case-studies/workflow-engine.md), [Trade-off 40](tradeoffs-cheatsheet.md#40-llm-workflow-vs-agent) |
| Input can be hostile | Prompt injection treated as certain, not prevented by a better prompt | [RAG: failure modes](../case-studies/rag-platform.md#9-failure-modes-and-mitigations) |

The fastest way to lose this round is to draw an agent framework before asking whether a single model call would
do. The playbook shows [how each phase changes](playbook.md#adapting-the-playbook-to-an-ai-system).

## How to prepare

A plan that works for most engineers with 6–10 weeks of evenings (for a full week-by-week
timetable, use the [12-week plan](../practice/index.md#the-12-week-plan)):

1. **Learn the vocabulary of mechanisms** (weeks 1–3). Work through
   [Foundations](../foundations/index.md) and [Building Blocks](../building-blocks/index.md).
   You need to know *why* an LSM tree favors writes or *why* consistent hashing limits data
   movement, not just that they exist.
2. **Get fast at estimation** (week 2, then continuously). Do one
   [back-of-the-envelope estimate](../foundations/estimation.md) a day. Use the
   [Estimation Calculator](../labs/estimation-calculator.md) to check yourself.
3. **Study case studies actively** (weeks 3–6). Before reading a [case study](../case-studies/index.md),
   spend 30 minutes designing it yourself on paper. Then read and diff your design against it.
4. **Internalize trade-offs** (weeks 4–7). The [Trade-off Cheat Sheet](tradeoffs-cheatsheet.md)
   is a set of decisions you should be able to argue in either direction.
5. **Practice out loud** (weeks 5–10). Silent practice does not transfer. Do at least six timed
   mocks with a peer, recorded if possible. Pull prompts from the [Question Bank](question-bank.md)
   and compare against the [Mock Interview Transcript](mock-interview.md).
6. **Add one AI prompt** to your mocks (weeks 6–10), from
   [section 8 of the Question Bank](question-bank.md#8-ml-and-ai-systems), even if you are not an ML engineer.
7. **Audit your habits** using [Common Mistakes](common-mistakes.md). Most candidates repeat
   the same two or three mistakes in every mock; find yours.

!!! tip "Principal's lens"
    The interview rewards the same habits that make design reviews go well in real life: state
    assumptions, quantify, write down what you are not doing, and name the reversible and
    irreversible decisions. If you practice the interview as a performance only, you will plateau
    at senior. If you practice it as a compressed design review, it will make you better at the
    job. [Thinking Like a Staff+ Architect](staff-principal.md) closes that loop.

## Pages in this section

<div class="grid cards" markdown>

-   :material-timer-outline:{ .lg .middle } **The 45-Minute Playbook**

    ---

    Minute-by-minute plan, exact transition phrases, whiteboard layout, handling pushback and
    "I don't know".

    [:octicons-arrow-right-24: Read](playbook.md)

-   :material-stairs-up:{ .lg .middle } **Signals by Level**

    ---

    What separates L4, L5, L6 and L7+ answers, with one question answered at three levels.

    [:octicons-arrow-right-24: Read](level-signals.md)

-   :material-scale-balance:{ .lg .middle } **Trade-off Cheat Sheet**

    ---

    40 classic decisions: when to choose each side and the phrase that shows you understand it.

    [:octicons-arrow-right-24: Read](tradeoffs-cheatsheet.md)

-   :material-alert-octagon-outline:{ .lg .middle } **Common Mistakes**

    ---

    29 failure patterns from real interviews: what they look like, why they hurt, what to do instead.

    [:octicons-arrow-right-24: Read](common-mistakes.md)

-   :material-format-list-numbered:{ .lg .middle } **Question Bank**

    ---

    130+ prompts across ten categories with difficulty and the key insight each one tests.

    [:octicons-arrow-right-24: Read](question-bank.md)

-   :material-account-voice:{ .lg .middle } **Mock Interview Transcript**

    ---

    A full annotated mock: multi-region URL shortener with analytics, coach's notes and a scored
    debrief.

    [:octicons-arrow-right-24: Read](mock-interview.md)

-   :material-chess-king:{ .lg .middle } **Thinking Like a Staff+ Architect**

    ---

    Design docs, ADRs, migrations, one-way doors, technical strategy and influence without authority.

    [:octicons-arrow-right-24: Read](staff-principal.md)

</div>
