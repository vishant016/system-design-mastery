/* Lab: tail latency under fan-out, and the mitigations from "The Tail at Scale"
   (hedged requests, tied requests, partial results).
   Pure simulation logic lives between CORE-BEGIN / CORE-END so it can be tested in Node. */
(function () {
  "use strict";

  /* CORE-BEGIN */
  var STRATEGIES = [
    { key: "leaf", name: "One leaf on its own" },
    { key: "base", name: "Wait for all N leaves" },
    { key: "hedge", name: "Hedged requests" },
    { key: "tied", name: "Tied requests" },
    { key: "partial", name: "Partial results (k of N)" }
  ];

  function defaultParams() {
    return {
      fanout: 100,       // leaves per request
      medianMs: 10,      // median of the lognormal body
      sigma: 0.3,        // lognormal shape of the body
      pSlow: 0.01,       // probability that one leaf response hits a slow outlier
      slowMs: 1000,      // typical outlier delay (median of its own lognormal)
      slowSigma: 0.25,   // spread of the outlier delay
      queueShare: 50,    // % of outliers that strike before execution starts (queueing)
      hedgePct: 95,      // send the backup once the primary is slower than this leaf percentile
      partialPct: 99,    // partial results: return once this % of leaves have answered
      msgMs: 0.5,        // one-way server-to-server message delay used by tied requests
      leafRef: 100000,   // samples used to estimate the single-leaf distribution
      budget: 600000     // leaf draws per run; requests = budget / fanout (clamped)
    };
  }

  function requestCount(p) {
    return Math.max(1000, Math.min(8000, Math.floor(p.budget / Math.max(1, p.fanout))));
  }

  // Inverse standard-normal CDF (Acklam's rational approximation, relative error < 1.2e-9).
  // One uniform per normal, no trigonometry: fast enough for millions of draws.
  var IA = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02, 1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
  var IB = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02, 6.680131188771972e+01, -1.328068155288572e+01];
  var IC = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00, -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
  var ID = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00];
  function invNorm(u) {
    var q, r;
    if (u <= 0) u = 1e-300;
    if (u < 0.02425) {
      q = Math.sqrt(-2 * Math.log(u));
      return (((((IC[0] * q + IC[1]) * q + IC[2]) * q + IC[3]) * q + IC[4]) * q + IC[5]) / ((((ID[0] * q + ID[1]) * q + ID[2]) * q + ID[3]) * q + 1);
    }
    if (u > 1 - 0.02425) {
      q = Math.sqrt(-2 * Math.log(1 - u));
      return -(((((IC[0] * q + IC[1]) * q + IC[2]) * q + IC[3]) * q + IC[4]) * q + IC[5]) / ((((ID[0] * q + ID[1]) * q + ID[2]) * q + ID[3]) * q + 1);
    }
    q = u - 0.5; r = q * q;
    return (((((IA[0] * r + IA[1]) * r + IA[2]) * r + IA[3]) * r + IA[4]) * r + IA[5]) * q / (((((IB[0] * r + IB[1]) * r + IB[2]) * r + IB[3]) * r + IB[4]) * r + 1);
  }

  // One replica's response: a queueing delay before it starts (q), the normal body (b) and
  // a stall during execution (e). An outlier lands in q or e, never both.
  function replicaDrawer(p, rand) {
    var lnMed = Math.log(p.medianMs), lnSlow = Math.log(p.slowMs);
    return function (out) {
      out.q = 0; out.e = 0; out.slow = false;
      out.b = Math.exp(lnMed + p.sigma * invNorm(rand()));
      if (rand() < p.pSlow) {
        var x = Math.exp(lnSlow + p.slowSigma * invNorm(rand()));
        out.slow = true;
        if (rand() * 100 < p.queueShare) out.q = x; else out.e = x;
      }
      return out;
    };
  }

  function quantileSorted(s, q) {
    if (!s.length) return NaN;
    var idx = Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1));
    return s[idx];
  }

  function sortedCopy(arr) {
    var s = Float64Array.from(arr);
    s.sort();
    return s;
  }

  function lnChoose(n, k) {
    var r = 0;
    for (var i = 1; i <= k; i++) r += Math.log(n - k + i) - Math.log(i);
    return r;
  }

  // P(Binomial(n, p) > m)
  function binomTailAbove(n, p, m) {
    if (m >= n) return 0;
    if (m < 0) return 1;
    if (p <= 0) return 0;
    if (p >= 1) return 1;
    var below = 0, lp = Math.log(p), lq = Math.log(1 - p);
    for (var k = 0; k <= m; k++) below += Math.exp(lnChoose(n, k) + k * lp + (n - k) * lq);
    return Math.max(0, 1 - below);
  }

  function partialK(p) {
    return Math.max(1, Math.min(p.fanout, Math.ceil(p.partialPct / 100 * p.fanout - 1e-9)));
  }

  function normCdf(z) {
    // Abramowitz & Stegun 7.1.26 erf approximation (absolute error < 1.5e-7)
    var x = Math.abs(z) / Math.SQRT2, t = 1 / (1 + 0.3275911 * x);
    var y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
    return z >= 0 ? (1 + y) / 2 : (1 - y) / 2;
  }

  // Closed-form probability that a request is held up by at least one outlier.
  // hedgeDelay is optional; without it the hedge is assumed to fire well before outliers finish.
  function analytic(p, hedgeDelay) {
    var N = p.fanout, ps = p.pSlow, qs = p.queueShare / 100, k = partialK(p);
    function anyOf(perLeaf) { return 1 - Math.pow(1 - perLeaf, N); }
    // A slow primary is rescued unless the backup is slow too, or the outlier finishes before
    // the backup could (outlier < hedge delay + a typical body).
    var early = hedgeDelay === undefined ? 0 : normCdf((Math.log(hedgeDelay + p.medianMs) - Math.log(p.slowMs)) / p.slowSigma);
    return {
      base: anyOf(ps),
      hedge: anyOf(ps * (ps + (1 - ps) * early)), // ~ p^2 per leaf when the hedge fires early
      tied: anyOf(ps * (1 - qs) + ps * qs * ps),   // execution stalls are not rescued
      partial: binomTailAbove(N, ps, N - k),       // more than N-k slow leaves
      k: k
    };
  }

  function simulate(p, seed, rngFactory) {
    var rand = rngFactory(seed >>> 0);
    var draw = replicaDrawer(p, rand);
    var r1 = {}, r2 = {}, i;

    // Single-leaf reference distribution and the hedge delay.
    var M = p.leafRef, leaf = new Float64Array(M), leafSlow = 0;
    for (i = 0; i < M; i++) { draw(r1); leaf[i] = r1.q + r1.b + r1.e; if (r1.slow) leafSlow++; }
    leaf.sort();
    var hedgeDelay = quantileSorted(leaf, p.hedgePct / 100);

    var N = Math.max(1, Math.round(p.fanout)), R = requestCount(p), k = partialK(p), d2 = 2 * p.msgMs;
    var out = { base: new Float64Array(R), hedge: new Float64Array(R), tied: new Float64Array(R), partial: new Float64Array(R) };
    var hit = { base: 0, hedge: 0, tied: 0, partial: 0 };
    var hedges = 0, tiedDup = 0, buf = new Float64Array(N);

    for (var r = 0; r < R; r++) {
      var mB = 0, mH = 0, mT = 0, hB = false, hH = false, hT = false, slowCount = 0;
      for (var j = 0; j < N; j++) {
        draw(r1); draw(r2);
        var L1 = r1.q + r1.b + r1.e, L2 = r2.q + r2.b + r2.e;
        buf[j] = L1;
        if (r1.slow) slowCount++;
        // baseline: one request per leaf
        if (L1 > mB) mB = L1;
        if (r1.slow) hB = true;
        // hedged: a backup goes to another replica once the primary has taken hedgeDelay
        var lh = L1, sh = r1.slow;
        if (L1 > hedgeDelay) {
          hedges++;
          if (hedgeDelay + L2 < L1) { lh = hedgeDelay + L2; sh = r2.slow; }
        }
        if (lh > mH) mH = lh;
        if (sh) hH = true;
        // tied: both replicas get the request (the second 2 x msg later); whichever starts first
        // tells the other to drop its copy, which arrives msgMs later.
        var s1 = r1.q, s2 = d2 + r2.q, lt, st;
        if (s1 <= s2) {
          lt = s1 + r1.b + r1.e; st = r1.slow;
          if (s2 < s1 + p.msgMs) { tiedDup++; var o2 = s2 + r2.b + r2.e; if (o2 < lt) { lt = o2; st = r2.slow; } }
        } else {
          lt = s2 + r2.b + r2.e; st = r2.slow;
          if (s1 < s2 + p.msgMs) { tiedDup++; var o1 = s1 + r1.b + r1.e; if (o1 < lt) { lt = o1; st = r1.slow; } }
        }
        if (lt > mT) mT = lt;
        if (st) hT = true;
      }
      out.base[r] = mB; out.hedge[r] = mH; out.tied[r] = mT;
      if (k >= N) out.partial[r] = mB;
      else { buf.sort(); out.partial[r] = buf[k - 1]; }
      if (hB) hit.base++;
      if (hH) hit.hedge++;
      if (hT) hit.tied++;
      if (slowCount > N - k) hit.partial++;
    }

    var sorted = { leaf: leaf };
    ["base", "hedge", "tied", "partial"].forEach(function (key) { sorted[key] = sortedCopy(out[key]); });
    var stats = {};
    Object.keys(sorted).forEach(function (key) {
      var s = sorted[key];
      stats[key] = { p50: quantileSorted(s, 0.5), p90: quantileSorted(s, 0.9), p99: quantileSorted(s, 0.99), p999: quantileSorted(s, 0.999), max: s[s.length - 1] };
    });
    var leaves = R * N;
    return {
      params: p, requests: R, leaves: leaves, k: k, hedgeDelay: hedgeDelay, sorted: sorted, stats: stats,
      hitFrac: { leaf: leafSlow / M, base: hit.base / R, hedge: hit.hedge / R, tied: hit.tied / R, partial: hit.partial / R },
      // load cost, relative to one request per leaf
      extraRequests: { leaf: 0, base: 0, hedge: hedges / leaves, tied: 1, partial: 0 },
      extraWork: { leaf: 0, base: 0, hedge: hedges / leaves, tied: tiedDup / leaves, partial: 0 },
      missing: { leaf: 0, base: 0, hedge: 0, tied: 0, partial: (N - k) / N },
      analytic: analytic(p, hedgeDelay)
    };
  }

  // The leaf percentile that sets the request median: the max of N is below x with prob F(x)^N.
  function requestMedianLeafPct(N) { return Math.pow(0.5, 1 / Math.max(1, N)); }
  /* CORE-END */

  if (typeof window === "undefined" || !window.SDLab) return;
  var S = window.SDLab;

  S.onReady("lab-tail-latency", function (root) {
    var ID = "#lab-tail-latency";
    S.injectStyle("sd-style-tail-latency", [
      ID + "{--tl-leaf:#757575;--tl-base:#e53935;--tl-hedge:#1e88e5;--tl-tied:#2e7d32;--tl-partial:#ef6c00;}",
      "[data-md-color-scheme='slate'] " + ID + "{--tl-leaf:#bdbdbd;--tl-base:#ef9a9a;--tl-hedge:#90caf9;--tl-tied:#81c784;--tl-partial:#ffb74d;}",
      ID + " fieldset{border:1px solid var(--md-default-fg-color--lightest);border-radius:8px;margin:0 0 .6rem;padding:.4rem .7rem;}",
      ID + " legend{font-weight:600;padding:0 .3rem;}",
      ID + " .tl-legend{display:flex;flex-wrap:wrap;gap:.4rem 1rem;margin:.3rem 0;}",
      ID + " .tl-legend label{display:inline-flex;align-items:center;gap:.3rem;cursor:pointer;}",
      ID + " .tl-sw{display:inline-block;width:1.4em;height:.25em;border-radius:2px;vertical-align:middle;}",
      ID + " .tl-line{fill:none;stroke-width:1.8;stroke-linejoin:round;}",
      ID + " .tl-axis{stroke:var(--md-default-fg-color);stroke-opacity:.35;}",
      ID + " .tl-grid{stroke:var(--md-default-fg-color);stroke-opacity:.08;}",
      ID + " .tl-ref{fill:none;stroke:var(--md-default-fg-color);stroke-opacity:.55;stroke-dasharray:5 4;stroke-width:1.2;}",
      ID + " .tl-text{fill:var(--md-default-fg-color);fill-opacity:.75;font-size:10px;font-family:var(--md-code-font-family);}",
      ID + " .tl-title{fill:var(--md-default-fg-color);font-size:12px;font-weight:600;}",
      ID + " .tl-dot{fill:var(--md-accent-fg-color);stroke:var(--md-default-bg-color);stroke-width:2;}",
      ID + " .tl-paper{fill:none;stroke:var(--md-default-fg-color);stroke-width:1.5;}",
      ID + " .tl-layout{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:.8rem;align-items:start;}",
      ID + " .tl-caption{font-size:.65rem;opacity:.8;margin:.2rem 0 0;}",
      ID + " .tl-scroll{overflow-x:auto;}"
    ].join("\n"));

    var FANOUTS = [1, 2, 3, 5, 10, 20, 30, 50, 100, 200, 300, 500, 1000];
    var PSLOW = [0, 0.0001, 0.001, 0.005, 0.01, 0.02, 0.05, 0.1];
    var SLOWMS = [20, 50, 100, 200, 500, 1000, 2000, 5000];
    var HEDGE = [50, 75, 90, 95, 99, 99.9];
    var PARTIAL = [90, 95, 98, 99, 99.5, 99.9, 100];
    function pctLabel(v) { return v === 0 ? "0" : (v * 100 < 0.1 ? (v * 100).toFixed(2) : (v * 100 < 1 ? (v * 100).toFixed(1) : (v * 100).toFixed(0))) + "%"; }
    function ms(v) { return !isFinite(v) ? "–" : (v >= 1000 ? (v / 1000).toFixed(2) + " s" : (v >= 100 ? v.toFixed(0) : v.toFixed(1)) + " ms"); }
    function idxOf(list, v) { var i = list.indexOf(v); return i < 0 ? 0 : i; }

    function box(title, items) {
      var fs = S.el("fieldset", {}, [S.el("legend", { text: title })]);
      var row = S.el("div", { class: "sd-controls" });
      items.forEach(function (it) { row.appendChild(it.wrap || it); });
      fs.appendChild(row);
      return fs;
    }

    var seed = 7, c = {};
    c.fanout = S.slider("Fan-out N", { min: 0, max: FANOUTS.length - 1, value: idxOf(FANOUTS, 100), format: function (i) { return FANOUTS[i] + " leaves"; } }, schedule);
    c.median = S.slider("Leaf median", { min: 1, max: 50, value: 10, format: function (v) { return v + " ms"; } }, schedule);
    c.sigma = S.slider("Body spread σ", { min: 0.1, max: 1, step: 0.05, value: 0.3, format: function (v) { return v.toFixed(2); } }, schedule);
    c.pSlow = S.slider("Slow outlier probability p", { min: 0, max: PSLOW.length - 1, value: idxOf(PSLOW, 0.01), format: function (i) { return pctLabel(PSLOW[i]) + (PSLOW[i] ? " (1 in " + S.fmt(1 / PSLOW[i], 0) + ")" : ""); } }, schedule);
    c.slowMs = S.slider("Outlier delay", { min: 0, max: SLOWMS.length - 1, value: idxOf(SLOWMS, 1000), format: function (i) { return ms(SLOWMS[i]); } }, schedule);
    c.queue = S.slider("Outliers that strike while queued", { min: 0, max: 100, step: 10, value: 50, format: function (v) { return v + "% (rest: mid-execution)"; } }, schedule);
    c.hedge = S.slider("Hedge after leaf", { min: 0, max: HEDGE.length - 1, value: idxOf(HEDGE, 95), format: function (i) { return "p" + HEDGE[i]; } }, schedule);
    c.partial = S.slider("Partial: return after", { min: 0, max: PARTIAL.length - 1, value: idxOf(PARTIAL, 99), format: function (i) { return PARTIAL[i] + "% of leaves"; } }, schedule);

    root.appendChild(box("Fan-out and leaf latency", [c.fanout, c.median, c.sigma, c.pSlow, c.slowMs, c.queue]));
    root.appendChild(box("Mitigations", [c.hedge, c.partial]));
    var seedOut = S.el("span", { class: "tl-caption" });
    function preset(v) {
      return function () {
        var d = { fanout: 100, median: 10, sigma: 0.3, pSlow: 0.01, slowMs: 1000, queue: 50, hedge: 95, partial: 99 };
        Object.keys(v).forEach(function (k) { d[k] = v[k]; });
        c.fanout.set(idxOf(FANOUTS, d.fanout)); c.median.set(d.median); c.sigma.set(d.sigma); c.pSlow.set(idxOf(PSLOW, d.pSlow));
        c.slowMs.set(idxOf(SLOWMS, d.slowMs)); c.queue.set(d.queue); c.hedge.set(idxOf(HEDGE, d.hedge)); c.partial.set(idxOf(PARTIAL, d.partial));
        update();
      };
    }
    root.appendChild(S.el("div", { class: "sd-controls" }, [
      S.button("Preset: Tail at Scale (1 in 100, N = 100)", preset({}), "sd-secondary"),
      S.button("Preset: queueing outliers", preset({ queue: 100 }), "sd-secondary"),
      S.button("Preset: GC pauses mid-request", preset({ queue: 0 }), "sd-secondary"),
      S.button("Reseed", function () { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; update(); }, "sd-secondary"),
      seedOut
    ]));

    var stats = S.el("div", { class: "sd-grid", "aria-live": "polite" });
    root.appendChild(stats);

    var visible = { leaf: true, base: true, hedge: true, tied: true, partial: true };
    var legend = S.el("div", { class: "tl-legend", role: "group", "aria-label": "Show or hide strategies" });
    STRATEGIES.forEach(function (st) {
      var cb = S.el("input", { type: "checkbox", checked: true, onchange: function () { visible[st.key] = cb.checked; drawPct(); } });
      legend.appendChild(S.el("label", {}, [cb, S.el("span", { class: "tl-sw", style: "background:var(--tl-" + st.key + ")" }), st.name]));
    });
    root.appendChild(legend);

    var pctSvg = S.svg("svg", { class: "sd-canvas", viewBox: "0 0 520 320", role: "img", "aria-label": "Latency by percentile for a single leaf, the whole request and each mitigation" });
    var fanSvg = S.svg("svg", { class: "sd-canvas", viewBox: "0 0 520 320", role: "img", "aria-label": "Probability that a request touches at least one slow leaf, versus fan-out" });
    root.appendChild(S.el("div", { class: "tl-layout" }, [
      S.el("div", {}, [pctSvg, S.el("p", { class: "tl-caption", text: "Latency percentile plot. The y axis counts nines (p90, p99, p99.9), so the tail gets as much room as the median. Both axes are logarithmic." })]),
      S.el("div", {}, [fanSvg, S.el("p", { class: "tl-caption", text: "Solid: 1 − (1 − p)^N, the chance a request waits for at least one outlier. Dashed: the same with hedging, where a leaf stays slow only if its backup is slow too (≈ p²). Ring: the paper's example, 1 in 100 at N = 100." })])
    ]));
    var table = S.el("table", { class: "sd-table" });
    root.appendChild(S.el("div", { class: "tl-scroll" }, [table]));
    var note = S.el("p", { class: "tl-caption" });
    root.appendChild(note);

    var res = null, timer = null;
    function readParams() {
      var p = defaultParams();
      p.fanout = FANOUTS[c.fanout.value()]; p.medianMs = c.median.value(); p.sigma = c.sigma.value();
      p.pSlow = PSLOW[c.pSlow.value()]; p.slowMs = SLOWMS[c.slowMs.value()]; p.queueShare = c.queue.value();
      p.hedgePct = HEDGE[c.hedge.value()]; p.partialPct = PARTIAL[c.partial.value()];
      return p;
    }
    function schedule() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () { timer = null; if (document.body.contains(root)) update(); }, 60);
    }
    function update() {
      res = simulate(readParams(), seed, S.rng);
      seedOut.textContent = "seed " + seed + " · " + S.fmt(res.requests, 0) + " simulated requests · " + S.fmt(res.leaves, 1) + " leaf calls";
      renderStats(); drawPct(); drawFan(); renderTable();
    }

    function stat(label, value, cls) {
      return S.el("div", { class: "sd-stat" }, [S.el("div", { class: "sd-stat-label", text: label }), S.el("div", { class: "sd-stat-value" + (cls ? " " + cls : ""), text: value })]);
    }
    function renderStats() {
      var p = res.params, a = res.analytic;
      while (stats.firstChild) stats.removeChild(stats.firstChild);
      var lp = requestMedianLeafPct(p.fanout) * 100;
      [
        stat("P(request hits ≥1 slow leaf) = 1−(1−p)^N", (a.base * 100).toFixed(1) + "%", a.base > 0.5 ? "sd-bad" : (a.base > 0.05 ? "sd-warn" : "sd-ok")),
        stat("Same, simulated", (res.hitFrac.base * 100).toFixed(1) + "%"),
        stat("Leaf p50 / p99 / p99.9", ms(res.stats.leaf.p50) + " / " + ms(res.stats.leaf.p99) + " / " + ms(res.stats.leaf.p999)),
        stat("Request p50 / p99 / p99.9", ms(res.stats.base.p50) + " / " + ms(res.stats.base.p99) + " / " + ms(res.stats.base.p999)),
        stat("Request median = leaf percentile", "p" + (lp >= 99.995 ? lp.toFixed(3) : lp.toFixed(lp >= 99 ? 2 : 1))),
        stat("Hedge delay (leaf p" + p.hedgePct + ")", ms(res.hedgeDelay))
      ].forEach(function (s) { stats.appendChild(s); });
    }

    var PW = 520, PH = 320, PL = 52, PR = 14, PT = 26, PB = 40;
    function clear(svgEl) { while (svgEl.firstChild) svgEl.removeChild(svgEl.firstChild); }

    function drawPct() {
      if (!res) return;
      clear(pctSvg);
      var w = PW - PL - PR, h = PH - PT - PB;
      var keys = STRATEGIES.map(function (s) { return s.key; }).filter(function (k) { return visible[k]; });
      var lo = Infinity, hi = 0;
      STRATEGIES.forEach(function (s) { var a = res.sorted[s.key]; lo = Math.min(lo, a[0]); hi = Math.max(hi, a[a.length - 1]); });
      var x0 = Math.floor(Math.log10(Math.max(0.1, lo))), x1 = Math.ceil(Math.log10(Math.max(hi, lo * 10)));
      var maxNines = 4;
      var x = function (v) { return PL + (Math.log10(Math.max(v, 1e-3)) - x0) / (x1 - x0) * w; };
      var y = function (n) { return PT + h - Math.min(n, maxNines) / maxNines * h; };
      pctSvg.appendChild(S.svg("text", { x: PL, y: 14, class: "tl-title", text: "Latency by percentile" }));
      for (var n = 0; n <= maxNines; n++) {
        pctSvg.appendChild(S.svg("line", { x1: PL, x2: PW - PR, y1: y(n), y2: y(n), class: "tl-grid" }));
        pctSvg.appendChild(S.svg("text", { x: PL - 4, y: y(n) + 3, "text-anchor": "end", class: "tl-text", text: n === 0 ? "p0" : "p" + (100 - Math.pow(10, 2 - n)).toFixed(Math.max(0, n - 2)) }));
      }
      for (var e = x0; e <= x1; e++) {
        var v = Math.pow(10, e);
        pctSvg.appendChild(S.svg("line", { x1: x(v), x2: x(v), y1: PT, y2: PT + h, class: "tl-grid" }));
        pctSvg.appendChild(S.svg("text", { x: x(v), y: PT + h + 14, "text-anchor": "middle", class: "tl-text", text: ms(v) }));
      }
      pctSvg.appendChild(S.svg("line", { x1: PL, x2: PW - PR, y1: PT + h, y2: PT + h, class: "tl-axis" }));
      pctSvg.appendChild(S.svg("line", { x1: PL, x2: PL, y1: PT, y2: PT + h, class: "tl-axis" }));
      pctSvg.appendChild(S.svg("text", { x: PL + w / 2, y: PH - 6, "text-anchor": "middle", class: "tl-text", text: "latency (log scale)" }));
      keys.forEach(function (k) {
        var s = res.sorted[k], nMax = Math.min(maxNines, Math.log10(s.length)), d = "";
        for (var i = 0; i <= 240; i++) {
          var nn = i / 240 * nMax, q = 1 - Math.pow(10, -nn);
          d += (i ? "L" : "M") + x(quantileSorted(s, q)).toFixed(1) + " " + y(nn).toFixed(1);
        }
        pctSvg.appendChild(S.svg("path", { d: d, class: "tl-line", stroke: "var(--tl-" + k + ")", "stroke-dasharray": k === "leaf" ? "4 3" : "" }));
      });
    }

    function drawFan() {
      if (!res) return;
      clear(fanSvg);
      var p = res.params, w = PW - PL - PR, h = PH - PT - PB;
      var x = function (n) { return PL + Math.log10(n) / 3 * w; };
      var y = function (pr) { return PT + h - pr * h; };
      fanSvg.appendChild(S.svg("text", { x: PL, y: 14, class: "tl-title", text: "P(request waits for an outlier) vs fan-out" }));
      [0, 0.25, 0.5, 0.75, 1].forEach(function (f) {
        fanSvg.appendChild(S.svg("line", { x1: PL, x2: PW - PR, y1: y(f), y2: y(f), class: "tl-grid" }));
        fanSvg.appendChild(S.svg("text", { x: PL - 4, y: y(f) + 3, "text-anchor": "end", class: "tl-text", text: (f * 100) + "%" }));
      });
      [1, 10, 100, 1000].forEach(function (n) {
        fanSvg.appendChild(S.svg("text", { x: x(n), y: PT + h + 14, "text-anchor": "middle", class: "tl-text", text: String(n) }));
      });
      fanSvg.appendChild(S.svg("line", { x1: PL, x2: PW - PR, y1: PT + h, y2: PT + h, class: "tl-axis" }));
      fanSvg.appendChild(S.svg("line", { x1: PL, x2: PL, y1: PT, y2: PT + h, class: "tl-axis" }));
      fanSvg.appendChild(S.svg("text", { x: PL + w / 2, y: PH - 6, "text-anchor": "middle", class: "tl-text", text: "fan-out N (log scale)" }));
      function curve(perLeaf, cls, stroke) {
        var d = "";
        for (var i = 0; i <= 200; i++) {
          var n = Math.pow(10, i / 200 * 3);
          d += (i ? "L" : "M") + x(n).toFixed(1) + " " + y(1 - Math.pow(1 - perLeaf, n)).toFixed(1);
        }
        fanSvg.appendChild(S.svg("path", { d: d, class: cls, stroke: stroke }));
      }
      curve(p.pSlow, "tl-line", "var(--tl-base)");
      curve(p.pSlow * p.pSlow, "tl-line", "var(--tl-hedge)");
      fanSvg.lastChild.setAttribute("stroke-dasharray", "6 4");
      if (p.pSlow === 0.01) {
        var py = 1 - Math.pow(0.99, 100);
        fanSvg.appendChild(S.svg("circle", { cx: x(100), cy: y(py), r: 7, class: "tl-paper" }));
        fanSvg.appendChild(S.svg("text", { x: x(100) - 10, y: y(py) - 10, "text-anchor": "end", class: "tl-text", text: "Dean & Barroso: 63%" }));
      }
      var cur = res.analytic.base;
      fanSvg.appendChild(S.svg("circle", { cx: x(p.fanout), cy: y(cur), r: 5, class: "tl-dot" }));
      fanSvg.appendChild(S.svg("text", { x: Math.min(x(p.fanout) + 8, PW - PR - 70), y: Math.min(PT + h - 6, y(cur) + 16), class: "tl-text", text: "N = " + p.fanout + ": " + (cur * 100).toFixed(1) + "%" }));
    }

    function renderTable() {
      var a = res.analytic;
      while (table.firstChild) table.removeChild(table.firstChild);
      table.appendChild(S.el("thead", {}, S.el("tr", {}, ["Strategy", "p50", "p99", "p99.9", "Requests held up by an outlier (model / simulated)", "Extra requests sent", "Extra work executed", "Results dropped"].map(function (t) { return S.el("th", { scope: "col", text: t }); }))));
      var tb = S.el("tbody");
      STRATEGIES.forEach(function (st) {
        var k = st.key, s = res.stats[k];
        var name = st.name;
        if (k === "hedge") name += " (after leaf p" + res.params.hedgePct + " = " + ms(res.hedgeDelay) + ")";
        if (k === "partial") name = "Partial results (" + res.k + " of " + res.params.fanout + ")";
        if (k === "tied") name += " (copy to 2 replicas, first to start cancels)";
        var model = k === "leaf" ? res.params.pSlow : a[k];
        tb.appendChild(S.el("tr", {}, [
          S.el("td", {}, [S.el("span", { class: "tl-sw", style: "background:var(--tl-" + k + ");margin-right:.4em" }), name]),
          S.el("td", { text: ms(s.p50) }), S.el("td", { text: ms(s.p99) }), S.el("td", { text: ms(s.p999) }),
          S.el("td", { text: (model * 100).toFixed(model < 0.01 && model > 0 ? 2 : 1) + "% / " + (res.hitFrac[k] * 100).toFixed(res.hitFrac[k] < 0.01 && res.hitFrac[k] > 0 ? 2 : 1) + "%" }),
          S.el("td", { text: "+" + (res.extraRequests[k] * 100).toFixed(1) + "%" }),
          S.el("td", { text: "+" + (res.extraWork[k] * 100).toFixed(k === "tied" ? 2 : 1) + "%" }),
          S.el("td", { text: (res.missing[k] * 100).toFixed(1) + "%" })
        ]));
      });
      table.appendChild(tb);
      var p = res.params;
      note.textContent = "Model: each leaf's normal latency is lognormal (median " + p.medianMs + " ms, σ " + p.sigma.toFixed(2) + "). With probability p it also hits an outlier of about " + ms(p.slowMs) +
        "; " + p.queueShare + "% of outliers happen while the request waits in a queue, the rest stall it mid-execution (a GC pause). " +
        "Hedged: a backup goes to another replica once the primary has taken " + ms(res.hedgeDelay) + " (the leaf p" + p.hedgePct + "), and the first reply wins. " +
        "Tied: both replicas get the request, the second one " + (2 * p.msgMs) + " ms later; the first to start executing cancels the other (" + p.msgMs + " ms message), so only queueing outliers are rescued. " +
        "Partial: the request returns once " + res.k + " of " + p.fanout + " leaves have answered. Extra load is assumed not to slow the leaves down, which holds only while it stays small.";
    }

    update();
  });
})();
