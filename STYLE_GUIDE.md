# System Design Mastery — Author Style Guide

This site is a self-study curriculum that should take a solid mid-level engineer to the level of a
**principal architect at a large-scale tech company**. Every page is written as if by a principal
engineer who has run these systems in production and interviewed hundreds of candidates: precise,
opinionated about trade-offs, quantitative, honest about failure modes, and never hand-wavy.

The site is built with **MkDocs Material** (`mkdocs build --strict` must pass). All content lives under
`docs/`. The full page list is the `nav:` in `mkdocs.yml` — only link to pages that appear there.

---

## 1. Voice and quality bar

- **Teach mechanisms, not buzzwords.** Don't say "use Kafka for scalability"; explain *why* an
  append-only partitioned log scales (sequential I/O, partition parallelism, consumer-managed offsets)
  and what it costs (ordering only per partition, rebalancing pauses, retention sizing).
- **Every recommendation names its trade-off.** "X, because Y; the cost is Z; switch to W when …".
- **Be quantitative.** Use real orders of magnitude (QPS, bytes, latency, $). Show estimation math.
  Prefer ranges and "roughly" over false precision. Never invent precise statistics about a specific
  company; if you cite a company number, it must be from a public source you link.
- **Failure first.** For every component ask: what happens when it is slow, down, partitioned,
  overloaded, or returns wrong data? What is the blast radius?
- **Evolution over perfection.** Show how a design changes from 1K → 1M → 1B users. Principal
  engineers design the migration path, not just the end state.
- **Original prose.** Write in your own words. Do not copy text from books, blogs or other
  repos. Short quotes (one sentence) with attribution are fine.
- **Accuracy over breadth.** If you are not sure a fact is true, leave it out or phrase it as
  general practice. Do not fabricate paper titles, authors, URLs, version numbers or quotes.
- Use second person ("you") and active voice. US English. No emojis in prose.
- Length: concept pages roughly 2,000–4,000 words; case studies 3,000–5,000 words. Dense is better
  than long — no filler intros like "In today's fast-paced world".

## 2. Page templates

### 2a. Concept page (foundations, building-blocks, distributed, patterns, operations)

```markdown
# <Title>

!!! abstract "In one minute"
    3–5 sentence summary: what it is, the core idea, the main trade-off, when you'd use it.

## Why it matters
## Core ideas            (multiple ### subsections, diagrams, tables)
## How it works under the hood
## Trade-offs            (at least one comparison table)
## Numbers to remember   (bullets or table; skip only if truly non-numeric)
## Failure modes and gotchas
## In the real world     (named systems/companies, each with a link to a primary source)

!!! tip "Principal's lens"
    What a staff/principal engineer thinks about here that a mid-level engineer misses:
    second-order effects, operability, cost, org/ownership, migration, reversibility.

## Interview angle       (how it shows up, what strong answers include, 3–5 sample questions)
## Check yourself        (4–6 collapsible Q&A, see §3)
## Further reading       (3–8 real links: papers, official docs, well-known engineering blogs)
```

### 2b. Case study page (case-studies/*)

```markdown
# Design <System>

!!! abstract "The problem in one minute"
## 1. Clarify the problem             (the questions you would ask, with the assumed answers)
## 2. Requirements                    (functional / non-functional / out of scope)
## 3. Back-of-the-envelope estimates  (show the arithmetic; QPS avg & peak, storage, bandwidth, memory)
## 4. API design                      (endpoints or RPCs with request/response sketches)
## 5. Data model                      (entities, keys, access patterns, store choice + why)
## 6. High-level design               (mermaid diagram + walkthrough of read and write paths)
## 7. Deep dives                      (2–4 hardest parts, each with options compared and a decision)
## 8. Scaling and evolution           (v1 → v2 → v3 as load grows 10x/100x; what breaks first)
## 9. Failure modes and mitigations   (table: failure | impact | detection | mitigation)
## 10. Trade-offs and alternatives
!!! tip "Principal's lens"
## 11. Interview follow-ups           (5–8 follow-up questions an interviewer would ask, with short answers in ??? blocks)
## References
```

### 2c. Paper / real-world page (papers/*, real-world/*)

```markdown
# <Paper or Company>
!!! abstract "Why read this"
## Context — the problem they faced (year, scale, constraints)
## Key ideas / architecture (with a diagram)
## What was clever
## What they got wrong or what changed later (if publicly documented)
## Lessons you can reuse          (numbered, each one actionable)
## Where it shows up in interviews
## Check yourself
## Sources                         (the paper / original posts — real URLs only)
```

### 2d. Section index pages (`<section>/index.md`)

A short orientation (300–800 words): what this section covers, why it matters, a suggested reading
order, and a grid of cards linking to every page in the section (see §3 "Grid cards").

## 3. Markdown toolbox (MkDocs Material features that are enabled)

**Admonitions** (4-space indented body):

```markdown
!!! note "Title"          !!! tip    !!! warning    !!! danger    !!! example    !!! info
    Body text.            !!! abstract   !!! question   !!! quote   !!! success   !!! failure
```

**Collapsible Q&A** — use for "Check yourself" and interview follow-ups:

```markdown
??? question "Why can't a 2-node cluster safely elect a leader after a partition?"
    Because neither side can form a majority (2 of 2) ...
```

**Content tabs** — great for comparing options or showing code in two languages:

```markdown
=== "Token bucket"
    Text...

=== "Sliding window"
    Text...
```

**Grid cards** (index pages and the home page):

