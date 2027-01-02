# Thinking Like a Staff+ Architect

!!! abstract "In one minute"
    Interviews compress design into 45 minutes. On the job, staff and principal engineers spend
    most of their design effort on things the interview barely touches: writing the design down
    so others can critique it, recording decisions so the next team understands them, deciding
    what to build versus buy, planning migrations from the system that exists today, telling
    reversible decisions from irreversible ones, setting multi-year technical direction, managing
    debt deliberately, shaping team boundaries to fit the architecture, reviewing other people's
    designs, and getting dozens of engineers to agree without being anyone's manager. This page
    covers each of those with templates, checklists and the reasoning behind them.

## Why it matters

The difference between a senior and a principal engineer is rarely the ability to design a
component. It is **leverage**: the principal's decisions shape the work of many teams over many
years, so the cost of a wrong decision is multiplied, and so is the value of a right one. That
changes where the effort goes:

- From *designing the end state* to *designing the path* from today's system to it.
- From *choosing a technology* to *choosing defaults* that a hundred engineers will follow.
- From *solving the problem* to *making sure the right problem is being solved*, by the right
  team, at the right time.
- From *being right* to *getting the organization to a good decision*, which may not be yours.

Everything here also improves interview performance. The [Signals by Level](level-signals.md) page
shows that the L6 and L7+ signals are exactly these habits, compressed.

## Writing design docs

A design doc is a tool for thinking and for getting feedback cheaply, before code makes mistakes
expensive. Its audience is reviewers who are smart, busy and not in your head. Most bad design docs
fail for one of three reasons: they describe a solution without stating the problem, they present
one option as if there were no alternatives, or they skip the migration and rollout.

### A template that works

```markdown
# <Title>: <one-line summary of the change>

Status: Draft | In review | Approved | Superseded by <link>
Author(s), reviewers, last updated

## 1. Context and problem
What exists today, what is wrong with it, evidence (metrics, incidents, customer asks).
Why now: what happens if we do nothing for a year?

## 2. Goals and non-goals
Measurable goals (e.g., "p99 checkout latency < 300 ms", "remove the nightly batch").
Explicit non-goals: what this doc deliberately does not solve.

## 3. Requirements and constraints
Functional, non-functional (with numbers), compliance, dependencies, deadlines.

## 4. Proposed design
Architecture diagram, data flow for the main read and write paths, data model, APIs.
Capacity estimate. Consistency and failure semantics.

## 5. Alternatives considered
2–3 real alternatives, each with why it was rejected. "Do nothing" is always one.

## 6. Failure modes and operations
What breaks, blast radius, detection, mitigation. SLIs/SLOs. On-call impact. Runbooks needed.

## 7. Security, privacy and compliance
Data classification, access control, threat model highlights, retention.

## 8. Migration and rollout
Phases, feature flags, backfill, verification, rollback at each phase, exit criteria.

## 9. Cost
Build cost (engineer-months), run cost (infra $/month at launch and at 10x), ops cost.

## 10. Risks and open questions
What could make this fail; what we don't know yet; decisions needed from whom, by when.
```

### What separates a strong doc

- **The problem section is persuasive on its own.** If a reviewer reads only section 1 and
  disagrees that there is a problem, nothing else matters. Lead with evidence.
- **Non-goals are specific.** "Non-goal: multi-region writes. We will revisit when EU revenue
  exceeds 20% of the total." A specific non-goal with a trigger prevents months of scope creep.
- **Alternatives are steel-manned.** Describe each alternative the way its strongest advocate
  would. Reviewers trust a doc that is fair to the options it rejects.
- **Numbers everywhere.** Capacity estimates, latency budgets, cost. A doc without numbers
  invites opinion-driven review. See [Back-of-the-Envelope Estimation](../foundations/estimation.md).
- **Short.** A doc that takes more than 20–30 minutes to read gets skimmed. Put detail in
  appendices.
- **Open questions are real.** If you list none, reviewers will assume you haven't looked.

!!! tip "Write the doc before you're sure"
    The best time to circulate a design doc is when you're about 70% confident. Earlier, and
    reviewers can't engage with anything concrete. Later, and you'll defend instead of listen.

## Architecture Decision Records

Design docs capture a design at a moment. **ADRs** capture individual decisions so that, two years
later, someone can find out *why* the system is the way it is, and whether the reasons still hold.
They are short, immutable once accepted, and superseded rather than edited.

