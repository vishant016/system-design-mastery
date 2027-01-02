# Signals by Level

!!! abstract "In one minute"
    The same prompt is used to interview engineers at very different levels, and the bar moves.
    A mid-level (L4) candidate passes with a correct, sensibly scaled design reached with some
    guidance. A senior (L5) candidate drives the interview and goes deep on the hard parts. A staff
    (L6) candidate shows judgment: they scope ruthlessly, quantify trade-offs, design for failure
    and operations, and explain how the system evolves. A senior staff or principal (L7+) candidate
    frames the problem in terms of the business and the organization, makes the irreversible
    decisions explicit, and could defend the design to a room of skeptical peers. This page makes
    those differences concrete.

## A note on levels

Level names differ by company. This page uses the common "L-number" ladder as shorthand:

| Shorthand | Typical title | Rough scope of the job |
|---|---|---|
| L4 | Software Engineer II / mid-level | Owns features within a system someone else designed |
| L5 | Senior Software Engineer | Owns a system or major component end to end |
| L6 | Staff Engineer | Owns the architecture of a set of systems; sets direction for several teams |
| L7+ | Senior Staff / Principal | Owns technical direction for an org or a company-wide problem space |

Interviewers calibrate against what someone at that level *does on the job*. The rubric below
describes widely shared expectations, not any specific company's internal scorecard. The core
insight is that higher levels are distinguished less by knowing more components and more by
**which questions you ask and which risks you notice unprompted**.

## The rubric

| Dimension | Mid (L4) | Senior (L5) | Staff (L6) | Senior staff / Principal (L7+) |
|---|---|---|---|---|
| **Scope** | Designs what is asked; may need help narrowing | Narrows the problem to a buildable core with explicit out-of-scope | Scopes by risk and value: designs v1 and states what v2/v3 need | Questions whether the problem is the right problem; frames in business and org terms |
| **Requirements** | Collects functional requirements; non-functional when prompted | States non-functional targets with numbers (QPS, p99, availability) | Ties each NFR to user impact and cost; differentiates per data type (e.g., strong for balances, eventual for feeds) | Identifies requirements nobody mentioned: compliance, data residency, abuse, migration from the existing system |
| **Estimation** | Can do the arithmetic when asked | Estimates proactively and uses the results | Uses numbers to rule options in or out, including cost | Uses numbers to argue what *not* to build; sanity-checks against known system limits |
| **Architecture** | Reasonable boxes; may include unneeded components | Clean design; each component justified | Minimal design that meets requirements; knows what to leave out | Design shaped around team boundaries, ownership and the existing platform |
| **Trade-offs** | Names one option, sometimes with a reason | Compares two options for key decisions | Compares options on the axes that matter for this problem, states the cost of the choice | Distinguishes reversible from irreversible decisions; spends rigor accordingly |
| **Depth** | Correct at the component level | Deep on one or two components (data structures, protocols) | Deep where the risk is; can go to storage engine, consistency or protocol level on demand | Depth plus the history: why systems converged on this approach, where it breaks |
| **Failure handling** | Mentions replication when asked | Addresses SPOFs, retries, timeouts on the main path | Enumerates failure modes with blast radius, detection and mitigation; considers correlated failures | Designs for degradation and recovery as product behavior; considers cascading failure across services and regions |
| **Operability** | Rarely mentioned | Mentions monitoring and alerting | Defines SLIs/SLOs, deployment strategy, capacity plan, on-call implications | Considers cost over time, team operational load, multi-year evolution and deprecation |
| **Communication** | Responds to questions clearly | Drives the interview; structured and audible | Drives while inviting steering; summarizes decisions crisply | Could present the design to a review board; anticipates objections and answers them preemptively |
| **Guidance needed** | Moderate; interviewer steers between phases | Light; occasional nudges | Minimal; interviewer mostly probes | None; interviewer is effectively a peer reviewer |

!!! info "What doesn't change across levels"
    Every level must produce a design that works. A staff candidate who talks beautifully about
    organizational trade-offs but whose write path loses data does not pass at any level.
    Higher-level signals are *additional*, not substitutes.

## One question, three levels

The prompt: **"Design a notification system."** (Full treatment in the
[Notification System case study](../case-studies/notification-system.md).)

Below are condensed versions of how the first 25 minutes typically go at three levels. Each is a
reasonable answer *for its level*. The highlighted parts are what move the needle.

