# Flashcards

!!! abstract "In one minute"
    Over 440 cards cover the facts, mechanisms and numbers a principal engineer recalls instantly in a design
    review: foundations, building blocks, databases, distributed systems, patterns, operations, security, case study
    insights and numbers to know. The deck uses the **Leitner system**: cards you know move to boxes you review less
    often, and cards you miss go back to box 1. Ten minutes a day beats a weekend of cramming. Progress is saved in
    this browser only.

## How to use it

1. Pick a deck (all cards, or one category).
2. Read the question and **answer it out loud or in your head before flipping**. Retrieval is what builds memory;
   reading the answer first only builds familiarity.
3. Flip with the button, a click on the card, or ++space++.
4. Grade yourself honestly: **Got it** (++2++ or ++g++) if your answer contained the key mechanism or number,
   **Again** (++1++ or ++a++) if it did not. Partial credit is "Again".
5. Stop when the deck says you are caught up. Come back tomorrow.

<div class="sd-lab" id="lab-flashcards"></div>

## The Leitner method

The Leitner system is a paper-and-box form of spaced repetition. Every card lives in one of five boxes, and higher
boxes are reviewed less often:

| Box | Reviewed again after | Meaning |
|---|---|---|
| 1 | the same session | new or recently missed |
| 2 | 1 day | recalled once |
| 3 | 3 days | recalled twice in a row |
| 4 | 7 days | getting stable |
| 5 | 14 days | mastered; still reviewed so it stays that way |

Answering correctly moves a card up one box; missing it sends it back to box 1, wherever it was. Missed cards also
reappear a few cards later in the same session. The effect is that your time goes to the cards you do not know yet,
while the ones you know are refreshed just before you would forget them.

!!! tip "Make the cards work harder"
    - **Explain the "why" before flipping.** For "Why does Raft require a majority?", a strong answer is not just
      "for safety" but "any two majorities overlap, so ...". Grade yourself on the mechanism.
    - **Attach a number.** Many answers include an order of magnitude. If you remember the idea but not the number,
      press *Again*; in interviews the number is what makes the answer credible.
    - **Connect to a design.** After a correct answer, name one case study where the fact matters (for example,
      Bloom filters in the [web crawler](../case-studies/web-crawler.md)).
    - **Pair with the labs.** Cards on rate limiting, caching, quorums, Raft, Bloom filters, hedged requests,
      hot keys, autoscaling, LSM compaction, gossip, CRDTs, replication lag, two-phase commit, message retries
      and vector search have matching
      [interactive labs](../labs/index.md) where you can see the behavior instead of memorizing it.

## Notes

- Progress is stored in your browser's `localStorage` under a key starting with `sdm:`. Clearing site data, using a
  private window or switching browsers starts fresh. *Reset progress* clears it deliberately.
- Cards are identified by their question text, so if a card's wording is improved in a later version of the site,
  that card starts again as new.
- Use the [progress tracker](progress.md) to track which pages you have studied, and the
  [learning roadmap](../start/roadmap.md) to decide what to read next.
