/* Lab: load-balancing algorithms (random, round robin, least connections, power of two choices)
   on the same seeded Poisson arrival stream with heterogeneous servers. */
(function () {
  "use strict";

  /* ---------- pure core (no DOM) ---------- */

  var MEAN_SVC_MS = 10;
  var SLOW_SPEED = 0.35;
  var ALGS = [
    { id: "random", name: "Random", probes: "0" },
    { id: "rr", name: "Round robin", probes: "0 (shared counter)" },
    { id: "lc", name: "Least connections", probes: "S (all servers)" },
    { id: "p2c", name: "Power of two choices", probes: "2" }
  ];

  /* Every 5th server (index 0, 5, 10, ...) is slow when slow=true. */
  function makeSpeeds(S, slow) {
    var sp = [];
    for (var i = 0; i < S; i++) sp.push(slow && i % 5 === 0 ? SLOW_SPEED : 1);
    return sp;
  }

  /* Poisson arrivals at a rate giving the requested utilization of total capacity.
     work[i] ~ Exp(1); service time on server s = work * MEAN_SVC_MS / speed[s]. */
  function makeWorkload(n, utilization, speeds, rand) {
    var capPerMs = speeds.reduce(function (a, b) { return a + b; }, 0) / MEAN_SVC_MS;
    var lambda = utilization * capPerMs;
    var arrivals = new Float64Array(n), work = new Float64Array(n), t = 0;
    for (var i = 0; i < n; i++) {
      t += -Math.log(1 - rand()) / lambda;
      arrivals[i] = t;
      work[i] = -Math.log(1 - rand());
    }
    return { arrivals: arrivals, work: work, lambdaPerMs: lambda };
  }

  function quantileSorted(sorted, q) {
    var idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return sorted[idx];
  }

  /* Each server is a FIFO single worker. "Connections" = requests assigned and not yet finished.
     stalenessMs > 0: least-connections and P2C see a snapshot of counts refreshed every stalenessMs. */
  function runBalancer(alg, wl, speeds, rand, stalenessMs) {
    var S = speeds.length, n = wl.arrivals.length;
    var queues = [], heads = new Int32Array(S), lastFinish = new Float64Array(S);
    for (var s = 0; s < S; s++) queues.push([]);
    var snapshot = new Int32Array(S), nextRefresh = -1;
    var lat = new Float64Array(n), assigned = new Int32Array(S);
    var maxQueue = 0, rr = 0, t = 0;

    function live(k) {
      var q = queues[k], h = heads[k];
      while (h < q.length && q[h] <= t) h++;
      heads[k] = h;
      if (h > 4096) { queues[k] = q.slice(h); heads[k] = 0; return queues[k].length; }
      return q.length - h;
    }
    function seen(k) { return stalenessMs > 0 ? snapshot[k] : live(k); }

    for (var i = 0; i < n; i++) {
      t = wl.arrivals[i];
      if (stalenessMs > 0 && t >= nextRefresh) {
        for (var k = 0; k < S; k++) snapshot[k] = live(k);
        nextRefresh = t + stalenessMs;
      }
      var choice;
      if (alg === "random") {
        choice = Math.floor(rand() * S);
      } else if (alg === "rr") {
        choice = rr; rr = (rr + 1) % S;
      } else if (alg === "lc") {
        var off = Math.floor(rand() * S), best = -1, bestC = Infinity;
        for (var j = 0; j < S; j++) {
          var idx = (off + j) % S, c = seen(idx);
          if (c < bestC) { bestC = c; best = idx; }
        }
        choice = best;
      } else {
        var a = Math.floor(rand() * S);
        var b = S > 1 ? Math.floor(rand() * (S - 1)) : 0;
        if (S > 1 && b >= a) b++;
        choice = seen(b) < seen(a) ? b : a;
      }
      var svc = wl.work[i] * MEAN_SVC_MS / speeds[choice];
      var start = Math.max(t, lastFinish[choice]);
      var fin = start + svc;
      lastFinish[choice] = fin;
      queues[choice].push(fin);
      assigned[choice]++;
      lat[i] = fin - t;
      var qlen = live(choice);
      if (qlen > maxQueue) maxQueue = qlen;
    }
    var warm = Math.floor(n * 0.05);
    var kept = Array.prototype.slice.call(lat, warm).sort(function (x, y) { return x - y; });
    var sum = 0;
    for (var m = 0; m < kept.length; m++) sum += kept[m];
    var slowShare = 0;
    for (var z = 0; z < S; z++) if (speeds[z] < 1) slowShare += assigned[z];
    return {
      mean: sum / kept.length, p50: quantileSorted(kept, 0.5), p99: quantileSorted(kept, 0.99),
      p999: quantileSorted(kept, 0.999), maxQueue: maxQueue, assigned: assigned, slowShare: slowShare / n
    };
  }

  function runAll(opts, rngFactory) {
    var speeds = makeSpeeds(opts.servers, opts.slow);
    var wl = makeWorkload(opts.requests, opts.utilization, speeds, rngFactory(opts.seed));
    var out = {};
    ALGS.forEach(function (a, i) {
      out[a.id] = runBalancer(a.id, wl, speeds, rngFactory((opts.seed ^ 0x5bd1e995) + i * 7919), opts.stalenessMs || 0);
    });
    return { speeds: speeds, workload: wl, results: out };
  }

  var core = {
    MEAN_SVC_MS: MEAN_SVC_MS, SLOW_SPEED: SLOW_SPEED, ALGS: ALGS, makeSpeeds: makeSpeeds,
    makeWorkload: makeWorkload, runBalancer: runBalancer, runAll: runAll
  };
  if (typeof module === "object" && module && module.exports) module.exports = core;
  if (typeof document === "undefined" || typeof window === "undefined" || !window.SDLab) return;

  /* ---------- UI ---------- */
  var L = window.SDLab;
  var ID = "lab-load-balancer";
  var COLORS = { random: "#9e9e9e", rr: "#42a5f5", lc: "#66bb6a", p2c: "#ffa726" };

  L.injectStyle("sd-style-" + ID, [
    "#" + ID + " svg{color:var(--md-default-fg-color)}",
    "#" + ID + " .lb-axis{stroke:currentColor;stroke-opacity:.4}",
    "#" + ID + " .lb-grid{stroke:currentColor;stroke-opacity:.08}",
    "#" + ID + " .lb-text{fill:currentColor;font-size:10px;font-family:var(--md-code-font-family)}",
    "#" + ID + " .lb-label{fill:currentColor;font-size:11px}",
    "#" + ID + " .lb-caption{font-size:.65rem;opacity:.8;margin:.2rem 0 0}",
    "#" + ID + " .lb-swatch{display:inline-block;width:.8em;height:.8em;border-radius:2px;margin-right:.35em;vertical-align:-1px}",
    "#" + ID + " .lb-best{font-weight:700}",
    "#" + ID + " .lb-servers{display:flex;flex-wrap:wrap;gap:3px;margin:.3rem 0 .6rem}",
    "#" + ID + " .lb-srv{width:14px;height:14px;border-radius:3px;background:var(--md-primary-fg-color);opacity:.75}",
    "#" + ID + " .lb-srv.lb-slow{background:var(--md-accent-fg-color);opacity:1}",
    "#" + ID + " .lb-check{display:inline-flex;align-items:center;gap:.35rem}"
  ].join("\n"));

  L.onReady(ID, function (root) {
    var seed = 2024;

    var utilS = L.slider("Load (utilization)", { min: 10, max: 98, value: 70, format: function (v) { return v + "%"; } }, schedule);
    var srvS = L.slider("Servers", { min: 2, max: 50, value: 10 }, schedule);
    var reqS = L.slider("Requests", { min: 5000, max: 100000, step: 5000, value: 30000, format: function (v) { return L.fmt(v, 0); } }, schedule);
    var staleS = L.slider("Load-info staleness", { min: 0, max: 200, step: 5, value: 0, format: function (v) { return v ? v + " ms" : "live"; } }, schedule);
    var slowCb = L.el("input", { type: "checkbox", onchange: schedule });
    var reseed = L.button("Reseed arrivals", function () { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; run(); }, "sd-secondary");

    var serverStrip = L.el("div", { class: "lb-servers", "aria-label": "Servers; highlighted ones are slow" });
    var summary = L.el("p", { class: "lb-caption", "aria-live": "polite" });
    var table = L.el("table", { class: "sd-table" });
    var chart = L.svg("svg", { viewBox: "0 0 560 280", class: "sd-canvas", role: "img",
      "aria-label": "Bar chart of p50 and p99 latency per load-balancing algorithm on a log scale" });

    root.appendChild(L.el("div", { class: "sd-controls" }, [utilS.wrap, srvS.wrap, reqS.wrap, staleS.wrap]));
    root.appendChild(L.el("div", { class: "sd-controls" }, [
      L.el("label", { class: "lb-check" }, [slowCb, "Slow servers (every 5th server runs at " + Math.round(SLOW_SPEED * 100) + "% speed)"]),
      reseed
    ]));
    root.appendChild(serverStrip);
    root.appendChild(summary);
    root.appendChild(L.el("div", { style: "overflow-x:auto" }, [table]));
    root.appendChild(chart);
    root.appendChild(L.el("p", { class: "lb-caption", text: "Light bar: p50. Dark bar: p99. Log scale. All four algorithms see the identical arrival stream and request sizes." }));

    var timer = null;
    function schedule() { if (timer) clearTimeout(timer); timer = setTimeout(run, 120); }

    function fmtMs(v) { return v >= 1000 ? (v / 1000).toFixed(2) + " s" : v.toFixed(v < 10 ? 2 : 1) + " ms"; }

    function run() {
      timer = null;
      var opts = { servers: srvS.value(), utilization: utilS.value() / 100, requests: reqS.value(), slow: slowCb.checked, stalenessMs: staleS.value(), seed: seed };
      var res = runAll(opts, L.rng);
      serverStrip.innerHTML = "";
      res.speeds.forEach(function (sp, i) {
        serverStrip.appendChild(L.el("span", { class: "lb-srv" + (sp < 1 ? " lb-slow" : ""), title: "Server " + (i + 1) + (sp < 1 ? " (slow)" : "") }));
      });
      var cap = res.speeds.reduce(function (a, b) { return a + b; }, 0);
      summary.textContent = "Arrival rate " + L.fmt(res.workload.lambdaPerMs * 1000, 1) + " req/s across " + opts.servers +
        " servers (total capacity " + L.fmt(cap / MEAN_SVC_MS * 1000, 1) + " req/s, mean service " + MEAN_SVC_MS + " ms on a normal server). Seed " + seed + ".";

      var r = res.results;
      var bestP99 = Math.min.apply(null, ALGS.map(function (a) { return r[a.id].p99; }));
      table.innerHTML = "";
      var head = ["Algorithm", "Mean", "p50", "p99", "p99.9", "Max queue", "State reads / decision"];
      if (opts.slow) head.splice(6, 0, "Share to slow servers");
      table.appendChild(L.el("thead", {}, [L.el("tr", {}, head.map(function (h) { return L.el("th", { scope: "col", text: h }); }))]));
      var tb = L.el("tbody");
      ALGS.forEach(function (a) {
        var x = r[a.id];
        var cells = [
          L.el("td", {}, [L.el("span", { class: "lb-swatch", style: "background:" + COLORS[a.id] }), a.name]),
          L.el("td", { text: fmtMs(x.mean) }),
          L.el("td", { text: fmtMs(x.p50) }),
          L.el("td", { class: x.p99 === bestP99 ? "lb-best sd-ok" : x.p99 > bestP99 * 3 ? "sd-bad" : "", text: fmtMs(x.p99) }),
          L.el("td", { text: fmtMs(x.p999) }),
          L.el("td", { text: String(x.maxQueue) }),
          L.el("td", { text: a.probes })
        ];
        if (opts.slow) {
          var fair = res.speeds.filter(function (s) { return s < 1; }).length * SLOW_SPEED / cap;
          cells.splice(6, 0, L.el("td", { text: (x.slowShare * 100).toFixed(1) + "% (capacity share " + (fair * 100).toFixed(1) + "%)" }));
        }
        tb.appendChild(L.el("tr", {}, cells));
      });
      table.appendChild(tb);
      drawChart(r);
    }

    function drawChart(r) {
      while (chart.firstChild) chart.removeChild(chart.firstChild);
      var W = 560, H = 280, pl = 58, pr = 12, pt = 14, pb = 34;
      var pw = W - pl - pr, ph = H - pt - pb;
      var vals = [];
      ALGS.forEach(function (a) { vals.push(r[a.id].p50, r[a.id].p99); });
      var lo = Math.pow(10, Math.floor(Math.log10(Math.max(0.1, Math.min.apply(null, vals)))));
      var hi = Math.pow(10, Math.ceil(Math.log10(Math.max.apply(null, vals) * 1.05)));
      if (hi <= lo) hi = lo * 10;
      function y(v) { return pt + ph - (Math.log10(Math.max(v, lo)) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo)) * ph; }
      for (var d = lo; d <= hi * 1.001; d *= 10) {
        chart.appendChild(L.svg("line", { x1: pl, x2: W - pr, y1: y(d), y2: y(d), class: "lb-grid" }));
        chart.appendChild(L.svg("text", { x: pl - 4, y: y(d) + 3, "text-anchor": "end", class: "lb-text", text: fmtMs(d) }));
      }
      chart.appendChild(L.svg("line", { x1: pl, x2: W - pr, y1: pt + ph, y2: pt + ph, class: "lb-axis" }));
      var gw = pw / ALGS.length;
      ALGS.forEach(function (a, i) {
        var x0 = pl + i * gw + gw * 0.15, bw = gw * 0.33;
        [["p50", 0.45], ["p99", 1]].forEach(function (k, j) {
          var v = r[a.id][k[0]];
          var rect = L.svg("rect", { x: (x0 + j * (bw + 3)).toFixed(1), y: y(v).toFixed(1), width: bw.toFixed(1), height: Math.max(0, pt + ph - y(v)).toFixed(1), fill: COLORS[a.id], "fill-opacity": k[1], rx: 2 });
          rect.appendChild(L.svg("title", { text: a.name + " " + k[0] + ": " + fmtMs(v) }));
          chart.appendChild(rect);
          chart.appendChild(L.svg("text", { x: (x0 + j * (bw + 3) + bw / 2).toFixed(1), y: (y(v) - 3).toFixed(1), "text-anchor": "middle", class: "lb-text", text: fmtMs(v) }));
        });
        chart.appendChild(L.svg("text", { x: (pl + i * gw + gw / 2).toFixed(1), y: H - 12, "text-anchor": "middle", class: "lb-label", text: a.name }));
      });
    }

    run();
  });
})();
