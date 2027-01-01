/* Lab: replication lag, read-your-writes and monotonic reads.
   One leader ships its log asynchronously to 2-4 followers. A writer session updates a profile field and
   reads it back; other sessions read the same field. Six read-routing policies are compared on the same
   seeded replication timeline. The simulation lives between CORE-BEGIN / CORE-END and is tested in Node. */
(function () {
  "use strict";

  /* CORE-BEGIN */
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
  function expo(rand, mean) { return -Math.log(1 - rand()) * mean; }

  var POLICIES = [
    { key: "any", name: "Any follower (random)" },
    { key: "leader", name: "Leader only" },
    { key: "sticky", name: "Sticky follower per session" },
    { key: "ryw", name: "Read-your-writes token" },
    { key: "mono", name: "Monotonic-reads token" },
    { key: "session", name: "Session token (both)" }
  ];

  function defaults() {
    return {
      followers: 3,          // 2-4
      lagMean: 300,          // ms, mean shipping + apply delay per log record
      jitter: 50,            // % of the mean that is exponential (the tail)
      bgRate: 20,            // other writes per second (advance the LSN)
      writeEvery: 2000,      // ms between the writer's profile updates
      writerReadEvery: 200,  // ms between the writer's reads
      readers: 3,            // other reader sessions
      readerReadEvery: 300,  // ms between each other reader's reads
      waitMax: 100,          // ms a token read may wait on a lagging follower before going to the leader
      spikeExtra: 3000,      // ms added to one follower's lag during a spike
      spikeDur: 5000,        // ms the spike lasts
      policy: "any",
      dt: 10                 // ms per tick
    };
  }

  function Sim(params, seed) {
    var p = defaults(), k, i;
    params = params || {};
    for (k in params) if (params[k] !== undefined) p[k] = params[k];
    this.p = p;
    this.rLag = mulberry(seed);
    this.rBg = mulberry(seed + 101);
    this.rRoute = mulberry(seed + 202);
    this.now = 0;
    this.log = [];            // log[lsn-1] = {lsn, t, v}; v > 0 marks a profile write
    this.pw = [];             // profile writes in LSN order {lsn, v, t}
    this.pv = 0;              // profile version counter (never reused, even after lost writes)
    this.nodes = [];
    for (i = 0; i <= p.followers; i++) {
      this.nodes.push({ id: i, name: i === 0 ? "L" : "F" + i, role: i === 0 ? "leader" : "follower",
        applied: 0, pending: [], lastAt: 0, spikeUntil: -1 });
    }
    this.leader = 0;
    var names = ["You", "Reader B", "Reader C", "Reader D"];
    this.clients = [];
    for (i = 0; i <= Math.min(3, p.readers); i++) {
      this.clients.push({ id: i, name: names[i], writer: i === 0, every: i === 0 ? p.writerReadEvery : p.readerReadEvery,
        nextRead: i === 0 ? 100 : 60 + 83 * i, lastWriteLsn: 0, lastWriteV: 0, seenLsn: 0, seenV: 0,
        pending: null, last: null, viol: 0 });
    }
    this.nextWrite = 500;
    this.nextBg = p.bgRate > 0 ? expo(this.rBg, 1000 / p.bgRate) : Infinity;
    this.stats = { reads: 0, stale: 0, yourReads: 0, ryw: 0, mono: 0, leaderReads: 0, waited: 0, waitMs: 0,
      fallbacks: 0, writes: 0, profileWrites: 0, lost: 0, lostProfile: 0 };
    this.events = [];
    this.hist = [];
    this.nextHist = 0;
    this.version = 0;
  }
  var P = Sim.prototype;

  P._event = function (text, tone) {
    this.events.push({ t: this.now, text: text, tone: tone || "" });
    if (this.events.length > 200) this.events.shift();
    this.version++;
  };
  P.leaderNode = function () { return this.nodes[this.leader]; };
  P.followers = function () { return this.nodes.filter(function (n) { return n.role === "follower"; }); };
  P.head = function () { return this.log.length; };
  P.position = function (n) { return n.role === "leader" ? this.log.length : n.applied; };

  // Profile version visible at a log position: the last profile write with lsn <= pos.
  P.versionAt = function (pos) {
    var lo = 0, hi = this.pw.length - 1, best = 0;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (this.pw[mid].lsn <= pos) { best = this.pw[mid].v; lo = mid + 1; } else hi = mid - 1;
    }
    return best;
  };
  // A replica reflects every write committed before asOf; lag = now - asOf.
  P.asOf = function (n) {
    if (n.role === "leader" || n.applied >= this.log.length) return this.now;
    return this.log[n.applied].t;
  };
  P.lagMs = function (n) { return n.role === "down" ? null : this.now - this.asOf(n); };

  P._lag = function (n) {
    var p = this.p, j = p.jitter / 100, m = p.lagMean;
    var lag = m * (1 - j) + (j > 0 && m > 0 ? expo(this.rLag, m * j) : 0);
    if (this.now < n.spikeUntil) lag += p.spikeExtra;
    return lag;
  };
  // Records apply in log order, so a slow record holds back the ones behind it.
  P._ship = function (n, lsn) {
    var at = Math.max(n.lastAt, this.now + this._lag(n));
    n.lastAt = at;
    n.pending.push({ lsn: lsn, at: at });
  };
  P._append = function (v) {
    var lsn = this.log.length + 1, self = this;
    this.log.push({ lsn: lsn, t: this.now, v: v || 0 });
    this.leaderNode().applied = lsn;
    this.nodes.forEach(function (n) { if (n.role === "follower") self._ship(n, lsn); });
    this.stats.writes++;
    return lsn;
  };
  P._writeProfile = function () {
    var v = ++this.pv, lsn = this._append(v), c = this.clients[0];
    this.pw.push({ lsn: lsn, v: v, t: this.now });
    c.lastWriteLsn = lsn;
    c.lastWriteV = v;
    this.stats.profileWrites++;
    this._event("You set bio = v" + v + "; leader " + this.leaderNode().name + " acks at LSN " + lsn);
  };

  P._route = function (c) {
    var fs = this.followers(), pol = this.p.policy, L = this.leaderNode();
    if (pol === "leader" || !fs.length) return { node: L, token: 0 };
    if (pol === "sticky") return { node: fs[c.id % fs.length], token: 0 };
    var f = fs[Math.floor(this.rRoute() * fs.length)];
    if (pol === "any") return { node: f, token: 0 };
    var tok = pol === "ryw" ? c.lastWriteLsn : pol === "mono" ? c.seenLsn : Math.max(c.lastWriteLsn, c.seenLsn);
    return { node: f, token: tok };
  };

  P._issueRead = function (c) {
    var r = this._route(c), need = c.lastWriteV;
    if (this.position(r.node) >= r.token) { this._serve(c, r.node, need, 0, false); return; }
    if (this.p.waitMax > 0) {
      c.pending = { node: r.node, token: r.token, start: this.now, deadline: this.now + this.p.waitMax, need: need };
      return;
    }
    this.stats.fallbacks++;
    this._serve(c, this.leaderNode(), need, 0, true);
  };

  P._pollPending = function (c) {
    var q = c.pending;
    if (q.node.role !== "down" && this.position(q.node) >= q.token) { this._serve(c, q.node, q.need, this.now - q.start, false); return; }
    if (q.node.role === "down" || this.now >= q.deadline) {
      this.stats.fallbacks++;
      this._serve(c, this.leaderNode(), q.need, this.now - q.start, true);
    }
  };

  P._serve = function (c, node, need, waited, fb) {
    var pos = this.position(node), v = this.versionAt(pos), headV = this.versionAt(this.log.length), st = this.stats;
    var stale = v < headV, ryw = c.writer && v < need, mono = v < c.seenV;
    st.reads++;
    if (stale) st.stale++;
    if (c.writer) st.yourReads++;
    if (ryw) st.ryw++;
    if (mono) st.mono++;
    if (node.role === "leader") st.leaderReads++;
    if (waited > 0) { st.waited++; st.waitMs += waited; }
    if (ryw || mono) c.viol++;
    var prevV = c.seenV;
    c.seenV = Math.max(c.seenV, v);
    c.seenLsn = Math.max(c.seenLsn, pos);
    c.last = { t: this.now, node: node.name, v: v, pos: pos, stale: stale, ryw: ryw, mono: mono, waited: waited, fb: fb };
    c.pending = null;
    c.nextRead = this.now + c.every;
    if (ryw) this._event(c.name + " read v" + v + " from " + node.name + " after writing v" + need + ": read-your-writes violation", "bad");
    else if (mono) this._event(c.name + " read v" + v + " from " + node.name + " after already seeing v" + prevV + ": time went backwards", "bad");
    else if (fb && c.writer) this._event("Your read waited " + Math.round(waited) + " ms, follower still behind; served by leader " + node.name, "warn");
    this.version++;
  };

  P.tick = function () {
    var p = this.p, self = this, i;
    this.now += p.dt;
    var now = this.now;
    while (this.nextBg <= now) { this._append(0); this.nextBg += expo(this.rBg, 1000 / p.bgRate); }
    if (this.nextWrite <= now) { this._writeProfile(); this.nextWrite += p.writeEvery; }
    this.nodes.forEach(function (n) {
      if (n.role !== "follower") return;
      while (n.pending.length && n.pending[0].at <= now) n.applied = n.pending.shift().lsn;
    });
    for (i = 0; i < this.clients.length; i++) {
      var c = this.clients[i];
      if (c.pending) this._pollPending(c);
      else if (c.nextRead <= now) this._issueRead(c);
    }
    if (now >= this.nextHist) {
      this.hist.push({ t: now, lag: this.nodes.map(function (n) { return n.role === "follower" ? self.lagMs(n) : null; }) });
      if (this.hist.length > 301) this.hist.shift();
      this.nextHist += 100;
    }
  };
  P.advanceTo = function (T) { while (this.now + this.p.dt <= T + 1e-9) this.tick(); };
  P.run = function (ms) { this.advanceTo(this.now + ms); return this; };

  P.spike = function (id) {
    var n = this.nodes[id];
    if (!n || n.role !== "follower") n = this.followers()[0];
    if (!n) { this._event("No follower to slow down"); return null; }
    n.spikeUntil = this.now + this.p.spikeDur;
    this._event("Lag spike on " + n.name + ": +" + (this.p.spikeExtra / 1000) + " s on records shipped in the next " + (this.p.spikeDur / 1000) + " s", "warn");
    return n;
  };

  // Leader crashes; the most up-to-date follower is promoted. With async replication, everything past
  // its position was acknowledged to clients and is now gone.
  P.failLeader = function () {
    var fs = this.followers(), self = this;
    if (!fs.length) { this._event("No follower left to promote", "warn"); return null; }
    var best = fs[0];
    fs.forEach(function (f) { if (f.applied > best.applied) best = f; });
    var old = this.leaderNode(), head = this.log.length, keep = best.applied, lostP = 0;
    old.role = "down"; old.pending = [];
    while (this.pw.length && this.pw[this.pw.length - 1].lsn > keep) { this.pw.pop(); lostP++; }
    this.log.length = keep;
    best.role = "leader"; best.pending = []; best.lastAt = this.now;
    this.leader = best.id;
    this.nodes.forEach(function (n) {
      if (n.role !== "follower") return;
      n.pending = []; n.lastAt = self.now;
      for (var l = n.applied + 1; l <= keep; l++) self._ship(n, l);
    });
    var lost = head - keep;
    this.stats.lost += lost;
    this.stats.lostProfile += lostP;
    this._event(old.name + " crashes. " + best.name + " (LSN " + keep + ") is promoted. " + lost + " acknowledged write" + (lost === 1 ? "" : "s") +
      " lost" + (lostP ? ", including " + lostP + " of your profile updates" : ""), lost ? "bad" : "warn");
    return { promoted: best, lost: lost, lostProfile: lostP };
  };

  function compare(params, seed, ms) {
    return POLICIES.map(function (pol) {
      var q = {}, k;
      for (k in params) q[k] = params[k];
      q.policy = pol.key;
      return { key: pol.key, name: pol.name, stats: new Sim(q, seed).run(ms).stats };
    });
  }

  var core = { Sim: Sim, POLICIES: POLICIES, defaults: defaults, compare: compare, mulberry: mulberry };
  /* CORE-END */

  if (typeof module === "object" && module && module.exports) module.exports = core;
  if (typeof document === "undefined" || typeof window === "undefined" || !window.SDLab) return;

  var S = window.SDLab;
  var ID = "lab-replication-lag";

  S.onReady(ID, function (root) {
    S.injectStyle("sd-style-" + ID, [
      "#" + ID + "{--rl-leader:#3949ab;--rl-f1:#00897b;--rl-f2:#ef6c00;--rl-f3:#8e24aa;--rl-f4:#7cb342;--rl-down:#9e9e9e;--rl-pw:#c62828;}",
      "[data-md-color-scheme='slate'] #" + ID + "{--rl-leader:#9fa8da;--rl-f1:#4db6ac;--rl-f2:#ffb74d;--rl-f3:#ce93d8;--rl-f4:#aed581;--rl-pw:#ef9a9a;}",
      "#" + ID + " svg{color:var(--md-default-fg-color)}",
      "#" + ID + " .rl-txt{fill:currentColor;font-size:11px}",
      "#" + ID + " .rl-mono{fill:currentColor;font-size:10px;font-family:var(--md-code-font-family)}",
      "#" + ID + " .rl-axis{stroke:currentColor;stroke-opacity:.35;stroke-width:1}",
      "#" + ID + " .rl-grid{stroke:currentColor;stroke-opacity:.12;stroke-width:1}",
      "#" + ID + " .rl-track{fill:currentColor;fill-opacity:.06}",
      "#" + ID + " .rl-pw{stroke:var(--rl-pw);stroke-width:1.5;stroke-dasharray:3 3}",
      "#" + ID + " .rl-pwt{fill:var(--rl-pw);font-size:10px;font-weight:700;text-anchor:middle}",
      "#" + ID + " .rl-wrap{display:flex;flex-wrap:wrap;gap:1rem;align-items:flex-start}",
      "#" + ID + " .rl-col{flex:1 1 320px;min-width:0}",
      "#" + ID + " .rl-tablewrap{overflow-x:auto}",
      "#" + ID + " .rl-ok{color:#2e7d32;font-weight:700} #" + ID + " .rl-bad{color:#c62828;font-weight:700} #" + ID + " .rl-warn{color:#ef6c00}",
      "[data-md-color-scheme='slate'] #" + ID + " .rl-ok{color:#81c784} [data-md-color-scheme='slate'] #" + ID + " .rl-bad{color:#ef9a9a} [data-md-color-scheme='slate'] #" + ID + " .rl-warn{color:#ffb74d}",
      "#" + ID + " .rl-cur td{font-weight:700}",
      "#" + ID + " h4{margin:.6rem 0 .2rem}",
      "#" + ID + " .rl-note{opacity:.8;margin:.3rem 0}"
    ].join("\n"));

    var COLORS = ["var(--rl-leader)", "var(--rl-f1)", "var(--rl-f2)", "var(--rl-f3)", "var(--rl-f4)"];
    var seed = 42, sim, running = false, speed = 0.5, lastTs = null, rafId = null, renderedVersion = -1, winMs = 2000, cmpTimer = null;
    var params = {};
    var d0 = core.defaults();

    // ---- controls ----
    var playBtn = S.button("Play", function () { setRunning(!running); });
    var stepBtn = S.button("Step 100 ms", function () { sim.advanceTo(sim.now + 100); draw(); }, "sd-secondary");
    var speedS = S.slider("Speed", { min: 0.1, max: 2, step: 0.1, value: speed, format: function (v) { return v.toFixed(1) + "×"; } }, function (v) { speed = v; });
    var polSel = S.el("select", { id: ID + "-policy" }, POLICIES.map(function (p) { return S.el("option", { value: p.key, text: p.name }); }));
    polSel.addEventListener("change", reset);
    var fS = S.slider("Followers", { min: 2, max: 4, step: 1, value: d0.followers }, reset);
    var lagS = S.slider("Mean lag", { min: 0, max: 2000, step: 50, value: d0.lagMean, format: function (v) { return v + " ms"; } }, reset);
    var jitS = S.slider("Jitter (tail share)", { min: 0, max: 100, step: 5, value: d0.jitter, format: function (v) { return v + "%"; } }, reset);
    var bgS = S.slider("Other writes", { min: 0, max: 200, step: 5, value: d0.bgRate, format: function (v) { return v + "/s"; } }, reset);
    var wS = S.slider("You write every", { min: 1000, max: 5000, step: 500, value: d0.writeEvery, format: function (v) { return (v / 1000).toFixed(1) + " s"; } }, reset);
    var waitS = S.slider("Token wait before leader", { min: 0, max: 500, step: 25, value: d0.waitMax, format: function (v) { return v + " ms"; } }, reset);

    root.appendChild(S.el("div", { class: "sd-controls" }, [playBtn, stepBtn,
      S.button("Reset", reset, "sd-secondary"),
      S.button("Reseed", function () { seed = (seed * 16807) % 2147483647; reset(); }, "sd-secondary"),
      speedS.wrap]));
    root.appendChild(S.el("div", { class: "sd-controls" }, [
      S.el("label", { for: ID + "-policy" }, ["Read routing ", polSel]),
      fS.wrap, lagS.wrap, jitS.wrap, bgS.wrap, wS.wrap, waitS.wrap]));
    root.appendChild(S.el("div", { class: "sd-controls" }, [
      S.button("Lag spike on F1", function () { sim.spike(1); draw(); announceLast(); }),
      S.button("Fail leader and promote", function () { sim.failLeader(); draw(); announceLast(); })]));

    var status = S.el("div", { class: "sd-stat", "aria-live": "polite", role: "status" });
    var statGrid = S.el("div", { class: "sd-grid" });
    var posSvg = S.svg("svg", { class: "sd-canvas", viewBox: "0 0 660 220", role: "img", "aria-label": "Each replica's applied position on a time axis, with your profile writes marked" });
    var lagSvg = S.svg("svg", { class: "sd-canvas", viewBox: "0 0 660 170", role: "img", "aria-label": "Follower lag over the last 30 seconds" });
    var clientTable = S.el("table", { class: "sd-table" });
    var cmpTable = S.el("table", { class: "sd-table" });
    var eventLog = S.el("div", { class: "sd-log" });

    root.appendChild(status);
    root.appendChild(statGrid);
    root.appendChild(S.el("h4", { text: "Replica positions (bar = writes applied; dashed lines = your profile writes)" }));
    root.appendChild(posSvg);
    root.appendChild(S.el("h4", { text: "Follower lag over time" }));
    root.appendChild(lagSvg);
    root.appendChild(S.el("div", { class: "rl-wrap" }, [
      S.el("div", { class: "rl-col" }, [S.el("h4", { text: "Sessions" }), S.el("div", { class: "rl-tablewrap" }, clientTable)]),
      S.el("div", { class: "rl-col" }, [S.el("h4", { text: "Events" }), eventLog])]));
    root.appendChild(S.el("h4", { text: "All policies on the same replication timeline (60 s, no spike or failover)" }));
    root.appendChild(S.el("div", { class: "rl-tablewrap" }, cmpTable));

    function readParams() {
      params = { policy: polSel.value, followers: fS.value(), lagMean: lagS.value(), jitter: jitS.value(),
        bgRate: bgS.value(), writeEvery: wS.value(), waitMax: waitS.value() };
    }

    function reset() {
      readParams();
      sim = new core.Sim(params, seed);
      renderedVersion = -1;
      winMs = 2000;
      status.textContent = "Press Play. You write your bio every " + (sim.p.writeEvery / 1000) + " s and read it back every " + sim.p.writerReadEvery + " ms; routing: " + polSel.options[polSel.selectedIndex].text + ".";
      // The six-policy rerun takes 50-200 ms, so wait until a slider has stopped moving.
      if (cmpTimer !== null) clearTimeout(cmpTimer);
      cmpTimer = setTimeout(function () { cmpTimer = null; drawCompare(); }, 200);
      draw();
    }

    function setRunning(r) {
      running = r;
      playBtn.textContent = running ? "Pause" : "Play";
      stepBtn.disabled = running;
      lastTs = null;
      if (sim && (running || sim.now > 0)) status.textContent = (running ? "Running" : "Paused") + " at t = " + (sim.now / 1000).toFixed(1) + " s.";
      if (running && rafId === null) rafId = requestAnimationFrame(frame);
    }

    function frame(ts) {
      rafId = null;
      if (!document.body.contains(root) || !running) return;
      if (lastTs !== null) sim.advanceTo(sim.now + Math.min(100, ts - lastTs) * speed);
      lastTs = ts;
      draw();
      rafId = requestAnimationFrame(frame);
    }

    function pct(a, b) { return b ? (100 * a / b).toFixed(1) + "%" : "–"; }
    function stat(label, value, cls) {
      return S.el("div", { class: "sd-stat" }, [S.el("div", { class: "sd-stat-label", text: label }), S.el("div", { class: "sd-stat-value " + (cls || ""), text: value })]);
    }

    function drawPositions() {
      var nodes = sim.nodes, x0 = 64, x1 = 410, top = 24, rowH = 34, H = top + nodes.length * rowH + 14;
      posSvg.setAttribute("viewBox", "0 0 660 " + H);
      while (posSvg.firstChild) posSvg.removeChild(posSvg.firstChild);
      var maxLag = 0;
      nodes.forEach(function (n) { var l = sim.lagMs(n); if (l !== null) maxLag = Math.max(maxLag, l); });
      while (winMs < 30000 && maxLag * 1.3 > winMs) winMs *= 2;
      var t0 = sim.now - winMs;
      function X(t) { return x0 + (x1 - x0) * S.clamp((t - t0) / winMs, 0, 1); }
      posSvg.appendChild(S.svg("text", { x: x0, y: 12, class: "rl-mono", text: "−" + (winMs / 1000).toFixed(0) + " s" }));
      posSvg.appendChild(S.svg("text", { x: x1, y: 12, class: "rl-mono", "text-anchor": "end", text: "now" }));
      nodes.forEach(function (n, i) {
        var y = top + i * rowH, lag = sim.lagMs(n), pos = sim.position(n);
        posSvg.appendChild(S.svg("text", { x: 4, y: y + 15, class: "rl-txt", text: n.name + (n.role === "leader" ? " leader" : n.role === "down" ? " down" : "") }));
        posSvg.appendChild(S.svg("rect", { x: x0, y: y + 4, width: x1 - x0, height: 16, class: "rl-track" }));
        if (n.role !== "down") {
          posSvg.appendChild(S.svg("rect", { x: x0, y: y + 4, width: Math.max(0, X(sim.asOf(n)) - x0).toFixed(1), height: 16, fill: n.role === "leader" ? COLORS[0] : COLORS[n.id], "fill-opacity": 0.75 }));
          posSvg.appendChild(S.svg("text", { x: x1 + 8, y: y + 15, class: "rl-mono",
            text: "LSN " + pos + " · " + (lag / 1000).toFixed(2) + " s behind · shows v" + sim.versionAt(pos) }));
        } else {
          posSvg.appendChild(S.svg("text", { x: x1 + 8, y: y + 15, class: "rl-mono", text: "crashed" }));
        }
      });
      sim.pw.forEach(function (w) {
        if (w.t < t0) return;
        var x = X(w.t);
        posSvg.appendChild(S.svg("line", { x1: x, y1: top - 2, x2: x, y2: H - 8, class: "rl-pw" }));
        posSvg.appendChild(S.svg("text", { x: x, y: top - 4, class: "rl-pwt", text: "v" + w.v }));
      });
    }

    function drawLag() {
      while (lagSvg.firstChild) lagSvg.removeChild(lagSvg.firstChild);
      var x0 = 50, x1 = 650, y0 = 145, y1 = 10, H = sim.hist, maxL = 500;
      H.forEach(function (h) { h.lag.forEach(function (l) { if (l !== null && l > maxL) maxL = l; }); });
      maxL = Math.ceil(maxL / 500) * 500;
      var tEnd = Math.max(30000, sim.now), tStart = tEnd - 30000;
      function X(t) { return x0 + (x1 - x0) * (t - tStart) / 30000; }
      function Y(l) { return y0 - (y0 - y1) * l / maxL; }
      for (var g = 0; g <= 4; g++) {
        var v = maxL * g / 4;
        lagSvg.appendChild(S.svg("line", { x1: x0, x2: x1, y1: Y(v), y2: Y(v), class: g ? "rl-grid" : "rl-axis" }));
        lagSvg.appendChild(S.svg("text", { x: x0 - 4, y: Y(v) + 3, class: "rl-mono", "text-anchor": "end", text: v >= 1000 ? (v / 1000).toFixed(1) + " s" : Math.round(v) + " ms" }));
      }
      lagSvg.appendChild(S.svg("text", { x: x1, y: 163, class: "rl-mono", "text-anchor": "end", text: "t = " + (sim.now / 1000).toFixed(1) + " s" }));
      for (var id = 1; id < sim.nodes.length; id++) {
        var pts = [], seg = [];
        H.forEach(function (h) {
          var l = h.lag[id];
          if (l === null || l === undefined) { if (seg.length) pts.push(seg); seg = []; return; }
          seg.push(X(h.t).toFixed(1) + "," + Y(l).toFixed(1));
        });
        if (seg.length) pts.push(seg);
        pts.forEach(function (s) { lagSvg.appendChild(S.svg("polyline", { points: s.join(" "), fill: "none", stroke: COLORS[id], "stroke-width": 2 })); });
        lagSvg.appendChild(S.svg("text", { x: x0 + 8 + (id - 1) * 50, y: 22, class: "rl-txt", fill: COLORS[id], style: "fill:" + COLORS[id], text: "■ F" + id }));
      }
    }

    function drawStats() {
      var st = sim.stats;
      while (statGrid.firstChild) statGrid.removeChild(statGrid.firstChild);
      statGrid.appendChild(stat("Sim time", (sim.now / 1000).toFixed(1) + " s"));
      statGrid.appendChild(stat("Reads", String(st.reads)));
      statGrid.appendChild(stat("Stale reads", st.stale + " (" + pct(st.stale, st.reads) + ")", st.stale ? "rl-warn" : ""));
      statGrid.appendChild(stat("Read-your-writes violations", st.ryw + " of " + st.yourReads, st.ryw ? "rl-bad" : "rl-ok"));
      statGrid.appendChild(stat("Monotonic-read violations", String(st.mono), st.mono ? "rl-bad" : "rl-ok"));
      statGrid.appendChild(stat("Leader read load", pct(st.leaderReads, st.reads)));
      statGrid.appendChild(stat("Avg wait per read", st.reads ? (st.waitMs / st.reads).toFixed(1) + " ms" : "–"));
      statGrid.appendChild(stat("Lost acknowledged writes", String(st.lost), st.lost ? "rl-bad" : ""));
    }

    function drawClients() {
      while (clientTable.firstChild) clientTable.removeChild(clientTable.firstChild);
      clientTable.appendChild(S.el("thead", {}, S.el("tr", {}, ["Session", "Token", "Last read", "Saw", "Result", "Violations"].map(function (h) { return S.el("th", { text: h }); }))));
      var tb = S.el("tbody"), pol = sim.p.policy;
      sim.clients.forEach(function (c) {
        var tok = pol === "ryw" ? c.lastWriteLsn : pol === "mono" ? c.seenLsn : pol === "session" ? Math.max(c.lastWriteLsn, c.seenLsn) : null;
        var L = c.last, res = "–", cls = "";
        if (c.pending) { res = "waiting on " + c.pending.node.name; cls = "rl-warn"; }
        else if (L) {
          if (L.ryw) { res = "missed own write"; cls = "rl-bad"; }
          else if (L.mono) { res = "went backwards"; cls = "rl-bad"; }
          else if (L.stale) { res = "stale"; cls = "rl-warn"; }
          else { res = "fresh"; cls = "rl-ok"; }
          if (L.fb) res += " (leader fallback)";
        }
        tb.appendChild(S.el("tr", {}, [
          S.el("td", { text: c.name + (c.writer ? " (writer)" : "") }),
          S.el("td", { text: tok === null ? "–" : "LSN ≥ " + tok }),
          S.el("td", { text: L ? L.node + " @ LSN " + L.pos : "–" }),
          S.el("td", { text: L ? "v" + L.v : "–" }),
          S.el("td", { class: cls, text: res }),
          S.el("td", { text: String(c.viol) })
        ]));
      });
      clientTable.appendChild(tb);
    }

    function drawEvents() {
      while (eventLog.firstChild) eventLog.removeChild(eventLog.firstChild);
      sim.events.slice(-60).reverse().forEach(function (e) {
        eventLog.appendChild(S.el("div", { class: e.tone ? "rl-" + e.tone : "", text: (e.t / 1000).toFixed(2) + "s  " + e.text }));
      });
    }

    // The live region announces user actions only; the event log above shows every simulated event.
    function announceLast() {
      var last = sim.events[sim.events.length - 1];
      if (last) status.textContent = (last.t / 1000).toFixed(1) + " s: " + last.text;
    }

    function drawCompare() {
      var rows = core.compare(params, seed, 60000);
      while (cmpTable.firstChild) cmpTable.removeChild(cmpTable.firstChild);
      cmpTable.appendChild(S.el("thead", {}, S.el("tr", {}, ["Policy", "Stale reads", "Read-your-writes violations", "Monotonic violations", "Leader read load", "Avg wait"].map(function (h) { return S.el("th", { text: h }); }))));
      var tb = S.el("tbody");
      rows.forEach(function (r) {
        var st = r.stats;
        tb.appendChild(S.el("tr", { class: r.key === params.policy ? "rl-cur" : "" }, [
          S.el("td", { text: r.name }),
          S.el("td", { text: pct(st.stale, st.reads) }),
          S.el("td", { class: st.ryw ? "rl-bad" : "rl-ok", text: st.ryw + " / " + st.yourReads }),
          S.el("td", { class: st.mono ? "rl-bad" : "rl-ok", text: String(st.mono) }),
          S.el("td", { text: pct(st.leaderReads, st.reads) }),
          S.el("td", { text: (st.waitMs / Math.max(1, st.reads)).toFixed(1) + " ms" })
        ]));
      });
      cmpTable.appendChild(tb);
    }

    function draw() {
      drawPositions();
      drawLag();
      drawStats();
      if (sim.version !== renderedVersion) { renderedVersion = sim.version; drawClients(); drawEvents(); }
      else if (running) drawClients();
    }

    reset();
    clearTimeout(cmpTimer); cmpTimer = null;
    drawCompare();
    setRunning(false);
  });
})();
