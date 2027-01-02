/* Lab: Bloom filter (and counting Bloom filter) with live false-positive measurement.
   Pure logic lives between CORE-BEGIN / CORE-END so it can be tested in Node. */
(function () {
  "use strict";

  /* CORE-BEGIN */
  // k bit positions by double hashing (Kirsch–Mitzenmacher): g_i = h1 + i * h2 (mod m),
  // with h1, h2 from the same 32-bit hash under two different seeds. h2 is forced into [1, m-1]
  // so the k probes never collapse onto one position.
  function positions(item, m, k, hash) {
    var h1 = hash("s1:" + item) % m;
    var h2 = m > 1 ? 1 + (hash("s2:" + item) % (m - 1)) : 0;
    var out = new Array(k);
    for (var i = 0; i < k; i++) out[i] = (h1 + i * h2) % m;
    return out;
  }

  // counting=false: classic Bloom filter (cells are 0/1).
  // counting=true: each cell is a 4-bit counter (saturates at 15 and then never decrements).
  function Bloom(m, k, counting, hash) {
    this.m = Math.max(1, Math.round(m)); this.k = Math.max(1, Math.round(k)); this.counting = counting; this.hash = hash;
    this.c = new Uint8Array(this.m);
    this.saturated = 0;
  }
  Bloom.prototype.pos = function (item) { return positions(item, this.m, this.k, this.hash); };
  Bloom.prototype.add = function (item) {
    var p = this.pos(item);
    for (var i = 0; i < p.length; i++) {
      if (!this.counting) this.c[p[i]] = 1;
      else if (this.c[p[i]] < 15) { this.c[p[i]]++; if (this.c[p[i]] === 15) this.saturated++; }
    }
  };
  Bloom.prototype.has = function (item) {
    var p = this.pos(item);
    for (var i = 0; i < p.length; i++) if (this.c[p[i]] === 0) return false;
    return true;
  };
  // Counting filter: safe delete of an item that was inserted.
  Bloom.prototype.remove = function (item) {
    if (!this.counting || !this.has(item)) return false;
    var p = this.pos(item);
    for (var i = 0; i < p.length; i++) if (this.c[p[i]] > 0 && this.c[p[i]] < 15) this.c[p[i]]--;
    return true;
  };
  // Plain filter: the tempting but wrong "delete" that clears the item's bits.
  Bloom.prototype.naiveRemove = function (item) {
    var p = this.pos(item);
    for (var i = 0; i < p.length; i++) this.c[p[i]] = 0;
  };
  Bloom.prototype.setBits = function () {
    var s = 0;
    for (var i = 0; i < this.m; i++) if (this.c[i]) s++;
    return s;
  };

  function theoreticalFpr(m, n, k) { return Math.pow(1 - Math.exp(-k * n / m), k); }
  function expectedFill(m, n, k) { return 1 - Math.exp(-k * n / m); }
  function optimalK(m, n) { return n > 0 ? (m / n) * Math.LN2 : Infinity; }
  function bitsFor(n, p) { return Math.ceil(-n * Math.log(p) / (Math.LN2 * Math.LN2)); }
  function measureFpr(filter, probes, tag, isMember) {
    var fp = 0, tested = 0;
    for (var i = 0; i < probes; i++) {
      var s = "probe-" + tag + "-" + i;
      if (isMember && isMember(s)) continue;
      tested++;
      if (filter.has(s)) fp++;
    }
    return tested ? fp / tested : 0;
  }
  function randomItems(n, rand) {
    var out = [];
    for (var i = 0; i < n; i++) out.push("user:" + Math.floor(rand() * 1e9).toString(36));
    return out;
  }
  /* CORE-END */

  if (typeof window === "undefined" || !window.SDLab) return;
  var S = window.SDLab;

  S.onReady("lab-bloom-filter", function (root) {
    S.injectStyle("sd-style-bloom-filter", [
      "#lab-bloom-filter{--bf-on:var(--md-primary-fg-color);--bf-off:var(--md-default-fg-color--lightest);--bf-hit:var(--md-accent-fg-color);--bf-zero:#c62828;}",
      "[data-md-color-scheme='slate'] #lab-bloom-filter{--bf-on:#7986cb;--bf-zero:#ef9a9a;}",
      "#lab-bloom-filter .bf-on{fill:var(--bf-on);} #lab-bloom-filter .bf-off{fill:var(--bf-off);}",
      "#lab-bloom-filter .bf-probe{fill:none;stroke:var(--bf-hit);stroke-width:2.5;}",
      "#lab-bloom-filter .bf-probe0{fill:none;stroke:var(--bf-zero);stroke-width:2.5;}",
      "#lab-bloom-filter .bf-num{fill:var(--md-primary-bg-color);font-size:9px;text-anchor:middle;font-family:var(--md-code-font-family);pointer-events:none;}",
      "#lab-bloom-filter .bf-txt{fill:var(--md-default-fg-color);font-size:11px;}",
      "#lab-bloom-filter .bf-axis{stroke:var(--md-default-fg-color);opacity:.3;}",
      "#lab-bloom-filter .bf-line{fill:none;stroke:var(--md-primary-fg-color);stroke-width:2;}",
      "[data-md-color-scheme='slate'] #lab-bloom-filter .bf-line{stroke:#9fa8da;}",
      "#lab-bloom-filter .bf-mark{fill:var(--md-accent-fg-color);}",
      "#lab-bloom-filter .bf-result{border-left:4px solid var(--md-accent-fg-color);padding:.4rem .7rem;margin:.6rem 0;background:var(--md-default-bg-color);border-radius:4px;min-height:1.5em;}",
      "#lab-bloom-filter .bf-row{display:flex;flex-wrap:wrap;gap:1rem;align-items:flex-start;}",
      "#lab-bloom-filter .bf-grid{flex:2 1 360px;} #lab-bloom-filter .bf-chart{flex:1 1 240px;max-width:360px;}",
      "#lab-bloom-filter .bf-sub{opacity:.75;font-size:.65rem;}"
    ].join("\n"));

    var seed = 3, items = [], userItems = [], filter, lastProbe = null, corrupted = 0;
    var mS = S.slider("m (bits)", { min: 64, max: 4096, step: 64, value: 512 }, rebuildAll);
    var kS = S.slider("k (hashes)", { min: 1, max: 16, step: 1, value: 3 }, rebuild);
    var nS = S.slider("n (random items)", { min: 0, max: 1000, step: 5, value: 50 }, rebuildAll);
    var countingCb = S.el("input", { type: "checkbox", id: "bf-counting" });
    countingCb.addEventListener("change", function () { rebuild(); });
    var word = S.el("input", { type: "text", value: "alice", size: 14, "aria-label": "Word to insert, query or delete" });
    var delBtn = S.button("Delete", doDelete, "sd-secondary");

    var ctl1 = S.el("div", { class: "sd-controls" }, [mS.wrap, kS.wrap, nS.wrap]);
    var ctl2 = S.el("div", { class: "sd-controls" }, [
      S.el("label", {}, ["Word ", word]),
      S.button("Insert", doInsert), S.button("Query", doQuery), delBtn,
      S.button("Use optimal k", function () { var k = optimalK(mS.value(), Math.max(1, items.length)); kS.set(S.clamp(Math.round(k), 1, 16)); rebuild(); }, "sd-secondary"),
      S.el("label", { for: "bf-counting" }, [countingCb, " counting Bloom filter (4-bit counters)"]),
      S.button("Reseed", function () { seed = (seed * 69069 + 1) >>> 0; rebuildAll(); }, "sd-secondary")
    ]);
    var result = S.el("div", { class: "bf-result", "aria-live": "polite" });
    var gridSvg = S.svg("svg", { class: "sd-canvas", role: "img", "aria-label": "Bit array of the Bloom filter" });
    var chart = S.svg("svg", { class: "sd-canvas", viewBox: "0 0 320 200", role: "img", "aria-label": "Theoretical false positive rate as a function of k" });
    var stats = S.el("div", { class: "sd-grid" });

    root.appendChild(ctl1);
    root.appendChild(ctl2);
    root.appendChild(result);
    root.appendChild(stats);
    root.appendChild(S.el("div", { class: "bf-row" }, [
      S.el("div", { class: "bf-grid" }, [gridSvg, S.el("div", { class: "bf-sub", text: "Filled cell = bit set (or counter > 0). Outlined cells = the k positions checked by the last query or insert; a red outline is a zero that proves absence." })]),
      S.el("div", { class: "bf-chart" }, [chart, S.el("div", { class: "bf-sub", text: "Theoretical false-positive rate vs k at the current m and n (log scale). Dot = current k." })])
    ]));

    function genItems() {
      var all = randomItems(1000, S.rng(seed));
      items = all.slice(0, nS.value()).concat(userItems);
    }
    function rebuildAll() { genItems(); rebuild(); }
    function rebuild() {
      filter = new Bloom(mS.value(), kS.value(), countingCb.checked, S.hash32);
      items.forEach(function (it) { filter.add(it); });
      corrupted = 0;
      lastProbe = null;
      delBtn.textContent = countingCb.checked ? "Delete" : "Naive delete (clear bits)";
      render();
    }
    function itemSet() { var s = {}; items.forEach(function (i) { s[i] = 1; }); return s; }

    function doInsert() {
      var w = word.value.trim();
      if (!w) return;
      if (items.indexOf(w) < 0) { items.push(w); userItems.push(w); filter.add(w); }
      lastProbe = { item: w, pos: filter.pos(w) };
      setResult("Inserted \"" + w + "\": set positions " + lastProbe.pos.join(", ") + ".", "");
      render();
    }
    function doQuery() {
      var w = word.value.trim();
      if (!w) return;
      lastProbe = { item: w, pos: filter.pos(w) };
      var has = filter.has(w), member = items.indexOf(w) >= 0;
      if (!has) setResult("\"" + w + "\" is DEFINITELY NOT in the set: at least one checked position is 0.", member ? "sd-bad" : "sd-ok",
        member ? " This is a false negative, caused by an unsafe delete." : "");
      else if (member) setResult("\"" + w + "\" is PROBABLY in the set (all " + kS.value() + " positions set), and it really was inserted.", "sd-ok", "");
      else setResult("\"" + w + "\" is PROBABLY in the set (all positions set), but it was never inserted: a FALSE POSITIVE.", "sd-warn", "");
      render();
    }
    function doDelete() {
      var w = word.value.trim(), idx = items.indexOf(w);
      if (!w) return;
      lastProbe = { item: w, pos: filter.pos(w) };
      if (countingCb.checked) {
        if (idx < 0) { setResult("Refusing to delete \"" + w + "\": it was never inserted. Decrementing its counters would create false negatives for other items.", "sd-warn", ""); render(); return; }
        filter.remove(w);
        items.splice(idx, 1);
        var u = userItems.indexOf(w); if (u >= 0) userItems.splice(u, 1);
        setResult("Deleted \"" + w + "\" by decrementing its " + kS.value() + " counters. Every remaining item still tests positive.", "sd-ok", "");
      } else {
        filter.naiveRemove(w);
        if (idx >= 0) { items.splice(idx, 1); var v = userItems.indexOf(w); if (v >= 0) userItems.splice(v, 1); }
        var fn = items.filter(function (it) { return !filter.has(it); });
        corrupted = fn.length;
        setResult("Cleared the bits of \"" + w + "\". " + fn.length + " other inserted item(s) now test NEGATIVE (false negatives)" + (fn.length ? ", e.g. \"" + fn[0] + "\"" : "") +
          ". Bits are shared, so a plain Bloom filter cannot delete.", fn.length ? "sd-bad" : "sd-warn", "");
      }
      render();
    }
    function setResult(text, cls, extra) {
      while (result.firstChild) result.removeChild(result.firstChild);
      result.appendChild(S.el("span", { class: cls, text: text + (extra || "") }));
    }

    function stat(label, value, sub) {
      return S.el("div", { class: "sd-stat" }, [S.el("div", { class: "sd-stat-label", text: label }), S.el("div", { class: "sd-stat-value", text: value }),
        sub ? S.el("div", { class: "bf-sub", text: sub }) : null]);
    }

    function render() {
      var m = mS.value(), k = kS.value(), n = items.length;
      // stats
      var set = itemSet();
      var measured = measureFpr(filter, 10000, seed, function (s) { return set[s] === 1; });
      var theo = theoreticalFpr(m, n, k), optK = optimalK(m, n);
      while (stats.firstChild) stats.removeChild(stats.firstChild);
      stats.appendChild(stat("Items inserted (n)", String(n), (m / Math.max(1, n)).toFixed(1) + " bits per item"));
      stats.appendChild(stat("Fill ratio", (filter.setBits() / m * 100).toFixed(1) + "%", "expected " + (expectedFill(m, n, k) * 100).toFixed(1) + "% = 1 − e^(−kn/m)"));
      stats.appendChild(stat("FPR theory", fmtP(theo), "(1 − e^(−kn/m))^k"));
      stats.appendChild(stat("FPR measured", fmtP(measured), "10,000 random non-members"));
      stats.appendChild(stat("Optimal k", isFinite(optK) ? optK.toFixed(2) : "–", "(m/n) ln 2" + (isFinite(optK) ? " → FPR " + fmtP(theoreticalFpr(m, n, Math.max(1, Math.round(optK)))) : "")));
      stats.appendChild(stat("Memory", S.fmtBytes(countingCb.checked ? m / 2 : m / 8), countingCb.checked ? "4 bits per counter (4× a plain filter)" : "1 bit per cell"));
      stats.appendChild(stat("m for 1% FPR at this n", n ? bitsFor(n, 0.01) + " bits" : "–", "≈ 9.6 bits per item"));
      if (countingCb.checked && filter.saturated) stats.appendChild(stat("Saturated counters", String(filter.saturated), "stuck at 15; never decremented"));
      if (corrupted) stats.appendChild(stat("False negatives", String(corrupted), "caused by naive delete"));
      drawGrid(m);
      drawChart(m, n, k);
    }
    function fmtP(p) { return p === 0 ? "0%" : p < 0.0001 ? p.toExponential(1) : (p * 100).toFixed(p < 0.01 ? 3 : 2) + "%"; }

    function drawGrid(m) {
      while (gridSvg.firstChild) gridSvg.removeChild(gridSvg.firstChild);
      var cols = m <= 128 ? 16 : m <= 512 ? 32 : 64, rows = Math.ceil(m / cols), W = 640, cell = W / cols, gap = cell > 8 ? 1.5 : 0.6;
      gridSvg.setAttribute("viewBox", "0 0 " + W + " " + (rows * cell));
      var showNum = filter.counting && cell >= 18;
      var frag = document.createDocumentFragment();
      for (var i = 0; i < m; i++) {
        var x = (i % cols) * cell, y = Math.floor(i / cols) * cell;
        frag.appendChild(S.svg("rect", { x: x + gap / 2, y: y + gap / 2, width: cell - gap, height: cell - gap, rx: cell > 8 ? 2 : 0, class: filter.c[i] ? "bf-on" : "bf-off" }));
        if (showNum && filter.c[i]) frag.appendChild(S.svg("text", { x: x + cell / 2, y: y + cell / 2 + 3, class: "bf-num", text: String(filter.c[i]) }));
      }
      if (lastProbe) {
        lastProbe.pos.forEach(function (p) {
          var x = (p % cols) * cell, y = Math.floor(p / cols) * cell;
          frag.appendChild(S.svg("rect", { x: x + 0.5, y: y + 0.5, width: cell - 1, height: cell - 1, class: filter.c[p] ? "bf-probe" : "bf-probe0" }));
        });
      }
      gridSvg.appendChild(frag);
    }

    function drawChart(m, n, k) {
      while (chart.firstChild) chart.removeChild(chart.firstChild);
      var L = 46, R = 310, T = 10, B = 170, lo = -8, hi = 0;   // log10 scale from 1e-8 to 1
      var x = function (kk) { return L + (kk - 1) / 15 * (R - L); };
      var y = function (p) { var l = Math.log(Math.max(p, 1e-8)) / Math.LN10; return B - (l - lo) / (hi - lo) * (B - T); };
      for (var d = lo; d <= hi; d += 2) {
        chart.appendChild(S.svg("line", { x1: L, x2: R, y1: y(Math.pow(10, d)), y2: y(Math.pow(10, d)), class: "bf-axis" }));
        chart.appendChild(S.svg("text", { x: L - 4, y: y(Math.pow(10, d)) + 4, "text-anchor": "end", class: "bf-txt", text: "1e" + d }));
      }
      [1, 4, 8, 12, 16].forEach(function (kk) { chart.appendChild(S.svg("text", { x: x(kk), y: B + 14, "text-anchor": "middle", class: "bf-txt", text: String(kk) })); });
      chart.appendChild(S.svg("text", { x: (L + R) / 2, y: B + 28, "text-anchor": "middle", class: "bf-txt", text: "k (number of hash functions)" }));
      var pts = [];
      for (var kk = 1; kk <= 16; kk++) pts.push(x(kk).toFixed(1) + "," + y(theoreticalFpr(m, n, kk)).toFixed(1));
      chart.appendChild(S.svg("polyline", { points: pts.join(" "), class: "bf-line" }));
      chart.appendChild(S.svg("circle", { cx: x(k), cy: y(theoreticalFpr(m, n, k)), r: 5, class: "bf-mark" }));
    }

    setResult("Insert or query a word. Try querying words you never inserted until you find a false positive.", "", "");
    rebuildAll();
  });
})();