```markdown
# ADR-0042: Use per-tenant Postgres schemas instead of a shared schema

Status: Accepted (2026-03-10). Supersedes ADR-0017.
Context: Enterprise customers require data isolation for audits; noisy-neighbor
  incidents in Q4 (3 incidents, 2 SEV-2). ~400 tenants, growing ~15/month.
Decision: Each tenant gets its own schema in a shared cluster; large tenants
  (> 50 GB) get a dedicated cluster.
Alternatives: shared schema with tenant_id (rejected: isolation, per-tenant restore);
  database per tenant (rejected: connection count and operational overhead at 400+).
Consequences: + per-tenant backup/restore, simpler audits.
  - migrations run per schema (need tooling); cross-tenant analytics via the warehouse.
Revisit when: tenant count > 5,000 or schema migrations take > 1 hour.
```

The **"Revisit when"** line is the most valuable and the most often omitted. It turns a decision
into a decision with an expiry condition, which is what lets later engineers change it without
fear.

## Build vs buy

Every build-vs-buy decision is really a question about where your organization's scarcest resource,
senior engineering attention, should go. A useful framework:

| Question | Leans build | Leans buy (managed service, vendor, open source) |
|---|---|---|
| Is this a differentiator customers pay us for? | Yes | No, it's plumbing |
| Do our requirements differ fundamentally from the market's? | Yes, and we can say exactly how | No, we just think we're special |
| At our scale, what does the bought option cost vs a team to run our own? | Vendor cost exceeds a fully loaded team several times over | Vendor cost is less than the team |
| What is the failure mode of the vendor? | Their outage is our existential outage, with no workaround | Degradation is tolerable or we can fail over |
| How reversible is it? | Leaving the vendor would take years | Standard interfaces, data export, alternatives exist |
| Do we have people who want to own it for five years? | Yes | No |

Rules of thumb that hold up in practice:

- **The cost of building isn't version one; it's the on-call rotation.** Count the team that
  operates, patches, upgrades and secures it for years.
- **"Buy" is rarely free of building.** Integration, migration, observability, access control and
  vendor management are real work. Estimate them.
- **Prefer buying with an exit.** Standard protocols (SQL, S3-compatible APIs, OpenTelemetry) keep
  the decision reversible.
- **Re-evaluate at scale breakpoints.** A managed service that is perfect at 1 TB may cost more
  than a team at 1 PB. Write the breakpoint into the ADR.

