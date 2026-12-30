/* Lab: a day of traffic against a target-tracking autoscaler (with optional predictive scaling).
   Pure simulation logic lives between CORE-BEGIN / CORE-END so it can be tested in Node. */
(function () {
  "use strict";

  /* CORE-BEGIN */
  function defaultParams() {
    return {
      minutes: 1440,     // one simulated day, one step per minute
      peakRps: 6000,     // peak of the daily curve (requests/s)
      troughPct: 15,     // night-time demand as % of peak
      rampMin: 60,       // morning ramp duration (10% -> 90% of the rise), minutes
      noisePct: 3,       // minute-to-minute noise (standard deviation, % of demand)
      spikePct: 0,       // extra traffic during the spike, % of demand
      spikeAt: 900,      // minute the spike starts (15:00)
      spikeDur: 45,      // minutes
      instRps: 100,      // requests/s one instance serves at 100% CPU
      svcMs: 10,         // service time, for the approximate latency
      target: 60,        // target CPU utilization, %
      window: 5,         // metric averaging window, minutes
      metricDelay: 1,    // minutes before a datapoint reaches the autoscaler
      warmup: 5,         // minutes from launch until an instance serves traffic
      cooldown: 5,       // minutes after any scaling action before a scale-in is allowed
      minInst: 4,
      maxInst: 300,
      stepPct: 100,      // largest change per action, % of the current fleet (at least 1 instance)
      tolerance: 0.1,    // no action while CPU is within +-10% (relative) of the target
      predictive: false, // pre-warm from yesterday's curve
      predLead: 10,      // extra minutes of look-ahead beyond the warm-up
      seed: 7
    };
  }

  function logistic(x) { return 1 / (1 + Math.exp(-x)); }

  // The expected daily shape, 0..1 at the peak: a quiet night, a morning ramp centred on 08:00,
  // a midday hump, a smaller evening hump, and a decline from about 22:00.
  function shapeCurve(p) {
    var n = p.minutes, raw = new Float64Array(n), max = 0, i;
    var w = Math.max(5, p.rampMin) / 60 / 4.394; // logistic scale so 10%..90% takes rampMin
    for (i = 0; i < n; i++) {
      var h = i / 60;
      var v = 0.70 * logistic((h - 8) / w) - 0.70 * logistic((h - 22.5) / 0.8)
        + 0.22 * Math.exp(-Math.pow((h - 13) / 2.2, 2)) + 0.12 * Math.exp(-Math.pow((h - 20) / 1.4, 2));
      raw[i] = v; if (v > max) max = v;
    }
    var lo = p.troughPct / 100, out = new Float64Array(n);
    for (i = 0; i < n; i++) out[i] = lo + (1 - lo) * Math.max(0, raw[i]) / max;
    return out;
  }

  // Today's demand: the shape, plus an optional spike and smoothed multiplicative noise.
  function demandSeries(p, rand) {
    var shape = shapeCurve(p), n = p.minutes, d = new Float64Array(n), noise = 0, sd = p.noisePct / 100;
    for (var i = 0; i < n; i++) {
      var u1 = 1 - rand(), u2 = rand();
      var z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      noise = 0.6 * noise + 0.8 * sd * z; // AR(1) with stationary standard deviation = sd
      var spike = 0;
      if (p.spikePct > 0 && i >= p.spikeAt && i < p.spikeAt + p.spikeDur) spike = p.spikePct / 100 * Math.min(1, (i - p.spikeAt + 1) / 2);
      d[i] = Math.max(0, p.peakRps * shape[i] * (1 + spike) * (1 + noise));
    }
    return { demand: d, forecast: shape.map(function (s) { return s * p.peakRps; }) };
  }

  function simulate(p, series, predictive) {
    var n = p.minutes, D = series.demand, F = series.forecast, cap1 = p.instRps, tgt = p.target / 100;
    var out = {
      demand: D, capacity: new Float64Array(n), running: new Float64Array(n), pending: new Float64Array(n),
      util: new Float64Array(n), metric: new Float64Array(n), latency: new Float64Array(n), dropped: new Float64Array(n),
      events: []
    };
    function need(rps) { return Math.ceil(rps / (cap1 * tgt)); }
    function clampInst(x) { return Math.max(p.minInst, Math.min(p.maxInst, x)); }
    function predFloor(t) {
      var hi = 0, end = Math.min(n - 1, t + p.warmup + p.predLead);
      for (var j = t; j <= end; j++) if (F[j] > hi) hi = F[j];
      return need(hi);
    }
    var running = clampInst(need(D[0]));
    if (predictive) running = clampInst(Math.max(running, predFloor(0)));
    var pend = [], cpu = new Float64Array(n), lastAction = -1e9;
    var T = { instMin: 0, served: 0, dropped: 0, demand: 0, dropMinutes: 0, scaleOut: 0, scaleIn: 0, reversals: 0, utilSum: 0, latW: 0, latSum: 0, maxInst: running, lats: [] };
    var lastDir = 0;
    for (var t = 0; t < n; t++) {
      // instances that finished warming up join the fleet
      var still = [];
      for (var k = 0; k < pend.length; k++) { if (pend[k].ready <= t) running += pend[k].count; else still.push(pend[k]); }
      pend = still;
      var pendingCount = 0;
      for (k = 0; k < pend.length; k++) pendingCount += pend[k].count;

      // serve this minute
      var capacity = running * cap1, d = D[t];
      var served = Math.min(d, capacity), drop = d - served;
      var rho = capacity > 0 ? served / capacity : 1;
      cpu[t] = rho;
      var lat = drop > 0 ? p.svcMs / 0.02 : p.svcMs / (1 - Math.min(rho, 0.98));
      out.capacity[t] = capacity; out.running[t] = running; out.pending[t] = pendingCount;
      out.util[t] = rho; out.latency[t] = lat; out.dropped[t] = drop;
      T.instMin += running + pendingCount; T.served += served * 60; T.dropped += drop * 60; T.demand += d * 60;
      if (drop > 0.005 * d) T.dropMinutes++;
      T.utilSum += rho; T.latW += served; T.latSum += served * lat;
      T.lats.push([lat, served]);

      // the autoscaler sees the average CPU of the last `window` minutes, `metricDelay` minutes late
      var hiIdx = t - p.metricDelay, loIdx = hiIdx - p.window + 1, sum = 0, cnt = 0;
      for (var j = Math.max(0, loIdx); j <= hiIdx; j++) { sum += cpu[j]; cnt++; }
      var observed = cnt ? sum / cnt : tgt;
      out.metric[t] = observed;

      // like the Kubernetes HPA, ignore deviations within the tolerance band around the target
      var ratio = observed / tgt;
      var desired = Math.abs(ratio - 1) <= p.tolerance ? running : clampInst(Math.ceil(running * ratio - 1e-9));
      if (predictive) desired = clampInst(Math.max(desired, predFloor(t)));
      var current = running + pendingCount, step = Math.max(1, Math.floor(current * p.stepPct / 100));
      if (desired > current) {
        var add = Math.min(desired - current, step, p.maxInst - current);
        if (add > 0) {
          // they join at the start of minute t + warmup (at once, from the next minute, if warmup is 0)
          if (p.warmup > 0) pend.push({ ready: t + p.warmup, count: add }); else running += add;
          T.scaleOut++; lastAction = t;
          if (lastDir < 0) T.reversals++;
          lastDir = 1;
          out.events.push({ t: t, delta: add });
        }
      } else if (desired < running && pendingCount === 0 && t - lastAction >= p.cooldown) {
        var rm = Math.min(running - desired, Math.max(1, Math.floor(running * p.stepPct / 100)));
        if (rm > 0) {
          running -= rm;
          T.scaleIn++; lastAction = t;
          if (lastDir > 0) T.reversals++;
          lastDir = -1;
          out.events.push({ t: t, delta: -rm });
        }
      }
      if (running + pendingCount > T.maxInst) T.maxInst = running + pendingCount;
    }
    // request-weighted p99 of the per-minute approximate latency
    T.lats.sort(function (a, b) { return a[0] - b[0]; });
    var acc = 0, p99 = NaN, goal = 0.99 * T.latW;
    for (var q = 0; q < T.lats.length; q++) { acc += T.lats[q][1]; if (acc >= goal) { p99 = T.lats[q][0]; break; } }
    out.totals = {
      instanceHours: T.instMin / 60,
      dropped: T.dropped, dropPct: T.demand > 0 ? T.dropped / T.demand : 0, dropMinutes: T.dropMinutes,
      scaleOut: T.scaleOut, scaleIn: T.scaleIn, actions: T.scaleOut + T.scaleIn, reversals: T.reversals,
      meanUtil: T.utilSum / n, meanLatency: T.latW > 0 ? T.latSum / T.latW : NaN, p99Latency: p99, maxInst: T.maxInst
    };
    return out;
  }

  // Reference points: a fixed fleet sized for the peak at the target, and a perfect oracle.
  function references(p, series) {
    var n = p.minutes, D = series.demand, cap = p.instRps * p.target / 100, peak = 0, oracle = 0;
    for (var i = 0; i < n; i++) { if (D[i] > peak) peak = D[i]; oracle += Math.max(p.minInst, Math.ceil(D[i] / cap)); }
    var staticInst = Math.max(p.minInst, Math.ceil(peak / cap));
    return { staticInst: staticInst, staticHours: staticInst * n / 60, oracleHours: oracle / 60 };
  }

  function runDay(p, rngFactory) {
    var series = demandSeries(p, rngFactory(p.seed >>> 0));
    return {
      params: p, series: series,
      reactive: simulate(p, series, false),
      predictive: simulate(p, series, true),
      refs: references(p, series)
    };
  }

  // Drops within a time window [from, to) in minutes, as a share of demand in that window.
  function windowDropPct(res, from, to) {
    var d = 0, x = 0;
    for (var i = Math.max(0, from); i < Math.min(res.demand.length, to); i++) { d += res.demand[i]; x += res.dropped[i]; }
    return d > 0 ? x / d : 0;
  }
  /* CORE-END */

  if (typeof window === "undefined" || !window.SDLab) return;
  var S = window.SDLab;

  S.onReady("lab-autoscaling", function (root) {
    var ID = "#lab-autoscaling";
    S.injectStyle("sd-style-autoscaling", [
      ID + "{--as-demand:#e53935;--as-cap:#1e88e5;--as-pend:#1e88e5;--as-metric:#ef6c00;--as-drop:#e53935;--as-pred:#2e7d32;}",
      "[data-md-color-scheme='slate'] " + ID + "{--as-demand:#ef9a9a;--as-cap:#90caf9;--as-pend:#90caf9;--as-metric:#ffb74d;--as-drop:#ef9a9a;--as-pred:#81c784;}",
      ID + " fieldset{border:1px solid var(--md-default-fg-color--lightest);border-radius:8px;margin:0 0 .6rem;padding:.4rem .7rem;}",
      ID + " legend{font-weight:600;padding:0 .3rem;}",
      ID + " .as-line{fill:none;stroke-width:1.6;stroke-linejoin:round;}",
      ID + " .as-ref{fill:none;stroke:var(--md-default-fg-color);stroke-opacity:.55;stroke-dasharray:5 4;stroke-width:1.2;}",
      ID + " .as-axis{stroke:var(--md-default-fg-color);stroke-opacity:.35;}",
      ID + " .as-grid{stroke:var(--md-default-fg-color);stroke-opacity:.08;}",
      ID + " .as-title{fill:var(--md-default-fg-color);font-size:12px;font-weight:600;}",
      ID + " .as-tick{fill:var(--md-default-fg-color);fill-opacity:.7;font-size:10px;}",
      ID + " .as-cursor{stroke:var(--md-accent-fg-color);stroke-width:1.5;}",
      ID + " .as-drop{fill:var(--as-drop);fill-opacity:.55;}",
      ID + " .as-pend{fill:var(--as-pend);fill-opacity:.15;}",
      ID + " .as-legend{display:flex;flex-wrap:wrap;gap:.3rem 1rem;margin:.3rem 0;}",
      ID + " .as-sw{display:inline-block;width:1.4em;height:.25em;border-radius:2px;vertical-align:middle;margin-right:.3em;}",
      ID + " .as-check{display:inline-flex;align-items:center;gap:.4rem;}",
      ID + " .as-caption{font-size:.65rem;opacity:.8;margin:.2rem 0 0;}",
      ID + " .as-scroll{overflow-x:auto;}",
      ID + " tr.as-sel td{font-weight:700;}"
    ].join("\n"));

    function box(title, items) {
      var fs = S.el("fieldset", {}, [S.el("legend", { text: title })]);
      var row = S.el("div", { class: "sd-controls" });
      items.forEach(function (it) { row.appendChild(it.wrap || it); });
      fs.appendChild(row);
      return fs;
    }
    var minF = function (v) { return v + " min"; };
    var seed = 7, c = {};
    c.peak = S.slider("Peak demand", { min: 1000, max: 15000, step: 500, value: 6000, format: function (v) { return S.fmt(v, 1) + " req/s"; } }, schedule);
    c.ramp = S.slider("Morning ramp", { min: 10, max: 180, step: 5, value: 60, format: minF }, schedule);
    c.noise = S.slider("Noise", { min: 0, max: 20, step: 1, value: 3, format: function (v) { return "±" + v + "%"; } }, schedule);
    c.spike = S.slider("Spike at 15:00 (45 min)", { min: 0, max: 300, step: 10, value: 0, format: function (v) { return v === 0 ? "off" : "+" + v + "%"; } }, schedule);
    c.target = S.slider("Target CPU", { min: 20, max: 95, step: 5, value: 60, format: function (v) { return v + "%"; } }, schedule);
    c.window = S.slider("Metric window", { min: 1, max: 15, step: 1, value: 5, format: minF }, schedule);
    c.warmup = S.slider("Instance warm-up", { min: 0, max: 30, step: 1, value: 5, format: minF }, schedule);
    c.cooldown = S.slider("Scale-in cooldown", { min: 0, max: 30, step: 1, value: 5, format: minF }, schedule);
    c.minI = S.slider("Min instances", { min: 1, max: 100, step: 1, value: 4 }, schedule);
    c.maxI = S.slider("Max instances", { min: 10, max: 400, step: 10, value: 300 }, schedule);
    c.step = S.slider("Max step per action", { min: 10, max: 200, step: 10, value: 100, format: function (v) { return v + "% of fleet"; } }, schedule);
    c.pred = S.el("input", { type: "checkbox", id: "as-pred-" + Math.random().toString(36).slice(2, 8), onchange: function () { draw(); renderTable(); } });
    var predLabel = S.el("label", { class: "as-check", for: c.pred.id }, [c.pred, "Chart predictive scaling (pre-warm from yesterday's curve)"]);

    root.appendChild(box("Traffic", [c.peak, c.ramp, c.noise, c.spike]));
    root.appendChild(box("Autoscaler (target tracking on CPU)", [c.target, c.window, c.warmup, c.cooldown, c.minI, c.maxI, c.step, predLabel]));

    var playBtn = S.button("Replay the day", togglePlay);
    var seedOut = S.el("span", { class: "as-caption" });
    function preset(v) {
      return function () {
        var d = { peak: 6000, ramp: 60, noise: 3, spike: 0, target: 60, window: 5, warmup: 5, cooldown: 5, minI: 4, maxI: 300, step: 100, pred: false };
        Object.keys(v).forEach(function (k) { d[k] = v[k]; });
        c.peak.set(d.peak); c.ramp.set(d.ramp); c.noise.set(d.noise); c.spike.set(d.spike); c.target.set(d.target);
        c.window.set(d.window); c.warmup.set(d.warmup); c.cooldown.set(d.cooldown); c.minI.set(d.minI); c.maxI.set(d.maxI);
        c.step.set(d.step); c.pred.checked = d.pred;
        update();
      };
    }
    root.appendChild(S.el("div", { class: "sd-controls" }, [
      playBtn,
      S.button("Preset: defaults", preset({}), "sd-secondary"),
      S.button("Preset: flapping", preset({ noise: 10, window: 1, cooldown: 0 }), "sd-secondary"),
      S.button("Preset: spike, slow boot", preset({ spike: 100, warmup: 15 }), "sd-secondary"),
      S.button("Preset: steep morning ramp", preset({ ramp: 20, warmup: 10, target: 70 }), "sd-secondary"),
      S.button("Reseed noise", function () { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; update(); }, "sd-secondary"),
      seedOut
    ]));

    var legend = S.el("div", { class: "as-legend" }, [
      S.el("span", {}, [S.el("span", { class: "as-sw", style: "background:var(--as-demand)" }), "demand"]),
      S.el("span", {}, [S.el("span", { class: "as-sw", style: "background:var(--as-cap)" }), "serving capacity"]),
      S.el("span", {}, [S.el("span", { class: "as-sw", style: "background:var(--as-pend);opacity:.3;height:.8em" }), "capacity still warming up"]),
      S.el("span", {}, [S.el("span", { class: "as-sw", style: "background:var(--as-metric)" }), "CPU the autoscaler sees (window + delay)"]),
      S.el("span", {}, [S.el("span", { class: "as-sw", style: "background:var(--as-drop);opacity:.6;height:.8em" }), "dropped requests"])
    ]);
    root.appendChild(legend);

    var W = 760, LEFT = 50, RIGHT = 10, PH = 110, GAP = 32, TOP = 18;
    var panels = [
      { key: "cap", title: "Demand vs serving capacity (req/s)" },
      { key: "util", title: "CPU utilization, actual and as seen by the autoscaler (dashed = target)" },
      { key: "lat", title: "Approximate latency, ms (service time / (1 − utilization); log scale)" },
      { key: "inst", title: "Instances: serving and launching (dropped requests in red, right scale)" }
    ];
    var H = TOP + panels.length * (PH + GAP) + 6;
    var chart = S.svg("svg", { class: "sd-canvas", viewBox: "0 0 " + W + " " + H, role: "img", "aria-label": "A day of demand, capacity, utilization, latency and instance count under the autoscaler" });
    var clipId = "as-clip-" + Math.random().toString(36).slice(2, 8);
    root.appendChild(chart);
    var statsEl = S.el("div", { class: "sd-grid", "aria-live": "polite" });
    root.appendChild(statsEl);
    var table = S.el("table", { class: "sd-table" });
    root.appendChild(S.el("div", { class: "as-scroll" }, [table]));
    var note = S.el("p", { class: "as-caption" });
    root.appendChild(note);

    var res = null, timer = null, clipRect = null, cursor = null, playing = false, playT = null, rafId = null, lastTs = 0;
    function readParams() {
      var p = defaultParams();
      p.peakRps = c.peak.value(); p.rampMin = c.ramp.value(); p.noisePct = c.noise.value(); p.spikePct = c.spike.value();
      p.target = c.target.value(); p.window = c.window.value(); p.warmup = c.warmup.value(); p.cooldown = c.cooldown.value();
      p.minInst = c.minI.value(); p.maxInst = Math.max(c.maxI.value(), p.minInst); p.stepPct = c.step.value(); p.seed = seed;
      return p;
    }
    function schedule() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () { timer = null; if (document.body.contains(root)) update(); }, 40);
    }
    function update() {
      res = runDay(readParams(), S.rng);
      seedOut.textContent = "noise seed " + seed + " · one instance = " + res.params.instRps + " req/s at 100% CPU";
      draw(); renderTable();
    }
    function shown() { return c.pred.checked ? res.predictive : res.reactive; }
    function hhmm(min) { var h = Math.floor(min / 60), m = Math.round(min % 60); return (h < 10 ? "0" : "") + h + ":" + (m < 10 ? "0" : "") + m; }

    function pathFor(arr, x, y) {
      var d = "";
      for (var i = 0; i < arr.length; i++) d += (i ? "L" : "M") + x(i).toFixed(1) + " " + y(arr[i]).toFixed(1);
      return d;
    }
    function draw() {
      if (!res) return;
      while (chart.firstChild) chart.removeChild(chart.firstChild);
      var r = shown(), p = res.params, n = p.minutes, plotW = W - LEFT - RIGHT;
      chart.appendChild(S.svg("defs", {}, [S.svg("clipPath", { id: clipId }, [clipRect = S.svg("rect", { x: 0, y: 0, width: W, height: H })])]));
      var x = function (i) { return LEFT + i / (n - 1) * plotW; };
      panels.forEach(function (pan, pi) {
        var y0 = TOP + pi * (PH + GAP), yb = y0 + PH, g = S.svg("g", { "clip-path": "url(#" + clipId + ")" });
        chart.appendChild(S.svg("text", { x: LEFT, y: y0 - 5, class: "as-title", text: pan.title }));
        chart.appendChild(S.svg("line", { x1: LEFT, x2: W - RIGHT, y1: yb, y2: yb, class: "as-axis" }));
        chart.appendChild(S.svg("line", { x1: LEFT, x2: LEFT, y1: y0, y2: yb, class: "as-axis" }));
        var ticks, y;
        if (pan.key === "cap") {
          var mx = 1;
          for (var i = 0; i < n; i++) mx = Math.max(mx, r.demand[i], r.capacity[i] + r.pending[i] * p.instRps);
          mx *= 1.05;
          y = function (v) { return yb - Math.min(1.02, v / mx) * PH; };
          ticks = [0, mx / 2, mx].map(function (v) { return [v, S.fmt(v, 1)]; });
          var pd = "M" + x(0) + " " + y(r.capacity[0]);
          for (i = 0; i < n; i++) pd += "L" + x(i).toFixed(1) + " " + y(r.capacity[i] + r.pending[i] * p.instRps).toFixed(1);
          for (i = n - 1; i >= 0; i--) pd += "L" + x(i).toFixed(1) + " " + y(r.capacity[i]).toFixed(1);
          g.appendChild(S.svg("path", { d: pd + "Z", class: "as-pend" }));
          g.appendChild(S.svg("path", { d: pathFor(r.capacity, x, y), class: "as-line", stroke: "var(--as-cap)" }));
          g.appendChild(S.svg("path", { d: pathFor(r.demand, x, y), class: "as-line", stroke: "var(--as-demand)", "stroke-width": 1.2 }));
        } else if (pan.key === "util") {
          y = function (v) { return yb - Math.min(1.02, v) * PH; };
          ticks = [[0, "0%"], [0.5, "50%"], [1, "100%"]];
          chart.appendChild(S.svg("path", { d: "M" + LEFT + " " + y(p.target / 100) + "L" + (W - RIGHT) + " " + y(p.target / 100), class: "as-ref" }));
          g.appendChild(S.svg("path", { d: pathFor(r.util, x, y), class: "as-line", stroke: "var(--as-cap)" }));
          g.appendChild(S.svg("path", { d: pathFor(r.metric, x, y), class: "as-line", stroke: "var(--as-metric)", "stroke-width": 1.2 }));
        } else if (pan.key === "lat") {
          var lo = Math.log10(p.svcMs), hi = Math.log10(p.svcMs / 0.02) + 0.05;
          y = function (v) { return yb - (Math.log10(Math.max(v, p.svcMs)) - lo) / (hi - lo) * PH; };
          ticks = [[p.svcMs, p.svcMs + ""], [p.svcMs * 10, p.svcMs * 10 + ""], [p.svcMs / 0.02, p.svcMs / 0.02 + "+"]];
          g.appendChild(S.svg("path", { d: pathFor(r.latency, x, y), class: "as-line", stroke: "var(--as-cap)" }));
        } else {
          var mi = 1, md = 1;
          for (i = 0; i < n; i++) { mi = Math.max(mi, r.running[i] + r.pending[i]); md = Math.max(md, r.dropped[i]); }
          mi *= 1.08;
          y = function (v) { return yb - Math.min(1.02, v / mi) * PH; };
          var yd = function (v) { return yb - Math.min(1, v / md) * PH * 0.9; };
          ticks = [[0, "0"], [mi / 2, S.fmt(mi / 2, 0)], [mi, S.fmt(mi, 0)]];
          var dd = "";
          for (i = 0; i < n; i++) if (r.dropped[i] > 0) dd += "M" + x(i).toFixed(1) + " " + yb + "V" + yd(r.dropped[i]).toFixed(1) + "h" + Math.max(1, plotW / n).toFixed(2) + "V" + yb + "Z";
          if (dd) g.appendChild(S.svg("path", { d: dd, class: "as-drop" }));
          var tot = new Float64Array(n);
          for (i = 0; i < n; i++) tot[i] = r.running[i] + r.pending[i];
          g.appendChild(S.svg("path", { d: pathFor(tot, x, y), class: "as-line", stroke: "var(--as-pend)", "stroke-dasharray": "3 2", "stroke-width": 1 }));
          g.appendChild(S.svg("path", { d: pathFor(r.running, x, y), class: "as-line", stroke: "var(--as-cap)" }));
          if (md > 1) chart.appendChild(S.svg("text", { x: W - RIGHT, y: y0 + 10, "text-anchor": "end", class: "as-tick", text: "max dropped " + S.fmt(md, 1) + " req/s" }));
        }
        ticks.forEach(function (tk) { chart.appendChild(S.svg("text", { x: LEFT - 4, y: y(tk[0]) + 3, "text-anchor": "end", class: "as-tick", text: tk[1] })); });
        chart.appendChild(g);
      });
      for (var hr = 0; hr <= 24; hr += 3) {
        chart.appendChild(S.svg("text", { x: x(Math.min(n - 1, hr * 60)), y: H - 2, "text-anchor": hr === 0 ? "start" : (hr === 24 ? "end" : "middle"), class: "as-tick", text: hhmm(hr * 60) }));
      }
      cursor = S.svg("line", { x1: LEFT, x2: LEFT, y1: TOP - 2, y2: H - 14, class: "as-cursor", visibility: "hidden" });
      chart.appendChild(cursor);
      applyClip();
    }
    function applyClip() {
      if (!clipRect || !res) return;
      if (playT === null) { clipRect.setAttribute("width", W); if (cursor) cursor.setAttribute("visibility", "hidden"); return; }
      var xx = LEFT + playT / (res.params.minutes - 1) * (W - LEFT - RIGHT);
      clipRect.setAttribute("width", Math.max(0, xx));
      cursor.setAttribute("x1", xx); cursor.setAttribute("x2", xx); cursor.setAttribute("visibility", "visible");
    }
    function frame(ts) {
      rafId = null;
      if (!document.body.contains(root)) { playing = false; return; }
      if (!playing) return;
      var dtMs = lastTs ? Math.min(100, ts - lastTs) : 16;
      lastTs = ts;
      playT += dtMs / 1000 * 120; // two simulated hours per real second
      if (playT >= res.params.minutes - 1) { playT = null; playing = false; playBtn.textContent = "Replay the day"; applyClip(); return; }
      applyClip();
      rafId = requestAnimationFrame(frame);
    }
    function togglePlay() {
      if (!res) return;
      if (playing) {
        playing = false; playBtn.textContent = "Resume";
        if (rafId !== null && window.cancelAnimationFrame) cancelAnimationFrame(rafId);
        rafId = null;
        return;
      }
      if (playT === null) playT = 0;
      playing = true; lastTs = 0; playBtn.textContent = "Pause";
      if (window.requestAnimationFrame) rafId = requestAnimationFrame(frame);
    }

    function stat(label, value, cls) {
      return S.el("div", { class: "sd-stat" }, [S.el("div", { class: "sd-stat-label", text: label }), S.el("div", { class: "sd-stat-value" + (cls ? " " + cls : ""), text: value })]);
    }
    function latTxt(v) { return v >= res.params.svcMs / 0.02 - 1e-6 ? res.params.svcMs / 0.02 + "+ ms (overload)" : v.toFixed(0) + " ms"; }
    function renderTable() {
      if (!res) return;
      var p = res.params, r = shown(), t = r.totals, ref = res.refs;
      while (statsEl.firstChild) statsEl.removeChild(statsEl.firstChild);
      var dp = t.dropPct * 100;
      [
        stat("Cost", S.fmt(t.instanceHours, 0) + " instance-hours"),
        stat("Dropped requests", (dp < 0.01 && dp > 0 ? "<0.01" : dp.toFixed(dp < 1 ? 2 : 1)) + "%", dp > 0.5 ? "sd-bad" : (dp > 0.01 ? "sd-warn" : "sd-ok")),
        stat("Minutes with drops", String(t.dropMinutes)),
        stat("Approx. latency mean / p99", t.meanLatency.toFixed(0) + " / " + latTxt(t.p99Latency)),
        stat("Average CPU", (t.meanUtil * 100).toFixed(0) + "%"),
        stat("Scaling actions (out / in)", t.scaleOut + " / " + t.scaleIn, t.actions > 150 ? "sd-bad" : (t.actions > 60 ? "sd-warn" : "sd-ok")),
        stat("Direction reversals", String(t.reversals)),
        stat("Fixed fleet for the peak", ref.staticInst + " inst · " + S.fmt(ref.staticHours, 0) + " inst-h")
      ].forEach(function (s) { statsEl.appendChild(s); });

      while (table.firstChild) table.removeChild(table.firstChild);
      table.appendChild(S.el("thead", {}, S.el("tr", {}, ["Policy", "Instance-hours", "Dropped", "Dropped 06:00–10:00", "p99 latency (approx.)", "Actions out / in", "Peak instances"].map(function (h) { return S.el("th", { scope: "col", text: h }); }))));
      var tb = S.el("tbody");
      [["Reactive (target tracking only)", res.reactive, !c.pred.checked], ["Reactive + predictive pre-warm", res.predictive, c.pred.checked]].forEach(function (row) {
        var T2 = row[1].totals;
        tb.appendChild(S.el("tr", { class: row[2] ? "as-sel" : null }, [
          S.el("td", { text: row[0] }),
          S.el("td", { text: S.fmt(T2.instanceHours, 0) }),
          S.el("td", { text: (T2.dropPct * 100).toFixed(2) + "%" }),
          S.el("td", { text: (windowDropPct(row[1], 360, 600) * 100).toFixed(2) + "%" }),
          S.el("td", { text: latTxt(T2.p99Latency) }),
          S.el("td", { text: T2.scaleOut + " / " + T2.scaleIn }),
          S.el("td", { text: String(T2.maxInst) })
        ]));
      });
      tb.appendChild(S.el("tr", {}, [S.el("td", { text: "Reference: fixed fleet sized for the peak" }), S.el("td", { text: S.fmt(ref.staticHours, 0) }), S.el("td", { text: "–" }), S.el("td", { text: "–" }), S.el("td", { text: "–" }), S.el("td", { text: "0 / 0" }), S.el("td", { text: String(ref.staticInst) })]));
      tb.appendChild(S.el("tr", {}, [S.el("td", { text: "Reference: perfect foresight, no warm-up" }), S.el("td", { text: S.fmt(ref.oracleHours, 0) }), S.el("td", { text: "–" }), S.el("td", { text: "–" }), S.el("td", { text: "–" }), S.el("td", { text: "–" }), S.el("td", { text: "–" })]));
      table.appendChild(tb);
      note.textContent = "Each minute the autoscaler reads the average CPU of the last " + p.window + " min (reported " + p.metricDelay + " min late) and sets desired = ceil(instances × CPU / " + p.target +
        "%) unless CPU is within ±" + Math.round(p.tolerance * 100) + "% of the target, clamped to [" + p.minInst + ", " + p.maxInst + "] and to a step of " + p.stepPct + "% of the fleet. New instances serve after " + p.warmup + " min of warm-up and are billed while they boot. " +
        "Scale-in happens only when nothing is launching and " + p.cooldown + " min have passed since the last action, and removes instances at once. CPU saturates at 100%, so during an overload the metric understates demand. " +
        "Predictive scaling also keeps enough instances for the highest demand yesterday's curve shows over the next " + (p.warmup + p.predLead) + " min. Requests above capacity are dropped. " +
        "Latency is a rough single-queue approximation, not a measurement.";
    }

    update();
  });
})();