=== "Mid level (L4)"

    **Requirements.** "We need to send push, SMS and email. Users can choose preferences. Let me
    assume 10 million users."

    **Design.** API service receives a notification request, looks up user preferences in a
    database, and puts a message on a queue. Workers per channel consume from the queue and call
    the third-party providers (APNs, FCM, an SMS gateway, an email service). A retry queue handles
    failures.

    **Depth.** When asked about duplicates: "We could store a notification ID and check before
    sending."

    **Failure.** When asked what happens if the SMS provider is down: "The retry queue will retry
    with backoff."

    **What the interviewer writes down:** Working design. Correct use of a queue to decouple. Needed
    prompting for scale numbers, duplicates and failures. No discussion of priority, rate limits or
    user experience. *Solid L4.*

=== "Senior (L5)"

    **Requirements.** "Channels are push, SMS, email and in-app. ==Two classes of notification:
    transactional, like OTPs and order confirmations, which are latency-sensitive and must not be
    dropped, and marketing, which is bulk, delay-tolerant and must respect opt-outs and quiet
    hours.== I'll assume 100 million users, a billion notifications a day, which is about 10K a
    second on average and maybe 50K at peak during campaigns."

    **Design.** Ingestion API with idempotency keys. ==Separate queues per priority so a
    100-million-recipient marketing blast can't delay an OTP.== Preference and template services.
    Channel workers with per-provider rate limiting. A delivery-status store fed by provider
    callbacks.

    **Depth.** Deep dive on deduplication: "==Clients send an idempotency key; we store it with a
    24-hour TTL in a key-value store and do a conditional insert before enqueueing.== Delivery is
    at-least-once to providers, so for push we include a collapse key so the device shows it once."

    **Failure.** "If the SMS provider degrades, a circuit breaker trips and we fail over to a
    secondary provider for transactional SMS only."

    **What the interviewer writes down:** Drove the interview. Identified priority isolation
    unprompted. Real depth on idempotency. Good failure handling on the main path. *Solid L5.*

=== "Staff (L6)"

    **Requirements.** Everything the L5 said, plus: "==The real product risk here is not failing to
    send; it's sending too much. Notification fatigue drives users to disable notifications
    entirely, which is irreversible for us. So I'd treat a per-user frequency cap and
    cross-team budget as a first-class requirement.== Also, which teams call this? If it's a
    platform for 50 product teams, ==the API contract and tenant isolation matter more than the
    send path.=="

    **Estimation.** Same numbers, plus: "==SMS costs real money per message; at even 1% of a billion
    a day that's 10 million SMS daily, so channel selection is a cost decision. I'd route to the
    cheapest channel that meets the notification's latency and reliability class.=="

    **Design.** The L5 design plus: ==a per-tenant quota and priority scheme at ingestion; a
    "notification decision" step that applies frequency caps, quiet hours and channel selection
    before fan-out;== a fan-out service for campaigns that expands audiences in batches and writes
    to the queues at a controlled rate instead of all at once.

    **Failure and operations.** "==The scary failure isn't a provider outage, it's a bug in a
    campaign that sends 100 million wrong messages. So campaigns go through staged rollout: 0.1%,
    then 1%, then everyone, with an automatic halt if the unsubscribe or error rate spikes, and a
    global kill switch.== SLOs: OTP delivery to provider p99 under 2 seconds; marketing within the
    scheduled window. Each tenant gets dashboards showing their own sends and failures so the
    platform team isn't the on-call for every product team's bug."

    **Evolution.** "v1 is a shared queue with priority lanes. When we onboard dozens of teams,
    noisy-neighbor issues will force per-tenant queues or weighted fair scheduling."

    **What the interviewer writes down:** Reframed the problem around the real risk (over-sending,
    blast radius of bugs). Treated cost and multi-tenancy as design inputs. Operational maturity:
    staged campaign rollout, kill switch, tenant-facing observability. *Strong L6.*

### What actually changed between the levels

| Aspect | L4 | L5 | L6 |
|---|---|---|---|
| The problem as framed | Send messages on several channels | Send messages reliably with the right priority | Protect a user's attention and the company's ability to reach them at all |
| Main risk identified | Provider failure | Priority inversion, duplicates | Over-sending bugs, notification fatigue, multi-tenant blast radius |
| Use of numbers | Users count | QPS and peak | QPS, peak and cost per message driving channel choice |
| Failure focus | Retries | Circuit breakers and provider failover | Staged rollout, kill switch, automatic halts |
| Who the design serves | End users | End users | End users, product teams as tenants, and the on-call rotation |

