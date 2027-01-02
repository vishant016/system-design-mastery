# The 45-Minute Playbook

!!! abstract "In one minute"
    A system design interview is a time-boxed performance with a predictable shape: clarify,
    estimate, define the interface, sketch the high-level design, go deep on the hardest parts, then
    discuss failure, scale and evolution. Candidates rarely fail for lack of knowledge; they fail
    because they spend 20 minutes on requirements, never reach a deep dive, or go silent. This page
    gives you a minute-by-minute budget, the exact sentences that move you between phases, a
    whiteboard layout that keeps your thinking legible, and tactics for the awkward moments:
    "I don't know", pushback, runaway deep dives and the last five minutes.

## Why a playbook matters

Interviewers see the same pattern constantly: a capable engineer gets a prompt, starts talking about
the database, gets pulled into a debate about sharding keys, and at minute 40 realizes they never
described how a request flows through the system. The knowledge was there. The structure wasn't.

A playbook frees working memory. If you don't have to think about *what comes next*, you can think
about *the problem*. It also makes you legible: an interviewer who can predict your structure can
spend their attention evaluating your judgment instead of trying to follow you.

The playbook is a default, not a script. Good interviewers will steer you; when they do, follow
them and come back to the plan. The [Design Framework](../start/framework.md) explains the reasoning
behind each phase; this page is the timed, interview-specific version.

## The timeline

Most "45-minute" slots give you about 40 minutes of design after introductions. Some companies
run 60 minutes; scale the middle phases proportionally and keep the first and last phases the
same length.

| Clock | Phase | Goal | Output on the board |
|---|---|---|---|
| 0:00–0:02 | Intro and restate | Confirm you understood the prompt | One-line problem statement |
| 0:02–0:07 | Requirements | Functional scope, non-functional targets, out-of-scope | Three short lists |
| 0:07–0:11 | Estimation | Numbers that drive decisions | 5–8 numbers with units |
| 0:11–0:15 | API and data model | The contract and the core entities | 3–5 endpoints, 2–4 tables or key schemas |
| 0:15–0:23 | High-level design | End-to-end read and write paths | One diagram, ~8–12 boxes |
| 0:23–0:37 | Deep dives (2) | Depth where the problem is hard | Zoomed sub-diagrams, algorithms, schemas |
| 0:37–0:42 | Failures, scale, evolution | Show judgment beyond the happy path | Failure list, v1 → v2 notes |
| 0:42–0:45 | Wrap-up | Summarize, name trade-offs, take questions | Circled key decisions |

!!! warning "The two budget killers"
    **Requirements sprawl** (asking 15 questions when 6 would do) and **the first deep dive that
    never ends**. Watch the clock at 0:07 and 0:30. If you are late at either checkpoint, compress
    the next phase deliberately and say so.

## Phase by phase

### 0:00–0:02 — Restate the problem

Repeat the prompt in your own words, including the most important ambiguity you notice. This proves
you listened and gives the interviewer a cheap chance to correct you.

> "So we're building a service that takes long URLs and returns short ones, and redirects anyone who
> hits the short one. Before I design anything, I'd like to spend about five minutes on scope and
> scale. Sound good?"

That last question is not filler. It signals you have a plan and gives the interviewer a chance to
say "actually, skip requirements, I want to spend time on X". Some interviewers will.

### 0:02–0:07 — Requirements

Ask questions in three buckets and write the answers down as you go. Your goal is a list the
interviewer would sign off on, not an exhaustive survey.

**Functional (what it does).** Identify the 3–5 core use cases and say which ones you will design.

> "I'll treat create, redirect and basic click analytics as in scope. Custom aliases and link expiry
> I'll support in the data model but not design in depth. User accounts and billing are out of
> scope unless you want them."

**Non-functional (how well it does it).** These drive the architecture far more than features do.
Ask about scale (users, QPS), latency targets, availability target, consistency needs, durability,
geography and any compliance constraints. If the interviewer says "you decide", decide out loud
and move on:

> "I'll assume 100 million new links a month and a 100:1 read-to-write ratio, p99 redirect latency
> under 50 ms, and 99.99% availability on redirects. Creation can be 99.9%. Tell me if you'd
> rather I use different numbers."

**Consistency, explicitly.** Name the consistency requirement for each important piece of data.
This single sentence separates senior candidates from mid-level ones more reliably than almost any
other:

