/* Lab: retrying failed messages on a partitioned log. Retry in place, retry topics with a DLQ,
   a circuit breaker that pauses consumption, and parking a key to keep per-key order.
   Pure simulation logic lives between CORE-BEGIN / CORE-END so it can be tested in Node. */
(function () {
  "use strict";

  /* CORE-BEGIN */
  var STRATEGIES = [
    { key: "inplace", name: "Retry in place" },
    { key: "tiers", name: "Retry topics + DLQ" },
    { key: "breaker", name: "Retry topics + circuit breaker" },
    { key: "park", name: "Retry topics + park the key" }
  ];
  var KEY_NAMES = "ABCDEFGHIJKL".split("");

  function defaultParams() {
    return {
      seed: 7,
      rate: 5,           // messages per second arriving on the partition
      duration: 300,     // s during which messages arrive
      keys: 8,           // distinct message keys
      proc: 0.1,         // s per dependency call (so one consumer handles 10 msg/s)
      tiers: [1, 10, 60],// retry delays in simulated seconds (stand-ins for 1 min, 10 min, 1 h)
      poison: 1,         // number of poison messages
      poisonAt: 20,      // first poison message arrives at this time (s)
      poisonGap: 45,     // spacing between poison messages (s)
      transient: 0,      // % of calls that fail at random
      outStart: 60,      // dependency outage start (s)
      outLen: 0,         // dependency outage length (s); 0 = no outage
      classify: false,   // send permanent errors straight to the DLQ
      brWindow: 20,      // breaker: last N calls
      brMin: 20,         // breaker: minimum calls before it may open
      brThreshold: 50,   // breaker: % failures that opens it
      brOpen: 5,         // breaker: s open before one probe is allowed
      dt: 0.01,          // tick (s)
      maxTime: 3000      // hard stop (s)
    };
  }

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

  // Deterministic uniform in [0,1) from (seed, message id, call number): the same message
  // meets the same transient failures under every strategy.
  function u01(seed, a, b) {
    var h = (seed ^ 0x9e3779b9) >>> 0;
    h = Math.imul(h ^ (a + 0x7f4a7c15), 0x85ebca6b) >>> 0; h ^= h >>> 13;
    h = Math.imul(h ^ (b + 0x165667b1), 0xc2b2ae35) >>> 0; h ^= h >>> 16;
    h = Math.imul(h, 0x27d4eb2d) >>> 0; h ^= h >>> 15;
    return (h >>> 0) / 4294967296;
  }

  function genMessages(p) {
    var rand = mulberry(p.seed), out = [], t = 0, seqs = [], k;
    for (k = 0; k < p.keys; k++) seqs.push(0);
    for (;;) {
      t += -Math.log(1 - rand()) / p.rate;
      if (t >= p.duration) break;
      k = Math.floor(rand() * p.keys);
      out.push({ id: out.length, t: t, key: k, seq: seqs[k]++, poison: false });
    }
    for (var i = 0; i < p.poison; i++) {
      var target = p.poisonAt + i * p.poisonGap;
      for (var j = 0; j < out.length; j++) if (out[j].t >= target && !out[j].poison) { out[j].poison = true; break; }
    }
    return out;
  }

  function percentile(sorted, q) {
    if (!sorted.length) return NaN;
    return sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1))];
  }

  function Sim(strategy, p, msgs) {
    this.s = strategy;
    this.p = p;
    this.msgs = msgs || genMessages(p);
    var n = this.msgs.length;
    this.now = 0;
    this.arrived = 0;              // messages appended to the main partition so far
    this.head = 0;                 // main partition: offset of the next message to consume
    this.lanes = [[], [], []];     // retry tiers: entries {id, enq, due}
    this.dlq = [];
    this.parked = {};              // key -> {inflight: id or -1, held: [ids]}
    this.state = new Uint8Array(n);      // 0 pending, 1 done, 2 dead-lettered
    this.fails = new Uint8Array(n);      // charged failed attempts
    this.callsOf = new Uint16Array(n);   // dependency calls made for this message
    this.doneAt = new Float64Array(n);
    this.finished = 0;
    this.calls = 0;
    this.violations = 0;
    this.violKeys = {};
    this.lat = [];
    this.maxLag = 0;
    this.maxLagSec = 0;
    this.lagHist = [];
    this.nextSample = 0;
    this.lowSeq = [];               // per key: lowest sequence number not yet finalized
    this.finSeq = [];               // per key: finalized flags by sequence number
    for (var k = 0; k < p.keys; k++) { this.lowSeq.push(0); this.finSeq.push([]); }
    // consumers: main partition, one per retry tier, and the parked-key replayer
    this.cons = { main: mkCons("main"), r0: mkCons(0), r1: mkCons(1), r2: mkCons(2), park: mkCons("park") };
    this.br = { state: 0, win: [], openUntil: 0, probeOut: false, opens: 0, openTime: 0 };
    this.log = [];
  }
  function mkCons(lane) { return { lane: lane, busy: false, id: -1, until: 0, fail: false, probe: false, sleepUntil: 0, paused: false }; }

  Sim.prototype.note = function (txt) {
    this.log.push("t=" + this.now.toFixed(1) + " s  " + txt);
    if (this.log.length > 60) this.log.shift();
  };

  Sim.prototype.inOutage = function (t) {
    var p = this.p;
    return p.outLen > 0 && t >= p.outStart && t < p.outStart + p.outLen;
  };

  Sim.prototype.done = function () { return this.arrived === this.msgs.length && this.finished === this.msgs.length; };

  // Breaker gate. Returns "go", "probe" or "wait".
  Sim.prototype.gate = function () {
    if (this.s !== "breaker") return "go";
    var br = this.br;
    if (br.state === 1 && this.now >= br.openUntil - 1e-9) { br.state = 2; br.probeOut = false; this.note("breaker half-open: one probe allowed"); }
    if (br.state === 0) return "go";
    if (br.state === 2 && !br.probeOut) { br.probeOut = true; return "probe"; }
    return "wait";
  };

  Sim.prototype.startCall = function (c, id) {
    var g = this.gate();
    if (g === "wait") { c.paused = true; return false; }
    c.paused = false;
    var m = this.msgs[id], p = this.p;
    var n = this.callsOf[id]++;
    this.calls++;
    c.busy = true; c.id = id; c.until = this.now + p.proc; c.probe = g === "probe";
    c.fail = m.poison || this.inOutage(this.now) || u01(p.seed, id, n) < p.transient / 100;
    return true;
  };

  Sim.prototype.finalize = function (id, ok) {
    var m = this.msgs[id];
    if (ok) {
      if (this.lowSeq[m.key] < m.seq) { this.violations++; this.violKeys[m.key] = (this.violKeys[m.key] || 0) + 1; }
      this.lat.push(this.now - m.t);
      this.state[id] = 1;
    } else {
      this.state[id] = 2;
      this.dlq.push(id);
      this.note("key " + KEY_NAMES[m.key] + " #" + m.seq + (m.poison ? " (poison)" : "") + " dead-lettered after " + this.fails[id] + " failed attempts");
    }
    this.doneAt[id] = this.now;
    this.finished++;
    var f = this.finSeq[m.key];
    f[m.seq] = true;
    while (f[this.lowSeq[m.key]]) this.lowSeq[m.key]++;
    if (this.s === "park") {
      var pk = this.parked[m.key];
      if (pk && pk.inflight === id) {
        pk.inflight = -1;
        if (!pk.held.length) { delete this.parked[m.key]; this.note("key " + KEY_NAMES[m.key] + " unparked"); }
      }
    }
  };

  // A charged failure: move the message to its next retry tier or the DLQ.
  Sim.prototype.forward = function (id) {
    var m = this.msgs[id], p = this.p;
    this.fails[id]++;
    if (p.classify && m.poison) { this.finalize(id, false); return; }
    var tier = this.fails[id] - 1;
    if (tier >= p.tiers.length) { this.finalize(id, false); return; }
    this.lanes[tier].push({ id: id, enq: this.now, due: this.now + p.tiers[tier] });
    if (this.s === "park" && !this.parked[m.key]) {
      this.parked[m.key] = { inflight: id, held: [] };
      this.note("key " + KEY_NAMES[m.key] + " parked behind #" + m.seq);
    }
  };

  Sim.prototype.recordBreaker = function (ok, probe) {
    if (this.s !== "breaker") return;
    var br = this.br, p = this.p;
    if (probe) {
      if (ok) { br.state = 0; br.win = []; this.note("probe succeeded: breaker closed, consumption resumes"); }
      else { br.state = 1; br.openUntil = this.now + p.brOpen; br.opens++; this.note("probe failed: breaker open again"); }
      return;
    }
    if (br.state !== 0) return;
    br.win.push(ok ? 0 : 1);
    if (br.win.length > p.brWindow) br.win.shift();
    if (br.win.length >= p.brMin) {
      var bad = 0;
      for (var i = 0; i < br.win.length; i++) bad += br.win[i];
      if (bad * 100 >= p.brThreshold * br.win.length) {
        br.state = 1; br.openUntil = this.now + p.brOpen; br.opens++;
        this.note("breaker open: " + bad + " of the last " + br.win.length + " calls failed; all consumers paused");
      }
    }
  };

  Sim.prototype.complete = function (c) {
    var id = c.id, ok = !c.fail, probe = c.probe, p = this.p;
    c.busy = false; c.id = -1; c.probe = false;
    this.recordBreaker(ok, probe);
    var lane = c.lane;
    // A failed probe is a dependency failure: the message keeps its place and its attempt count.
    // A poison message's failure is about the message, so it is charged as usual; otherwise a poison
    // message at the head of a lane would fail every probe and hold the breaker open forever.
    if (!ok && probe && !this.msgs[id].poison) return;
    if (lane === "main") {
      if (this.s === "inplace") {
        if (ok) { this.finalize(id, true); this.head++; return; }
        this.fails[id]++;
        if (p.classify && this.msgs[id].poison) { this.finalize(id, false); this.head++; return; }
        if (this.fails[id] > p.tiers.length) { this.finalize(id, false); this.head++; return; }
        c.sleepUntil = this.now + p.tiers[this.fails[id] - 1];
        return;
      }
      this.head++;
      if (ok) this.finalize(id, true); else this.forward(id);
    } else if (lane === "park") {
      if (ok) this.finalize(id, true); else this.forward(id);
    } else {
      this.lanes[lane].shift();
      if (ok) this.finalize(id, true); else this.forward(id);
    }
  };

  Sim.prototype.tryStart = function (c) {
    if (c.busy) return;
    var lane = c.lane, guard = 0;
    if (lane === "main") {
      if (this.s === "inplace" && this.now < c.sleepUntil - 1e-9) return;
      while (this.head < this.arrived && guard++ < 1000) {
        var m = this.msgs[this.head];
        if (this.s === "park" && this.parked[m.key]) {
          this.parked[m.key].held.push(m.id);  // divert without calling the dependency
          this.head++;
          continue;
        }
        this.startCall(c, m.id);
        return;
      }
      c.paused = false;
    } else if (lane === "park") {
      if (this.s !== "park") return;
      var best = -1, bestKey = -1;
      for (var k in this.parked) {
        var pk = this.parked[k];
        if (pk.inflight === -1 && pk.held.length && (best === -1 || pk.held[0] < best)) { best = pk.held[0]; bestKey = +k; }
      }
      if (best === -1) return;
      if (this.gate() === "wait") return;
      var pk2 = this.parked[bestKey];
      pk2.held.shift();
      pk2.inflight = best;
      this.startCall(c, best);
    } else {
      var q = this.lanes[lane];
      if (!q.length || q[0].due > this.now + 1e-9) { c.paused = false; return; }
      this.startCall(c, q[0].id);
    }
  };

  Sim.prototype.step = function () {
    var p = this.p, t = this.now, c, names = ["main", "r0", "r1", "r2", "park"], i;
    while (this.arrived < this.msgs.length && this.msgs[this.arrived].t <= t + 1e-9) this.arrived++;
    for (i = 0; i < names.length; i++) { c = this.cons[names[i]]; if (c.busy && c.until <= t + 1e-9) this.complete(c); }
    for (i = 0; i < names.length; i++) this.tryStart(this.cons[names[i]]);
    var lag = this.arrived - this.head;
    if (lag > this.maxLag) this.maxLag = lag;
    var age = lag > 0 ? t - this.msgs[this.head].t : 0;
    if (age > this.maxLagSec) this.maxLagSec = age;
    if (this.br.state !== 0) this.br.openTime += p.dt;
    if (t >= this.nextSample - 1e-9) { this.lagHist.push([t, lag]); this.nextSample += 1; }
    this.now = Math.round((t + p.dt) * 1e6) / 1e6;
  };

  Sim.prototype.advance = function (seconds) {
    var end = this.now + seconds;
    while (this.now < end - 1e-9 && !this.done() && this.now < this.p.maxTime) this.step();
  };

  Sim.prototype.runToEnd = function () {
    while (!this.done() && this.now < this.p.maxTime) this.step();
    return this.summary();
  };

  Sim.prototype.summary = function () {
    var s = this.lat.slice().sort(function (a, b) { return a - b; });
    var n = this.msgs.length;
    return {
      strategy: this.s, messages: n, finished: this.finished, pending: n - this.finished,
      succeeded: s.length, dlq: this.dlq.length, calls: this.calls, callsPerMsg: n ? this.calls / n : 0,
      p50: percentile(s, 0.5), p99: percentile(s, 0.99), maxLag: this.maxLag, maxLagSec: this.maxLagSec,
      violations: this.violations, violKeys: Object.keys(this.violKeys).length,
      breakerOpens: this.br.opens, breakerOpenTime: this.br.openTime, endTime: this.now
    };
  };

  function runAll(p) {
    var msgs = genMessages(p);
    return STRATEGIES.map(function (st) { return { key: st.key, name: st.name, sum: new Sim(st.key, p, msgs).runToEnd() }; });
  }

  var core = { STRATEGIES: STRATEGIES, KEY_NAMES: KEY_NAMES, defaultParams: defaultParams, genMessages: genMessages, Sim: Sim, runAll: runAll, percentile: percentile };
  if (typeof module === "object" && module && module.exports) module.exports = core;
  /* CORE-END */

  if (typeof window === "undefined" || typeof document === "undefined" || !window.SDLab) return;
  var S = window.SDLab;

  S.onReady("lab-message-retries", function (root) {
    var ID = "#lab-message-retries";
    S.injectStyle("sd-style-message-retries", [
      ID + "{--mr-lane:var(--md-default-fg-color--lightest);--mr-txt:var(--md-default-fg-color);--mr-out:rgba(229,57,53,.13);--mr-dlq:#c62828;--mr-busy:var(--md-accent-fg-color);}",
      "[data-md-color-scheme='slate'] " + ID + "{--mr-dlq:#ef9a9a;--mr-out:rgba(239,154,154,.16);}",
      ID + " .mr-lane{fill:var(--mr-lane);opacity:.55;}",
      ID + " .mr-label{fill:var(--mr-txt);font-size:11px;font-weight:600;}",
      ID + " .mr-small{fill:var(--mr-txt);font-size:10px;opacity:.8;}",
      ID + " .mr-cons{fill:var(--md-default-bg-color);stroke:var(--mr-txt);stroke-opacity:.45;stroke-width:1.2;}",
      ID + " .mr-cons.mr-busy{stroke:var(--mr-busy);stroke-width:2.5;stroke-opacity:1;}",
      ID + " .mr-cons.mr-paused{stroke:var(--mr-dlq);stroke-dasharray:4 3;stroke-opacity:1;}",
      ID + " .mr-msg{stroke:var(--md-default-bg-color);stroke-width:.8;}",
      ID + " .mr-poison{stroke:var(--mr-txt);stroke-width:2;}",
      ID + " .mr-dlqbox{fill:var(--mr-out);stroke:var(--mr-dlq);stroke-width:1.5;}",
      ID + " .mr-out{fill:var(--mr-out);}",
      ID + " .mr-lagline{fill:none;stroke:var(--md-primary-fg-color);stroke-width:1.5;}",
      "[data-md-color-scheme='slate'] " + ID + " .mr-lagline{stroke:var(--md-accent-fg-color);}",
      ID + " .mr-axis{stroke:var(--mr-txt);stroke-opacity:.35;}",
      ID + " .mr-now{stroke:var(--mr-busy);stroke-width:1.5;}",
      ID + " .mr-check{display:inline-flex;align-items:center;gap:.4rem;}",
      ID + " .mr-keys span{display:inline-flex;align-items:center;margin-right:.8rem;white-space:nowrap;}",
      ID + " .mr-sw{display:inline-block;width:.8em;height:.8em;border-radius:2px;margin-right:.3em;}",
      ID + " .mr-status{margin:.4rem 0;font-weight:600;}",
      ID + " tr.mr-cur td{font-weight:700;}",
      ID + " .mr-scroll{overflow-x:auto;}",
      ID + " .mr-scroll > svg{min-width:560px;}"
    ].join("\n"));

    var KEY_COLORS = ["#1e88e5", "#43a047", "#fb8c00", "#8e24aa", "#00897b", "#e53935", "#6d4c41", "#c0ca33", "#3949ab", "#d81b60", "#546e7a", "#fdd835"];
    var p = defaultParams();
    var strategy = "inplace", sim, running = false, speed = 10, lastTs = null, rafId = null;
    var c = {};

    // ---- controls ----
    var playBtn = S.button("Play", function () { setRunning(!running); });
    var stepBtn = S.button("Step 1 s", function () { setRunning(false); sim.advance(1); draw(); }, "sd-secondary");
    var resetBtn = S.button("Reset", function () { setRunning(false); reset(); }, "sd-secondary");
    var reseedBtn = S.button("Reseed", function () { p.seed = (Math.imul(p.seed, 1103515245) + 12345) >>> 0 || 1; changed(); }, "sd-secondary");
    c.speed = S.slider("Speed", { min: 1, max: 40, step: 1, value: speed, format: function (v) { return v + "× real time"; } }, function (v) { speed = v; });
    c.strat = S.el("select", { "aria-label": "Strategy shown in the animation" }, STRATEGIES.map(function (st) { return S.el("option", { value: st.key, text: st.name }); }));
    c.strat.addEventListener("change", function () { strategy = c.strat.value; setRunning(false); reset(); });
    c.rate = S.slider("Arrival rate", { min: 2, max: 9, step: 1, value: p.rate, format: function (v) { return v + " msg/s"; } }, changed);
    c.poison = S.slider("Poison messages", { min: 0, max: 3, step: 1, value: p.poison }, changed);
    c.trans = S.slider("Transient failures", { min: 0, max: 20, step: 1, value: p.transient, format: function (v) { return v + "% of calls"; } }, changed);
    c.outLen = S.slider("Dependency outage", { min: 0, max: 120, step: 5, value: p.outLen, format: function (v) { return v ? v + " s" : "none"; } }, changed);
    c.outStart = S.slider("Outage starts at", { min: 10, max: 200, step: 5, value: p.outStart, format: function (v) { return v + " s"; } }, changed);
    c.classify = S.el("input", { type: "checkbox", id: "mr-classify-" + Math.random().toString(36).slice(2, 8) });
    c.classify.addEventListener("change", changed);
    var classLabel = S.el("label", { class: "mr-check", for: c.classify.id }, [c.classify, "Send permanent errors straight to the DLQ"]);

    function preset(v) {
      return function () {
        c.rate.set(v.rate || 5); c.poison.set(v.poison || 0); c.trans.set(v.trans || 0);
        c.outLen.set(v.outLen || 0); c.outStart.set(v.outStart || 60); c.classify.checked = !!v.classify;
        if (v.strat) { strategy = v.strat; c.strat.value = v.strat; }
        changed();
      };
    }

    root.appendChild(S.el("div", { class: "sd-controls" }, [playBtn, stepBtn, resetBtn, reseedBtn, c.speed.wrap]));
    root.appendChild(S.el("div", { class: "sd-controls" }, [S.el("label", {}, ["Animate: ", c.strat]), c.rate.wrap, c.poison.wrap, c.trans.wrap]));
    root.appendChild(S.el("div", { class: "sd-controls" }, [c.outLen.wrap, c.outStart.wrap, classLabel]));
    root.appendChild(S.el("div", { class: "sd-controls" }, [
      S.button("Preset: one poison message", preset({ poison: 1 }), "sd-secondary"),
      S.button("Preset: 90 s outage", preset({ outLen: 90, outStart: 60, strat: "tiers" }), "sd-secondary"),
      S.button("Preset: flaky dependency", preset({ trans: 10, strat: "inplace" }), "sd-secondary")
    ]));

    // ---- SVG ----
    var W = 720, LX = 118, LW = 430, CXs = 560, CW = 46, DX = 622;
    var ROWS = [
      { key: "main", label: "Main partition", y: 24 },
      { key: "r0", label: "retry tier 1", y: 74 },
      { key: "r1", label: "retry tier 2", y: 124 },
      { key: "r2", label: "retry tier 3", y: 174 },
      { key: "park", label: "Parked keys", y: 224 }
    ];
    var LH = 30, CHY = 272, CHH = 56;
    var svgEl = S.svg("svg", { class: "sd-canvas", viewBox: "0 0 " + W + " 340", role: "img", "aria-label": "Lanes for the main partition, three retry tiers and parked keys, with a dead-letter bin and a lag chart" });
    var gStatic = S.svg("g"), gMsgs = S.svg("g"), gChart = S.svg("g");
    svgEl.appendChild(gStatic); svgEl.appendChild(gMsgs); svgEl.appendChild(gChart);
    var rowLabels = {}, consBox = {}, consTxt = {}, laneInfo = {};
    ROWS.forEach(function (r) {
      gStatic.appendChild(S.svg("rect", { x: LX, y: r.y, width: LW, height: LH, rx: 5, class: "mr-lane" }));
      rowLabels[r.key] = S.svg("text", { x: 6, y: r.y + 13, class: "mr-label", text: r.label });
      laneInfo[r.key] = S.svg("text", { x: 6, y: r.y + 26, class: "mr-small", text: "" });
      consBox[r.key] = S.svg("rect", { x: CXs, y: r.y, width: CW, height: LH, rx: 5, class: "mr-cons" });
      consTxt[r.key] = S.svg("text", { x: CXs + CW / 2, y: r.y + LH + 9, class: "mr-small", "text-anchor": "middle", text: "" });
      gStatic.appendChild(rowLabels[r.key]); gStatic.appendChild(laneInfo[r.key]);
      gStatic.appendChild(consBox[r.key]); gStatic.appendChild(consTxt[r.key]);
    });
    gStatic.appendChild(S.svg("rect", { x: DX, y: 24, width: 92, height: 230, rx: 6, class: "mr-dlqbox" }));
    gStatic.appendChild(S.svg("text", { x: DX + 46, y: 40, class: "mr-label", "text-anchor": "middle", text: "DLQ" }));
    var dlqCount = S.svg("text", { x: DX + 46, y: 246, class: "mr-small", "text-anchor": "middle", text: "0" });
    gStatic.appendChild(dlqCount);
    var brTxt = S.svg("text", { x: W - 6, y: 14, class: "mr-small", "text-anchor": "end", text: "" });
    gStatic.appendChild(brTxt);

    var keyLegend = S.el("div", { class: "mr-keys", "aria-hidden": "true" });
    // The live region changes only when the run's phase changes (ready, running, outage, breaker, finished);
    // the per-frame numbers live in the stats grid, which is not announced.
    var status = S.el("div", { class: "mr-status", role: "status", "aria-live": "polite" });
    var grid = S.el("div", { class: "sd-grid" });
    var table = S.el("table", { class: "sd-table" });
    var logBox = S.el("div", { class: "sd-log", role: "region", "aria-label": "Event log" });
    // Below ~560 px the lanes scroll sideways instead of shrinking their labels to an unreadable size.
    root.appendChild(S.el("div", { class: "mr-scroll" }, svgEl));
    root.appendChild(keyLegend);
    root.appendChild(status);
    root.appendChild(grid);
    root.appendChild(S.el("h4", { text: "All four strategies on the same messages (run to completion)" }));
    root.appendChild(S.el("div", { class: "mr-scroll" }, table));
    root.appendChild(logBox);

    var results = null, timer = null;

    function readParams() {
      p.rate = c.rate.value(); p.poison = c.poison.value(); p.transient = c.trans.value();
      p.outLen = c.outLen.value(); p.outStart = c.outStart.value(); p.classify = c.classify.checked;
    }
    function changed() {
      readParams();
      setRunning(false);
      reset();
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () { timer = null; results = runAll(p); drawTable(); }, 60);
    }
    function reset() {
      readParams();
      sim = new Sim(strategy, p);
      lastTs = null;
      buildLegend();
      draw();
    }
    function setRunning(v) {
      running = v && !sim.done();
      playBtn.textContent = running ? "Pause" : "Play";
      updateStatus();
      if (running && !rafId && typeof requestAnimationFrame === "function") rafId = requestAnimationFrame(frame);
    }
    function frame(ts) {
      rafId = null;
      if (!running) return;
      if (!root.isConnected) { running = false; return; }
      if (lastTs !== null) sim.advance(Math.min(0.1, (ts - lastTs) / 1000) * speed);
      lastTs = ts;
      draw();
      if (sim.done()) { setRunning(false); lastTs = null; return; }
      rafId = requestAnimationFrame(frame);
    }

    function buildLegend() {
      keyLegend.innerHTML = "";
      for (var k = 0; k < p.keys; k++) keyLegend.appendChild(S.el("span", {}, [S.el("span", { class: "mr-sw", style: "background:" + KEY_COLORS[k] }), "key " + KEY_NAMES[k]]));
      keyLegend.appendChild(S.el("span", {}, [S.el("span", { class: "mr-sw", style: "border:2px solid var(--md-default-fg-color);box-sizing:border-box" }), "thick outline = poison message"]));
    }

    function msgRect(id, x, y, w, h) {
      var m = sim.msgs[id];
      return S.svg("rect", { x: x.toFixed(1), y: y.toFixed(1), width: w, height: h, rx: 1.5, fill: KEY_COLORS[m.key], class: "mr-msg" + (m.poison ? " mr-poison" : "") });
    }

    function draw() {
      while (gMsgs.firstChild) gMsgs.removeChild(gMsgs.firstChild);
      var inplace = strategy === "inplace";
      rowLabels.r0.textContent = "retry " + p.tiers[0] + " s"; rowLabels.r1.textContent = "retry " + p.tiers[1] + " s"; rowLabels.r2.textContent = "retry " + p.tiers[2] + " s";
      // main partition: head at the right, waiting messages stacking to the left
      var lag = sim.arrived - sim.head, start = sim.head, shown = 0, MW = 7, GAP = 2;
      var busyMain = sim.cons.main.busy ? sim.cons.main.id : (inplace && sim.head < sim.arrived && sim.now < sim.cons.main.sleepUntil ? sim.msgs[sim.head].id : -1);
      for (var i = start; i < sim.arrived && shown < 46; i++) {
        if (sim.msgs[i].id === busyMain) continue;
        var x = LX + LW - 4 - (shown + 1) * (MW + GAP);
        gMsgs.appendChild(msgRect(i, x, ROWS[0].y + 7, MW, 16));
        shown++;
      }
      laneInfo.main.textContent = "lag " + lag + " msgs";
      if (lag > 46) gMsgs.appendChild(S.svg("text", { x: LX + 4, y: ROWS[0].y - 3, class: "mr-small", text: "+" + (lag - 46) + " more waiting" }));
      // retry tiers: position = fraction of the delay that has passed
      [0, 1, 2].forEach(function (li) {
        var q = sim.lanes[li], r = ROWS[li + 1], busyId = sim.cons["r" + li].busy ? sim.cons["r" + li].id : -1, count = 0;
        for (var j = 0; j < q.length && count < 90; j++) {
          if (q[j].id === busyId) continue;
          var f = Math.min(1, (sim.now - q[j].enq) / (q[j].due - q[j].enq));
          var xx = LX + 4 + f * (LW - 16) - (f >= 1 ? (count % 20) * 3 : 0);
          gMsgs.appendChild(msgRect(q[j].id, xx, r.y + 4 + (q[j].id % 3) * 7, 8, 8));
          count++;
        }
        laneInfo["r" + li].textContent = inplace ? "unused" : q.length + " waiting";
      });
      // parked keys
      var px = LX + 4, parkedKeys = 0, heldTotal = 0;
      Object.keys(sim.parked).forEach(function (k) {
        var pk = sim.parked[k];
        parkedKeys++; heldTotal += pk.held.length;
        if (px > LX + LW - 20) return;
        gMsgs.appendChild(S.svg("text", { x: px, y: ROWS[4].y + 19, class: "mr-small", text: KEY_NAMES[k] + ":" }));
        px += 12;
        for (var h = 0; h < pk.held.length && px < LX + LW - 10; h++) { gMsgs.appendChild(msgRect(pk.held[h], px, ROWS[4].y + 9, 6, 12)); px += 8; }
        px += 8;
      });
      laneInfo.park.textContent = strategy === "park" ? parkedKeys + " keys, " + heldTotal + " held" : "unused";
      // consumers
      ROWS.forEach(function (r) {
        var cons = sim.cons[r.key], box = consBox[r.key];
        var sleeping = r.key === "main" && inplace && !cons.busy && sim.now < cons.sleepUntil && sim.head < sim.arrived;
        box.setAttribute("class", "mr-cons" + (cons.busy ? " mr-busy" : "") + (cons.paused || sleeping ? " mr-paused" : ""));
        var txt = "";
        if (cons.busy) { gMsgs.appendChild(msgRect(cons.id, CXs + 15, r.y + 7, 16, 16)); txt = cons.probe ? "probe" : "calling"; }
        else if (sleeping) { gMsgs.appendChild(msgRect(sim.head, CXs + 15, r.y + 7, 16, 16)); txt = "sleep " + (cons.sleepUntil - sim.now).toFixed(1) + " s"; }
        else if (cons.paused) txt = "paused";
        consTxt[r.key].textContent = txt;
      });
      // DLQ bin
      var dl = sim.dlq;
      for (var d = 0; d < dl.length && d < 96; d++) gMsgs.appendChild(msgRect(dl[d], DX + 8 + (d % 8) * 10, 48 + Math.floor(d / 8) * 14, 8, 10));
      dlqCount.textContent = dl.length + " dead-lettered";
      var br = sim.br;
      brTxt.textContent = strategy === "breaker" ? "Circuit breaker: " + ["closed", "OPEN (all consumers paused)", "half-open (one probe)"][br.state] + (br.opens ? ", opened " + br.opens + "×" : "") : "";
      drawChart();
      drawStats();
    }

    function drawChart() {
      while (gChart.firstChild) gChart.removeChild(gChart.firstChild);
      var tMax = Math.max(p.duration + 60, sim.now), x0 = LX, w = LW + CW + 12;
      var hist = sim.lagHist, yMax = 10;
      for (var i = 0; i < hist.length; i++) if (hist[i][1] > yMax) yMax = hist[i][1];
      if (results) results.forEach(function (r) { if (r.key === strategy && r.sum.maxLag > yMax) yMax = r.sum.maxLag; });
      function X(t) { return x0 + t / tMax * w; }
      function Y(v) { return CHY + CHH - v / yMax * CHH; }
      gChart.appendChild(S.svg("text", { x: 6, y: CHY + 12, class: "mr-label", text: "Main lag" }));
      gChart.appendChild(S.svg("text", { x: 6, y: CHY + 25, class: "mr-small", text: "max " + S.fmt(yMax, 0) + " msgs" }));
      gChart.appendChild(S.svg("text", { x: 6, y: CHY + 38, class: "mr-small", text: "0 to " + Math.round(tMax) + " s" }));
      if (p.outLen > 0) gChart.appendChild(S.svg("rect", { x: X(p.outStart), y: CHY, width: Math.max(1, X(p.outStart + p.outLen) - X(p.outStart)), height: CHH, class: "mr-out" }));
      gChart.appendChild(S.svg("line", { x1: x0, y1: CHY + CHH, x2: x0 + w, y2: CHY + CHH, class: "mr-axis" }));
      if (hist.length > 1) {
        var step = Math.max(1, Math.floor(hist.length / 400)), pts = [];
        for (var j = 0; j < hist.length; j += step) pts.push(X(hist[j][0]).toFixed(1) + "," + Y(hist[j][1]).toFixed(1));
        gChart.appendChild(S.svg("polyline", { points: pts.join(" "), class: "mr-lagline" }));
      }
      gChart.appendChild(S.svg("line", { x1: X(sim.now), y1: CHY, x2: X(sim.now), y2: CHY + CHH, class: "mr-now" }));
    }

    function stat(label, value, cls) {
      return S.el("div", { class: "sd-stat" }, [S.el("div", { class: "sd-stat-label", text: label }), S.el("div", { class: "sd-stat-value " + (cls || ""), text: value })]);
    }
    function sec(v) { return isNaN(v) ? "–" : S.fmtDuration(v); }

    function drawStats() {
      var s = sim.summary();
      grid.innerHTML = "";
      grid.appendChild(stat("Simulated time", sim.now.toFixed(1) + " s"));
      grid.appendChild(stat("End-to-end p50 / p99", sec(s.p50) + " / " + sec(s.p99)));
      grid.appendChild(stat("Max main lag", s.maxLag + " msgs (" + sec(s.maxLagSec) + ")", s.maxLagSec > 30 ? "sd-bad" : ""));
      grid.appendChild(stat("Dead-lettered", String(s.dlq), s.dlq ? "sd-bad" : "sd-ok"));
      grid.appendChild(stat("Dependency calls", s.calls + " (" + (sim.arrived ? (s.calls / sim.arrived).toFixed(2) : "0") + " per msg)"));
      grid.appendChild(stat("Order violations", String(s.violations), s.violations ? "sd-bad" : "sd-ok"));
      updateStatus(s);
      logBox.innerHTML = "";
      var lines = sim.log.slice(-12);
      if (!lines.length) lines = ["No events yet. Press Play."];
      lines.forEach(function (l) { logBox.appendChild(S.el("div", { text: l })); });
    }

    function updateStatus(s) {
      if (!sim) return;
      var name = STRATEGIES.filter(function (x) { return x.key === strategy; })[0].name, st;
      if (sim.done()) { s = s || sim.summary(); st = name + " finished at t = " + sim.now.toFixed(0) + " s: " + s.succeeded + " processed, " + s.dlq + " dead-lettered, " + s.violations + " order violations."; }
      else if (sim.now === 0) st = name + ": ready, " + sim.msgs.length + " messages. Press Play.";
      else st = name + (running ? ": running" : ": paused") + (sim.inOutage(sim.now) ? ", dependency is DOWN" : "") +
        (strategy === "breaker" && sim.br.state !== 0 ? ", breaker open" : "") + ".";
      if (status.textContent !== st) status.textContent = st;
    }

    function drawTable() {
      table.innerHTML = "";
      if (!results) return;
      table.appendChild(S.el("thead", {}, [S.el("tr", {}, ["Strategy", "p50", "p99", "Max lag", "DLQ", "Calls per msg", "Order violations", "Breaker open"].map(function (h) { return S.el("th", { text: h }); }))]));
      var tb = S.el("tbody");
      results.forEach(function (r) {
        var s = r.sum;
        tb.appendChild(S.el("tr", { class: r.key === strategy ? "mr-cur" : "" }, [
          S.el("td", { text: r.name }),
          S.el("td", { text: sec(s.p50) }),
          S.el("td", { text: sec(s.p99) }),
          S.el("td", { text: s.maxLag + " msgs / " + sec(s.maxLagSec) }),
          S.el("td", { class: s.dlq ? "sd-bad" : "sd-ok", text: String(s.dlq) }),
          S.el("td", { text: s.callsPerMsg.toFixed(2) }),
          S.el("td", { class: s.violations ? "sd-bad" : "sd-ok", text: s.violations + (s.violations ? " (" + s.violKeys + " keys)" : "") }),
          S.el("td", { text: r.key === "breaker" ? sec(s.breakerOpenTime) : "–" })
        ]));
      });
      table.appendChild(tb);
    }

    reset();
    results = runAll(p);
    drawTable();
  });
})();
