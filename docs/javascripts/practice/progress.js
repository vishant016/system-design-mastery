/* Practice: progress tracker over every page in the site navigation, stored in localStorage. */
(function () {
  "use strict";

  /* CORE-BEGIN */
  // Mirrors the nav in mkdocs.yml, in roadmap order: [section, title, source path]
  var PAGES = [
    ["Start Here", "Start Here overview", "start/index.md"],
    ["Start Here", "Learning Roadmap", "start/roadmap.md"],
    ["Start Here", "The Design Framework", "start/framework.md"],
    ["Start Here", "Course Track: 28 Modules", "start/course-track.md"],
    ["Foundations", "Foundations overview", "foundations/index.md"],
    ["Foundations", "System Design Fundamentals", "foundations/core-concepts.md"],
    ["Foundations", "From 1 to 1 Million Users", "foundations/scaling-journey.md"],
    ["Foundations", "Latency Numbers", "foundations/latency-numbers.md"],
    ["Foundations", "Back-of-the-Envelope Estimation", "foundations/estimation.md"],
    ["Foundations", "Availability, SLIs, SLOs & SLAs", "foundations/availability-slos.md"],
    ["Foundations", "Networking for Architects", "foundations/networking.md"],
    ["Foundations", "API Design", "foundations/api-design.md"],
    ["Foundations", "Concurrency & Queueing Theory", "foundations/concurrency-queueing.md"],
    ["Building Blocks", "Building Blocks overview", "building-blocks/index.md"],
    ["Building Blocks", "Load Balancing", "building-blocks/load-balancing.md"],
    ["Building Blocks", "CDN & Edge", "building-blocks/cdn.md"],
    ["Building Blocks", "Caching", "building-blocks/caching.md"],
    ["Building Blocks", "Relational Databases & Storage Engines", "building-blocks/databases-relational.md"],
    ["Building Blocks", "NoSQL Databases", "building-blocks/databases-nosql.md"],
    ["Building Blocks", "Replication", "building-blocks/replication.md"],
    ["Building Blocks", "Partitioning & Consistent Hashing", "building-blocks/partitioning.md"],
    ["Building Blocks", "Queues, Pub/Sub & Logs", "building-blocks/messaging.md"],
    ["Building Blocks", "Search & Inverted Indexes", "building-blocks/search.md"],
    ["Building Blocks", "Object & Blob Storage", "building-blocks/object-storage.md"],
    ["Building Blocks", "Rate Limiting", "building-blocks/rate-limiting.md"],
    ["Building Blocks", "Unique ID Generation", "building-blocks/id-generation.md"],
    ["Building Blocks", "Probabilistic Data Structures", "building-blocks/probabilistic.md"],
    ["Building Blocks", "API Gateway, Service Discovery & Mesh", "building-blocks/gateway-discovery.md"],
    ["Building Blocks", "Geospatial Indexing", "building-blocks/geospatial.md"],
    ["Building Blocks", "Distributed Locks & Leases", "building-blocks/distributed-locks.md"],
    ["Distributed Systems", "Distributed Systems overview", "distributed/index.md"],
    ["Distributed Systems", "CAP & PACELC", "distributed/cap-pacelc.md"],
    ["Distributed Systems", "Consistency Models", "distributed/consistency-models.md"],
    ["Distributed Systems", "Time, Clocks & Ordering", "distributed/time-clocks.md"],
    ["Distributed Systems", "Consensus (Paxos, Raft)", "distributed/consensus.md"],
    ["Distributed Systems", "Distributed Transactions", "distributed/distributed-transactions.md"],
    ["Distributed Systems", "Failure Modes & Detection", "distributed/failure-modes.md"],
    ["Distributed Systems", "CRDTs & Conflict Resolution", "distributed/crdts.md"],
    ["Patterns", "Patterns overview", "patterns/index.md"],
    ["Patterns", "Monoliths, Microservices & DDD", "patterns/microservices.md"],
    ["Patterns", "Event-Driven, CQRS & Event Sourcing", "patterns/event-driven.md"],
    ["Patterns", "Resilience Patterns", "patterns/resilience.md"],
    ["Patterns", "Multi-Region & Cell-Based Architecture", "patterns/multi-region-cells.md"],
    ["Patterns", "Data Pipelines (Batch & Streaming)", "patterns/data-pipelines.md"],
    ["Patterns", "Multi-Tenancy (SaaS Architecture)", "patterns/multi-tenancy.md"],
    ["Patterns", "Serverless & Edge Computing", "patterns/serverless-edge.md"],
    ["Operations", "Operations overview", "operations/index.md"],
    ["Operations", "Observability", "operations/observability.md"],
    ["Operations", "SRE Practices", "operations/sre.md"],
    ["Operations", "Deployment & Release Engineering", "operations/deployment.md"],
    ["Operations", "Capacity, Performance & Cost", "operations/capacity-cost.md"],
    ["Operations", "Security Architecture", "operations/security.md"],
    ["Case Studies", "Case Studies overview", "case-studies/index.md"],
    ["Case Studies", "URL Shortener", "case-studies/url-shortener.md"],
    ["Case Studies", "Pastebin", "case-studies/pastebin.md"],
    ["Case Studies", "Distributed Rate Limiter", "case-studies/rate-limiter.md"],
    ["Case Studies", "Key-Value Store", "case-studies/key-value-store.md"],
    ["Case Studies", "Unique ID Generator", "case-studies/unique-id-generator.md"],
    ["Case Studies", "Web Crawler", "case-studies/web-crawler.md"],
    ["Case Studies", "Notification System", "case-studies/notification-system.md"],
    ["Case Studies", "News Feed", "case-studies/news-feed.md"],
    ["Case Studies", "Social Graph Service (TAO-like)", "case-studies/social-graph.md"],
    ["Case Studies", "Chat System", "case-studies/chat-system.md"],
    ["Case Studies", "Community Chat (Discord-like)", "case-studies/community-chat.md"],
    ["Case Studies", "Video Streaming Platform", "case-studies/video-streaming.md"],
    ["Case Studies", "File Sync & Storage", "case-studies/file-sync.md"],
    ["Case Studies", "Search Autocomplete", "case-studies/typeahead.md"],
    ["Case Studies", "Web Search Engine", "case-studies/search-engine.md"],
    ["Case Studies", "Collaborative Editor", "case-studies/collaborative-editor.md"],
    ["Case Studies", "Live Streaming & Live Comments", "case-studies/live-streaming.md"],
    ["Case Studies", "Photo Sharing (Instagram-like)", "case-studies/photo-sharing.md"],
    ["Case Studies", "Email Service", "case-studies/email-service.md"],
    ["Case Studies", "Calendar & Scheduling", "case-studies/calendar.md"],
    ["Case Studies", "Video Conferencing", "case-studies/video-conferencing.md"],
    ["Case Studies", "Multiplayer Game Backend", "case-studies/multiplayer-game.md"],
    ["Case Studies", "Comments & Voting (Reddit-like)", "case-studies/comments-voting.md"],
    ["Case Studies", "Ride Hailing", "case-studies/ride-hailing.md"],
    ["Case Studies", "Proximity Service", "case-studies/proximity-service.md"],
    ["Case Studies", "Maps & Navigation", "case-studies/maps-navigation.md"],
    ["Case Studies", "Food Delivery", "case-studies/food-delivery.md"],
    ["Case Studies", "Ticket Booking", "case-studies/ticket-booking.md"],
    ["Case Studies", "Hotel Reservation", "case-studies/hotel-reservation.md"],
    ["Case Studies", "E-commerce Checkout & Inventory", "case-studies/ecommerce-checkout.md"],
    ["Case Studies", "Payment System", "case-studies/payment-system.md"],
    ["Case Studies", "Digital Wallet", "case-studies/digital-wallet.md"],
    ["Case Studies", "Stock Exchange", "case-studies/stock-exchange.md"],
    ["Case Studies", "Fraud Detection", "case-studies/fraud-detection.md"],
    ["Case Studies", "Distributed Message Queue", "case-studies/distributed-message-queue.md"],
    ["Case Studies", "CDN (Content Delivery Network)", "case-studies/cdn.md"],
    ["Case Studies", "Global DNS Service", "case-studies/dns.md"],
    ["Case Studies", "Distributed Cache", "case-studies/distributed-cache.md"],
    ["Case Studies", "Distributed Counter", "case-studies/distributed-counter.md"],
    ["Case Studies", "Distributed Lock Service", "case-studies/lock-service.md"],
    ["Case Studies", "Object Store (S3-like)", "case-studies/object-store.md"],
    ["Case Studies", "Distributed Job Scheduler", "case-studies/job-scheduler.md"],
    ["Case Studies", "Feature Flags & Config Service", "case-studies/feature-flags.md"],
    ["Case Studies", "CI/CD Platform", "case-studies/ci-cd-platform.md"],
    ["Case Studies", "Online Code Judge", "case-studies/code-judge.md"],
    ["Case Studies", "Workflow Orchestration Engine", "case-studies/workflow-engine.md"],
    ["Case Studies", "Container Orchestrator", "case-studies/container-orchestrator.md"],
    ["Case Studies", "Metrics & Monitoring", "case-studies/metrics-monitoring.md"],
    ["Case Studies", "Distributed Logging Platform", "case-studies/logging-platform.md"],
    ["Case Studies", "Distributed Tracing", "case-studies/distributed-tracing.md"],
    ["Case Studies", "Authentication & SSO", "case-studies/auth-sso.md"],
    ["Case Studies", "Authorization Service", "case-studies/authorization-service.md"],
    ["Case Studies", "Leaderboard & Top-K", "case-studies/leaderboard-top-k.md"],
    ["Case Studies", "Ad Click Aggregation", "case-studies/ad-click-aggregation.md"],
    ["Case Studies", "LLM Inference Platform", "case-studies/llm-serving.md"],
    ["Case Studies", "Recommendation System", "case-studies/recommendation-system.md"],
    ["Case Studies", "RAG & Vector Search Platform", "case-studies/rag-platform.md"],
    ["Case Studies", "Vector Database", "case-studies/vector-database.md"],
    ["Case Studies", "Experimentation (A/B) Platform", "case-studies/experimentation-platform.md"],
    ["Case Studies", "Data Lakehouse", "case-studies/data-lakehouse.md"],
    ["Papers", "Papers overview", "papers/index.md"],
    ["Papers", "GFS & MapReduce", "papers/gfs-mapreduce.md"],
    ["Papers", "Bigtable", "papers/bigtable.md"],
    ["Papers", "Dynamo", "papers/dynamo.md"],
    ["Papers", "Cassandra", "papers/cassandra.md"],
    ["Papers", "Spanner", "papers/spanner.md"],
    ["Papers", "Kafka", "papers/kafka.md"],
    ["Papers", "Chubby & ZooKeeper", "papers/chubby-zookeeper.md"],
    ["Papers", "Borg", "papers/borg.md"],
    ["Papers", "TAO & Memcache at Facebook", "papers/tao-memcache.md"],
    ["Papers", "Aurora", "papers/aurora.md"],
    ["Papers", "Raft", "papers/raft.md"],
    ["Papers", "Percolator", "papers/percolator.md"],
    ["Papers", "Dremel", "papers/dremel.md"],
    ["Papers", "Zanzibar", "papers/zanzibar.md"],
    ["Real World", "Real World overview", "real-world/index.md"],
    ["Real World", "Netflix", "real-world/netflix.md"],
    ["Real World", "Uber", "real-world/uber.md"],
    ["Real World", "Discord", "real-world/discord.md"],
    ["Real World", "Stripe", "real-world/stripe.md"],
    ["Real World", "Amazon Builders' Library", "real-world/amazon.md"],
    ["Real World", "Shopify", "real-world/shopify.md"],
    ["Real World", "WhatsApp", "real-world/whatsapp.md"],
    ["Real World", "Figma", "real-world/figma.md"],
    ["Real World", "Slack", "real-world/slack.md"],
    ["Real World", "LinkedIn", "real-world/linkedin.md"],
    ["Real World", "Airbnb", "real-world/airbnb.md"],
    ["Real World", "Cloudflare", "real-world/cloudflare.md"],
    ["Interview", "Interview overview", "interview/index.md"],
    ["Interview", "The 45-Minute Playbook", "interview/playbook.md"],
    ["Interview", "Signals by Level", "interview/level-signals.md"],
    ["Interview", "Trade-off Cheat Sheet", "interview/tradeoffs-cheatsheet.md"],
    ["Interview", "Common Mistakes", "interview/common-mistakes.md"],
    ["Interview", "Question Bank", "interview/question-bank.md"],
    ["Interview", "Mock Interview Transcript", "interview/mock-interview.md"],
    ["Interview", "Thinking Like a Staff+ Architect", "interview/staff-principal.md"],
    ["Labs", "Labs overview", "labs/index.md"],
    ["Labs", "Consistent Hashing", "labs/consistent-hashing.md"],
    ["Labs", "Estimation Calculator", "labs/estimation-calculator.md"],
    ["Labs", "Availability Calculator", "labs/availability.md"],
    ["Labs", "Queueing & Latency", "labs/queueing.md"],
    ["Labs", "Load Balancer Algorithms", "labs/load-balancer.md"],
    ["Labs", "Rate Limiter Algorithms", "labs/rate-limiter.md"],
    ["Labs", "Cache Eviction", "labs/cache-eviction.md"],
    ["Labs", "Quorum Explorer", "labs/quorum.md"],
    ["Labs", "Raft Leader Election", "labs/raft.md"],
    ["Labs", "Bloom Filter", "labs/bloom-filter.md"],
    ["Labs", "Retry Storms & Circuit Breakers", "labs/retry-storm.md"],
    ["Labs", "Geohash Explorer", "labs/geohash.md"],
    ["Labs", "Logical Clocks", "labs/logical-clocks.md"],
    ["Labs", "Tail Latency & Hedging", "labs/tail-latency.md"],
    ["Labs", "Sharding & Hot Keys", "labs/sharding.md"],
    ["Labs", "Autoscaling", "labs/autoscaling.md"],
    ["Labs", "LSM-Tree Compaction", "labs/lsm-tree.md"],
    ["Labs", "Gossip & Failure Detection", "labs/gossip.md"],
    ["Labs", "CRDT Playground", "labs/crdt.md"],
    ["Labs", "Replication Lag & Read-Your-Writes", "labs/replication-lag.md"],
    ["Labs", "Two-Phase Commit vs Sagas", "labs/two-phase-commit.md"],
    ["Labs", "Message Retries & Dead Letters", "labs/message-retries.md"],
    ["Labs", "Vector Search (HNSW)", "labs/vector-search.md"],
    ["Practice", "Practice overview", "practice/index.md"],
    ["Practice", "Flashcards", "practice/flashcards.md"],
    ["Reference", "Reference overview", "reference/index.md"],
    ["Reference", "Glossary", "reference/glossary.md"],
    ["Reference", "Resources", "reference/resources.md"],
    ["Reference", "One-Page Cheat Sheet", "reference/cheatsheet.md"]
  ];

  // Source path -> URL relative to /practice/progress/ (MkDocs directory-style URLs).
  function pageUrl(path) {
    var p = path.replace(/\.md$/, "");
    if (p === "index") return "../../";
    if (/\/index$/.test(p)) p = p.slice(0, -"index".length);
    else p += "/";
    return "../../" + p;
  }
  function sections() {
    var out = [];
    PAGES.forEach(function (pg) { if (out.indexOf(pg[0]) < 0) out.push(pg[0]); });
    return out;
  }
  function progressOf(done, list) {
    var n = 0;
    list.forEach(function (pg) { if (done[pg[2]]) n++; });
    return { done: n, total: list.length, pct: list.length ? n / list.length : 0 };
  }
  function nextUp(done) {
    for (var i = 0; i < PAGES.length; i++) if (!done[PAGES[i][2]]) return PAGES[i];
    return null;
  }
  // Accepts {done: [paths]} or a plain array of paths; ignores unknown paths.
  function parseImport(text) {
    var data = JSON.parse(text), list = Array.isArray(data) ? data : (data && data.done);
    if (!Array.isArray(list)) throw new Error("Expected {\"done\": [ ... ]}");
    var known = {}, out = {};
    PAGES.forEach(function (pg) { known[pg[2]] = 1; });
    list.forEach(function (p) { if (typeof p === "string" && known[p]) out[p] = true; });
    return out;
  }
  function exportJson(done) {
    return JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), done: PAGES.map(function (p) { return p[2]; }).filter(function (p) { return done[p]; }) }, null, 2);
  }
  /* CORE-END */

  if (typeof window === "undefined" || !window.SDLab) return;
  var S = window.SDLab;

  S.onReady("lab-progress", function (root) {
    S.injectStyle("sd-style-progress", [
      "#lab-progress .pg-bar{height:.6rem;border-radius:4px;background:var(--md-default-fg-color--lightest);overflow:hidden;}",
      "#lab-progress .pg-fill{height:100%;background:var(--md-accent-fg-color);transition:width .2s;}",
      "#lab-progress .pg-overall .pg-bar{height:1rem;}",
      "#lab-progress .pg-next{border-left:4px solid var(--md-accent-fg-color);padding:.5rem .8rem;margin:.6rem 0;background:var(--md-default-bg-color);border-radius:4px;}",
      "#lab-progress .pg-sec{border:1px solid var(--md-default-fg-color--lightest);border-radius:8px;margin:.5rem 0;background:var(--md-default-bg-color);}",
      "#lab-progress .pg-sec summary{cursor:pointer;padding:.5rem .8rem;display:grid;grid-template-columns:minmax(8rem,1fr) minmax(5rem,2fr) 4.5rem;gap:.8rem;align-items:center;}",
      "#lab-progress .pg-sec ul{list-style:none;margin:0;padding:.2rem .8rem .6rem 1rem;columns:2 260px;}",
      "#lab-progress .pg-sec li{margin:.15rem 0;break-inside:avoid;}",
      "#lab-progress .pg-sec li label{cursor:pointer;}",
      "#lab-progress .pg-done a{text-decoration:line-through;opacity:.7;}",
      "#lab-progress textarea{width:100%;box-sizing:border-box;min-height:7rem;font-family:var(--md-code-font-family);font-size:.65rem;background:var(--md-default-bg-color);color:var(--md-default-fg-color);border:1px solid var(--md-default-fg-color--lighter);border-radius:4px;padding:.4rem;}",
      "#lab-progress .pg-count{text-align:right;font-family:var(--md-code-font-family);}"
    ].join("\n"));

    var store = S.store("progress-v1");
    var done = store.get({}) || {};
    var openSecs = {};

    var overall = S.el("div", { class: "pg-overall" });
    var next = S.el("div", { class: "pg-next", "aria-live": "polite" });
    var list = S.el("div");
    var io = S.el("textarea", { "aria-label": "Progress JSON for export or import", placeholder: "Click Export to get your progress as JSON, or paste JSON here and click Import." });
    var msg = S.el("span", { role: "status" });
    var ioCtl = S.el("div", { class: "sd-controls" }, [
      S.button("Export", function () { io.value = exportJson(done); io.select(); msg.textContent = "Copied into the box below. Save it somewhere safe."; }),
      S.button("Import", function () {
        try {
          var parsed = parseImport(io.value);
          done = parsed; store.set(done); render();
          msg.textContent = "Imported " + Object.keys(parsed).length + " completed pages.";
        } catch (e) { msg.textContent = "Import failed: " + e.message; }
      }, "sd-secondary"),
      S.button("Reset", function () {
        if (!window.confirm("Clear all progress? Export first if you want a backup.")) return;
        done = {}; store.set(done); render(); msg.textContent = "Progress cleared.";
      }, "sd-secondary"),
      msg
    ]);

    root.appendChild(overall);
    root.appendChild(next);
    root.appendChild(list);
    root.appendChild(S.el("h4", { text: "Back up or move your progress" }));
    root.appendChild(ioCtl);
    root.appendChild(io);

    function bar(pct) {
      return S.el("div", { class: "pg-bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(Math.round(pct * 100)) },
        S.el("div", { class: "pg-fill", style: "width:" + (pct * 100).toFixed(1) + "%" }));
    }

    function render() {
      var all = progressOf(done, PAGES);
      while (overall.firstChild) overall.removeChild(overall.firstChild);
      overall.appendChild(S.el("div", { class: "sd-grid" }, [
        S.el("div", { class: "sd-stat" }, [S.el("div", { class: "sd-stat-label", text: "Overall" }), S.el("div", { class: "sd-stat-value", text: Math.round(all.pct * 100) + "%" })]),
        S.el("div", { class: "sd-stat" }, [S.el("div", { class: "sd-stat-label", text: "Pages completed" }), S.el("div", { class: "sd-stat-value", text: all.done + " / " + all.total })]),
        S.el("div", { class: "sd-stat" }, [S.el("div", { class: "sd-stat-label", text: "Sections finished" }), S.el("div", { class: "sd-stat-value",
          text: sections().filter(function (s) { var p = progressOf(done, PAGES.filter(function (x) { return x[0] === s; })); return p.done === p.total; }).length + " / " + sections().length })])
      ]));
      overall.appendChild(bar(all.pct));

      while (next.firstChild) next.removeChild(next.firstChild);
      var nu = nextUp(done);
      if (nu) next.appendChild(S.el("span", {}, ["Next up: ", S.el("a", { href: pageUrl(nu[2]), text: nu[1] }), " (" + nu[0] + ")"]));
      else next.appendChild(S.el("span", { text: "Every page is checked off. Now teach it: run a mock interview or write your own case study." }));

      while (list.firstChild) list.removeChild(list.firstChild);
      sections().forEach(function (sec) {
        var pages = PAGES.filter(function (p) { return p[0] === sec; }), pr = progressOf(done, pages);
        var det = S.el("details", { class: "pg-sec" });
        if (openSecs[sec] || (nu && nu[0] === sec && openSecs[sec] === undefined)) det.setAttribute("open", "");
        det.addEventListener("toggle", function () { openSecs[sec] = det.open; });
        det.appendChild(S.el("summary", {}, [S.el("strong", { text: sec }), bar(pr.pct), S.el("span", { class: "pg-count", text: pr.done + "/" + pr.total })]));
        var ul = S.el("ul");
        pages.forEach(function (p) {
          var cb = S.el("input", { type: "checkbox", checked: !!done[p[2]], "aria-label": "Mark " + p[1] + " as done" });
          cb.addEventListener("change", function () {
            if (cb.checked) done[p[2]] = true; else delete done[p[2]];
            store.set(done);
            openSecs[sec] = true;
            render();
          });
          ul.appendChild(S.el("li", { class: done[p[2]] ? "pg-done" : "" }, [S.el("label", {}, [cb, " "]), S.el("a", { href: pageUrl(p[2]), text: p[1] })]));
        });
        det.appendChild(ul);
        list.appendChild(det);
      });
    }

    render();
  });
})();