> "Redirects can be eventually consistent for a second or two after creation, but a short code
> must never map to two different URLs, so code allocation needs to be strongly consistent."

**Out of scope.** Write it on the board. It protects you later when the interviewer asks about
something you explicitly parked, and it shows prioritization.

### 0:07–0:11 — Estimation

Estimate only what will change a decision: request rates (average and peak), storage growth, hot
working-set size for caching, bandwidth if media is involved. Use the canonical constants in the
[estimation guide](../foundations/estimation.md): one day ≈ 10⁵ seconds, peak ≈ 2–3× average.

> "100 million writes a month is about 40 per second on average, call it 100 at peak. Reads at 100:1
> are 4,000 per second average, 10,000 at peak. Each record is around 500 bytes, so 100 million a
> month is 50 GB a month, about 3 TB over five years. That all fits on one large database node, so
> storage size isn't the hard part. The read rate and the latency target are what shape the design:
> 10K reads a second at sub-50 ms p99 points to a cache in front of the store."

The last sentence is what matters. **Always end estimation with the "so what"**: the conclusion the
numbers force. An estimate that doesn't change a decision is wasted time.

### 0:11–0:15 — API and data model

Sketch the external contract and the core entities. Keep it brief; you are establishing vocabulary
for the rest of the interview.

```http
POST /v1/links            {long_url, custom_alias?, expires_at?}  -> 201 {code, short_url}
GET  /{code}                                                      -> 301/302 Location: long_url
GET  /v1/links/{code}/stats?from=&to=&granularity=hour           -> 200 {buckets: [...]}
```

Then the data model with keys and access patterns, which tells you what store to use:

> "The hot access pattern is a point lookup by code, which is a perfect key-value access. Stats are
> time-bucketed counters per code, append-heavy, read rarely. Those are different stores with
> different shapes, and I'll keep them separate."

See [API Design](../foundations/api-design.md) for idempotency keys, pagination and versioning,
which you should mention if the API writes money or state that must not duplicate.

### 0:15–0:23 — High-level design

Draw the end-to-end system and **narrate one request at a time**: walk the write path, then the
read path. Each box should be there because a requirement or a number demands it.

> "Let me walk a create request first. Client hits the load balancer, which routes to a stateless
> API tier. The API asks the ID allocator for a code, writes the mapping to the primary store, and
> returns. Now a redirect: client hits the edge, cache lookup by code, on miss we read the store and
> populate the cache, then return a 302. Click events go onto a log asynchronously so analytics
> never sits on the redirect's critical path."

Finish this phase with a checkpoint:

> "That's the end-to-end design. The two parts I think are hardest here are code generation without
> collisions across regions, and the analytics pipeline at this write rate. I'd like to go deep on
> those, unless there's something you'd rather see."

This sentence is the most important transition in the interview. You are choosing the deep dives
(driving) while explicitly giving the interviewer the wheel if they want it.

### 0:23–0:37 — Deep dives

Plan for two deep dives of about seven minutes each. For each one:

1. **State the problem precisely.** "The hard part is generating 7-character codes in three regions
   without coordination on every write and without collisions."
2. **Lay out two or three options.** Hash-and-truncate with collision check, a central counter with
   base62 encoding, pre-allocated ID ranges per region.
3. **Compare on the axes that matter** for *this* system: latency, coordination, failure behavior,
   predictability of codes.
4. **Decide and state the cost.** "Range allocation: each region leases a block of a million IDs from
   a strongly consistent coordinator, so the write path never makes a cross-region call. The cost
   is gaps in the sequence when a node dies with an unused range, which we don't care about."
5. **Go one level deeper than comfortable.** Data structure, failure behavior, or a number.

Good deep-dive candidates are the components where the [trade-offs](tradeoffs-cheatsheet.md) are
genuinely close, where scale breaks the naive approach, or where correctness is subtle (money,
inventory, ordering, exactly-once).

### 0:37–0:42 — Failures, scale and evolution

If the interviewer hasn't already pulled you here, go yourself:

> "Let me spend a few minutes on what breaks. I'll go component by component."

Walk the diagram and for each critical component say what happens when it is slow, down, or
partitioned, and what the blast radius is. Then talk evolution:

> "At 10× this load, the first thing to break is the hot-key problem on viral links, because a
> single cache shard takes all the traffic. I'd add a small in-process cache on the API tier with a
> few seconds of TTL. At 100× we'd likely shard the analytics pipeline by code and pre-aggregate
> at the edge."

