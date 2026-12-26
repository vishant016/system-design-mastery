# Reference

!!! abstract "In one minute"
    This section is the part of the site you keep open in a second tab. The **Glossary** defines
    200+ terms in one to three sentences each and points to the page that explains them properly.
    **Resources** is a curated, opinionated list of books, free courses, papers, blogs and talks,
    with a 20-hour fast path. The **One-Page Cheat Sheet** compresses the numbers, selectors and
    trade-offs you need in an interview onto a single printable page.

## How to use this section

The rest of the site teaches; this section helps you *retrieve*. Three habits make it useful:

- **When a term feels fuzzy, look it up immediately.** System design vocabulary is overloaded:
  "partition" means a shard of data or a network split, "consistency" means something different in
  ACID than in CAP, and "eventual" hides a dozen guarantees. The glossary uses the same definitions
  as every other page on this site, so you can trust that "linearizable" means the same thing in a
  case study as in [Consistency Models](../distributed/consistency-models.md).
- **Before every mock interview, read the cheat sheet once.** It takes five minutes and loads the
  estimation constants, latency numbers and building-block selector into working memory. Print it,
  then try to redraw it from memory every few weeks; the gaps you find belong on your
  [gap list](../practice/index.md).
- **When a gap needs depth, go to Resources rather than a search engine.** The list is short on
  purpose. Every entry is something a principal engineer would actually recommend, with a note on
  why it is worth your time and which chapters matter most.

<div class="grid cards" markdown>

-   :material-book-alphabet:{ .lg .middle } **Glossary**

    ---

    200+ terms from ACID to Zipf distribution, each with a short definition and a link to the
    page where it is explained in depth.

    [:octicons-arrow-right-24: Read](glossary.md)

-   :material-bookshelf:{ .lg .middle } **Resources**

    ---

    Books, free courses, papers, engineering blogs and talks, organized by category, plus a
    "20 hours only" path.

    [:octicons-arrow-right-24: Read](resources.md)

-   :material-file-table-outline:{ .lg .middle } **One-Page Cheat Sheet**

    ---

    Estimation constants, latency and availability tables, the framework, a building-block
    selector, consistency models, database matrix and the top 20 trade-offs on one page.

    [:octicons-arrow-right-24: Read](cheatsheet.md)

</div>

## Related quick-reference pages elsewhere

Some reference-style material lives next to the topic it supports:

| If you need | Go to |
|---|---|
| Latency numbers with the reasoning behind them | [Latency Numbers](../foundations/latency-numbers.md) |
| Worked estimation examples | [Back-of-the-Envelope Estimation](../foundations/estimation.md) |
| Interview-oriented trade-off pairs with sample phrasing | [Trade-off Cheat Sheet](../interview/tradeoffs-cheatsheet.md) |
| A bank of prompts to practice on | [Question Bank](../interview/question-bank.md) |
| Spaced-repetition review of facts | [Flashcards](../practice/flashcards.md) |

!!! tip "Principal's lens"
    A glossary is also a communication tool. In design reviews, many long arguments turn out to be
    two people using one word for two things ("consistent", "real-time", "available"). Strong
    architects pin definitions down early: "by consistent here I mean read-your-writes for the
    author, not linearizable for everyone." Use the glossary definitions as your default, and say
    so when you deviate.
