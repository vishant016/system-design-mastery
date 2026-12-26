/* Lab: M/M/1 and M/M/c queueing explorer with analytic metrics and a seeded discrete-event simulation. */
(function () {
  "use strict";

  /* ---------- pure core (no DOM) ---------- */

  /* Erlang B blocking probability via the stable recursion B(k) = a B(k-1) / (k + a B(k-1)). */
  function erlangB(c, a) {
    var b = 1;
    for (var k = 1; k <= c; k++) b = (a * b) / (k + a * b);
    return b;
  }

  /* Erlang C: probability an arrival has to wait in an M/M/c queue (offered load a = lambda/mu). */
  function erlangC(c, a) {
    var rho = a / c;
    if (rho >= 1) return 1;
    var b = erlangB(c, a);
    return b / (1 - rho * (1 - b));
  }

  /* Analytic M/M/c metrics. Times are in the same unit as 1/mu. */
  function mmc(lambda, mu, c) {
    var a = lambda / mu, rho = a / c;
    if (!(rho < 1)) return { stable: false, a: a, rho: rho };
    var C = erlangC(c, a);
    var Wq = C / (c * mu - lambda);
    var W = Wq + 1 / mu;
    return { stable: true, a: a, rho: rho, C: C, Wq: Wq, W: W, Lq: lambda * Wq, L: lambda * W };
  }

  /* P(response time > t) for M/M/c FCFS: W = Wq + S, Wq = 0 w.p. 1-C else Exp(theta), S ~ Exp(mu). */
  function responseTail(t, lambda, mu, c) {
    var m = mmc(lambda, mu, c);
    if (!m.stable) return 1;
    var theta = c * mu - lambda;
    var eS = Math.exp(-mu * t);
    var sumTail;
    if (Math.abs(theta - mu) < 1e-6 * mu) sumTail = eS * (1 + mu * t);
    else sumTail = (theta * eS - mu * Math.exp(-theta * t)) / (theta - mu);
    return (1 - m.C) * eS + m.C * sumTail;
  }

  /* q-quantile of response time by bisection on the tail function. */
  function responsePercentile(q, lambda, mu, c) {
    if (!mmc(lambda, mu, c).stable) return Infinity;
    var target = 1 - q, lo = 0, hi = 1 / mu;
    while (responseTail(hi, lambda, mu, c) > target) hi *= 2;
    for (var i = 0; i < 80; i++) {
      var mid = (lo + hi) / 2;
      if (responseTail(mid, lambda, mu, c) > target) lo = mid; else hi = mid;
    }
    return (lo + hi) / 2;
  }

  function quantileSorted(sorted, q) {
    if (!sorted.length) return NaN;
    var idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return sorted[idx];
  }

  /* FCFS multi-server queue (Kiefer-Wolfowitz): each arrival takes the earliest-free server. */
  function simulate(lambda, mu, c, n, rand) {
    var free = new Float64Array(c);
    var warm = Math.floor(n * 0.1);
    var resp = [], waited = 0, sumW = 0, sumWq = 0, t = 0;
    for (var i = 0; i < n; i++) {
      t += -Math.log(1 - rand()) / lambda;
      var j = 0;
      for (var k = 1; k < c; k++) if (free[k] < free[j]) j = k;
      var start = free[j] > t ? free[j] : t;
      var svc = -Math.log(1 - rand()) / mu;
      free[j] = start + svc;
      if (i >= warm) {
        var r = start + svc - t;
        resp.push(r);
        sumW += r;
        sumWq += start - t;
        if (start > t) waited++;
      }
    }
    var m = resp.length;
    var sorted = resp.slice().sort(function (x, y) { return x - y; });
    return {
      count: m, mean: sumW / m, meanWq: sumWq / m, pWait: waited / m,
      p50: quantileSorted(sorted, 0.5), p95: quantileSorted(sorted, 0.95),
      p99: quantileSorted(sorted, 0.99), p999: quantileSorted(sorted, 0.999), max: sorted[m - 1],
      sorted: sorted
    };
  }

  var core = {
    erlangB: erlangB, erlangC: erlangC, mmc: mmc, responseTail: responseTail,
    responsePercentile: responsePercentile, quantileSorted: quantileSorted, simulate: simulate
  };
  if (typeof module === "object" && module && module.exports) module.exports = core;
  if (typeof document === "undefined" || typeof window === "undefined" || !window.SDLab) return;

  /* ---------- UI ---------- */
  var L = window.SDLab;
  var ID = "lab-queueing";

  L.injectStyle("sd-style-" + ID, [
    "#" + ID + " svg{color:var(--md-default-fg-color)}",
    "#" + ID + " .q-axis{stroke:currentColor;stroke-opacity:.4}",
    "#" + ID + " .q-grid{stroke:currentColor;stroke-opacity:.08}",
    "#" + ID + " .q-text{fill:currentColor;font-size:10px;font-family:var(--md-code-font-family)}",
    "#" + ID + " .q-mean{fill:none;stroke:var(--md-primary-fg-color);stroke-width:2.5}",
    "#" + ID + " .q-p99{fill:none;stroke:var(--md-accent-fg-color);stroke-width:2;stroke-dasharray:6 4}",
    "#" + ID + " .q-sep{fill:none;stroke:currentColor;stroke-opacity:.55;stroke-width:1.5;stroke-dasharray:2 3}",
    "#" + ID + " .q-point{fill:var(--md-accent-fg-color);stroke:var(--md-default-bg-color);stroke-width:2}",
    "#" + ID + " .q-bar{fill:var(--md-primary-fg-color);fill-opacity:.55}",
    "#" + ID + " .q-mark{stroke:var(--md-accent-fg-color);stroke-width:2}",
    "#" + ID + " .q-mark2{stroke:currentColor;stroke-width:1.5;stroke-dasharray:4 3}",
    "#" + ID + " .q-layout{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:.8rem;align-items:start}",
    "#" + ID + " .q-caption{font-size:.65rem;opacity:.8;margin:.2rem 0 0}",
    "#" + ID + " .q-warn{margin:.4rem 0}"
  ].join("\n"));

  function ms(sec) { return isFinite(sec) ? L.fmtDuration(sec) : "∞"; }

  L.onReady(ID, function (root) {
    var seed = 7;

    var lamS = L.slider("Arrival rate λ (req/s)", { min: 1, max: 120, value: 80 }, onParam);
    var muS = L.slider("Service rate μ per server (req/s)", { min: 1, max: 500, value: 100,
      format: function (v) { return v + " (" + (1000 / v).toFixed(v > 100 ? 1 : 0) + " ms)"; } }, onCapacity);
    var cS = L.slider("Servers c", { min: 1, max: 32, value: 1 }, onCapacity);
    var nS = L.slider("Simulated requests", { min: 1000, max: 100000, step: 1000, value: 20000,
      format: function (v) { return L.fmt(v, 0); } }, scheduleSim);
    var reseed = L.button("Reseed simulation", function () { seed = (seed * 1103515245 + 12345) >>> 0; runSim(); }, "sd-secondary");
    var seedOut = L.el("span", { class: "q-caption" });

    var warn = L.el("p", { class: "q-warn sd-bad", role: "alert" });
    var stats = L.el("div", { class: "sd-grid", "aria-live": "polite" });
    var curveSvg = L.svg("svg", { viewBox: "0 0 520 300", class: "sd-canvas", role: "img",
      "aria-label": "Mean and p99 response time versus utilization, with the current operating point marked" });
    var histSvg = L.svg("svg", { viewBox: "0 0 520 300", class: "sd-canvas", role: "img",
      "aria-label": "Histogram of simulated response times with analytic mean and simulated p99 marked" });
    var table = L.el("table", { class: "sd-table" });

    root.appendChild(L.el("div", { class: "sd-controls" }, [lamS.wrap, muS.wrap, cS.wrap]));
    root.appendChild(warn);
    root.appendChild(stats);
    root.appendChild(L.el("div", { class: "q-layout" }, [
      L.el("div", {}, [curveSvg, L.el("p", { class: "q-caption", text: "Solid: mean response W (shared queue, c servers). Dashed: analytic p99. Dotted: c separate single-server queues each getting λ/c (no pooling). Dot: you are here." })]),
      L.el("div", {}, [histSvg, L.el("p", { class: "q-caption", text: "Simulated response-time histogram (after a 10% warm-up). Solid line: analytic mean. Dashed line: simulated p99." })])
    ]));
    root.appendChild(L.el("h4", { text: "Discrete-event simulation vs. analytic model" }));
    root.appendChild(L.el("div", { class: "sd-controls" }, [nS.wrap, reseed, seedOut]));
    root.appendChild(L.el("div", { style: "overflow-x:auto" }, [table]));

    function params() { return { lambda: lamS.value(), mu: muS.value(), c: cS.value() }; }

    function onCapacity() {
      var cap = muS.value() * cS.value();
      var newMax = Math.max(10, Math.ceil(cap * 1.2));
      var cur = lamS.value();
      lamS.input.max = newMax;
      lamS.input.step = newMax > 2000 ? 5 : 1;
      if (cur > newMax) lamS.set(newMax); else lamS.set(cur);
      onParam();
    }
    function onParam() { renderAnalytic(); scheduleSim(); }

    var simTimer = null;
    function scheduleSim() {
      if (simTimer) clearTimeout(simTimer);
      simTimer = setTimeout(runSim, 120);
    }

    function stat(label, value, cls) {
      return L.el("div", { class: "sd-stat" }, [
        L.el("div", { class: "sd-stat-label", text: label }),
        L.el("div", { class: "sd-stat-value" + (cls ? " " + cls : ""), text: value })
      ]);
    }

    function renderAnalytic() {
      var p = params(), m = mmc(p.lambda, p.mu, p.c);
      stats.innerHTML = "";
      warn.textContent = m.stable ? "" :
        "Unstable: λ ≥ c·μ (" + p.lambda + " ≥ " + p.c * p.mu + " req/s). The queue grows without bound; there is no steady state, so the simulated numbers below just grow with the number of requests.";
      var rhoCls = m.rho < 0.7 ? "sd-ok" : m.rho < 0.9 ? "sd-warn" : "sd-bad";
      [
        stat("Utilization ρ = λ/(cμ)", (m.rho * 100).toFixed(1) + "%", rhoCls),
        stat("Offered load a = λ/μ", m.a.toFixed(2) + " Erlang"),
        stat("P(wait) (Erlang C)", m.stable ? (m.C * 100).toFixed(1) + "%" : "100%"),
        stat("Mean wait Wq", m.stable ? ms(m.Wq) : "∞"),
        stat("Mean response W", m.stable ? ms(m.W) : "∞", rhoCls),
        stat("p99 response", m.stable ? ms(responsePercentile(0.99, p.lambda, p.mu, p.c)) : "∞"),
        stat("In queue Lq = λWq", m.stable ? m.Lq.toFixed(2) : "∞"),
        stat("In system L = λW", m.stable ? m.L.toFixed(2) : "∞")
      ].forEach(function (s) { stats.appendChild(s); });
      drawCurve(p, m);
    }

    function drawCurve(p, m) {
      while (curveSvg.firstChild) curveSvg.removeChild(curveSvg.firstChild);
      var W = 520, H = 300, pl = 56, pr = 14, pt = 14, pb = 40;
      var pw = W - pl - pr, ph = H - pt - pb;
      var svc = 1 / p.mu;
      var yMax = svc * 12;
      function x(rho) { return pl + rho * pw; }
      function y(t) { return pt + ph - Math.min(1, t / yMax) * ph; }
      for (var g = 0; g <= 4; g++) {
        var tv = yMax * g / 4;
        curveSvg.appendChild(L.svg("line", { x1: pl, x2: W - pr, y1: y(tv), y2: y(tv), class: "q-grid" }));
        curveSvg.appendChild(L.svg("text", { x: pl - 4, y: y(tv) + 3, "text-anchor": "end", class: "q-text", text: ms(tv) }));
      }
      [0, 0.25, 0.5, 0.75, 1].forEach(function (r) {
        curveSvg.appendChild(L.svg("text", { x: x(r), y: H - pb + 14, "text-anchor": "middle", class: "q-text", text: Math.round(r * 100) + "%" }));
      });
      curveSvg.appendChild(L.svg("line", { x1: pl, x2: W - pr, y1: pt + ph, y2: pt + ph, class: "q-axis" }));
      curveSvg.appendChild(L.svg("line", { x1: pl, x2: pl, y1: pt, y2: pt + ph, class: "q-axis" }));
      curveSvg.appendChild(L.svg("text", { x: pl + pw / 2, y: H - 6, "text-anchor": "middle", class: "q-text", text: "utilization ρ" }));

      function path(fn) {
        var d = "", started = false;
        for (var i = 0; i <= 200; i++) {
          var rho = (i / 200) * 0.995;
          var t = fn(rho);
          if (!isFinite(t)) break;
          d += (started ? "L" : "M") + x(rho).toFixed(1) + " " + y(t).toFixed(1);
          started = true;
          if (t > yMax) break;
        }
        return d;
      }
      var c = p.c, mu = p.mu;
      if (c > 1) curveSvg.appendChild(L.svg("path", { class: "q-sep", d: path(function (rho) { return 1 / (mu - rho * mu); }) }));
      curveSvg.appendChild(L.svg("path", { class: "q-p99", d: path(function (rho) { return responsePercentile(0.99, rho * c * mu, mu, c); }) }));
      curveSvg.appendChild(L.svg("path", { class: "q-mean", d: path(function (rho) { return rho === 0 ? 1 / mu : mmc(rho * c * mu, mu, c).W; }) }));

      var lx = pl + 8, ly = pt + 6;
      [["q-mean", "mean W"], ["q-p99", "p99"]].concat(c > 1 ? [["q-sep", c + " separate queues (mean)"]] : []).forEach(function (it, i) {
        curveSvg.appendChild(L.svg("line", { x1: lx, x2: lx + 22, y1: ly + 6 + i * 14, y2: ly + 6 + i * 14, class: it[0] }));
        curveSvg.appendChild(L.svg("text", { x: lx + 28, y: ly + 9 + i * 14, class: "q-text", text: it[1] }));
      });

      var rhoNow = Math.min(m.rho, 0.995);
      var tNow = m.stable ? m.W : Infinity;
      var px = x(rhoNow), py = isFinite(tNow) ? y(tNow) : pt;
      curveSvg.appendChild(L.svg("circle", { cx: px, cy: py, r: 6, class: "q-point" }));
      var lbl = m.stable ? (tNow > yMax ? "W = " + ms(tNow) + " (off chart)" : "W = " + ms(tNow)) : "unstable";
      curveSvg.appendChild(L.svg("text", { x: Math.min(px, W - pr - 4), y: Math.max(pt + 10, py - 10), "text-anchor": px > W - 120 ? "end" : "start", class: "q-text", text: lbl }));
    }

    function runSim() {
      simTimer = null;
      var p = params();
      var res = simulate(p.lambda, p.mu, p.c, nS.value(), L.rng(seed));
      var m = mmc(p.lambda, p.mu, p.c);
      seedOut.textContent = "seed " + seed;
      table.innerHTML = "";
      table.appendChild(L.el("thead", {}, [L.el("tr", {}, ["Metric", "Analytic", "Simulated", "Difference"].map(function (h) { return L.el("th", { scope: "col", text: h }); }))]));
      var tb = L.el("tbody");
      function row(name, a, s, isTime) {
        var diff = m.stable && isFinite(a) && a > 0 ? ((s - a) / a * 100).toFixed(1) + "%" : "–";
        tb.appendChild(L.el("tr", {}, [
          L.el("td", { text: name }),
          L.el("td", { text: m.stable ? (isTime ? ms(a) : (a * 100).toFixed(1) + "%") : "∞" }),
          L.el("td", { text: isTime ? ms(s) : (s * 100).toFixed(1) + "%" }),
          L.el("td", { text: diff })
        ]));
      }
      var pct = function (q) { return m.stable ? responsePercentile(q, p.lambda, p.mu, p.c) : Infinity; };
      row("Mean response W", m.stable ? m.W : Infinity, res.mean, true);
      row("Mean wait Wq", m.stable ? m.Wq : Infinity, res.meanWq, true);
      row("p50 response", pct(0.5), res.p50, true);
      row("p95 response", pct(0.95), res.p95, true);
      row("p99 response", pct(0.99), res.p99, true);
      row("p99.9 response", pct(0.999), res.p999, true);
      row("P(wait > 0)", m.stable ? m.C : 1, res.pWait, false);
      tb.appendChild(L.el("tr", {}, [L.el("td", { text: "Measured requests (after warm-up)" }), L.el("td", { text: "–" }), L.el("td", { text: L.fmt(res.count, 0) }), L.el("td", { text: "" })]));
      table.appendChild(tb);
      drawHist(res, m);
    }

    function drawHist(res, m) {
      while (histSvg.firstChild) histSvg.removeChild(histSvg.firstChild);
      var W = 520, H = 300, pl = 44, pr = 14, pt = 14, pb = 40;
      var pw = W - pl - pr, ph = H - pt - pb;
      var xMax = res.p999 > 0 ? res.p999 : 1;
      var bins = 40, counts = new Array(bins).fill(0);
      res.sorted.forEach(function (v) { if (v <= xMax) counts[Math.min(bins - 1, Math.floor(v / xMax * bins))]++; });
      var cMax = Math.max.apply(null, counts) || 1;
      var bw = pw / bins;
      counts.forEach(function (cnt, i) {
        var h = cnt / cMax * ph;
        histSvg.appendChild(L.svg("rect", { x: (pl + i * bw + 0.5).toFixed(1), y: (pt + ph - h).toFixed(1), width: Math.max(0.5, bw - 1).toFixed(1), height: h.toFixed(1), class: "q-bar" }));
      });
      histSvg.appendChild(L.svg("line", { x1: pl, x2: W - pr, y1: pt + ph, y2: pt + ph, class: "q-axis" }));
      [0, 0.25, 0.5, 0.75, 1].forEach(function (f) {
        histSvg.appendChild(L.svg("text", { x: pl + f * pw, y: H - pb + 14, "text-anchor": "middle", class: "q-text", text: ms(xMax * f) }));
      });
      histSvg.appendChild(L.svg("text", { x: pl + pw / 2, y: H - 6, "text-anchor": "middle", class: "q-text", text: "response time (axis ends at simulated p99.9)" }));
      function mark(v, cls, label, dy) {
        if (!(v >= 0 && v <= xMax)) return;
        var xx = pl + v / xMax * pw;
        histSvg.appendChild(L.svg("line", { x1: xx, x2: xx, y1: pt, y2: pt + ph, class: cls }));
        histSvg.appendChild(L.svg("text", { x: xx + 4, y: pt + 10 + dy, class: "q-text", text: label }));
      }
      if (m.stable) mark(m.W, "q-mark", "mean " + ms(m.W), 0);
      mark(res.p99, "q-mark2", "p99 " + ms(res.p99), 14);
    }

    renderAnalytic();
    runSim();
  });
})();