See [Failure Modes](../distributed/failure-modes.md) and [Resilience Patterns](../patterns/resilience.md)
for the vocabulary.

### 0:42–0:45 — Wrap-up

Summarize in four or five sentences: the shape of the design, the two or three most important
decisions and their trade-offs, and what you'd do next with more time. Then stop talking and let
the interviewer ask questions. Details in [the last five minutes](#the-last-five-minutes) below.

## Transition phrases

Memorize a phrase for each transition. They sound natural when practiced and they make your
structure audible.

| Moment | Phrase |
|---|---|
| Starting | "Let me restate the problem and then spend about five minutes on scope." |
| Closing requirements | "Here's what I'm designing for. I'll come back to anything out of scope if we have time." |
| Into estimation | "Let me size this quickly, because a few numbers will decide the storage and caching choices." |
| Out of estimation | "So the conclusion is: storage is small, reads are the challenge, and we need a cache." |
| Into high level | "I'll draw the end-to-end flow first, then we'll pick places to go deep." |
| Choosing deep dives | "The hardest parts are X and Y. I'd like to start with X. Does that match what you want to see?" |
| Making a decision | "I'm choosing A over B because of [requirement]. The cost is [cost], which is acceptable because [reason]." |
| Parking a topic | "That's a good rabbit hole. I'll note it on the board and come back if we have time." |
| Checking in | "I've been on this for a few minutes. Do you want more depth here, or should I move on?" |
| Into failures | "Let me spend a few minutes on what breaks and how we'd know." |
| Wrapping up | "Let me summarize the design and the trade-offs I made." |

## Driving vs being driven

At senior level and above, interviewers expect you to **drive**: you set the agenda, choose the
deep dives and manage time. But driving does not mean ignoring the interviewer. The best candidates
drive with a light hand on the wheel.

**Signs you are driving well**

- You announce each phase before you start it.
- You propose the deep dives and give reasons for picking them.
- You notice the clock and make explicit compression decisions.
- You check in at natural boundaries, not constantly.

**Signs you are being driven** (acceptable at mid level, a negative signal at staff level)

- The interviewer has to ask "what about the database?" because you didn't get there.
- Each new topic starts with an interviewer question.
- You end a section and wait for instructions.

**When the interviewer grabs the wheel**, let them. An interviewer who says "let's talk about how
you'd handle a region failure" either has a rubric item to fill or has seen enough of your current
topic. Both are good news. Follow fully, then return:

> "That covers region failover. Coming back to the plan, I'd still like to look briefly at the
> analytics pipeline. Is that useful, or would you rather stay on availability?"

**Hints are not small talk.** When the interviewer asks "what happens if two users create the same
alias at the same moment?", that is almost never idle curiosity. They have spotted a gap. Treat it
as a gift: stop, address it directly, and update the diagram.

## Whiteboard and diagram layout

A messy board makes good thinking look disorganized. Use a fixed layout so the interviewer always
knows where to look.

```text
+----------------------+-------------------------------------------+
| REQUIREMENTS         |                                           |
|  Functional          |        HIGH-LEVEL DIAGRAM                 |
|  Non-functional      |   clients -> edge -> API -> stores        |
|  Out of scope        |   (left to right = request flow)          |
+----------------------+                                           |
| NUMBERS              |                                           |
|  QPS avg/peak        +-------------------------------------------+
|  storage, memory     |  DEEP DIVE AREA                           |
+----------------------+  (zoomed sub-diagrams, schemas, algos)    |
| API + DATA MODEL     |                                           |
+----------------------+-------------------------------------------+
| PARKING LOT: topics deferred, open questions                     |
+------------------------------------------------------------------+
```

Rules that make diagrams readable:

- **Request flow goes left to right**, clients on the left, durable storage on the right. Async
  flows go downward.
- **Label every arrow** with what flows (`click event`, `GET /code`) and, for important ones, sync
  vs async. An unlabeled arrow is a question the interviewer has to ask.
- **Distinguish storage from compute** with shape (cylinders for stores, boxes for services).
- **Number the steps** of the main read and write paths (1, 2, 3...) so you can refer to "step 4"
  later.
- **Don't erase; annotate.** When a deep dive changes the design, mark the change on the
  original diagram so the final board tells the whole story.
- **Keep a parking lot.** Writing a deferred topic down lets you move on without seeming evasive.

## Handling "I don't know"

You will hit questions you can't answer. How you handle them is itself a signal. There are three
honest moves, in order of preference:

1. **Reason from first principles out loud.** "I haven't worked with that storage engine
   directly, but if it's LSM-based I'd expect fast writes and read amplification on point lookups
   that miss the memtable, so I'd want bloom filters per SSTable. Is that the behavior you're
   asking about?" This is often a *better* signal than knowing the answer.
2. **Bound the uncertainty.** "I don't remember the exact per-partition throughput limit, but it's
   in the range of a few MB/s per partition, so for 1 GB/s we'd need hundreds of partitions. The
   exact number changes the partition count, not the design."
3. **Admit it cleanly and move on.** "I don't know how that specific system handles it. I'd look
   it up before committing to it. Let me design around it for now by assuming it doesn't give us
   ordering." A bluff, once detected, poisons every other answer you gave.

Never pretend familiarity with a specific internal system, paper or product you haven't studied.
Interviewers frequently ask follow-ups precisely to check.

## Handling pushback

When the interviewer challenges a decision, they are testing one of two things: whether you
understand the trade-off, or whether you can update your view when given new information. The
challenge itself is not a signal that you are wrong.

1. **Restate the concern** to make sure you understand it. "You're worried the cache becomes a
   single point of failure for redirects?"
2. **Evaluate on the merits, out loud.** "If the cache cluster goes down, all 10K reads a second hit
   the database, which can serve maybe 20K simple reads per second on a replica set, so we survive
   but latency degrades. If it were 100K a second we would not survive."
3. **Then either defend or update.** Both are fine. What is not fine is caving instantly
   ("you're right, let's not use a cache") or defending reflexively.

> "Given the numbers I'd keep the design, but add request coalescing so a cold cache doesn't
> stampede the database. If you'd expect read traffic an order of magnitude higher, I'd change my
> answer."

**Repeated pushback on the same point** usually means the interviewer has a specific failure in
mind. Ask: "Is there a scenario you have in mind where this breaks?" That's not weakness; it is
what you'd do in a real design review.

## When deep dives run long

The first deep dive expands to fill all available time unless you stop it. At about 0:30, check:

- **If you are mid-way through deep dive one**, finish the decision in two sentences and say: "I
  could go further into the rebalancing protocol, but I want to leave time for the analytics
  pipeline and failure handling. I'll park rebalancing." Write it in the parking lot.
- **If the interviewer is driving the deep dive** and clearly wants more, stay. Their agenda beats
  yours. Mention once that you also wanted to cover failures, so they know you would have.
- **If you are at 0:37 with no failure discussion**, compress: name the three most important
  failure modes in one sentence each with their mitigation. Breadth in 90 seconds beats nothing.

## Adapting the playbook to an AI system

Keep the same clock. These are the additions when the prompt contains a language model.

| Phase | Add |
|---|---|
| Requirements | What does a wrong answer cost, and who notices? What may the model *do*, not just say? Which data is private to whom? |
| Estimation | Input and output tokens per request, then cost per day. 1M requests × (3,000 input + 300 output tokens) is 3B input and 300M output tokens a day |
| API and data model | Streaming responses; conversation and run records; versions of prompt, model and index stored with every answer |
| High-level design | Start with one model call plus retrieval. Add a fixed workflow, then an agent, only when a requirement forces it |
| Deep dives | Usually two of: retrieval quality, evaluation, tool safety, serving cost and latency |
| Failures | Provider down or rate-limited, model version changed under you, injected instructions, a loop that burns budget, quality drifting with no error raised |

> "Before I add an agent, let me check whether one call with good retrieval meets the requirement. It's cheaper,
> faster and much easier to test."

## Virtual interview tips

Many system design interviews happen over video with a shared drawing tool, but not all: since 2025 companies
including Google have [brought back at least one in-person round](https://www.entrepreneur.com/business-news/google-mckinsey-reintroduce-in-person-interviews-due-to-ai/496041),
partly in response to hidden AI assistance. Practice on a physical whiteboard too.

- **Practice in the tool.** Excalidraw-style whiteboards, collaborative docs and
  diagramming tools all behave differently. Fumbling with arrow connectors for 30 seconds each
  time costs you three or four minutes over an interview.
- **Prefer simple shapes and text.** Rectangles, cylinders and labeled arrows. Fancy icons waste
  time.
- **Type requirements and numbers as text** in a corner of the canvas; typing is faster than
  drawing and stays legible.
- **Narrate while you draw.** On video the interviewer can't see your hand moving toward the next
  box. Silence while drawing reads as silence while stuck.
- **Zoom so that the whole design is visible** when you summarize, and zoom into the deep-dive area
  when you are there. Say "I'm zooming into the cache tier" so they follow.
- **Know the AI rules before you start.** Some companies now run coding rounds with a *provided* assistant
  ([Meta announced this in 2025](https://www.404media.co/meta-is-going-to-let-job-candidates-use-ai-during-coding-tests/));
  that says nothing about the design round. Ask the recruiter in writing, and unless told otherwise assume no
  assistant, notes generator or second screen. Undisclosed use can end the process, and it collapses at the first
  "why?" anyway.
- **Camera at eye level, good audio**, close other notifications. Audio quality matters more than
  video quality for how fluent you seem.
- **Ask before taking long pauses**: "Give me 30 seconds to think about the partitioning key."
  Explicit, bounded silence is fine; unexplained silence is not.

## The last five minutes

The last five minutes are disproportionately memorable. Interviewers often write up notes
immediately afterward, and recency bias is real.

1. **Summarize** in under a minute: shape of the design, two or three key decisions, the biggest
   risk. "We have a stateless API tier with regional range-based ID allocation, a cache-aside
   cache in front of a replicated key-value store, and an async click log feeding pre-aggregated
   counters. The key trade-off is eventual consistency on analytics in exchange for keeping
   redirects off the analytics write path. The biggest risk is hot keys on viral links."
2. **Name what you'd do next.** "With more time I'd design abuse prevention and look at the cost of
   cross-region replication." This shows you know where the design is incomplete.
3. **Don't start a new topic** at 0:43. A half-explained new component leaves a worse impression
   than a clean summary.
4. **Ask a real question** if time is offered: about the team's actual systems, what makes design
   hard there, how they handle a problem similar to the one you just designed. This is a final
   signal of genuine engineering curiosity.

## Practice drills

- **The 90-second requirements drill.** Take any prompt from the [Question Bank](question-bank.md)
  and produce functional, non-functional and out-of-scope lists in 90 seconds.
- **The "so what" drill.** Do an estimate and force yourself to write one sentence starting with
  "This means..." Use the [Estimation Calculator](../labs/estimation-calculator.md) to check numbers.
- **The transition drill.** Record yourself doing a full mock and count how many times the phase
  changed without an announcement.
- **The pushback drill.** Have a partner challenge every decision you make with "why not the
  other option?" until defending or updating feels natural.
- **Read the [annotated mock](mock-interview.md)** and identify each phase boundary and phrase.

!!! tip "Principal's lens"
    The playbook's phases map one-to-one onto a good design doc: context and requirements,
    capacity plan, interface, architecture, detailed design, risks and rollout. Engineers who are
    effective at staff level run every design conversation this way, including the five-minute
    hallway version. If you practice the playbook only for interviews, you will forget it; if you
    use it in your next real design review, it will stick. See
    [Thinking Like a Staff+ Architect](staff-principal.md).

## Check yourself

??? question "You're at minute 9 and still clarifying requirements. What do you do?"
    Stop asking. State the remaining assumptions yourself ("I'll assume global users, 99.99% on
    reads, and eventual consistency for feeds"), ask the interviewer to object if they disagree,
    and move straight to a 2–3 minute estimate. Requirements you assume out loud count nearly as
    much as requirements you asked about.

??? question "The interviewer says 'what if this needs to be strongly consistent?' about a component you made eventually consistent. How do you respond?"
    Treat it as a requirement change, not an accusation. Restate the new requirement, say what it
    costs (a quorum or leader-based write path, higher latency, lower availability during network
    partitions), adjust the design, and note whether it should apply to all data or just the
    subset that truly needs it.

??? question "Why end estimation with a 'so what' sentence?"
    Because the purpose of estimation is to make decisions. Numbers that don't change the design
    use up four minutes and earn little signal. The "so what" makes your reasoning explicit and
    gives the interviewer something to evaluate.

??? question "How many deep dives should you aim for in a 45-minute interview?"
    Two, of about seven minutes each. One is acceptable if it is genuinely deep and the
    interviewer led it. Three usually means none of them went deep enough.

??? question "What's the best response to a question about a technology you've never used?"
    Reason from first principles about how it likely works, bound the uncertainty, and say what you'd
    verify. Never bluff; interviewers commonly follow up specifically to test familiarity.
