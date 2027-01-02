# System Design Mastery

A principal-architect-grade, hands-on curriculum for system design, published as a static site with
[MkDocs Material](https://squidfunk.github.io/mkdocs-material/) and GitHub Pages.

**What's inside**

| Section | Contents |
|---|---|
| Start Here | Orientation, 4 learning paths (12-week plan, 28-module course track, 4-week sprint, Staff+), a 5-stage roadmap with exit tests, the design framework |
| Foundations | Fundamentals (HLD vs LLD, requirements, the -ilities), the 1-to-1M-users scaling journey, latency numbers, estimation, availability & SLOs, networking, API design, queueing theory |
| Building Blocks | Load balancing, CDN, caching, relational & NoSQL databases, replication, partitioning, messaging, search, object storage, rate limiting, ID generation, probabilistic data structures, gateways & service mesh, geospatial indexing, distributed locks |
| Distributed Systems | CAP/PACELC, consistency models, clocks, consensus (Paxos/Raft), distributed transactions, failure modes, CRDTs |
| Patterns | Microservices & DDD, event-driven/CQRS/event sourcing, resilience, multi-region & cells, data pipelines, multi-tenancy, serverless & edge |
| Operations | Observability, SRE, deployment, capacity & cost, security |
| Case Studies | 60 full designs with estimates, APIs, data models, deep dives, failure tables |
| Papers | GFS/MapReduce, Bigtable, Dynamo, Cassandra, Spanner, Kafka, Chubby/ZooKeeper, Borg, TAO/Memcache, Aurora, Raft, Percolator, Dremel, Zanzibar |
| Real World | Netflix, Uber, Discord, Stripe, Amazon, Shopify, WhatsApp, Figma, Slack, LinkedIn, Airbnb, Cloudflare |
| Interview | 45-minute playbook, level signals, trade-offs, mistakes, 100+ questions, mock transcript, Staff+ thinking |
| Labs | 23 interactive simulations (consistent hashing, queueing, load balancing, rate limiting, cache eviction, quorums, Raft, Bloom filters, availability, estimation, retry storms, geohash, logical clocks, tail latency & hedging, sharding & hot keys, autoscaling, LSM-tree compaction, gossip & failure detection, CRDTs, replication lag, 2PC vs sagas, message retries, HNSW vector search) |
| Practice & Reference | 12-week study plan, spaced-repetition flashcards, progress tracker, glossary, resources, cheat sheet |

## Run locally

```bash
python -m venv .venv
# Windows: .venv\Scripts\activate    macOS/Linux: source .venv/bin/activate
pip install -r requirements.txt
mkdocs serve            # http://127.0.0.1:8000
mkdocs build --strict   # what CI runs
```

## Deploy to GitHub Pages

1. Create an empty repository on GitHub (for example `system-design-mastery`).
2. Push this repo:
   ```bash
   git remote add origin https://github.com/<you>/system-design-mastery.git
   git push -u origin main
   ```
3. In the repository: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
4. The workflow in `.github/workflows/deploy.yml` builds with `mkdocs build --strict` and publishes to
   `https://<you>.github.io/system-design-mastery/`.

## Contributing / writing new pages

Read [STYLE_GUIDE.md](STYLE_GUIDE.md) first: it defines the page templates, the Mermaid rules that keep
diagrams rendering, the shared estimation constants, and how interactive labs are built.
Add every new page to `nav:` in `mkdocs.yml`, then run `python scripts/sync_progress_pages.py` so the progress tracker
lists it (CI fails if you forget).