```markdown
<div class="grid cards" markdown>

-   :material-scale-balance:{ .lg .middle } **Load Balancing**

    ---

    L4 vs L7, algorithms, health checks, global load balancing.

    [:octicons-arrow-right-24: Read](load-balancing.md)

</div>
```

**Math** — inline uses `\( ... \)`, display uses `$$ ... $$` on its own lines. A single `$` is just a
dollar sign (safe for prices like $0.023/GB). Example: `\( \lambda = 200 \)` and

```markdown
$$
L = \lambda W
$$
```

**Code**: fenced with a language (` ```python `, ` ```sql `, ` ```http `, ` ```json `, ` ```go `,
` ```java `, ` ```text `). Keep snippets short and illustrative (10–40 lines). Pseudocode is fine.

**Keyboard/marks**: `==highlight==`, `++ctrl+c++`, footnotes `[^1]`.

## 4. Diagrams (Mermaid) — follow these rules exactly

Use ` ```mermaid ` fences. Every case study needs at least one architecture diagram plus usually a
sequence diagram. Concept pages should have 1–3 diagrams. Rules that prevent render failures:

1. **Always quote node labels**: `LB["Load balancer (L7)"]`, never `LB[Load balancer (L7)]`.
2. Line breaks inside labels: `A["API server<br/>stateless"]`.
3. Never use a bare lowercase `end` as a node id or label word outside quotes. Never use `o` or `x`
   as the first letter right after `---`/`-->` without a space (they create circle/cross edges).
4. Edge labels: `A -->|"writes"| B`. Keep them short. No `;`, `#`, `{`, `}` in unquoted text.
5. Use `flowchart LR` or `flowchart TB` (not `graph`), `sequenceDiagram`, `stateDiagram-v2`,
   `erDiagram`. Avoid exotic diagram types (no `mindmap`, `timeline`, `block`, `architecture`, `C4`).
6. In `sequenceDiagram`, message text must not contain `;` or `#`. Use `participant A as Name`.
   `Note over A,B: text` is fine. Use `alt/else/end`, `loop/end`, `par/and/end` correctly closed.
7. Subgraphs: `subgraph R1["Region us-east"]` … `end`. Subgraph ids must not collide with node ids.
8. Keep each diagram under ~20 nodes. Two clear diagrams beat one spaghetti diagram.
9. In `erDiagram`, attribute types must be a single word (`string`, `bigint`, `timestamp`) and
   relationship labels quoted: `USER ||--o{ ORDER : "places"`.
10. In `stateDiagram-v2`, transition labels go after a colon: `Follower --> Candidate: election timeout`.

## 5. Links

- **Internal links** are relative paths to `.md` files that exist in the `nav` of `mkdocs.yml`,
  e.g. from `case-studies/chat-system.md` link `[consistent hashing](../building-blocks/partitioning.md)`.
  Anchors are optional; if you use one, it is the lowercase hyphenated heading text.
- **Cross-link generously**: case studies link to the building blocks and labs they use; concept
  pages link to the case studies and papers where they appear. Labs live at `../labs/<name>.md`.
- **External links** must be real, stable, canonical URLs you are confident exist (official docs,
  arXiv/ACM/USENIX/research.google paper pages, well-known engineering blogs). If unsure, use web
  search to confirm, or omit the link. Never invent URLs.

## 6. Canonical vocabulary (be consistent across pages)

- QPS (queries per second), RPS for HTTP requests, p50/p99/p999 latency, RPO/RTO, SLI/SLO/SLA.
- "Partition" = a shard of data; "network partition" = a network split. Say which one.
- "Leader/follower" (not master/slave). "Primary/replica" is fine for databases.
- Estimation constants (use these everywhere so numbers agree across pages):
  - 1 day ≈ 86,400 s ≈ **10^5 s** for estimation; 1 month ≈ 2.5 × 10^6 s; 1 year ≈ 3 × 10^7 s.
  - Peak ≈ 2–3× average unless stated. 1 million requests/day ≈ 12 RPS average.
  - Main memory reference ~100 ns; SSD random read ~16–100 µs; same-datacenter round trip
    ~0.5 ms; cross-continent round trip ~70–150 ms; disk seek ~2–10 ms.
  - A single modern server: ~10K–100K simple RPS for a cached key-value workload; a single
    well-indexed relational primary: ~5K–20K writes/s and tens of thousands of simple reads/s.

## 7. Interactive labs (pages in `docs/labs/` and `docs/practice/flashcards.md`, `progress.md`)

- Each lab page is Markdown (explanation, what to try, what to notice) plus a container:
  `<div class="sd-lab" id="lab-<name>"></div>`.
- Logic lives in `docs/javascripts/labs/<name>.js` (already registered in `mkdocs.yml`; do not edit
  `mkdocs.yml`). Plain ES2017+ JavaScript, no frameworks, no external libraries, no build step.
- Every script runs on every page, so it must no-op when its container is absent and must not
  pollute globals. Use the shared helper in `docs/javascripts/labs/common.js` (`SDLab.onReady(id, fn)`).
- Use shared classes from `docs/stylesheets/labs.css` (`.sd-controls`, `.sd-btn`, `.sd-stat`,
  `.sd-grid`, `.sd-canvas`, `.sd-table`, `.sd-log`). Lab-specific CSS must be injected by the
  script with selectors scoped under `#lab-<name>`. Use Material CSS variables
  (`var(--md-primary-fg-color)`, `var(--md-default-fg-color)`, `var(--md-default-bg-color)`,
  `var(--md-accent-fg-color)`) so dark mode works. Use SVG or `<canvas>` for visuals.
- Must work on mobile widths (≥ 360px) and be keyboard accessible (real `<button>`/`<input>`).