What would an L7+ answer add? Typically: whether notifications should be a centralized platform at
all or a library with shared infrastructure (an org-design question); the governance model for
which teams may send which classes of notification; regulatory constraints per country (consent
rules for marketing messages, data residency for message content); the migration plan from the
three ad-hoc notification paths that already exist; and a phased roadmap with explicit decision
points. The design is often similar; the framing and the risk inventory are wider.

### The same ladder on an AI prompt

For "design an assistant that answers customer questions from our documentation":

| Level | Typical answer |
|---|---|
| L4 | Embeds the documents, retrieves the top matches, calls a model. Discusses evaluation and permissions when asked |
| L5 | Adds hybrid retrieval and reranking, citations, permission filtering at retrieval, token cost per request, TTFT target, and a golden set that gates changes |
| L6 | Starts from the cost of a wrong answer: when to refuse, when to hand off to a person. Designs for injected content, provider failure and model upgrades, and routes easy requests to a cheaper model |
| L7+ | Asks whether an assistant is the right fix for poor documentation or product gaps; decides what is shared across teams (gateway, evaluation, data access) and who owns answer quality |

## How to show the next level up

The fastest way to raise your level signal is to add the habits of the level above.

**Moving from L4 to L5 signal**

- State non-functional requirements as numbers before being asked.
- Announce phases and propose your own deep dives.
- For every key decision, name the alternative you rejected.
- Walk the failure path for the main write path without prompting.

**Moving from L5 to L6 signal**

- Ask "what's the expensive mistake here?" and design against it.
- Differentiate requirements by data type instead of one consistency model for everything.
- Bring cost into estimation.
- Talk about how the system is deployed, observed and evolved, not just how it serves requests.
- Say what you'd deliberately *not* build in v1 and what would trigger building it.

**Moving from L6 to L7+ signal**

- Connect the design to organizational boundaries ([Conway's Law](staff-principal.md#aligning-architecture-and-organization)).
- Flag one-way-door decisions and propose how to keep them reversible.
- Discuss the migration from what exists today, not a greenfield end state.
- Anticipate the objections a review board would raise and answer them before they come.

## Calibration pitfalls

- **Over-indexing on breadth.** Mentioning 25 technologies reads as L4 with a good memory, not L6.
  Senior signal comes from *fewer* components, each well-justified.
- **Org talk without engineering depth.** At staff level, "we'd align the teams" is noise unless
  you can also explain how the partition rebalancing works.
- **Performing seniority by refusing details.** Some candidates aiming for L6 stay at
  "architecture level" and dodge depth. Interviewers will push down into the details precisely to
  check that you can go there.
- **Under-leveling yourself.** Waiting for permission to discuss failures or evolution caps your
  signal at the level of someone who needs that permission.

!!! tip "Principal's lens"
    The rubric dimensions are the same ones used in real promotion cases: scope, ambiguity,
    impact, and influence. Interviewers are trying to predict how you will behave in a design
    review six months after you join. The strongest signal you can give is to behave as if you
    are in that review now: framing, numbers, explicit trade-offs, risk inventory, and a plan to
    get from here to there.

## Check yourself

??? question "What is the single most reliable signal that separates L5 from L4 answers?"
    Proactive non-functional requirements stated as numbers, and driving the interview: announcing
    phases and choosing the deep dives yourself. L4 candidates often produce a good design but
    need the interviewer to supply structure.

??? question "An L6 candidate and an L5 candidate draw nearly identical diagrams. Where does the difference show?"
    In what surrounds the diagram: how the problem was framed, which risks were identified, how
    requirements differ per data type, cost reasoning, failure inventory with blast radius,
    operational plan and evolution path. Staff signal is in the judgment and the risk inventory
    more than the boxes.

??? question "Why is 'over-sending' a better framing of the notification system's main risk than 'provider outage'?"
    A provider outage is a well-understood, recoverable failure with standard mitigations. A bug
    that sends millions of wrong or excessive notifications causes irreversible damage: users
    disable notifications or uninstall, and trust erodes. Designing against the irreversible
    failure is a staff-level instinct.

??? question "How can you show L7+ signal in a 45-minute interview without seeming to dodge the technical problem?"
    Do the technical design competently and briskly, then spend a few minutes on migration from
    the existing system, the one-way-door decisions, team ownership boundaries and a phased
    roadmap. Depth first, then widen the frame.

## Related

- [The 45-Minute Playbook](playbook.md)
- [Common Mistakes](common-mistakes.md)
- [Mock Interview Transcript](mock-interview.md) for a scored example
- [Thinking Like a Staff+ Architect](staff-principal.md)
