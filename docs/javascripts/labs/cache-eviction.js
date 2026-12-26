/* Lab: cache eviction policies (LRU, LFU, FIFO, W-TinyLFU-lite, Belady OPT) on the same workload.
   Pure logic lives between CORE-BEGIN / CORE-END so it can be tested in Node. */
(function () {
  "use strict";

  /* CORE-BEGIN */
  // ---------- workloads ----------
  function zipfCdf(K, alpha) {
    var cdf = new Float64Array(K), sum = 0;
    for (var i = 0; i < K; i++) { sum += 1 / Math.pow(i + 1, alpha); cdf[i] = sum; }
    for (var j = 0; j < K; j++) cdf[j] /= sum;
    return cdf;
  }
  function sampleCdf(cdf, u) {
    var lo = 0, hi = cdf.length - 1;
    while (lo < hi) { var mid = (lo + hi) >> 1; if (cdf[mid] < u) lo = mid + 1; else hi = mid; }
    return lo;
  }
  function permutation(K, rand) {
    var p = new Int32Array(K);
    for (var i = 0; i < K; i++) p[i] = i;
    for (var j = K - 1; j > 0; j--) { var r = Math.floor(rand() * (j + 1)); var t = p[j]; p[j] = p[r]; p[r] = t; }
    return p;
  }
  // type: "zipf" | "uniform" | "scan" | "shift"; o = {K, n, alpha}
  function genWorkload(type, o, rand) {
    var K = o.K, n = o.n, out = new Int32Array(n), i = 0;
    if (type === "uniform") {
      for (; i < n; i++) out[i] = Math.floor(rand() * K);
    } else if (type === "zipf") {
      var cdf = zipfCdf(K, o.alpha), perm = permutation(K, rand);
      for (; i < n; i++) out[i] = perm[sampleCdf(cdf, rand())];
    } else if (type === "scan") {
      // hot set = 20% of keys with Zipf popularity; cold 80% is read by sequential scans
      var hotK = Math.max(1, Math.round(K * 0.2)), coldK = K - hotK, hcdf = zipfCdf(hotK, o.alpha);
      var scanLen = Math.round(K * 0.3), burst = 1500, ptr = 0;
      while (i < n) {
        for (var a = 0; a < burst && i < n; a++) out[i++] = sampleCdf(hcdf, rand());
        for (var b = 0; b < scanLen && i < n; b++) { out[i++] = hotK + (ptr % coldK); ptr++; }
      }
    } else if (type === "shift") {
      // Zipf popularity, but the identity of the hot keys changes completely 4 times
      var scdf = zipfCdf(K, o.alpha), phases = 4, per = Math.ceil(n / phases), sperm = null;
      for (; i < n; i++) {
        if (i % per === 0) sperm = permutation(K, rand);
        out[i] = sperm[sampleCdf(scdf, rand())];
      }
    }
    return out;
  }

  // ---------- policies: access(key) -> {hit, evicted}; contents() -> [{key, f}] in eviction order ----------
  function LRU(cap) { this.cap = cap; this.m = new Map(); }
  LRU.prototype.access = function (k) {
    if (this.m.has(k)) { this.m.delete(k); this.m.set(k, 1); return { hit: true }; }
    var ev;
    if (this.cap <= 0) return { hit: false };
    if (this.m.size >= this.cap) { ev = this.m.keys().next().value; this.m.delete(ev); }
    this.m.set(k, 1);
    return { hit: false, evicted: ev };
  };
  LRU.prototype.contents = function () { return Array.from(this.m.keys()).map(function (k) { return { key: k }; }); };

  function FIFO(cap) { this.cap = cap; this.m = new Map(); }
  FIFO.prototype.access = function (k) {
    if (this.m.has(k)) return { hit: true };
    var ev;
    if (this.cap <= 0) return { hit: false };
    if (this.m.size >= this.cap) { ev = this.m.keys().next().value; this.m.delete(ev); }
    this.m.set(k, 1);
    return { hit: false, evicted: ev };
  };
  FIFO.prototype.contents = LRU.prototype.contents;

  // O(1) LFU: frequency buckets; ties broken by least-recently-used within the bucket.
  // Counts live only while a key is cached (a re-admitted key starts again at 1).
  function LFU(cap) { this.cap = cap; this.freq = new Map(); this.buckets = new Map(); this.minFreq = 0; }
  LFU.prototype._add = function (k, f) {
    this.freq.set(k, f);
    var b = this.buckets.get(f);
    if (!b) { b = new Map(); this.buckets.set(f, b); }
    b.set(k, 1);
  };
  LFU.prototype.access = function (k) {
    var f = this.freq.get(k);
    if (f !== undefined) {
      var b = this.buckets.get(f);
      b.delete(k);
      if (b.size === 0) { this.buckets.delete(f); if (this.minFreq === f) this.minFreq = f + 1; }
      this._add(k, f + 1);
      return { hit: true };
    }
    if (this.cap <= 0) return { hit: false };
    var ev;
    if (this.freq.size >= this.cap) {
      var mb = this.buckets.get(this.minFreq);
      ev = mb.keys().next().value;
      mb.delete(ev);
      if (mb.size === 0) this.buckets.delete(this.minFreq);
      this.freq.delete(ev);
    }
    this._add(k, 1);
    this.minFreq = 1;
    return { hit: false, evicted: ev };
  };
  LFU.prototype.contents = function () {
    var fs = Array.from(this.buckets.keys()).sort(function (a, b) { return a - b; }), out = [], self = this;
    fs.forEach(function (f) { self.buckets.get(f).forEach(function (_, k) { out.push({ key: k, f: f }); }); });
    return out;
  };

  // Count-Min Sketch with 4-bit saturating counters and periodic halving ("aging").
  function mix32(h) {
    h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 16;
    return h >>> 0;
  }
  function keyHash(k) {
    if (typeof k === "number") return mix32((k | 0) ^ 0x9e3779b9);
    var h = 0x811c9dc5, s = String(k);
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return mix32(h);
  }
  function Sketch(cap) {
    var w = 16;
    while (w < cap * 4) w *= 2;
    this.w = w; this.d = 4; this.t = new Uint8Array(w * 4);
    this.sampleSize = Math.max(10 * cap, 32); this.adds = 0;
  }
  Sketch.prototype._idx = function (k, i) { return i * this.w + (mix32(keyHash(k) + Math.imul(i + 1, 0x9e3779b1)) & (this.w - 1)); };
  Sketch.prototype.add = function (k) {
    for (var i = 0; i < this.d; i++) { var j = this._idx(k, i); if (this.t[j] < 15) this.t[j]++; }
    if (++this.adds >= this.sampleSize) {
      for (var x = 0; x < this.t.length; x++) this.t[x] >>= 1;
      this.adds = this.adds >> 1;
    }
  };
  Sketch.prototype.estimate = function (k) {
    var m = 15;
    for (var i = 0; i < this.d; i++) m = Math.min(m, this.t[this._idx(k, i)]);
    return m;
  };

  // W-TinyLFU-lite: 1% window LRU in front of a main LRU; when the window overflows, its victim
  // (the candidate) only enters main if the sketch says it is more popular than main's LRU victim.
  function TinyLFU(cap) {
    this.cap = cap;
    this.wcap = cap > 1 ? Math.max(1, Math.round(cap * 0.01)) : cap;
    this.mcap = cap - this.wcap;
    this.win = new Map(); this.main = new Map(); this.sketch = new Sketch(cap);
  }
  TinyLFU.prototype.access = function (k) {
    this.sketch.add(k);
    if (this.win.has(k)) { this.win.delete(k); this.win.set(k, 1); return { hit: true }; }
    if (this.main.has(k)) { this.main.delete(k); this.main.set(k, 1); return { hit: true }; }
    if (this.cap <= 0) return { hit: false };
    this.win.set(k, 1);
    var ev;
    if (this.win.size > this.wcap) {
      var cand = this.win.keys().next().value;
      this.win.delete(cand);
      if (this.main.size < this.mcap) this.main.set(cand, 1);
      else if (this.mcap <= 0) ev = cand;
      else {
        var victim = this.main.keys().next().value;
        if (this.sketch.estimate(cand) > this.sketch.estimate(victim)) {
          this.main.delete(victim); this.main.set(cand, 1); ev = victim;
        } else ev = cand;
      }
    }
    return { hit: false, evicted: ev };
  };
  TinyLFU.prototype.contents = function () {
    var out = [];
    this.win.forEach(function (_, k) { out.push({ key: k, seg: "window" }); });
    this.main.forEach(function (_, k) { out.push({ key: k, seg: "main" }); });
    return out;
  };

  // Belady's optimal (offline): on a miss with a full cache, evict the key whose next use is
  // farthest in the future, or bypass the new key if it is needed even later than all of them.
  function optHits(trace, cap) {
    var n = trace.length, next = new Float64Array(n), seen = new Map(), hits = new Uint8Array(n);
    for (var i = n - 1; i >= 0; i--) {
      next[i] = seen.has(trace[i]) ? seen.get(trace[i]) : Infinity;
      seen.set(trace[i], i);
    }
    if (cap <= 0) return hits;
    var cache = new Map(), heap = [];  // max-heap of [nextUse, key], lazily invalidated
    function push(e) {
      heap.push(e); var c = heap.length - 1;
      while (c > 0) { var p = (c - 1) >> 1; if (heap[p][0] >= heap[c][0]) break; var t = heap[p]; heap[p] = heap[c]; heap[c] = t; c = p; }
    }
    function pop() {
      var top = heap[0], last = heap.pop();
      if (heap.length) {
        heap[0] = last; var c = 0;
        for (;;) {
          var l = 2 * c + 1, r = l + 1, m = c;
          if (l < heap.length && heap[l][0] > heap[m][0]) m = l;
          if (r < heap.length && heap[r][0] > heap[m][0]) m = r;
          if (m === c) break;
          var t = heap[m]; heap[m] = heap[c]; heap[c] = t; c = m;
        }
      }
      return top;
    }
    function cleanTop() { while (heap.length && cache.get(heap[0][1]) !== heap[0][0]) pop(); }
    for (var j = 0; j < n; j++) {
      var k = trace[j];
      if (cache.has(k)) { hits[j] = 1; cache.set(k, next[j]); push([next[j], k]); continue; }
      if (cache.size < cap) { cache.set(k, next[j]); push([next[j], k]); continue; }
      cleanTop();
      if (heap[0][0] > next[j]) { cache.delete(pop()[1]); cache.set(k, next[j]); push([next[j], k]); }
    }
    return hits;
  }

  function simulate(trace, cap) {
    var policies = [
      { key: "lru", name: "LRU", p: new LRU(cap) },
      { key: "lfu", name: "LFU", p: new LFU(cap) },
      { key: "fifo", name: "FIFO", p: new FIFO(cap) },
      { key: "tiny", name: "W-TinyLFU-lite", p: new TinyLFU(cap) }
    ];
    var out = policies.map(function (x) {
      var hits = new Uint8Array(trace.length);
      for (var i = 0; i < trace.length; i++) hits[i] = x.p.access(trace[i]).hit ? 1 : 0;
      return { key: x.key, name: x.name, hits: hits };
    });
    out.push({ key: "opt", name: "OPT (Belady, offline)", hits: optHits(trace, cap) });
    return out;
  }
  function ratio(hits, from, to) {
    var s = 0;
    for (var i = from; i < to; i++) s += hits[i];
    return to > from ? s / (to - from) : 0;
  }
  /* CORE-END */

  if (typeof window === "undefined" || !window.SDLab) return;
  var S = window.SDLab;

  S.onReady("lab-cache-eviction", function (root) {
    S.injectStyle("sd-style-cache-eviction", [
      "#lab-cache-eviction{--ce-lru:#3f51b5;--ce-lfu:#ef6c00;--ce-fifo:#757575;--ce-tiny:#2e7d32;--ce-opt:var(--md-default-fg-color);}",
      "[data-md-color-scheme='slate'] #lab-cache-eviction{--ce-lru:#9fa8da;--ce-lfu:#ffb74d;--ce-fifo:#bdbdbd;--ce-tiny:#81c784;}",
      "#lab-cache-eviction .ce-txt{fill:var(--md-default-fg-color);font-size:12px;}",
      "#lab-cache-eviction .ce-sub{fill:var(--md-default-fg-color);opacity:.65;font-size:11px;}",
      "#lab-cache-eviction .ce-axis{stroke:var(--md-default-fg-color);opacity:.3;}",
      "#lab-cache-eviction .ce-gridline{stroke:var(--md-default-fg-color);opacity:.12;}",
      "#lab-cache-eviction .ce-legend{display:flex;flex-wrap:wrap;gap:1rem;margin:.3rem 0;}",
      "#lab-cache-eviction .ce-sw{display:inline-block;width:1.2em;height:.25em;margin-right:.3em;vertical-align:middle;}",
      "#lab-cache-eviction h4{margin:1rem 0 .4rem;}",
      "#lab-cache-eviction .ce-step td{font-family:var(--md-code-font-family);}",
      "#lab-cache-eviction .ce-hit{color:#2e7d32;font-weight:700;}",
      "#lab-cache-eviction .ce-miss{color:#c62828;font-weight:700;}",
      "[data-md-color-scheme='slate'] #lab-cache-eviction .ce-hit{color:#81c784;}",
      "[data-md-color-scheme='slate'] #lab-cache-eviction .ce-miss{color:#ef9a9a;}",
      "#lab-cache-eviction .ce-cur{background:var(--md-accent-fg-color--transparent);}",
      "#lab-cache-eviction .ce-slot{display:inline-block;min-width:1.8em;padding:0 .25em;margin:0 .15em .1em 0;border:1px solid var(--md-default-fg-color--lighter);border-radius:4px;text-align:center;}",
      "#lab-cache-eviction .ce-slot.ce-new{border-color:var(--md-accent-fg-color);border-width:2px;}",
      "#lab-cache-eviction .ce-steps-wrap{overflow-x:auto;}"
    ].join("\n"));

    var K = 1000, N = 20000, BUCKETS = 40, seed = 7;
    var COLORS = { lru: "var(--ce-lru)", lfu: "var(--ce-lfu)", fifo: "var(--ce-fifo)", tiny: "var(--ce-tiny)", opt: "var(--ce-opt)" };

    var wlSel = S.el("select", { "aria-label": "Workload" }, [
      S.el("option", { value: "zipf", text: "Zipf (static popularity)" }),
      S.el("option", { value: "uniform", text: "Uniform random" }),
      S.el("option", { value: "scan", text: "Scan-heavy (hot set + sequential scans)" }),
      S.el("option", { value: "shift", text: "Shifting hot set (4 phases)" })
    ]);
    wlSel.addEventListener("change", update);
    var alpha = S.slider("Zipf skew α", { min: 0.3, max: 1.6, step: 0.1, value: 0.9, format: function (v) { return v.toFixed(1); } }, update);
    var size = S.slider("Cache size", { min: 1, max: 50, step: 1, value: 5, format: function (v) { return v + "% (" + Math.round(K * v / 100) + " keys)"; } }, update);
    var seedOut = S.el("span", { class: "ce-sub" });
    var ctl = S.el("div", { class: "sd-controls" }, [
      S.el("label", {}, ["Workload ", wlSel]), alpha.wrap, size.wrap,
      S.button("Reseed", function () { seed = (seed * 1664525 + 1013904223) >>> 0; update(); }), seedOut
    ]);
    var grid = S.el("div", { class: "sd-grid" });
    var bars = S.svg("svg", { class: "sd-canvas", viewBox: "0 0 760 180", role: "img", "aria-label": "Overall hit ratio per policy" });
    var legend = S.el("div", { class: "ce-legend" });
    var line = S.svg("svg", { class: "sd-canvas", viewBox: "0 0 760 260", role: "img", "aria-label": "Hit ratio over time per policy" });
    var info = S.el("p", { class: "ce-sub" });

    root.appendChild(ctl);
    root.appendChild(info);
    root.appendChild(grid);
    root.appendChild(S.el("h4", { text: "Overall hit ratio" }));
    root.appendChild(bars);
    root.appendChild(S.el("h4", { text: "Hit ratio over time (windows of " + (N / BUCKETS) + " accesses)" }));
    root.appendChild(legend);
    root.appendChild(line);

    function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }

    function update() {
      var type = wlSel.value;
      alpha.input.disabled = type === "uniform";
      var cap = Math.round(K * size.value() / 100);
      var trace = genWorkload(type, { K: K, n: N, alpha: alpha.value() }, S.rng(seed));
      var res = simulate(trace, cap);
      seedOut.textContent = "seed " + seed;
      var distinct = new Set(trace).size;
      info.textContent = N.toLocaleString() + " accesses over " + K + " keys (" + distinct + " distinct touched), cache holds " + cap +
        " keys. Hit ratios include the cold-start misses at the beginning.";
      clear(grid);
      res.forEach(function (r) {
        r.total = ratio(r.hits, 0, N);
        grid.appendChild(S.el("div", { class: "sd-stat" }, [
          S.el("div", { class: "sd-stat-label", text: r.name }),
          S.el("div", { class: "sd-stat-value", style: "color:" + COLORS[r.key], text: (r.total * 100).toFixed(1) + "%" })
        ]));
      });
      drawBars(res);
      drawLines(res, type);
    }

    function drawBars(res) {
      clear(bars);
      var L = 170, Wd = 760 - L - 60, rowH = 32;
      res.forEach(function (r, i) {
        var y = 10 + i * rowH;
        bars.appendChild(S.svg("text", { x: L - 8, y: y + 15, "text-anchor": "end", class: "ce-txt", text: r.name }));
        bars.appendChild(S.svg("rect", { x: L, y: y, width: Wd, height: 20, fill: "none", class: "ce-axis" }));
        bars.appendChild(S.svg("rect", { x: L, y: y, width: Math.max(1, r.total * Wd), height: 20, fill: COLORS[r.key], opacity: r.key === "opt" ? 0.35 : 0.85 }));
        bars.appendChild(S.svg("text", { x: L + Math.max(1, r.total * Wd) + 6, y: y + 15, class: "ce-txt", text: (r.total * 100).toFixed(1) + "%" }));
      });
    }

    function drawLines(res, type) {
      clear(line); clear(legend);
      var L = 40, R = 750, T = 10, B = 230, per = N / BUCKETS;
      var x = function (i) { return L + (i + 0.5) / BUCKETS * (R - L); };
      var y = function (v) { return B - v * (B - T); };
      for (var g = 0; g <= 4; g++) {
        var gv = g / 4;
        line.appendChild(S.svg("line", { x1: L, x2: R, y1: y(gv), y2: y(gv), class: "ce-gridline" }));
        line.appendChild(S.svg("text", { x: L - 6, y: y(gv) + 4, "text-anchor": "end", class: "ce-sub", text: (gv * 100) + "%" }));
      }
      if (type === "shift") {
        for (var ph = 1; ph < 4; ph++) {
          var px = L + ph / 4 * (R - L);
          line.appendChild(S.svg("line", { x1: px, x2: px, y1: T, y2: B, class: "ce-axis", "stroke-dasharray": "4 4" }));
          line.appendChild(S.svg("text", { x: px + 4, y: T + 12, class: "ce-sub", text: "hot set changes" }));
        }
      }
      line.appendChild(S.svg("text", { x: (L + R) / 2, y: 252, "text-anchor": "middle", class: "ce-sub", text: "accesses →" }));
      res.forEach(function (r) {
        var pts = [];
        for (var b = 0; b < BUCKETS; b++) pts.push(x(b).toFixed(1) + "," + y(ratio(r.hits, b * per, (b + 1) * per)).toFixed(1));
        line.appendChild(S.svg("polyline", { points: pts.join(" "), fill: "none", stroke: COLORS[r.key], "stroke-width": r.key === "opt" ? 1.5 : 2.2,
          "stroke-dasharray": r.key === "opt" ? "5 4" : "none" }));
        legend.appendChild(S.el("span", {}, [S.el("span", { class: "ce-sw", style: "background:" + COLORS[r.key] }), r.name]));
      });
    }

    // ---------- step-by-step mode ----------
    root.appendChild(S.el("h4", { text: "Step by step: LRU vs LFU on a tiny cache" }));
    var seqIn = S.el("input", { type: "text", value: "A B C A B D A E B A F C A B G A", size: 40, "aria-label": "Access sequence (space separated keys)" });
    var stepCap = S.slider("Capacity", { min: 2, max: 6, step: 1, value: 3 }, resetSteps);
    var stepCtl = S.el("div", { class: "sd-controls" }, [
      S.el("label", {}, ["Sequence ", seqIn]), stepCap.wrap,
      S.button("◀ Prev", function () { setStep(cur - 1); }, "sd-secondary"),
      S.button("Next ▶", function () { setStep(cur + 1); }),
      S.button("Show all", function () { setStep(steps.length); }, "sd-secondary"),
      S.button("Reset", function () { setStep(0); }, "sd-secondary")
    ]);
    seqIn.addEventListener("change", resetSteps);
    var stepSummary = S.el("p", { class: "ce-sub" });
    var stepTable = S.el("table", { class: "sd-table ce-step" });
    root.appendChild(stepCtl);
    root.appendChild(stepSummary);
    root.appendChild(S.el("div", { class: "ce-steps-wrap" }, stepTable));
    root.appendChild(S.el("p", { class: "ce-sub", text: "Each row shows the cache after the access, next victim first. LFU shows key×count; ties are broken by least recent use." }));

    var steps = [], cur = 0;
    function resetSteps() {
      var seq = seqIn.value.trim().split(/[\s,]+/).filter(Boolean).slice(0, 60);
      var lru = new LRU(stepCap.value()), lfu = new LFU(stepCap.value());
      steps = seq.map(function (k) {
        var a = lru.access(k), b = lfu.access(k);
        return { key: k, lru: a, lfu: b, lruC: lru.contents(), lfuC: lfu.contents() };
      });
      setStep(Math.min(cur || 0, steps.length) || 0);
    }
    function cell(res, contents, key, showF) {
      var td = S.el("td");
      contents.forEach(function (c) {
        td.appendChild(S.el("span", { class: "ce-slot" + (c.key === key ? " ce-new" : ""), text: showF ? c.key + "×" + c.f : c.key }));
      });
      td.appendChild(S.el("span", { class: res.hit ? "ce-hit" : "ce-miss", text: res.hit ? " hit" : " miss" + (res.evicted !== undefined ? " (evict " + res.evicted + ")" : "") }));
      return td;
    }
    function setStep(n) {
      cur = S.clamp(n, 0, steps.length);
      clear(stepTable);
      stepTable.appendChild(S.el("thead", {}, S.el("tr", {}, [S.el("th", { text: "#" }), S.el("th", { text: "Access" }),
        S.el("th", { text: "LRU (next victim first)" }), S.el("th", { text: "LFU (next victim first)" })])));
      var tb = S.el("tbody"), lh = 0, fh = 0;
      for (var i = 0; i < cur; i++) {
        var s = steps[i];
        if (s.lru.hit) lh++;
        if (s.lfu.hit) fh++;
        tb.appendChild(S.el("tr", { class: i === cur - 1 ? "ce-cur" : "" }, [
          S.el("td", { text: String(i + 1) }), S.el("td", { text: s.key }),
          cell(s.lru, s.lruC, s.key, false), cell(s.lfu, s.lfuC, s.key, true)
        ]));
      }
      stepTable.appendChild(tb);
      stepSummary.textContent = "Step " + cur + " of " + steps.length + " · LRU hits " + lh + " · LFU hits " + fh;
    }

    update();
    resetSteps();
  });
})();
