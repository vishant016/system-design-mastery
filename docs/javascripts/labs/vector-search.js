/* Lab: approximate nearest-neighbour search with a simplified HNSW graph on 2D points.
   Builds the index in the browser, animates a query and compares it with brute force.
   Pure logic lives between CORE-BEGIN / CORE-END so it can be tested in Node. */
(function () {
  "use strict";

  /* CORE-BEGIN */
  var COLORS = [
    { name: "blue", share: 0.50 },
    { name: "green", share: 0.30 },
    { name: "orange", share: 0.15 },
    { name: "purple", share: 0.05 }
  ];

  function mulberry(seed) {
    var a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function gauss(rand) { return Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand()); }
  function clamp01(v) { return v < 0.01 ? 0.01 : v > 0.99 ? 0.99 : v; }

  // Clustered points in the unit square, plus 12% uniform background; each point has a colour
  // drawn independently of its position (50/30/15/5%).
  function genPoints(n, seed) {
    var rand = mulberry(seed), C = 9, cl = [], i, wsum = 0;
    for (i = 0; i < C; i++) { var w = 0.4 + rand(); wsum += w; cl.push({ x: 0.1 + 0.8 * rand(), y: 0.1 + 0.8 * rand(), s: 0.025 + 0.05 * rand(), w: w }); }
    var X = new Float64Array(n), Y = new Float64Array(n), col = new Uint8Array(n);
    for (i = 0; i < n; i++) {
      if (rand() < 0.12) { X[i] = clamp01(rand()); Y[i] = clamp01(rand()); }
      else {
        var r = rand() * wsum, j = 0;
        while (j < C - 1 && r > cl[j].w) { r -= cl[j].w; j++; }
        X[i] = clamp01(cl[j].x + cl[j].s * gauss(rand)); Y[i] = clamp01(cl[j].y + cl[j].s * gauss(rand));
      }
      var u = rand(), acc = 0, c = 0;
      for (c = 0; c < COLORS.length - 1; c++) { acc += COLORS[c].share; if (u < acc) break; }
      col[i] = c;
    }
    return { n: n, x: X, y: Y, color: col };
  }

  // Sorted insert into an array of {id, d} kept in ascending d.
  function sortedInsert(arr, item) {
    var lo = 0, hi = arr.length;
    while (lo < hi) { var mid = (lo + hi) >> 1; if (arr[mid].d <= item.d) lo = mid + 1; else hi = mid; }
    arr.splice(lo, 0, item);
  }

  function HNSW(P, M, efC, seed) {
    var n = P.n;
    this.P = P; this.M = M; this.M0 = 2 * M; this.efC = efC;
    this.mL = 1 / Math.log(M);
    this.level = new Int8Array(n);
    this.links = new Array(n);
    this.entry = -1; this.maxLevel = -1;
    this.mark = new Int32Array(n); this.gen = 0;
    this.dc = 0;
    var rand = mulberry((seed ^ 0x5bd1e995) >>> 0);
    for (var i = 0; i < n; i++) {
      var lv = Math.min(8, Math.floor(-Math.log(1 - rand()) * this.mL));
      this.insert(i, lv);
    }
    this.buildDc = this.dc;
  }

  HNSW.prototype.dq = function (qx, qy, i) {
    this.dc++;
    var dx = this.P.x[i] - qx, dy = this.P.y[i] - qy;
    return dx * dx + dy * dy;
  };
  HNSW.prototype.dpp = function (a, b) {
    this.dc++;
    var dx = this.P.x[a] - this.P.x[b], dy = this.P.y[a] - this.P.y[b];
    return dx * dx + dy * dy;
  };

  // Algorithm 2 of Malkov & Yashunin, with an optional attribute filter applied the way hnswlib
  // does it: filtered-out nodes are still traversed, but never enter the result set.
  HNSW.prototype.searchLayer = function (qx, qy, eps, ef, layer, color, trace) {
    var P = this.P, gen = ++this.gen, mark = this.mark, links = this.links;
    var filtered = color >= 0;
    var C = [], W = [], i;
    for (i = 0; i < eps.length; i++) {
      var e0 = eps[i];
      mark[e0.id] = gen;
      sortedInsert(C, { id: e0.id, d: e0.d, from: -1 });
      if (!filtered || P.color[e0.id] === color) sortedInsert(W, { id: e0.id, d: e0.d });
    }
    while (C.length) {
      var c = C.shift();
      var bound = W.length ? W[W.length - 1].d : Infinity;
      if (c.d > bound && (W.length >= ef || !filtered)) break;
      if (trace) trace.push({ t: "x", l: layer, id: c.id, from: c.from });
      var nb = links[c.id][layer];
      for (i = 0; i < nb.length; i++) {
        var e = nb[i];
        if (mark[e] === gen) continue;
        mark[e] = gen;
        var de = this.dq(qx, qy, e);
        if (trace) trace.push({ t: "e", l: layer, id: e, from: c.id });
        bound = W.length ? W[W.length - 1].d : Infinity;
        if (W.length < ef || de < bound) {
          sortedInsert(C, { id: e, d: de, from: c.id });
          if (!filtered || P.color[e] === color) {
            sortedInsert(W, { id: e, d: de });
            if (W.length > ef) W.pop();
          }
        }
      }
    }
    return W;
  };

  // Algorithm 4 (the neighbour-selection heuristic): keep a candidate only if it is closer to the
  // base point than to every neighbour already kept. This keeps links that point in new directions.
  HNSW.prototype.select = function (base, cands, m) {
    var res = [];
    for (var i = 0; i < cands.length && res.length < m; i++) {
      var c = cands[i], good = true;
      for (var j = 0; j < res.length; j++) if (this.dpp(c.id, res[j].id) < c.d) { good = false; break; }
      if (good) res.push(c);
    }
    return res;
  };

  HNSW.prototype.insert = function (i, lv) {
    var P = this.P, l;
    this.level[i] = lv;
    this.links[i] = [];
    for (l = 0; l <= lv; l++) this.links[i].push([]);
    if (this.entry < 0) { this.entry = i; this.maxLevel = lv; return; }
    var qx = P.x[i], qy = P.y[i];
    var ep = [{ id: this.entry, d: this.dq(qx, qy, this.entry) }];
    for (l = this.maxLevel; l > lv; l--) ep = [this.searchLayer(qx, qy, ep, 1, l, -1, null)[0]];
    for (l = Math.min(lv, this.maxLevel); l >= 0; l--) {
      var W = this.searchLayer(qx, qy, ep, this.efC, l, -1, null);
      var nb = this.select(i, W, this.M);
      var mmax = l === 0 ? this.M0 : this.M;
      this.links[i][l] = nb.map(function (x) { return x.id; });
      for (var j = 0; j < nb.length; j++) {
        var e = nb[j].id, el = this.links[e][l];
        el.push(i);
        if (el.length > mmax) {
          var self = this;
          var cands = el.map(function (id) { return { id: id, d: self.dpp(e, id) }; }).sort(function (a, b) { return a.d - b.d; });
          this.links[e][l] = this.select(e, cands, mmax).map(function (x) { return x.id; });
        }
      }
      ep = W;
    }
    if (lv > this.maxLevel) { this.maxLevel = lv; this.entry = i; }
  };

  // opt: {ef, k, color (-1 = no filter), mode: "post" | "during", trace: bool}
  HNSW.prototype.query = function (qx, qy, opt) {
    this.dc = 0;
    var trace = opt.trace ? [] : null, l;
    var ep = [{ id: this.entry, d: this.dq(qx, qy, this.entry) }];
    if (trace) trace.push({ t: "x", l: this.maxLevel, id: this.entry, from: -1 });
    for (l = this.maxLevel; l > 0; l--) {
      var W1 = this.searchLayer(qx, qy, ep, 1, l, -1, trace);
      ep = [W1[0]];
    }
    var color = opt.color === undefined ? -1 : opt.color;
    var during = color >= 0 && opt.mode === "during";
    var ef = Math.max(opt.ef, opt.k);
    var W = this.searchLayer(qx, qy, ep, ef, 0, during ? color : -1, trace);
    var P = this.P;
    if (color >= 0 && !during) W = W.filter(function (x) { return P.color[x.id] === color; });
    W = W.slice(0, opt.k);
    return { ids: W.map(function (x) { return x.id; }), d: W.map(function (x) { return x.d; }), distCount: this.dc, trace: trace, ef: ef };
  };

  HNSW.prototype.levelCounts = function () {
    var out = [];
    for (var l = 0; l <= this.maxLevel; l++) out.push(0);
    for (var i = 0; i < this.P.n; i++) for (l = 0; l <= this.level[i]; l++) out[l]++;
    return out;
  };

  function bruteForce(P, qx, qy, k, color) {
    var all = [], count = 0;
    for (var i = 0; i < P.n; i++) {
      var dx = P.x[i] - qx, dy = P.y[i] - qy;
      count++;
      if (color >= 0 && P.color[i] !== color) continue;
      all.push({ id: i, d: dx * dx + dy * dy });
    }
    all.sort(function (a, b) { return a.d - b.d || a.id - b.id; });
    var top = all.slice(0, k);
    return { ids: top.map(function (x) { return x.id; }), d: top.map(function (x) { return x.d; }), distCount: count, allowed: all.length };
  }

  function recall(found, truth) {
    if (!truth.length) return 1;
    var set = {}, hit = 0;
    truth.forEach(function (id) { set[id] = 1; });
    found.forEach(function (id) { if (set[id]) hit++; });
    return hit / truth.length;
  }

  // Query points are data points plus a little noise, like real queries that land near real content.
  function randomQueries(P, n, seed) {
    var rand = mulberry(seed), out = [];
    for (var i = 0; i < n; i++) {
      var j = Math.floor(rand() * P.n);
      out.push([clamp01(P.x[j] + 0.02 * gauss(rand)), clamp01(P.y[j] + 0.02 * gauss(rand))]);
    }
    return out;
  }

  function measure(index, queries, opt) {
    var r = 0, dc = 0, ret = 0;
    queries.forEach(function (q) {
      var res = index.query(q[0], q[1], opt);
      var truth = bruteForce(index.P, q[0], q[1], opt.k, opt.color === undefined ? -1 : opt.color);
      r += recall(res.ids, truth.ids); dc += res.distCount; ret += res.ids.length;
    });
    var n = queries.length;
    return { recall: r / n, distCount: dc / n, returned: ret / n };
  }

  var core = { COLORS: COLORS, genPoints: genPoints, HNSW: HNSW, bruteForce: bruteForce, recall: recall, randomQueries: randomQueries, measure: measure };
  if (typeof module === "object" && module && module.exports) module.exports = core;
  /* CORE-END */

  if (typeof window === "undefined" || typeof document === "undefined" || !window.SDLab) return;
  var S = window.SDLab;

  S.onReady("lab-vector-search", function (root) {
    var ID = "#lab-vector-search";
    S.injectStyle("sd-style-vector-search", [
      ID + "{--vs-c0:#1e88e5;--vs-c1:#43a047;--vs-c2:#fb8c00;--vs-c3:#8e24aa;--vs-hit:#2e7d32;--vs-miss:#c62828;--vs-trace:var(--md-accent-fg-color);}",
      "[data-md-color-scheme='slate'] " + ID + "{--vs-c0:#64b5f6;--vs-c1:#81c784;--vs-c2:#ffb74d;--vs-c3:#ce93d8;--vs-hit:#81c784;--vs-miss:#ef9a9a;}",
      ID + " svg.vs-svg{cursor:crosshair;touch-action:manipulation;}",
      ID + " svg.vs-svg:focus{outline:2px solid var(--md-accent-fg-color);outline-offset:2px;}",
      ID + " .vs-pt{fill-opacity:.5;}",
      ID + " .vs-pt.vs-dim{fill-opacity:.12;}",
      ID + " .vs-pt.vs-off{fill-opacity:.15;}",
      ID + " .vs-pt.vs-vis{fill-opacity:1;stroke:var(--md-default-fg-color);stroke-width:.8;}",
      ID + " .vs-pt.vs-exp{fill-opacity:1;stroke:var(--vs-trace);stroke-width:2;}",
      ID + " .vs-edges{fill:none;stroke:var(--md-default-fg-color);stroke-opacity:.16;stroke-width:.6;}",
      ID + " .vs-ev{stroke:var(--md-default-fg-color);stroke-opacity:.22;stroke-width:.7;}",
      ID + " .vs-hop{stroke:var(--vs-trace);stroke-width:2;stroke-linecap:round;}",
      ID + " .vs-hop.vs-up{stroke-width:3.2;stroke-dasharray:6 3;}",
      ID + " .vs-hit{fill:none;stroke:var(--vs-hit);stroke-width:2;}",
      ID + " .vs-miss{fill:none;stroke:var(--vs-miss);stroke-width:2;stroke-dasharray:3 2;}",
      ID + " .vs-q{stroke:var(--md-default-fg-color);stroke-width:2.5;}",
      ID + " .vs-lbl{fill:var(--md-default-fg-color);font-size:11px;}",
      ID + " .vs-legend span{display:inline-flex;align-items:center;margin-right:.9rem;white-space:nowrap;}",
      ID + " .vs-sw{display:inline-block;width:.8em;height:.8em;border-radius:50%;margin-right:.3em;}",
      ID + " .vs-ring{display:inline-block;width:.8em;height:.8em;border-radius:50%;margin-right:.3em;border:2px solid;box-sizing:border-box;}",
      ID + " .vs-status{margin:.4rem 0;font-weight:600;}"
    ].join("\n"));

    var st = { n: 1000, M: 6, efC: 24, ef: 10, k: 10, seed: 11, color: -1, mode: "post", layerView: "none", speed: 4 };
    var P, index, q = null, res = null, truth = null, trace = [], shown = 0, running = false, rafId = null, rebuildTimer = null;
    var c = {};

    // ---- controls ----
    var playBtn = S.button("Play", function () { if (shown >= trace.length) restart(); setRunning(!running); });
    var stepBtn = S.button("Step", function () { setRunning(false); advance(1, true); }, "sd-secondary");
    var resetBtn = S.button("Reset", function () { setRunning(false); restart(); }, "sd-secondary");
    var randBtn = S.button("Random query", function () { randomQuery(); }, "sd-secondary");
    var reseedBtn = S.button("Reseed points", function () { st.seed = (Math.imul(st.seed, 1103515245) + 12345) >>> 0 || 1; rebuild(); }, "sd-secondary");
    c.speed = S.slider("Animation speed", { min: 1, max: 20, step: 1, value: st.speed, format: function (v) { return v + " steps/frame"; } }, function (v) { st.speed = v; });
    c.n = S.slider("Points", { min: 300, max: 1500, step: 100, value: st.n }, function (v) { st.n = v; scheduleRebuild(); });
    c.M = S.slider("M (links per node)", { min: 4, max: 24, step: 2, value: st.M }, function (v) { st.M = v; scheduleRebuild(); });
    c.efC = S.slider("efConstruction", { min: 4, max: 200, step: 4, value: st.efC }, function (v) { st.efC = v; scheduleRebuild(); });
    c.ef = S.slider("efSearch", { min: 1, max: 200, step: 1, value: st.ef }, function (v) { st.ef = v; rerun(); });
    c.k = S.slider("k", { min: 1, max: 20, step: 1, value: st.k }, function (v) { st.k = v; rerun(); });
    c.layer = S.el("select", { "aria-label": "Layer view" });
    c.layer.addEventListener("change", function () { st.layerView = c.layer.value; drawEdges(); drawPoints(); });
    c.filter = S.el("select", { "aria-label": "Filter" }, [S.el("option", { value: "-1", text: "no filter" })].concat(COLORS.map(function (col, i) {
      return S.el("option", { value: String(i), text: "only " + col.name + " (" + Math.round(col.share * 100) + "% of points)" });
    })));
    c.filter.addEventListener("change", function () { st.color = +c.filter.value; drawPoints(); rerun(); });
    c.mode = S.el("select", { "aria-label": "Filter mode" }, [
      S.el("option", { value: "post", text: "post-filter (search, then drop)" }),
      S.el("option", { value: "during", text: "filter during traversal" })
    ]);
    c.mode.addEventListener("change", function () { st.mode = c.mode.value; rerun(); });
    var measureBtn = S.button("Measure 100 queries across efSearch", function () { measureTable(); }, "sd-secondary");

    root.appendChild(S.el("div", { class: "sd-controls" }, [playBtn, stepBtn, resetBtn, randBtn, c.speed.wrap]));
    root.appendChild(S.el("div", { class: "sd-controls" }, [c.n.wrap, c.M.wrap, c.efC.wrap, c.ef.wrap, c.k.wrap]));
    root.appendChild(S.el("div", { class: "sd-controls" }, [
      S.el("label", {}, ["Layer view: ", c.layer]),
      S.el("label", {}, ["Filter: ", c.filter]),
      S.el("label", {}, ["Filter mode: ", c.mode]),
      reseedBtn
    ]));

    var VW = 640, VH = 440, PAD = 10;
    function sx(v) { return PAD + v * (VW - 2 * PAD); }
    function sy(v) { return PAD + v * (VH - 2 * PAD); }
    var svgEl = S.svg("svg", { class: "sd-canvas vs-svg", viewBox: "0 0 " + VW + " " + VH, tabindex: "0", role: "img",
      "aria-label": "Points in a plane. Click to place a query point, or press Enter for a random query." });
    var gEdges = S.svg("g"), gPts = S.svg("g"), gTrace = S.svg("g"), gOver = S.svg("g");
    var edgePath = S.svg("path", { class: "vs-edges", d: "" });
    gEdges.appendChild(edgePath);
    var layerLbl = S.svg("text", { x: 14, y: VH - 14, class: "vs-lbl", text: "" });
    [gEdges, gPts, gTrace, gOver, layerLbl].forEach(function (g) { svgEl.appendChild(g); });
    svgEl.addEventListener("click", function (ev) {
      var r = svgEl.getBoundingClientRect ? svgEl.getBoundingClientRect() : null;
      if (!r || !r.width || !r.height) { randomQuery(); return; }
      var x = (ev.clientX - r.left) / r.width * VW, y = (ev.clientY - r.top) / r.height * VH;
      setQuery((x - PAD) / (VW - 2 * PAD), (y - PAD) / (VH - 2 * PAD), true);
    });
    svgEl.addEventListener("keydown", function (ev) { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); randomQuery(); } });

    var legend = S.el("div", { class: "vs-legend", "aria-hidden": "true" }, COLORS.map(function (col, i) {
      return S.el("span", {}, [S.el("span", { class: "vs-sw", style: "background:var(--vs-c" + i + ")" }), col.name]);
    }).concat([
      S.el("span", {}, [S.el("span", { class: "vs-ring", style: "border-color:var(--vs-hit)" }), "returned and a true neighbour"]),
      S.el("span", {}, [S.el("span", { class: "vs-ring", style: "border-color:var(--vs-miss);border-style:dashed" }), "true neighbour missed"]),
      S.el("span", {}, [S.el("span", { class: "vs-ring", style: "border-color:var(--vs-trace)" }), "expanded by the search"])
    ]));
    var status = S.el("div", { class: "vs-status", role: "status", "aria-live": "polite" });
    var grid = S.el("div", { class: "sd-grid" });
    var missedBox = S.el("div", { class: "sd-log" });
    var table = S.el("table", { class: "sd-table" });
    root.appendChild(svgEl);
    root.appendChild(legend);
    root.appendChild(status);
    root.appendChild(grid);
    root.appendChild(missedBox);
    root.appendChild(S.el("div", { class: "sd-controls", style: "margin-top:.6rem" }, [measureBtn]));
    root.appendChild(S.el("div", { style: "overflow-x:auto" }, table));

    var ptEls = [], touched = [], ptState = null, queryCount = 0;

    function scheduleRebuild() {
      setRunning(false);
      if (rebuildTimer) clearTimeout(rebuildTimer);
      status.textContent = "Rebuilding the index…";
      rebuildTimer = setTimeout(function () { rebuildTimer = null; rebuild(); }, 150);
    }

    function rebuild() {
      setRunning(false);
      P = genPoints(st.n, st.seed);
      var t0 = Date.now();
      index = new HNSW(P, st.M, st.efC, st.seed);
      index.buildMs = Date.now() - t0;
      // layer options
      var prev = st.layerView;
      c.layer.innerHTML = "";
      c.layer.appendChild(S.el("option", { value: "none", text: "points only" }));
      for (var l = 0; l <= index.maxLevel; l++) c.layer.appendChild(S.el("option", { value: String(l), text: "layer " + l + " links" }));
      st.layerView = c.layer.querySelector("option[value='" + prev + "']") ? prev : "none";
      c.layer.value = st.layerView;
      // points
      while (gPts.firstChild) gPts.removeChild(gPts.firstChild);
      ptEls = []; touched = []; ptState = new Uint8Array(P.n);
      for (var i = 0; i < P.n; i++) {
        var e = S.svg("circle", { cx: sx(P.x[i]).toFixed(1), cy: sy(P.y[i]).toFixed(1), r: (1.9 + 1.3 * index.level[i]).toFixed(1), fill: "var(--vs-c" + P.color[i] + ")", class: "vs-pt" });
        ptEls.push(e);
        gPts.appendChild(e);
      }
      drawEdges();
      drawPoints();
      table.innerHTML = "";
      if (q) setQuery(q[0], q[1], false); else setQuery(0.5, 0.5, false);
    }

    function drawEdges() {
      var lv = st.layerView === "none" ? -1 : +st.layerView, d = [];
      if (lv >= 0) {
        for (var i = 0; i < P.n; i++) {
          if (index.level[i] < lv) continue;
          var nb = index.links[i][lv], x1 = sx(P.x[i]).toFixed(1), y1 = sy(P.y[i]).toFixed(1);
          for (var j = 0; j < nb.length; j++) if (nb[j] > i || index.links[nb[j]][lv].indexOf(i) < 0) d.push("M" + x1 + " " + y1 + "L" + sx(P.x[nb[j]]).toFixed(1) + " " + sy(P.y[nb[j]]).toFixed(1));
        }
      }
      edgePath.setAttribute("d", d.join(""));
      layerLbl.textContent = lv >= 0 ? "Layer " + lv + ": " + index.levelCounts()[lv] + " nodes" : "";
    }

    function baseClass(i) {
      var lv = st.layerView === "none" ? -1 : +st.layerView;
      if (lv > 0 && index.level[i] < lv) return "vs-pt vs-dim";
      if (st.color >= 0 && P.color[i] !== st.color) return "vs-pt vs-off";
      return "vs-pt";
    }
    function drawPoints() {
      for (var i = 0; i < P.n; i++) { ptEls[i].setAttribute("class", baseClass(i)); ptState[i] = 0; }
      touched = [];
      applyTrace(0, shown, false);
    }

    function randomQuery() {
      queryCount++;
      var qs = randomQueries(P, 1, (Math.imul(st.seed, 31) + queryCount * 7919) >>> 0);
      setQuery(qs[0][0], qs[0][1], true);
    }

    function setQuery(x, y, animate) {
      q = [Math.max(0, Math.min(1, x)), Math.max(0, Math.min(1, y))];
      compute();
      if (animate) { restart(); setRunning(true); }
      else { clearTrace(); shown = trace.length; applyTrace(0, shown); drawResult(); }
    }

    function rerun() {
      if (!q) return;
      setRunning(false);
      compute();
      clearTrace(); shown = trace.length; applyTrace(0, shown); drawResult();
    }

    function compute() {
      res = index.query(q[0], q[1], { ef: st.ef, k: st.k, color: st.color, mode: st.mode, trace: true });
      truth = bruteForce(P, q[0], q[1], st.k, st.color);
      trace = res.trace;
      drawStats();
    }

    function clearTrace() {
      for (var i = 0; i < touched.length; i++) { ptEls[touched[i]].setAttribute("class", baseClass(touched[i])); ptState[touched[i]] = 0; }
      touched = [];
      while (gTrace.firstChild) gTrace.removeChild(gTrace.firstChild);
      while (gOver.firstChild) gOver.removeChild(gOver.firstChild);
      shown = 0;
      if (q) drawQuery();
    }
    function restart() { clearTrace(); drawQuery(); }

    function drawQuery() {
      var x = sx(q[0]), y = sy(q[1]);
      gOver.appendChild(S.svg("line", { x1: x - 7, y1: y - 7, x2: x + 7, y2: y + 7, class: "vs-q" }));
      gOver.appendChild(S.svg("line", { x1: x - 7, y1: y + 7, x2: x + 7, y2: y - 7, class: "vs-q" }));
    }

    function applyTrace(from, to, lines) {
      for (var i = from; i < to && i < trace.length; i++) {
        var ev = trace[i], want = ev.t === "x" ? 2 : 1;
        if (ptState[ev.id] < want) {
          if (!ptState[ev.id]) touched.push(ev.id);
          ptState[ev.id] = want;
          ptEls[ev.id].setAttribute("class", want === 2 ? "vs-pt vs-exp" : "vs-pt vs-vis");
        }
        if (lines !== false && ev.from >= 0) {
          var a = ev.from, b = ev.id;
          gTrace.appendChild(S.svg("line", { x1: sx(P.x[a]).toFixed(1), y1: sy(P.y[a]).toFixed(1), x2: sx(P.x[b]).toFixed(1), y2: sy(P.y[b]).toFixed(1),
            class: ev.t === "x" ? "vs-hop" + (ev.l > 0 ? " vs-up" : "") : "vs-ev" }));
        }
      }
    }

    function advance(nSteps, fromStep) {
      if (!trace.length) return;
      // a "step" ends at the next expansion, so each press shows one node being expanded
      var to = shown;
      for (var s = 0; s < nSteps && to < trace.length; s++) {
        to++;
        while (to < trace.length && trace[to].t !== "x") to++;
      }
      applyTrace(shown, to);
      shown = to;
      if (shown >= trace.length) { drawResult(); if (!fromStep) setRunning(false); }
      drawStats();
    }

    function drawResult() {
      while (gOver.firstChild) gOver.removeChild(gOver.firstChild);
      var got = {};
      res.ids.forEach(function (id) { got[id] = 1; });
      var truthSet = {};
      truth.ids.forEach(function (id) { truthSet[id] = 1; });
      res.ids.forEach(function (id) {
        gOver.appendChild(S.svg("circle", { cx: sx(P.x[id]), cy: sy(P.y[id]), r: 6.5, class: truthSet[id] ? "vs-hit" : "vs-miss" }));
      });
      truth.ids.forEach(function (id) {
        if (!got[id]) gOver.appendChild(S.svg("circle", { cx: sx(P.x[id]), cy: sy(P.y[id]), r: 8.5, class: "vs-miss" }));
      });
      drawQuery();
    }

    function setRunning(v) {
      running = !!v && shown < trace.length;
      playBtn.textContent = running ? "Pause" : "Play";
      if (running && !rafId && typeof requestAnimationFrame === "function") rafId = requestAnimationFrame(frame);
    }
    function frame() {
      rafId = null;
      if (!running) return;
      if (!root.isConnected) { running = false; return; }
      advance(st.speed, false);
      if (running) rafId = requestAnimationFrame(frame);
    }

    function stat(label, value, cls) {
      return S.el("div", { class: "sd-stat" }, [S.el("div", { class: "sd-stat-label", text: label }), S.el("div", { class: "sd-stat-value " + (cls || ""), text: value })]);
    }

    function drawStats() {
      var r = recall(res.ids, truth.ids), kk = truth.ids.length;
      var perLayer = {}, exp = 0;
      trace.forEach(function (ev) { if (ev.t === "x") { exp++; perLayer[ev.l] = (perLayer[ev.l] || 0) + 1; } });
      grid.innerHTML = "";
      grid.appendChild(stat("Recall@" + st.k, (r * 100).toFixed(0) + "%", r >= 0.999 ? "sd-ok" : r >= 0.8 ? "sd-warn" : "sd-bad"));
      grid.appendChild(stat("Results returned", res.ids.length + " of " + st.k, res.ids.length < Math.min(st.k, truth.allowed) ? "sd-bad" : ""));
      grid.appendChild(stat("Distance computations", res.distCount + " vs " + P.n + " brute force"));
      grid.appendChild(stat("Share of brute force", (res.distCount / P.n * 100).toFixed(1) + "%"));
      grid.appendChild(stat("Nodes expanded", exp + " (ef = " + res.ef + ")"));
      if (st.color >= 0) grid.appendChild(stat("Exact search on the filtered set", truth.allowed + " distances, 100% recall"));
      var lc = index.levelCounts();
      grid.appendChild(stat("Layers (nodes)", lc.map(function (v, i) { return "L" + i + ":" + v; }).join(" ")));
      var missed = [];
      truth.ids.forEach(function (id, rank) { if (res.ids.indexOf(id) < 0) missed.push("#" + id + " (true rank " + (rank + 1) + ")"); });
      missedBox.textContent = missed.length ? "Missed true neighbours: " + missed.join(", ") : "No true neighbour missed: the approximate answer equals brute force.";
      var filt = st.color >= 0 ? " Filter: " + COLORS[st.color].name + " only (" + truth.allowed + " of " + P.n + " points), " + (st.mode === "post" ? "post-filter" : "during traversal") + "." : "";
      // No per-frame animation counter here: this is a live region, so it should change once per query.
      var txt = "Recall@" + st.k + " " + (r * 100).toFixed(0) + "% (" + Math.round(r * kk) + " of " + kk + "), " + res.distCount + " distance computations vs " + P.n +
        " for brute force. Index built in " + index.buildMs + " ms." + filt;
      if (status.textContent !== txt) status.textContent = txt;
    }

    function measureTable() {
      var qs = randomQueries(P, 100, st.seed + 99);
      var efs = [1, 4, 8, 16, 32, 64, 128, 200].filter(function (e) { return e >= 1; });
      table.innerHTML = "";
      table.appendChild(S.el("caption", { text: "Mean over 100 queries near the data, k = " + st.k + (st.color >= 0 ? ", filter " + COLORS[st.color].name + " (" + (st.mode === "post" ? "post-filter" : "during traversal") + ")" : "") + ". efSearch below k is raised to k." }));
      table.appendChild(S.el("thead", {}, [S.el("tr", {}, ["efSearch", "Recall@" + st.k, "Results returned", "Distance computations", "Share of N"].map(function (h) { return S.el("th", { text: h }); }))]));
      var tb = S.el("tbody");
      efs.forEach(function (e) {
        var m = measure(index, qs, { ef: e, k: st.k, color: st.color, mode: st.mode });
        tb.appendChild(S.el("tr", {}, [
          S.el("td", { text: String(Math.max(e, st.k)) }),
          S.el("td", { text: (m.recall * 100).toFixed(1) + "%" }),
          S.el("td", { text: m.returned.toFixed(1) }),
          S.el("td", { text: m.distCount.toFixed(0) }),
          S.el("td", { text: (m.distCount / P.n * 100).toFixed(1) + "%" })
        ]));
      });
      table.appendChild(tb);
    }

    rebuild();
  });
})();