See also the [build vs buy trade-off](tradeoffs-cheatsheet.md#33-build-vs-buy-self-hosted-vs-managed)
and [Capacity, Performance & Cost](../operations/capacity-cost.md).

## Migrations as first-class design

Most of a principal engineer's architecture work is changing systems that are already running,
under load, with data that must not be lost. The end-state design is the easy part. The migration
is where projects fail: they run years over, get stuck half-done (now you run *two* systems), or
cause the outage the new system was meant to prevent.

Treat the migration as a design artifact with its own requirements: zero or bounded downtime, no
data loss, reversibility at every phase, and measurable progress.

### Core techniques

**Strangler fig.** Put a routing layer in front of the old system and move functionality to the
new one piece by piece: one endpoint, one tenant, one region at a time. The old system shrinks
until it can be removed. This works because each step is small and independently reversible. It
fails when nobody funds the last 20%, so plan and staff the decommissioning explicitly. See
[Monoliths, Microservices & DDD](../patterns/microservices.md).

**Dual-write, done safely.** Writing to both old and new stores from application code looks simple
and is subtly dangerous: if one write succeeds and the other fails, the stores diverge silently.
Safer variants:

- Write to the old store as the source of truth and propagate to the new store via **change data
  capture** or a **transactional outbox**, so propagation is retried and ordered.
- Run a continuous **reconciliation job** that compares both stores and reports drift. Do not
  switch reads until drift is zero for a sustained period.

**Backfill.** Copy historical data while live writes continue. Make the backfill idempotent and
resumable, have it write with lower priority than live traffic, and make sure live writes win when
both touch the same record (version or timestamp checks).

**Shadow traffic and dark reads.** Send a copy of production reads to the new system, compare
responses with the old system's, and discard the new system's response. This finds correctness
bugs with real traffic and real data shapes at no user risk. Compare on normalized results and
expect noise; measure the mismatch rate and investigate categories, not individual diffs.

**Progressive cutover.** Move reads first (they're easy to revert), then writes, in stages: 1%, 10%,
50%, 100%, per tenant or region. Each stage has explicit entry and exit criteria and a tested
rollback.

### The phases of a typical data migration

```mermaid
flowchart LR
    P1["1. Dual-write via CDC<br/>old = source of truth"] --> P2["2. Backfill history<br/>idempotent, resumable"]
    P2 --> P3["3. Reconcile<br/>drift report to zero"]
    P3 --> P4["4. Shadow reads<br/>compare responses"]
    P4 --> P5["5. Cut reads over<br/>1% to 100%"]
    P5 --> P6["6. Flip source of truth<br/>new store primary"]
    P6 --> P7["7. Reverse sync<br/>new to old, for rollback"]
    P7 --> P8["8. Decommission old"]
```

### Rollback plans

Every phase needs a rollback plan that has been **exercised**, not just written. The dangerous
moment is step 6: once the new system is the source of truth and accepts writes the old system
never saw, rolling back requires those writes to flow backward. Hence step 7: keep a reverse sync
running until you're confident, so rollback remains a configuration change instead of a data
recovery project.

Questions to answer for each phase:

- What signal tells us to roll back, and who decides?
- How long does rollback take, and is any data lost?
- After which step is rollback no longer possible, and what have we verified before taking it?

See [Deployment & Release Engineering](../operations/deployment.md) for flags, canaries and
progressive delivery mechanics.

## Reversible and irreversible decisions

A widely cited framing, popularized by Amazon, divides decisions into **two-way doors** (reversible:
walk through, and if it's wrong, walk back) and **one-way doors** (irreversible or very expensive to
reverse). The insight is about *process*: most decisions are two-way doors and should be made
quickly by small groups; one-way doors deserve slow, careful, broadly reviewed decisions. The
common organizational failure is applying one-way-door process to everything, which makes the
organization slow without making it safer. See [Amazon Builders' Library](../real-world/amazon.md)
for related writing from Amazon engineers.

Typical one-way doors in system design:

| Decision | Why it's hard to reverse |
|---|---|
| Public API contracts and URL formats | External clients depend on them indefinitely |
| ID formats and sizes | Embedded in every table, log, cache key and partner system |
| Partition keys | Changing them means rewriting all data |
| Data deletion or lossy transformations | You can't un-delete |
| Consistency guarantees promised to customers | Clients build on them; weakening breaks them |
| Choice of primary datastore for a large dataset | Migration cost grows with data size |
| Security and privacy promises | Trust is not refundable |

Typical two-way doors: internal service boundaries behind stable interfaces, caching strategy,
instance types, most library choices, feature flags, internal RPC formats with versioning.

**The principal's move is to convert one-way doors into two-way doors.** Put an abstraction or a
version field in front of the irreversible part: version every API, make IDs opaque strings, keep
raw data so derived data can be recomputed, route through an indirection layer that lets you move
data later. The small cost up front buys the ability to be wrong.

## Technical strategy

Technical strategy answers: *given where we are and where the business is going, what should
engineering invest in over the next one to three years, and what should it stop doing?* A useful
structure, adapted from common practice in strategy writing:

1. **Diagnosis.** An honest assessment of the current state, with evidence. "Our deploy frequency
   has dropped by half in two years because every change touches the shared order database; 40% of
   SEV-2s in the last year involved it."
2. **Guiding policies.** A small number of principles that resolve recurring decisions. "New
   domains get their own datastore. Cross-domain reads go through APIs or the event stream, never
   shared tables."
3. **Coherent actions.** Specific, sequenced, funded investments that follow from the policies. "Q1:
   extract payments from the order database. Q2: publish order events via an outbox..."

Strong strategies are **specific enough to say no to things**. If every proposal is compatible with
the strategy, it isn't a strategy. They are also **written down and revisited**: a strategy that
lives only in a principal's head can't guide decisions made without them.

## Managing technical debt

"Technical debt" is used for everything from bad code to deliberate shortcuts. A more useful
taxonomy separates debt by **what it costs** and **whether it compounds**:

| Kind | Example | Cost profile |
|---|---|---|
| Deliberate, prudent | "We ship single-region now; multi-region is planned for Q3." | Known and bounded, if repaid on schedule |
| Accidental | Design that made sense at 1K users and doesn't at 1M | Grows with scale; often discovered through incidents |
| Bit rot | Unmaintained dependencies, unsupported runtimes | Grows with time; becomes a security liability |
| Architectural | Shared database coupling ten services | Compounds: taxes every change by every team |

Practices that work:

- **Make debt visible with interest rates.** Not "this code is ugly" but "this coupling adds about
  two days to every payments feature and caused three incidents this year". Leaders fund work
  whose cost they can see.
- **Prioritize compounding debt.** Debt that taxes every change (architectural coupling, slow
  builds, flaky tests) beats debt that's merely unpleasant.
- **Pay down debt alongside related feature work** rather than in isolated "cleanup quarters",
  which tend to be cut first when priorities shift.
- **Record deliberate debt with a trigger,** the same "revisit when" idea as ADRs.
- **Accept that some debt should never be repaid.** A system scheduled for retirement in a year
  should get only safety fixes.

## Aligning architecture and organization

**Conway's Law** observes that systems tend to mirror the communication structure of the
organizations that build them. The practical consequence: architecture and team structure must be
designed together. If you design five services and assign them to two teams, you'll get two
services with awkward seams. If two teams must coordinate on every change to a shared component,
the component will become either a bottleneck or a battleground.

How principals use this:

- **Draw team boundaries along domain boundaries** ("bounded contexts"), so most changes are
  contained within one team. See [Monoliths, Microservices & DDD](../patterns/microservices.md).
- **Use the "inverse Conway maneuver":** reorganize teams to match the architecture you want,
  because the architecture will drift toward the org chart otherwise.
- **Minimize synchronous dependencies between teams**, technical and human. An API contract with
  versioning lets two teams ship independently; a shared database forces them into lockstep.
- **Make ownership unambiguous.** Every service, datastore, queue and dashboard has exactly one
  owning team. Shared ownership is no ownership, especially at 3 a.m.
- **Watch for platform-team overload.** A central platform that every team depends on must have
  self-service interfaces; otherwise it becomes the organization's bottleneck.

## Reviewing others' designs

Reviewing designs is one of a principal's highest-leverage activities: an hour of review can save
a team months. Good reviewers find the issues that matter, explain them so the author learns, and
don't redesign the system in their own image.

### The 25 questions a principal asks in design review

**Problem and scope**

1. What problem are we solving, for whom, and how will we know it's solved? What's the metric?
2. What happens if we don't do this at all for a year?
3. What are the non-goals, and what would make us revisit them?
4. Is there an existing system in the company that already does 80% of this?

**Requirements and scale**

5. What are the load numbers today, at launch, and in two years? Where did they come from?
6. What are the latency, availability and durability targets per operation?
7. What consistency does each piece of data need, and what do users see during replication lag?
8. Which data is sensitive, and what are the retention, residency and deletion requirements?

**Design**

9. Walk me through the write path, step by step, including what happens on retry.
10. What is the partition key, and what is the hottest key going to look like?
11. Which decisions here are one-way doors, and how could we make them reversible?
12. What alternatives did you consider, and why did you reject each one?
13. What's the simplest version of this that would meet the requirements?

**Failure and operations**

14. What happens when each dependency is slow? Not down, slow.
15. What is the blast radius of a bad deploy or a bad config push?
16. How does this fail during a region or zone outage, and what's the RTO and RPO?
17. What retries exist at each layer, and can they amplify load during an incident?
18. What are the SLIs, what do we alert on, and who gets paged?
19. How do we roll this back, and has the rollback been tested?

**Data and evolution**

20. How does the schema evolve, and how do old and new versions coexist during deploys?
21. How do we backfill, reprocess or correct data when we find a bug?
22. What breaks first at 10× load, and what's the plan when it does?

**Cost, people and delivery**

23. What does it cost to run at launch and at 10×, and what is the dominant cost driver?
24. Which team owns it, and can they operate it? What's the on-call burden?
25. What is the migration plan from the current system, and how do we know when it's done?

If the design depends on an AI model, add three: how is quality measured, and what result blocks a release? What is
the worst thing the model can do if its input is hostile? What happens when the provider is down, or retires this
model version?

You won't ask all 25 of every design. The skill is choosing the four or five that target the
design's biggest risks. In a [design critique interview](index.md#4-design-review-or-critique),
this list is your checklist.

### How to deliver review feedback

- **Separate blocking from non-blocking.** Label each comment: "Blocking: the write path loses data
  if the queue publish fails after the DB commit" vs "Nit: consider renaming". Authors can't
  prioritize unlabeled feedback.
- **Ask before asserting.** "How does this handle a consumer crash between processing and commit?"
  invites the author to find the bug; often they already handled it.
- **Explain the mechanism, not just the conclusion,** so the author can apply it next time.
- **Prefer the author's design when it's good enough.** Two workable designs are not a reason to
  block. Save your political capital for issues that matter.

## Influence without authority

Staff and principal engineers usually have no direct reports among the engineers whose work they
shape. Influence comes from trust, clarity and relationships, built over time.

**Earn trust through demonstrated judgment.** The fastest path is being right about something that
mattered, visibly and humbly, and being open about where you were wrong. Write down predictions
and decisions; a track record you can point to beats any title.

**Make the decision easy.** Leaders and teams are busy. A one-page summary with a clear
recommendation, the trade-offs, and what you need from whom by when gets decided. A 30-page
exploration gets deferred.

**Pre-wire important decisions.** Before the big review meeting, talk one-on-one with the people
whose agreement matters. Learn their concerns, incorporate what's valid, and make sure no one is
surprised in the room. Meetings should ratify decisions, not discover disagreements.

**Disagree and commit, explicitly.** When a decision goes against you, say so once, clearly, with
reasons, then commit fully and help it succeed. Re-litigating decisions destroys trust faster than
being wrong.

**Give credit away.** The teams that build the system should own the success. A principal whose
ideas are adopted by other people is succeeding.

**Know the business.** Proposals framed in terms of revenue, risk, customer experience and
engineering velocity get funded. Proposals framed in terms of technical elegance don't.

**Build a bench.** The highest-leverage thing a principal can do is grow other engineers who
make good decisions without them: mentoring, pairing on design docs, and teaching the reasoning
behind reviews.

!!! tip "Principal's lens"
    The common thread across this page is **making decisions explicit**: the problem, the
    alternatives, the reversibility, the migration path, the owner, the trigger for revisiting.
    Implicit decisions are the ones that surprise you in incidents and reorganizations. The
    principal's craft is not knowing more answers; it is surfacing the questions early, while
    they're still cheap to answer.

## Interview angle

These topics surface in staff-plus interviews in several ways:

- **Behavioral questions:** "Tell me about a time you drove a technical decision across teams that
  didn't report to you." "Describe a migration you led." Answer with the specific decision, the
  alternatives, how you built agreement, what went wrong, and the measurable outcome.
- **Design rounds with a migration twist:** "You have a monolith on one Postgres instance. Design
  the move to the new architecture without downtime." Use the phased plan above.
- **Design critique rounds:** you're handed a design and asked to review it. Use the 25 questions.
- **Past-project deep dives:** interviewers probe for the alternatives you rejected and what you'd
  do differently. Have an honest answer.

## Check yourself

??? question "Why is naive dual-write from application code dangerous during a migration?"
    If one write succeeds and the other fails (or the process crashes between them), the two
    stores silently diverge, and nothing retries the missing write. Safer approaches propagate
    changes via change data capture or a transactional outbox, plus continuous reconciliation to
    detect drift before reads are cut over.

??? question "Give three techniques for turning a one-way door into a two-way door."
    Put a versioned interface in front of the decision (versioned APIs), make identifiers opaque
    so their format can change, keep raw source data so derived data can be recomputed, and route
    access through an indirection layer so data can be moved later.

??? question "What's the most valuable line in an ADR, and why?"
    "Revisit when". It records the conditions under which the decision should be reconsidered,
    letting future engineers change it confidently instead of treating it as permanent or
    ignoring it entirely.

??? question "How does Conway's Law affect service decomposition?"
    Systems mirror the communication structure of the teams that build them. Service boundaries
    should match team and domain boundaries so most changes stay within one team; otherwise
    cross-team coordination becomes the bottleneck, and the architecture drifts toward the org
    chart anyway.

??? question "In a design review, why label feedback as blocking or non-blocking?"
    Because authors can't tell a critical correctness issue from a stylistic preference unless
    you say so. Labeling focuses effort on what matters and preserves your credibility for the
    issues that truly need to block.

## Further reading

- [Design Docs at Google](https://www.industrialempathy.com/posts/design-docs-at-google/) — Malte Ubl's widely shared description of design doc practice.
- [Documenting Architecture Decisions](https://cognitect.com/blog/2011/11/15/documenting-architecture-decisions) — Michael Nygard's original ADR post.
- [Strangler Fig Application](https://martinfowler.com/bliki/StranglerFigApplication.html) — Martin Fowler.
- [Conway's Law](https://martinfowler.com/bliki/ConwaysLaw.html) — Martin Fowler.
- [Amazon Builders' Library](https://builder.aws.com/learn/topics/builders-library) — articles on deployments, retries and operating at scale.
- [StaffEng](https://staffeng.com/) — Will Larson's collection on staff-plus roles.
- [Google SRE Book](https://sre.google/sre-book/table-of-contents/) — especially the chapters on release engineering and postmortem culture.
