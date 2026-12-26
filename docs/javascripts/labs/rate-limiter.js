/* Lab: rate limiter algorithms side by side.
   Pure simulation logic lives between CORE-BEGIN / CORE-END so it can be tested in Node. */
(function () {
  "use strict";

  /* CORE-BEGIN */
  // Generate a sorted list of request arrival times (seconds).
  // p = {duration, rate, burstSize, burstEvery, burstOffset, burstSpread}
  function genTraffic(p, rand) {
    var t = [];
    if (p.rate > 0) {
      var x = -Math.log(1 - rand()) / p.rate;
      while (x < p.duration) {
        t.push(x);
        x += -Math.log(1 - rand()) / p.rate;
      }
    }
    if (p.burstSize > 0 && p.burstEvery > 0) {
      for (var c = p.burstEvery + p.burstOffset; c < p.duration; c += p.burstEvery) {
        for (var i = 0; i < p.burstSize; i++) {
          var y = c - p.burstSpread / 2 + rand() * p.burstSpread;
          if (y >= 0 && y < p.duration) t.push(y);
        }
      }
    }
    t.sort(function (a, b) { return a - b; });
    return t;
  }

  var EPS = 1e-9;

  // Fixed window counter: one counter per window [k*W, (k+1)*W).
  function fixedWindow(times, limitW, W) {
    var ok = new Uint8Array(times.length), cur = -1, count = 0;
    for (var i = 0; i < times.length; i++) {
      var w = Math.floor(times[i] / W);
      if (w !== cur) { cur = w; count = 0; }
      if (count < limitW) { ok[i] = 1; count++; }
    }
    return { ok: ok, backend: pick(times, ok), peakState: 2, stateLabel: "2 fields (window id, count)" };
  }

  // Sliding log: store the timestamp of every accepted request in the last W seconds.
  function slidingLog(times, limitW, W) {
    var ok = new Uint8Array(times.length), log = [], head = 0, peak = 0;
    for (var i = 0; i < times.length; i++) {
      var t = times[i];
      while (head < log.length && log[head] <= t - W) head++;
      var size = log.length - head;
      if (size < limitW) { ok[i] = 1; log.push(t); size++; }
      if (size > peak) peak = size;
    }
    return { ok: ok, backend: pick(times, ok), peakState: peak, stateLabel: peak + " timestamps (peak)" };
  }

  // Sliding window counter: weighted sum of previous and current fixed-window counters.
  function slidingCounter(times, limitW, W) {
    var ok = new Uint8Array(times.length), cur = -1, curCount = 0, prevCount = 0;
    for (var i = 0; i < times.length; i++) {
      var t = times[i], w = Math.floor(t / W);
      if (w !== cur) {
        prevCount = (w === cur + 1) ? curCount : 0;
        curCount = 0;
        cur = w;
      }
      var elapsed = (t - w * W) / W;           // fraction of the current window elapsed
      var estimate = prevCount * (1 - elapsed) + curCount;
      if (estimate + 1 <= limitW + EPS) { ok[i] = 1; curCount++; }
    }
    return { ok: ok, backend: pick(times, ok), peakState: 3, stateLabel: "3 fields (window, prev, cur)" };
  }

  // Token bucket: capacity C tokens, refilled continuously at R tokens/s, starts full.
  function tokenBucket(times, cap, rate) {
    var ok = new Uint8Array(times.length), tokens = cap, last = 0;
    for (var i = 0; i < times.length; i++) {
      var t = times[i];
      tokens = Math.min(cap, tokens + (t - last) * rate);
      last = t;
      if (tokens >= 1 - EPS) { ok[i] = 1; tokens -= 1; }
    }
    return { ok: ok, backend: pick(times, ok), peakState: 2, stateLabel: "2 fields (tokens, last refill)" };
  }

  // Leaky bucket as a queue: requests wait in a FIFO of size C and leak to the backend
  // at most once every 1/R seconds. A request that finds the queue full is rejected.
  function leakyBucket(times, cap, rate) {
    var ok = new Uint8Array(times.length), leaks = [], head = 0, lastLeak = -Infinity, peak = 0, maxWait = 0, backend = [];
    var gap = 1 / rate;
    for (var i = 0; i < times.length; i++) {
      var t = times[i];
      while (head < leaks.length && leaks[head] <= t + EPS) head++;   // already sent to backend
      var waiting = leaks.length - head;
      if (waiting < cap) {
        var leak = Math.max(t, lastLeak + gap);
        lastLeak = leak;
        ok[i] = 1;
        backend.push(leak);
        if (leak > t + EPS) { leaks.push(leak); waiting++; }
        if (leak - t > maxWait) maxWait = leak - t;
      }
      if (waiting > peak) peak = waiting;
    }
    return { ok: ok, backend: backend, peakState: peak, stateLabel: peak + " queued requests (peak)", maxWait: maxWait };
  }

  function pick(times, ok) {
    var out = [];
    for (var i = 0; i < times.length; i++) if (ok[i]) out.push(times[i]);
    return out;
  }

  // Maximum number of (sorted) times falling inside any half-open span of the given length.
  function maxInSpan(times, span) {
    var best = 0, bestStart = 0, j = 0;
    for (var i = 0; i < times.length; i++) {
      while (times[i] - times[j] >= span - EPS) j++;
      if (i - j + 1 > best) { best = i - j + 1; bestStart = times[j]; }
    }
    return { count: best, start: bestStart };
  }

  function runAll(times, cfg) {
    var limitW = Math.max(1, Math.round(cfg.limit * cfg.window));
    return [
      { key: "fixed", name: "Fixed window", res: fixedWindow(times, limitW, cfg.window) },
      { key: "log", name: "Sliding log", res: slidingLog(times, limitW, cfg.window) },
      { key: "counter", name: "Sliding window counter", res: slidingCounter(times, limitW, cfg.window) },
      { key: "token", name: "Token bucket", res: tokenBucket(times, cfg.capacity, cfg.refill) },
      { key: "leaky", name: "Leaky bucket (queue)", res: leakyBucket(times, cfg.capacity, cfg.refill) }
    ];
  }
  /* CORE-END */

  if (typeof window === "undefined" || !window.SDLab) return;
  var S = window.SDLab;

  S.onReady("lab-rate-limiter", function (root) {
    S.injectStyle("sd-style-rate-limiter", [
      "#lab-rate-limiter{--rl-ok:var(--md-primary-fg-color);--rl-bad:#e53935;--rl-span:var(--md-accent-fg-color);}",
      "[data-md-color-scheme='slate'] #lab-rate-limiter{--rl-ok:#9fa8da;--rl-bad:#ef9a9a;}",
      "#lab-rate-limiter .rl-ok{fill:var(--rl-ok);}",
      "#lab-rate-limiter .rl-bad{fill:var(--rl-bad);opacity:.85;}",
      "#lab-rate-limiter .rl-span{fill:var(--rl-span);opacity:.13;}",
      "#lab-rate-limiter .rl-span-edge{stroke:var(--rl-span);stroke-width:1.5;fill:none;}",
      "#lab-rate-limiter .rl-label{fill:var(--md-default-fg-color);font-size:12px;font-weight:600;}",
      "#lab-rate-limiter .rl-sub{fill:var(--md-default-fg-color);opacity:.7;font-size:11px;}",
      "#lab-rate-limiter .rl-axis{stroke:var(--md-default-fg-color);opacity:.35;stroke-width:1;}",
      "#lab-rate-limiter .rl-grid{stroke:var(--md-default-fg-color);opacity:.18;stroke-dasharray:3 3;}",
      "#lab-rate-limiter .rl-legend{display:flex;gap:1rem;flex-wrap:wrap;margin:.3rem 0;}",
      "#lab-rate-limiter .rl-sw{display:inline-block;width:.8em;height:.8em;border-radius:2px;margin-right:.3em;vertical-align:middle;}",
      "#lab-rate-limiter .rl-over{color:var(--rl-bad);font-weight:700;}",
      "#lab-rate-limiter fieldset{border:1px solid var(--md-default-fg-color--lightest);border-radius:8px;margin:0 0 .6rem;padding:.4rem .7rem;}",
      "#lab-rate-limiter legend{font-weight:600;padding:0 .3rem;}"
    ].join("\n"));

    var seed = 42;
    var DURATION = 12;
    var t = {}; // sliders

    function fmtS(v) { return v.toFixed(2) + " s"; }
    var trafficBox = S.el("fieldset", {}, [S.el("legend", { text: "Traffic (same for every limiter)" })]);
    var trafficCtl = S.el("div", { class: "sd-controls" });
    trafficBox.appendChild(trafficCtl);
    t.rate = S.slider("Steady rate", { min: 0, max: 30, step: 1, value: 3, format: function (v) { return v + " req/s"; } }, update);
    t.burst = S.slider("Burst size", { min: 0, max: 60, step: 1, value: 20, format: function (v) { return v + " req"; } }, update);
    t.every = S.slider("Burst every", { min: 1, max: 6, step: 0.5, value: 3, format: fmtS }, update);
    t.offset = S.slider("Burst offset", { min: 0, max: 0.95, step: 0.05, value: 0, format: fmtS }, update);
    t.spread = S.slider("Burst spread", { min: 0.05, max: 1, step: 0.05, value: 0.2, format: fmtS }, update);
    [t.rate, t.burst, t.every, t.offset, t.spread].forEach(function (s) { trafficCtl.appendChild(s.wrap); });

    var limBox = S.el("fieldset", {}, [S.el("legend", { text: "Limiter settings" })]);
    var limCtl = S.el("div", { class: "sd-controls" });
    limBox.appendChild(limCtl);
    t.limit = S.slider("Limit (window algos)", { min: 1, max: 30, step: 1, value: 10, format: function (v) { return v + " req/s"; } }, update);
    t.window = S.slider("Window size", { min: 0.5, max: 4, step: 0.5, value: 1, format: fmtS }, update);
    t.cap = S.slider("Bucket capacity", { min: 1, max: 40, step: 1, value: 10, format: function (v) { return v + ""; } }, update);
    t.refill = S.slider("Refill / leak rate", { min: 1, max: 30, step: 1, value: 10, format: function (v) { return v + " /s"; } }, update);
    [t.limit, t.window, t.cap, t.refill].forEach(function (s) { limCtl.appendChild(s.wrap); });

    var btns = S.el("div", { class: "sd-controls" }, [
      S.button("Reseed traffic", function () { seed = (seed * 1103515245 + 12345) >>> 0; update(); }),
      S.button("Preset: boundary attack", function () {
        t.rate.set(2); t.burst.set(20); t.every.set(3); t.offset.set(0); t.spread.set(0.2);
        t.limit.set(10); t.window.set(1); update();
      }, "sd-secondary"),
      S.button("Preset: steady overload", function () {
        t.rate.set(18); t.burst.set(0); t.limit.set(10); t.window.set(1); t.cap.set(10); t.refill.set(10); update();
      }, "sd-secondary"),
      S.button("Preset: big bucket", function () {
        t.rate.set(3); t.burst.set(30); t.every.set(3); t.offset.set(0.5); t.cap.set(30); t.refill.set(10); update();
      }, "sd-secondary")
    ]);
    var seedOut = S.el("span", { class: "rl-sub" });
    btns.appendChild(seedOut);

    var legend = S.el("div", { class: "rl-legend" }, [
      S.el("span", {}, [S.el("span", { class: "rl-sw", style: "background:var(--rl-ok)" }), "accepted"]),
      S.el("span", {}, [S.el("span", { class: "rl-sw", style: "background:var(--rl-bad)" }), "rejected"]),
      S.el("span", {}, [S.el("span", { class: "rl-sw", style: "background:var(--rl-span);opacity:.4" }), "busiest 1-second span reaching the backend"])
    ]);

    var W = 760, ROW = 74, TOP = 8, LEFT = 8, RIGHT = 8;
    var chart = S.svg("svg", { class: "sd-canvas", viewBox: "0 0 " + W + " " + (TOP + ROW * 6 + 24), role: "img",
      "aria-label": "Timeline of offered and accepted requests for each rate limiting algorithm" });

    var grid = S.el("div", { class: "sd-grid" });
    var table = S.el("table", { class: "sd-table" });
    var note = S.el("p", { class: "rl-sub" });

    root.appendChild(trafficBox);
    root.appendChild(limBox);
    root.appendChild(btns);
    root.appendChild(legend);
    root.appendChild(chart);
    root.appendChild(grid);
    root.appendChild(table);
    root.appendChild(note);

    function stat(label, value, cls) {
      return S.el("div", { class: "sd-stat" }, [
        S.el("div", { class: "sd-stat-label", text: label }),
        S.el("div", { class: "sd-stat-value" + (cls ? " " + cls : ""), text: value })
      ]);
    }

    function update() {
      var p = { duration: DURATION, rate: t.rate.value(), burstSize: t.burst.value(), burstEvery: t.every.value(),
        burstOffset: t.offset.value(), burstSpread: t.spread.value() };
      var cfg = { limit: t.limit.value(), window: t.window.value(), capacity: t.cap.value(), refill: t.refill.value() };
      seedOut.textContent = "seed " + seed;
      var times = genTraffic(p, S.rng(seed));
      var results = runAll(times, cfg);
      var offeredPeak = maxInSpan(times, 1);
      draw(times, results, cfg, offeredPeak);
      stats(times, results, cfg, offeredPeak);
    }

    function draw(times, results, cfg, offeredPeak) {
      while (chart.firstChild) chart.removeChild(chart.firstChild);
      var plotW = W - LEFT - RIGHT, BIN = 0.1, nb = Math.round(DURATION / BIN);
      var x = function (sec) { return LEFT + (sec / DURATION) * plotW; };
      var offered = new Array(nb).fill(0);
      times.forEach(function (tt) { offered[Math.min(nb - 1, Math.floor(tt / BIN))]++; });
      var maxBin = Math.max(1, Math.max.apply(null, offered));
      var rows = [{ name: "Offered traffic", ok: null, span: offeredPeak, sub: times.length + " requests in " + DURATION + " s" }];
      results.forEach(function (r) {
        rows.push({ name: r.name, ok: r.res.ok, span: maxInSpan(r.res.backend, 1), key: r.key });
      });
      rows.forEach(function (row, ri) {
        var y0 = TOP + ri * ROW, base = y0 + ROW - 14, h = ROW - 32;
        chart.appendChild(S.svg("text", { x: LEFT, y: y0 + 12, class: "rl-label", text: row.name }));
        // highlight busiest 1-second span
        if (row.span.count > 0) {
          chart.appendChild(S.svg("rect", { x: x(row.span.start), y: y0 + 16, width: Math.max(2, x(Math.min(DURATION, row.span.start + 1)) - x(row.span.start)),
            height: h + 2, class: "rl-span" }));
        }
        // window boundaries for window-based algorithms
        if (row.key === "fixed" || row.key === "counter") {
          for (var wb = cfg.window; wb < DURATION; wb += cfg.window) {
            chart.appendChild(S.svg("line", { x1: x(wb), x2: x(wb), y1: y0 + 16, y2: base, class: "rl-grid" }));
          }
        }
        var okBins = new Array(nb).fill(0), badBins = new Array(nb).fill(0);
        times.forEach(function (tt, i) {
          var b = Math.min(nb - 1, Math.floor(tt / BIN));
          if (!row.ok || row.ok[i]) okBins[b]++; else badBins[b]++;
        });
        var bw = plotW / nb;
        for (var b = 0; b < nb; b++) {
          var ho = okBins[b] / maxBin * h, hb = badBins[b] / maxBin * h;
          if (ho > 0) chart.appendChild(S.svg("rect", { x: LEFT + b * bw + 0.5, y: base - ho, width: Math.max(1, bw - 1), height: ho, class: "rl-ok" }));
          if (hb > 0) chart.appendChild(S.svg("rect", { x: LEFT + b * bw + 0.5, y: base - ho - hb, width: Math.max(1, bw - 1), height: hb, class: "rl-bad" }));
        }
        chart.appendChild(S.svg("line", { x1: LEFT, x2: W - RIGHT, y1: base, y2: base, class: "rl-axis" }));
        var right = row.ok ? "max " + row.span.count + " in any 1 s" + (row.key === "leaky" ? " (backend side)" : "")
          : row.sub + " · max " + row.span.count + " in any 1 s";
        chart.appendChild(S.svg("text", { x: W - RIGHT, y: y0 + 12, "text-anchor": "end", class: "rl-sub", text: right }));
      });
      var yAxis = TOP + ROW * 6 + 4;
      for (var s = 0; s <= DURATION; s += 2) {
        chart.appendChild(S.svg("text", { x: x(s), y: yAxis + 12, "text-anchor": s === 0 ? "start" : (s === DURATION ? "end" : "middle"), class: "rl-sub", text: s + "s" }));
      }
    }

    function stats(times, results, cfg, offeredPeak) {
      while (grid.firstChild) grid.removeChild(grid.firstChild);
      grid.appendChild(stat("Offered", times.length + " req · peak " + offeredPeak.count + "/s"));
      results.forEach(function (r) {
        var acc = 0;
        for (var i = 0; i < r.res.ok.length; i++) acc += r.res.ok[i];
        var pct = times.length ? acc / times.length * 100 : 100;
        var peak = maxInSpan(r.res.backend, 1).count;
        r.acc = acc; r.pct = pct; r.peak = peak;
        grid.appendChild(stat(r.name, pct.toFixed(0) + "% · peak " + peak + "/s"));
      });
      var limitW = Math.max(1, Math.round(cfg.limit * cfg.window));
      while (table.firstChild) table.removeChild(table.firstChild);
      table.appendChild(S.el("thead", {}, S.el("tr", {}, ["Algorithm", "Accepted", "Max in any 1 s (to backend)", "State per client", "Bound on any 1 s"].map(function (h) {
        return S.el("th", { text: h });
      }))));
      var tb = S.el("tbody");
      results.forEach(function (r) {
        var bound, over;
        if (r.key === "token") { bound = "≤ capacity + rate × 1 s = " + (cfg.capacity + cfg.refill); over = r.peak > cfg.refill; }
        else if (r.key === "leaky") { bound = "≤ leak rate + 1 = " + (cfg.refill + 1) + " (adds up to " + S.fmt(r.res.maxWait * 1000, 0) + " ms delay)"; over = r.peak > cfg.refill + 1; }
        else if (r.key === "fixed") { bound = "≤ 2 × per-window limit = " + (2 * limitW) + " at a boundary"; over = r.peak > cfg.limit; }
        else if (r.key === "log") { bound = "exactly ≤ " + limitW + " per " + cfg.window + " s window"; over = r.peak > cfg.limit; }
        else { bound = "≈ " + limitW + " per window (approximation)"; over = r.peak > cfg.limit; }
        var bytes = r.res.peakState * 8;
        tb.appendChild(S.el("tr", {}, [
          S.el("td", { text: r.name }),
          S.el("td", { text: r.acc + " (" + r.pct.toFixed(1) + "%)" }),
          S.el("td", { class: over ? "rl-over" : "", text: r.peak + (over ? " (above " + (r.key === "token" || r.key === "leaky" ? cfg.refill : cfg.limit) + "/s)" : "") }),
          S.el("td", { text: r.res.stateLabel + " ≈ " + bytes + " B" }),
          S.el("td", { text: bound })
        ]));
      });
      table.appendChild(tb);
      note.textContent = "Window algorithms allow " + limitW + " requests per " + cfg.window + " s window (limit × window). " +
        "Bucket algorithms use capacity " + cfg.capacity + " and rate " + cfg.refill + "/s. State sizes assume 8 bytes per field " +
        "and ignore key and map overhead, which in Redis is often 50–100 bytes per client.";
    }

    update();
  });
})();
