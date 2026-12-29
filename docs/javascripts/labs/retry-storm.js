/* Lab: retry storms, metastable failure and the policies that prevent them.
   Pure simulation logic lives between CORE-BEGIN / CORE-END so it can be tested in Node. */
(function () {
  "use strict";

  /* CORE-BEGIN */
  var POLICIES = [
    { key: "none", name: "No retries" },
    { key: "naive", name: "Immediate retries" },
    { key: "backoff", name: "Backoff + full jitter" },
    { key: "budget", name: "Retry budget" },
    { key: "breaker", name: "Circuit breaker" }
  ];

  function defaultParams() {
    return {
      duration: 60,        // simulated seconds
      dt: 0.01,            // tick length (s)
      bucket: 0.5,         // chart bucket (s)
      capacity: 100,       // server capacity (req/s) when healthy
      basePct: 80,         // fresh load as % of capacity
      trigType: "slowdown",// "slowdown" (capacity drop) or "spike" (extra traffic)
      trigStart: 10,       // s
      trigDur: 4,          // s
      trigSize: 50,        // % capacity lost, or % extra traffic
      timeout: 1,          // client timeout per attempt (s)
      retries: 3,          // max retries per request (attempts = retries + 1)
      queueLimit: 1000,    // server queue bound (requests)
      backoffBase: 1,      // s, first retry window for full jitter
      backoffCap: 20,      // s
      budgetPct: 10,       // retries allowed as % of fresh requests
      brThreshold: 50,     // % failures in the window that opens the breaker
      brWindow: 2,         // s rolling window
      brMin: 20,           // minimum samples before the breaker may open
      brOpen: 3,           // s spent open before probing
      brProbes: 5,         // probes allowed (and successes needed) in half-open
      dropExpired: false   // server skips work whose client deadline already passed
    };
  }

  function inTrigger(p, t) { return t >= p.trigStart && t < p.trigStart + p.trigDur; }

  function capacityAt(p, t) {
    return p.trigType === "slowdown" && inTrigger(p, t) ? p.capacity * (1 - Math.min(95, p.trigSize) / 100) : p.capacity;
  }

  function freshRateAt(p, t) {
    var base = p.capacity * p.basePct / 100;
    return p.trigType === "spike" && inTrigger(p, t) ? base * (1 + p.trigSize / 100) : base;
  }

  // Fresh (first-attempt) arrival times: Poisson at the base rate plus, for a spike, an extra
  // Poisson stream inside the trigger window. Every policy replays the same list.
  function genArrivals(p, rand) {
    var out = [], lam = p.capacity * p.basePct / 100, t;
    if (lam > 0) {
      t = -Math.log(1 - rand()) / lam;
      while (t < p.duration) { out.push(t); t += -Math.log(1 - rand()) / lam; }
    }
    if (p.trigType === "spike" && p.trigSize > 0 && lam > 0) {
      var extra = lam * p.trigSize / 100, end = Math.min(p.duration, p.trigStart + p.trigDur);
      t = p.trigStart - Math.log(1 - rand()) / extra;
      while (t < end) { out.push(t); t += -Math.log(1 - rand()) / extra; }
    }
    out.sort(function (a, b) { return a - b; });
    return out;
  }

  function p95(arr) {
    if (!arr.length) return NaN;
    var s = arr.slice().sort(function (a, b) { return a - b; });
    return s[Math.min(s.length - 1, Math.floor(0.95 * (s.length - 1) + 0.5))];
  }

  // Discrete-time simulation of clients -> one FIFO server with a bounded queue.
  // The server works through its queue at capacityAt(t) req/s and does not know that a
  // client has given up unless dropExpired is on, so late work is wasted work.
  function simulate(policy, p, arrivals, rand) {
    var dt = p.dt, nT = Math.round(p.duration / dt), nB = Math.round(p.duration / p.bucket);
    var perB = Math.round(p.bucket / dt);
    var k = Math.max(0, Math.round(p.retries));
    var sched = new Array(nT + 2);
    function schedule(tick, att) {
      if (tick > nT) return false;
      (sched[tick] || (sched[tick] = [])).push(att);
      return true;
    }
    var nReq = arrivals.length;
    var reqFirst = new Float64Array(nReq), reqState = new Uint8Array(nReq); // 0 pending, 1 ok, 2 failed
    for (var r = 0; r < nReq; r++) schedule(Math.floor(arrivals[r] / dt), { r: r, n: 0 });

    var B = {
      fresh: new Float64Array(nB), offered: new Float64Array(nB), goodput: new Float64Array(nB),
      served: new Float64Array(nB), wasted: new Float64Array(nB), rejected: new Float64Array(nB),
      fastFail: new Float64Array(nB), queue: new Float64Array(nB), queueDelay: new Float64Array(nB),
      p95: new Float64Array(nB), open: new Float64Array(nB), half: new Float64Array(nB)
    };
    var lat = []; for (var b0 = 0; b0 < nB; b0++) lat.push([]);
    var T = { fresh: 0, attempts: 0, success: 0, failed: 0, served: 0, wasted: 0, rejected: 0, fastFail: 0, dropped: 0, retries: 0, userLat: [] };

    var q = [], qHead = 0, pend = [], pHead = 0, work = 0;
    var lam = p.capacity * p.basePct / 100;
    var tokCap = Math.max(1, p.budgetPct / 100 * lam * 10), tokens = tokCap;
    // circuit breaker state
    var br = { state: 0, openUntil: 0, probesSent: 0, probesOk: 0 }; // 0 closed, 1 open, 2 half-open
    var SLOT = 0.1, nSlots = Math.max(1, Math.round(p.brWindow / SLOT));
    var slotStamp = new Int32Array(nSlots).fill(-1), slotOk = new Float64Array(nSlots), slotBad = new Float64Array(nSlots);

    function brRecord(t, ok, att) {
      if (policy !== "breaker") return;
      if (br.state === 2) {
        if (!att.probe) return;
        if (ok) { br.probesOk++; if (br.probesOk >= p.brProbes) { br.state = 0; slotStamp.fill(-1); } }
        else { br.state = 1; br.openUntil = t + p.brOpen; }
        return;
      }
      if (br.state !== 0) return;
      var idx = Math.floor(t / SLOT), s = idx % nSlots;
      if (slotStamp[s] !== idx) { slotStamp[s] = idx; slotOk[s] = 0; slotBad[s] = 0; }
      if (ok) slotOk[s]++; else slotBad[s]++;
      if (ok) return;
      var good = 0, bad = 0;
      for (var i = 0; i < nSlots; i++) if (slotStamp[i] > idx - nSlots) { good += slotOk[i]; bad += slotBad[i]; }
      if (good + bad >= p.brMin && bad / (good + bad) * 100 >= p.brThreshold) { br.state = 1; br.openUntil = t + p.brOpen; }
    }
    function brAllow(t, att) {
      if (policy !== "breaker") return true;
      if (br.state === 1 && t >= br.openUntil) { br.state = 2; br.probesSent = 0; br.probesOk = 0; }
      if (br.state === 0) return true;
      if (br.state === 2 && br.probesSent < p.brProbes) { br.probesSent++; att.probe = true; return true; }
      return false;
    }
    function finalFail(r) { if (reqState[r] === 0) { reqState[r] = 2; T.failed++; } }
    function onFail(att, t, tick) {
      brRecord(t, false, att);
      var r = att.r;
      if (reqState[r] !== 0) return;
      if (policy === "none" || att.n >= k) { finalFail(r); return; }
      var next = tick + 1;
      if (policy === "backoff") {
        var win = Math.min(p.backoffCap, p.backoffBase * Math.pow(2, att.n));
        next = tick + 1 + Math.floor(rand() * win / dt);
      } else if (policy === "budget") {
        if (tokens < 1) { finalFail(r); return; }
        tokens -= 1;
      }
      if (!schedule(next, { r: r, n: att.n + 1 })) finalFail(r);
      else T.retries++;
    }

    for (var i = 0; i < nT; i++) {
      var t = i * dt, tEnd = t + dt, bi = Math.min(nB - 1, Math.floor(i / perB));
      // 1. client-side timeouts
      while (pHead < pend.length && pend[pHead].deadline <= t + 1e-9) {
        var pa = pend[pHead++];
        if (pa.st !== 1) { if (pa.st === 0) pa.st = 2; onFail(pa, t, i); }
      }
      // 2. sends scheduled for this tick (fresh requests and retries)
      var list = sched[i];
      if (list) {
        for (var j = 0; j < list.length; j++) {
          var a = list[j];
          if (reqState[a.r] !== 0) continue;
          if (a.n === 0) {
            reqFirst[a.r] = t; T.fresh++; B.fresh[bi]++;
            if (policy === "budget") tokens = Math.min(tokCap, tokens + p.budgetPct / 100);
          }
          if (!brAllow(t, a)) { T.fastFail++; B.fastFail[bi]++; finalFail(a.r); continue; }
          a.sent = t; a.deadline = t + p.timeout; a.st = 0;
          T.attempts++; B.offered[bi]++;
          if (q.length - qHead >= p.queueLimit) {
            a.st = 4; T.rejected++; B.rejected[bi]++;
            onFail(a, t, i);
            continue;
          }
          q.push(a); pend.push(a);
        }
      }
      // 3. the server works through its FIFO queue
      work += capacityAt(p, t) * dt;
      while (work >= 1 && qHead < q.length) {
        var s = q[qHead++];
        if (p.dropExpired && tEnd > s.deadline + 1e-9) { T.dropped++; continue; }
        work -= 1;
        T.served++; B.served[bi]++;
        lat[bi].push(tEnd - s.sent);
        if (s.st === 0 && tEnd <= s.deadline + 1e-9 && reqState[s.r] === 0) {
          s.st = 1; reqState[s.r] = 1; T.success++; B.goodput[bi]++;
          T.userLat.push(tEnd - reqFirst[s.r]);
          brRecord(tEnd, true, s);
        } else {
          if (s.st === 0) s.st = 5; // finished after the client stopped waiting
          T.wasted++; B.wasted[bi]++;
        }
      }
      if (qHead >= q.length) {
        work = Math.min(work, 1);
        if (qHead > 4096) { q = []; qHead = 0; }
      }
      if (pHead > 4096) { pend = pend.slice(pHead); pHead = 0; }
      if (br.state === 1) B.open[bi] += dt / p.bucket;
      else if (br.state === 2) B.half[bi] += dt / p.bucket;
      if ((i + 1) % perB === 0) {
        var depth = q.length - qHead;
        B.queue[bi] = depth;
        B.queueDelay[bi] = depth / Math.max(1e-9, capacityAt(p, tEnd));
      }
    }
    for (var b = 0; b < nB; b++) {
      B.p95[b] = p95(lat[b]);
      ["fresh", "offered", "goodput", "served", "wasted", "rejected", "fastFail"].forEach(function (key) { B[key][b] /= p.bucket; });
    }
    var res = { policy: policy, buckets: B, totals: T, params: p };
    res.recovery = recovery(res);
    return res;
  }

  // Classify what happened after the trigger ended.
  function recovery(res) {
    var p = res.params, B = res.buckets, nB = B.fresh.length, bw = p.bucket;
    var endB = Math.min(nB, Math.ceil((p.trigStart + p.trigDur) / bw));
    function healthy(b) {
      var f = B.fresh[b] + (b > 0 ? B.fresh[b - 1] : B.fresh[b]);
      var g = B.goodput[b] + (b > 0 ? B.goodput[b - 1] : B.goodput[b]);
      return B.queueDelay[b] < 0.5 * p.timeout && g >= 0.8 * f;
    }
    var lastBad = -1;
    for (var b = Math.max(0, Math.floor(p.trigStart / bw)); b < nB; b++) if (!healthy(b)) lastBad = b;
    var tailFrom = Math.max(endB, nB - Math.round(10 / bw)), fr = 0, off = 0, good = 0;
    for (var t = tailFrom; t < nB; t++) { fr += B.fresh[t]; off += B.offered[t]; good += B.goodput[t]; }
    var amp = fr > 0 ? off / fr : 1, tailGood = fr > 0 ? good / fr : 1;
    if (lastBad < nB - Math.round(5 / bw)) {
      var at = Math.max(0, (lastBad + 1) * bw - (p.trigStart + p.trigDur));
      return { status: "recovered", after: at, amp: amp, tailGoodput: tailGood };
    }
    var stuck = amp > 1.1 || B.queue[nB - 1] >= B.queue[Math.max(0, nB - 1 - Math.round(10 / bw))] - 1;
    return { status: stuck ? "metastable" : "draining", after: NaN, amp: amp, tailGoodput: tailGood };
  }

  function runAll(p, seed, rngFactory) {
    var arrivals = genArrivals(p, rngFactory(seed));
    return POLICIES.map(function (pol, i) {
      return { key: pol.key, name: pol.name, res: simulate(pol.key, p, arrivals, rngFactory((seed ^ (0x9e3779b9 * (i + 1))) >>> 0)) };
    });
  }
  /* CORE-END */

  if (typeof window === "undefined" || !window.SDLab) return;
  var S = window.SDLab;

  S.onReady("lab-retry-storm", function (root) {
    var ID = "#lab-retry-storm";
    S.injectStyle("sd-style-retry-storm", [
      ID + "{--rs-none:#757575;--rs-naive:#e53935;--rs-backoff:#ef6c00;--rs-budget:#2e7d32;--rs-breaker:#1e88e5;--rs-trig:var(--md-accent-fg-color);}",
      "[data-md-color-scheme='slate'] " + ID + "{--rs-none:#bdbdbd;--rs-naive:#ef9a9a;--rs-backoff:#ffb74d;--rs-budget:#81c784;--rs-breaker:#90caf9;}",
      ID + " fieldset{border:1px solid var(--md-default-fg-color--lightest);border-radius:8px;margin:0 0 .6rem;padding:.4rem .7rem;}",
      ID + " legend{font-weight:600;padding:0 .3rem;}",
      ID + " .rs-legend{display:flex;flex-wrap:wrap;gap:.4rem 1rem;margin:.3rem 0;}",
      ID + " .rs-legend label{display:inline-flex;align-items:center;gap:.3rem;cursor:pointer;}",
      ID + " .rs-sw{display:inline-block;width:1.4em;height:.25em;border-radius:2px;}",
      ID + " .rs-line{fill:none;stroke-width:1.7;stroke-linejoin:round;}",
      ID + " .rs-ref{fill:none;stroke:var(--md-default-fg-color);stroke-opacity:.55;stroke-dasharray:5 4;stroke-width:1.2;}",
      ID + " .rs-trig{fill:var(--rs-trig);opacity:.12;}",
      ID + " .rs-axis{stroke:var(--md-default-fg-color);stroke-opacity:.35;}",
      ID + " .rs-title{fill:var(--md-default-fg-color);font-size:12px;font-weight:600;}",
      ID + " .rs-tick{fill:var(--md-default-fg-color);fill-opacity:.7;font-size:10px;}",
      ID + " .rs-cursor{stroke:var(--md-accent-fg-color);stroke-width:1.5;}",
      ID + " .rs-open{fill:var(--rs-naive);}",
      ID + " .rs-half{fill:var(--rs-backoff);}",
      ID + " .rs-verdict{margin:.4rem 0;font-weight:600;}",
      ID + " .rs-check{display:inline-flex;align-items:center;gap:.4rem;}"
    ].join("\n"));

    var seed = 7;
    var visible = { none: true, naive: true, backoff: true, budget: true, breaker: true };
    var c = {};
    var pctF = function (v) { return v + "%"; };
    var secF = function (v) { return v + " s"; };

    function box(title, items) {
      var fs = S.el("fieldset", {}, [S.el("legend", { text: title })]);
      var row = S.el("div", { class: "sd-controls" });
      items.forEach(function (it) { row.appendChild(it.wrap || it); });
      fs.appendChild(row);
      return fs;
    }

    c.base = S.slider("Base load", { min: 10, max: 95, step: 5, value: 80, format: function (v) { return v + "% of capacity"; } }, schedule);
    c.trigType = S.el("select", { "aria-label": "Trigger type", onchange: schedule }, [
      S.el("option", { value: "slowdown", text: "Trigger: dependency slowdown (capacity drop)" }),
      S.el("option", { value: "spike", text: "Trigger: traffic spike (extra load)" })
    ]);
    c.size = S.slider("Trigger size", { min: 5, max: 95, step: 5, value: 50, format: pctF }, schedule);
    c.dur = S.slider("Trigger duration", { min: 0.5, max: 20, step: 0.5, value: 4, format: secF }, schedule);
    c.timeout = S.slider("Client timeout", { min: 0.2, max: 5, step: 0.1, value: 1, format: function (v) { return v.toFixed(1) + " s"; } }, schedule);
    c.queue = S.slider("Server queue limit", { min: 25, max: 2000, step: 25, value: 1000, format: function (v) { return v + " req"; } }, schedule);
    c.retries = S.slider("Max retries", { min: 0, max: 5, step: 1, value: 3, format: function (v) { return v + " (" + (v + 1) + " attempts)"; } }, schedule);
    c.backoff = S.slider("Backoff base", { min: 0.1, max: 2, step: 0.1, value: 1, format: function (v) { return v.toFixed(1) + " s"; } }, schedule);
    c.budget = S.slider("Retry budget", { min: 0, max: 100, step: 5, value: 10, format: function (v) { return v + "% of requests"; } }, schedule);
    c.threshold = S.slider("Breaker opens at", { min: 10, max: 100, step: 5, value: 50, format: function (v) { return v + "% failures"; } }, schedule);
    c.drop = S.el("input", { type: "checkbox", id: "rs-drop-" + Math.random().toString(36).slice(2, 8), onchange: schedule });
    var dropLabel = S.el("label", { class: "rs-check", for: c.drop.id }, [c.drop, "Server drops work whose deadline has passed (deadline propagation)"]);

    root.appendChild(box("Workload and trigger (identical for every policy)", [c.base, c.trigType, c.size, c.dur]));
    root.appendChild(box("Client and server", [c.timeout, c.queue, dropLabel]));
    root.appendChild(box("Retry policies", [c.retries, c.backoff, c.budget, c.threshold]));

    var playBtn = S.button("Replay timeline", togglePlay);
    var seedOut = S.el("span", { class: "rs-tick" });
    function preset(vals) {
      return function () {
        var d = { base: 80, size: 50, dur: 4, timeout: 1, queue: 1000, retries: 3, backoff: 1, budget: 10, threshold: 50, drop: false, type: "slowdown" };
        Object.keys(vals).forEach(function (k) { d[k] = vals[k]; });
        c.base.set(d.base); c.size.set(d.size); c.dur.set(d.dur); c.timeout.set(d.timeout); c.queue.set(d.queue);
        c.retries.set(d.retries); c.backoff.set(d.backoff); c.budget.set(d.budget); c.threshold.set(d.threshold);
        c.drop.checked = d.drop; c.trigType.value = d.type;
        update();
      };
    }
    root.appendChild(S.el("div", { class: "sd-controls" }, [
      playBtn,
      S.button("Reseed", function () { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; update(); }, "sd-secondary"),
      S.button("Preset: retry storm", preset({}), "sd-secondary"),
      S.button("Preset: tipping point", preset({ base: 40, size: 80, dur: 3 }), "sd-secondary"),
      S.button("Preset: bounded queue", preset({ queue: 50 }), "sd-secondary"),
      S.button("Preset: deadline propagation", preset({ drop: true }), "sd-secondary"),
      seedOut
    ]));

    var legend = S.el("div", { class: "rs-legend", role: "group", "aria-label": "Show or hide policies" });
    POLICIES.forEach(function (pol) {
      var cb = S.el("input", { type: "checkbox", checked: true, onchange: function () { visible[pol.key] = cb.checked; draw(); } });
      legend.appendChild(S.el("label", {}, [cb, S.el("span", { class: "rs-sw", style: "background:var(--rs-" + pol.key + ")" }), pol.name]));
    });
    legend.appendChild(S.el("span", {}, [S.el("span", { class: "rs-sw", style: "background:var(--rs-trig);opacity:.35;height:.8em" }), " trigger window"]));
    root.appendChild(legend);

    var W = 760, LEFT = 46, RIGHT = 10, PH = 104, GAP = 30, TOP = 18;
    var panels = [
      { key: "offered", title: "Offered load: attempts sent per second (dashed = server capacity)" },
      { key: "goodput", title: "Goodput: requests answered within the timeout per second (dashed = fresh demand)" },
      { key: "p95", title: "Server response time p95 in seconds (dashed = client timeout)" },
      { key: "queue", title: "Server queue depth (dashed = queue limit)" }
    ];
    var STRIP = 16;
    var H = TOP + panels.length * (PH + GAP) + STRIP + 26;
    var chart = S.svg("svg", { class: "sd-canvas", viewBox: "0 0 " + W + " " + H, role: "img",
      "aria-label": "Offered load, goodput, response time and queue depth over time for each retry policy" });
    var clipId = "rs-clip-" + Math.random().toString(36).slice(2, 8);
    root.appendChild(chart);
    var verdict = S.el("p", { class: "rs-verdict", "aria-live": "polite" });
    var table = S.el("table", { class: "sd-table" });
    var note = S.el("p", { class: "rs-tick" });
    root.appendChild(verdict);
    root.appendChild(table);
    root.appendChild(note);

    var results = null, params = null, clipRect = null, cursor = null;
    var playing = false, playT = null, rafId = null, lastTs = 0, timer = null;

    function readParams() {
      var p = defaultParams();
      p.basePct = c.base.value(); p.trigType = c.trigType.value; p.trigSize = c.size.value(); p.trigDur = c.dur.value();
      p.timeout = c.timeout.value(); p.queueLimit = c.queue.value(); p.retries = c.retries.value();
      p.backoffBase = c.backoff.value(); p.budgetPct = c.budget.value(); p.brThreshold = c.threshold.value();
      p.dropExpired = !!c.drop.checked;
      return p;
    }
    function schedule() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () { timer = null; update(); }, 40);
    }
    function update() {
      params = readParams();
      results = runAll(params, seed, S.rng);
      seedOut.textContent = "seed " + seed + " · capacity " + params.capacity + " req/s";
      draw();
      summarize();
    }

    function pathFor(arr, x, y) {
      var d = "", pen = false;
      for (var i = 0; i < arr.length; i++) {
        var v = arr[i];
        if (!isFinite(v)) { pen = false; continue; }
        d += (pen ? "L" : "M") + x(i).toFixed(1) + " " + y(v).toFixed(1);
        pen = true;
      }
      return d;
    }

    function draw() {
      if (!results) return;
      while (chart.firstChild) chart.removeChild(chart.firstChild);
      var p = params, plotW = W - LEFT - RIGHT, nB = results[0].res.buckets.fresh.length;
      var defs = S.svg("defs", {}, [S.svg("clipPath", { id: clipId }, [clipRect = S.svg("rect", { x: 0, y: 0, width: W, height: H })])]);
      chart.appendChild(defs);
      var xt = function (sec) { return LEFT + sec / p.duration * plotW; };
      var xb = function (i) { return xt((i + 0.5) * p.bucket); };
      var shown = results.filter(function (r) { return visible[r.key]; });
      panels.forEach(function (pan, pi) {
        var y0 = TOP + pi * (PH + GAP), yb = y0 + PH;
        var max = 1, ref = null, refPath = "";
        shown.forEach(function (r) {
          var arr = r.res.buckets[pan.key];
          for (var i = 0; i < arr.length; i++) if (isFinite(arr[i]) && arr[i] > max) max = arr[i];
        });
        if (pan.key === "offered") {
          max = Math.max(max, p.capacity * 1.15);
          ref = function (sec) { return capacityAt(p, sec); };
        } else if (pan.key === "goodput") {
          max = Math.max(max, freshRateAt(p, p.trigStart) * 1.15, p.capacity * 1.05);
          ref = function (sec) { return freshRateAt(p, sec); };
        } else if (pan.key === "p95") {
          max = Math.max(Math.min(max, p.queueLimit / p.capacity * 2 + p.timeout), p.timeout * 2);
        } else {
          max = Math.max(10, Math.min(max, p.queueLimit) * 1.08);
        }
        var y = function (v) { return yb - Math.min(1.05, v / max) * PH; };
        chart.appendChild(S.svg("rect", { x: xt(p.trigStart), y: y0, width: Math.max(1, xt(Math.min(p.duration, p.trigStart + p.trigDur)) - xt(p.trigStart)), height: PH, class: "rs-trig" }));
        chart.appendChild(S.svg("text", { x: LEFT, y: y0 - 5, class: "rs-title", text: pan.title }));
        chart.appendChild(S.svg("line", { x1: LEFT, x2: W - RIGHT, y1: yb, y2: yb, class: "rs-axis" }));
        chart.appendChild(S.svg("line", { x1: LEFT, x2: LEFT, y1: y0, y2: yb, class: "rs-axis" }));
        [0, 0.5, 1].forEach(function (f) {
          var v = max * f;
          chart.appendChild(S.svg("text", { x: LEFT - 4, y: y(v) + 3, "text-anchor": "end", class: "rs-tick", text: pan.key === "p95" ? v.toFixed(1) : S.fmt(v, 0) }));
        });
        if (ref) {
          var steps = 240;
          for (var s = 0; s <= steps; s++) {
            var sec = s / steps * p.duration;
            refPath += (s ? "L" : "M") + xt(sec).toFixed(1) + " " + y(ref(sec)).toFixed(1);
          }
        } else if (pan.key === "p95") {
          refPath = "M" + LEFT + " " + y(p.timeout) + "L" + (W - RIGHT) + " " + y(p.timeout);
        } else if (p.queueLimit <= max * 1.05) {
          refPath = "M" + LEFT + " " + y(p.queueLimit) + "L" + (W - RIGHT) + " " + y(p.queueLimit);
        }
        if (refPath) chart.appendChild(S.svg("path", { d: refPath, class: "rs-ref" }));
        var g = S.svg("g", { "clip-path": "url(#" + clipId + ")" });
        shown.forEach(function (r) {
          g.appendChild(S.svg("path", { d: pathFor(r.res.buckets[pan.key], xb, y), class: "rs-line", stroke: "var(--rs-" + r.key + ")",
            "stroke-dasharray": r.key === "none" ? "4 3" : (r.key === "backoff" ? "9 3" : "") }));
        });
        chart.appendChild(g);
      });
      // breaker state strip
      var ys = TOP + panels.length * (PH + GAP) - 8;
      chart.appendChild(S.svg("text", { x: LEFT, y: ys - 3, class: "rs-title", text: "Circuit breaker state (red = open, amber = half-open, blank = closed)" }));
      var brk = results.filter(function (r) { return r.key === "breaker"; })[0].res.buckets, bw = plotW / nB;
      var sg = S.svg("g", { "clip-path": "url(#" + clipId + ")" });
      for (var i = 0; i < nB; i++) {
        if (brk.open[i] > 0.02) sg.appendChild(S.svg("rect", { x: LEFT + i * bw, y: ys, width: bw + 0.3, height: STRIP, class: "rs-open", opacity: Math.min(1, 0.25 + brk.open[i]) }));
        else if (brk.half[i] > 0.02) sg.appendChild(S.svg("rect", { x: LEFT + i * bw, y: ys, width: bw + 0.3, height: STRIP, class: "rs-half" }));
      }
      chart.appendChild(sg);
      chart.appendChild(S.svg("rect", { x: LEFT, y: ys, width: plotW, height: STRIP, fill: "none", class: "rs-axis" }));
      for (var sec = 0; sec <= p.duration; sec += 10) {
        chart.appendChild(S.svg("text", { x: xt(sec), y: ys + STRIP + 14, "text-anchor": sec === 0 ? "start" : (sec === p.duration ? "end" : "middle"), class: "rs-tick", text: sec + " s" }));
      }
      cursor = S.svg("line", { x1: LEFT, x2: LEFT, y1: TOP - 2, y2: ys + STRIP, class: "rs-cursor", visibility: "hidden" });
      chart.appendChild(cursor);
      applyClip();
    }

    function applyClip() {
      if (!clipRect || !params) return;
      if (playT === null) {
        clipRect.setAttribute("width", W);
        if (cursor) cursor.setAttribute("visibility", "hidden");
        return;
      }
      var x = LEFT + playT / params.duration * (W - LEFT - RIGHT);
      clipRect.setAttribute("width", Math.max(0, x));
      cursor.setAttribute("x1", x); cursor.setAttribute("x2", x);
      cursor.setAttribute("visibility", "visible");
    }

    function frame(ts) {
      rafId = null;
      if (!document.body.contains(root)) { playing = false; return; }
      if (!playing) return;
      var dtMs = lastTs ? Math.min(100, ts - lastTs) : 16;
      lastTs = ts;
      playT += dtMs / 1000 * 6;   // 6 simulated seconds per real second
      if (playT >= params.duration) { playT = null; playing = false; playBtn.textContent = "Replay timeline"; applyClip(); return; }
      applyClip();
      rafId = requestAnimationFrame(frame);
    }
    function togglePlay() {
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

    function summarize() {
      var p = params;
      while (table.firstChild) table.removeChild(table.firstChild);
      table.appendChild(S.el("thead", {}, S.el("tr", {}, ["Policy", "Requests that succeeded", "Attempts per request", "Server work wasted", "After the trigger ended"].map(function (h) {
        return S.el("th", { text: h });
      }))));
      var tb = S.el("tbody"), stuck = [], ok = [];
      results.forEach(function (r) {
        var T = r.res.totals, R = r.res.recovery;
        var succ = T.fresh ? T.success / T.fresh * 100 : 100;
        var amp = T.fresh ? T.attempts / T.fresh : 1;
        var waste = T.served ? T.wasted / T.served * 100 : 0;
        var txt, cls;
        if (R.status === "recovered") { txt = R.after <= 0.5 ? "recovered immediately" : "recovered " + R.after.toFixed(1) + " s after the trigger"; cls = "sd-ok"; ok.push(r.name); }
        else if (R.status === "metastable") { txt = "stuck: retries keep it overloaded (" + R.amp.toFixed(1) + "x load, " + (R.tailGoodput * 100).toFixed(0) + "% goodput)"; cls = "sd-bad"; stuck.push(r.name); }
        else { txt = "still draining its backlog"; cls = "sd-warn"; }
        var extra = r.key === "breaker" && T.fastFail ? " (" + S.fmt(T.fastFail, 0) + " failed fast)" : "";
        tb.appendChild(S.el("tr", {}, [
          S.el("td", {}, [S.el("span", { class: "rs-sw", style: "background:var(--rs-" + r.key + ");margin-right:.4em" }), r.name]),
          S.el("td", { text: succ.toFixed(1) + "%" + extra }),
          S.el("td", { text: amp.toFixed(2) }),
          S.el("td", { text: waste.toFixed(0) + "%" }),
          S.el("td", { class: cls, text: txt })
        ]));
      });
      table.appendChild(tb);
      verdict.className = "rs-verdict " + (stuck.length ? "sd-bad" : "sd-ok");
      verdict.textContent = stuck.length
        ? "Metastable: the trigger ended at " + (p.trigStart + p.trigDur) + " s, but " + stuck.join(", ") + " never recovered. The retries alone now exceed capacity."
        : "Every policy recovered after the trigger ended at " + (p.trigStart + p.trigDur) + " s.";
      var lam = p.capacity * p.basePct / 100;
      note.textContent = "Fresh demand " + S.fmt(lam, 0) + " req/s. If every attempt fails, immediate retries offer " + S.fmt(lam * (p.retries + 1), 0) +
        " req/s and a " + p.budgetPct + "% budget offers at most " + S.fmt(lam * (1 + p.budgetPct / 100), 0) + " req/s against a capacity of " + p.capacity +
        " req/s. A full queue holds " + (p.queueLimit / p.capacity).toFixed(1) + " s of work versus a " + p.timeout.toFixed(1) + " s timeout. " +
        "Backoff uses full jitter: retry n waits uniform(0, min(" + p.backoffCap + " s, " + p.backoffBase.toFixed(1) + " s × 2^n)). " +
        "The breaker opens for " + p.brOpen + " s when failures in a " + p.brWindow + " s window reach " + p.brThreshold + "% (min " + p.brMin + " samples), then lets " + p.brProbes + " probes through.";
    }

    update();
  });
})();
