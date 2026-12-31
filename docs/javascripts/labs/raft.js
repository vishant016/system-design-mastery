/* Lab: Raft leader election and log replication.
   The simulation (between CORE-BEGIN / CORE-END) implements the Raft rules from the paper's Figure 2
   with a simulated network (random per-message delay, partitions, crashes). It is deterministic for a
   given seed and sequence of user actions, and is tested in Node for safety. */
(function () {
  "use strict";

  /* CORE-BEGIN */
  var DEFAULTS = { electionMin: 150, electionMax: 300, heartbeat: 50, delayMin: 10, delayMax: 30, maxBatch: 5, noop: false };

  function RaftSim(n, rand, cfg) {
    this.n = n;
    this.rand = rand;
    this.cfg = {};
    var c = cfg || {};
    for (var k in DEFAULTS) this.cfg[k] = (c[k] === undefined ? DEFAULTS[k] : c[k]);
    this.now = 0;
    this.msgs = [];
    this.seq = 0;
    this.uid = 0;
    this.group = [];
    this.nodes = [];
    this.events = [];
    this.leadersByTerm = {};
    this.committed = {};      // index -> {term, uid} first observed committed there
    this.violations = [];
    this.stats = { sent: 0, dropped: 0, elections: 0 };
    this.version = 0;          // bumps whenever visible state changes
    for (var i = 0; i < n; i++) {
      this.group.push(0);
      var node = { id: i, state: "follower", term: 0, votedFor: null, log: [], commitIndex: 0, alive: true,
        votes: {}, nextIndex: [], matchIndex: [], leaderId: null, electionDeadline: 0, electionTimeout: 0, heartbeatDue: 0 };
      this.nodes.push(node);
      this._resetTimer(node);
    }
  }
  var P = RaftSim.prototype;

  P._event = function (text) {
    this.events.push({ t: this.now, text: text });
    if (this.events.length > 200) this.events.shift();
    this.version++;
  };
  P._resetTimer = function (node) {
    node.electionTimeout = this.cfg.electionMin + this.rand() * (this.cfg.electionMax - this.cfg.electionMin);
    node.electionDeadline = this.now + node.electionTimeout;
  };
  P._lastIndex = function (node) { return node.log.length; };
  P._lastTerm = function (node) { return node.log.length ? node.log[node.log.length - 1].term : 0; };
  P._majority = function () { return Math.floor(this.n / 2) + 1; };
  P.name = function (i) { return "S" + (i + 1); };

  P._send = function (from, to, m) {
    if (!this.nodes[from].alive) return;
    this.stats.sent++;
    if (this.group[from] !== this.group[to]) { this.stats.dropped++; return; }   // partitioned: lost
    m.from = from; m.to = to; m.id = this.seq++;
    m.sendTime = this.now;
    m.deliverTime = this.now + this.cfg.delayMin + this.rand() * (this.cfg.delayMax - this.cfg.delayMin);
    this.msgs.push(m);
  };

  // Any RPC request or response carrying a higher term makes the receiver adopt it and become follower.
  P._observeTerm = function (node, term) {
    if (term > node.term) {
      var was = node.state;
      node.term = term;
      node.votedFor = null;
      node.state = "follower";
      node.votes = {};
      if (was === "leader") { this._resetTimer(node); this._event(this.name(node.id) + " sees term " + term + " and steps down"); }
      else if (was === "candidate") this._event(this.name(node.id) + " sees term " + term + " and returns to follower");
      this.version++;
    }
  };

  P._startElection = function (node) {
    node.state = "candidate";
    node.term += 1;
    node.votedFor = node.id;
    node.votes = {};
    node.votes[node.id] = true;
    node.leaderId = null;
    this._resetTimer(node);
    this.stats.elections++;
    this._event(this.name(node.id) + " times out, starts election for term " + node.term);
    if (this._majority() <= 1) { this._becomeLeader(node); return; }
    for (var i = 0; i < this.n; i++) {
      if (i === node.id) continue;
      this._send(node.id, i, { type: "RV", term: node.term, lastLogIndex: this._lastIndex(node), lastLogTerm: this._lastTerm(node) });
    }
  };

  P._becomeLeader = function (node) {
    node.state = "leader";
    node.leaderId = node.id;
    var prev = this.leadersByTerm[node.term];
    if (prev !== undefined && prev !== node.id) {
      this.violations.push("Election safety: two leaders in term " + node.term + " (" + this.name(prev) + ", " + this.name(node.id) + ")");
    }
    this.leadersByTerm[node.term] = node.id;
    for (var i = 0; i < this.n; i++) { node.nextIndex[i] = node.log.length + 1; node.matchIndex[i] = 0; }
    this._event(this.name(node.id) + " wins term " + node.term + " with " + Object.keys(node.votes).length + " votes and becomes leader");
    if (this.cfg.noop) this._append(node, "no-op");
    node.matchIndex[node.id] = node.log.length;
    this._broadcast(node);
    node.heartbeatDue = this.now + this.cfg.heartbeat;
  };

  P._append = function (leader, cmd) {
    leader.log.push({ term: leader.term, cmd: cmd, uid: ++this.uid });
    leader.matchIndex[leader.id] = leader.log.length;
    this.version++;
  };

  P._sendAppend = function (leader, p) {
    var prevIndex = leader.nextIndex[p] - 1;
    var prevTerm = prevIndex > 0 ? leader.log[prevIndex - 1].term : 0;
    var entries = leader.log.slice(prevIndex, prevIndex + this.cfg.maxBatch).map(function (e) { return { term: e.term, cmd: e.cmd, uid: e.uid }; });
    this._send(leader.id, p, { type: "AE", term: leader.term, prevLogIndex: prevIndex, prevLogTerm: prevTerm, entries: entries, leaderCommit: leader.commitIndex });
  };
  P._broadcast = function (leader) {
    for (var i = 0; i < this.n; i++) if (i !== leader.id) this._sendAppend(leader, i);
  };

  P._setCommit = function (node, idx) {
    if (idx <= node.commitIndex) return;
    for (var i = node.commitIndex + 1; i <= idx; i++) {
      var e = node.log[i - 1], seen = this.committed[i];
      if (!seen) this.committed[i] = { term: e.term, uid: e.uid };
      else if (seen.uid !== e.uid) this.violations.push("State machine safety: " + this.name(node.id) + " committed a different entry at index " + i);
    }
    node.commitIndex = idx;
    this.version++;
  };

  P._advanceCommit = function (leader) {
    var maj = this._majority();
    for (var N = leader.log.length; N > leader.commitIndex; N--) {
      if (leader.log[N - 1].term !== leader.term) break;   // only entries from the current term commit by counting
      var count = 0;
      for (var i = 0; i < this.n; i++) if ((i === leader.id ? leader.log.length : leader.matchIndex[i]) >= N) count++;
      if (count >= maj) {
        var before = leader.commitIndex;
        this._setCommit(leader, N);
        this._event(this.name(leader.id) + " commits up to index " + N + (N - before > 1 ? " (entries " + (before + 1) + "–" + N + ")" : ""));
        return;
      }
    }
  };

  P._deliver = function (m) {
    var node = this.nodes[m.to];
    if (!node.alive || this.group[m.from] !== this.group[m.to]) { this.stats.dropped++; return; }
    this._observeTerm(node, m.term);
    if (m.type === "RV") this._onRequestVote(node, m);
    else if (m.type === "RVR") this._onVoteReply(node, m);
    else if (m.type === "AE") this._onAppend(node, m);
    else if (m.type === "AER") this._onAppendReply(node, m);
  };

  P._onRequestVote = function (node, m) {
    var granted = false;
    if (m.term === node.term) {
      var myTerm = this._lastTerm(node), myIndex = this._lastIndex(node);
      var upToDate = m.lastLogTerm > myTerm || (m.lastLogTerm === myTerm && m.lastLogIndex >= myIndex);
      if ((node.votedFor === null || node.votedFor === m.from) && upToDate) {
        granted = true;
        node.votedFor = m.from;
        this._resetTimer(node);
        this.version++;
      }
    }
    this._send(node.id, m.from, { type: "RVR", term: node.term, granted: granted });
  };

  P._onVoteReply = function (node, m) {
    if (node.state !== "candidate" || m.term !== node.term || !m.granted) return;
    node.votes[m.from] = true;
    this.version++;
    if (Object.keys(node.votes).length >= this._majority()) this._becomeLeader(node);
  };

  P._onAppend = function (node, m) {
    if (m.term < node.term) {
      this._send(node.id, m.from, { type: "AER", term: node.term, success: false, matchIndex: 0, hint: 0 });
      return;
    }
    if (node.state !== "follower") {
      if (node.state === "leader") this.violations.push("Two leaders in term " + m.term);
      node.state = "follower";
      this._event(this.name(node.id) + " hears from leader " + this.name(m.from) + " and returns to follower");
    }
    if (node.leaderId !== m.from) { node.leaderId = m.from; this.version++; }
    this._resetTimer(node);
    if (m.prevLogIndex > node.log.length || (m.prevLogIndex > 0 && node.log[m.prevLogIndex - 1].term !== m.prevLogTerm)) {
      var hint = Math.min(node.log.length, m.prevLogIndex - 1);
      this._send(node.id, m.from, { type: "AER", term: node.term, success: false, matchIndex: 0, hint: hint });
      return;
    }
    var changed = false;
    for (var j = 0; j < m.entries.length; j++) {
      var idx = m.prevLogIndex + 1 + j, e = m.entries[j];
      if (node.log.length >= idx) {
        if (node.log[idx - 1].term !== e.term) {
          if (node.commitIndex >= idx) this.violations.push("Log matching: " + this.name(node.id) + " asked to overwrite committed index " + idx);
          node.log.length = idx - 1;
          node.log.push({ term: e.term, cmd: e.cmd, uid: e.uid });
          changed = true;
        }
      } else {
        node.log.push({ term: e.term, cmd: e.cmd, uid: e.uid });
        changed = true;
      }
    }
    if (changed) this.version++;
    var lastNew = m.prevLogIndex + m.entries.length;
    if (m.leaderCommit > node.commitIndex) this._setCommit(node, Math.min(m.leaderCommit, lastNew));
    this._send(node.id, m.from, { type: "AER", term: node.term, success: true, matchIndex: lastNew, hint: 0 });
  };

  P._onAppendReply = function (leader, m) {
    if (leader.state !== "leader" || m.term !== leader.term) return;
    var p = m.from;
    if (m.success) {
      if (m.matchIndex > leader.matchIndex[p]) { leader.matchIndex[p] = m.matchIndex; this.version++; }
      leader.nextIndex[p] = Math.max(leader.nextIndex[p], leader.matchIndex[p] + 1);
      this._advanceCommit(leader);
      if (leader.nextIndex[p] <= leader.log.length && m.matchIndex >= leader.nextIndex[p] - 1) this._sendAppend(leader, p);
    } else {
      leader.nextIndex[p] = Math.max(leader.matchIndex[p] + 1, Math.min(leader.nextIndex[p] - 1, m.hint + 1));
      this._sendAppend(leader, p);
    }
  };

  // Next scheduled event: {kind, time, ...} or null.
  P._nextEvent = function () {
    var best = null, i;
    for (i = 0; i < this.msgs.length; i++) {
      var m = this.msgs[i];
      if (!best || m.deliverTime < best.time || (m.deliverTime === best.time && best.kind === "msg" && m.id < best.m.id)) best = { kind: "msg", time: m.deliverTime, m: m, i: i };
    }
    for (i = 0; i < this.n; i++) {
      var nd = this.nodes[i];
      if (!nd.alive) continue;
      var t = nd.state === "leader" ? nd.heartbeatDue : nd.electionDeadline;
      if (!best || t < best.time) best = { kind: "timer", time: t, node: nd };
    }
    return best;
  };

  P.advanceTo = function (T) {
    for (var guard = 0; guard < 100000; guard++) {
      var e = this._nextEvent();
      if (!e || e.time > T) break;
      this.now = Math.max(this.now, e.time);
      if (e.kind === "msg") {
        this.msgs.splice(e.i, 1);
        this._deliver(e.m);
      } else if (e.node.state === "leader") {
        this._broadcast(e.node);
        e.node.heartbeatDue = this.now + this.cfg.heartbeat;
      } else {
        this._startElection(e.node);
      }
    }
    this.now = Math.max(this.now, T);
  };

  // ---- user actions ----
  P.leaders = function () {
    return this.nodes.filter(function (x) { return x.alive && x.state === "leader"; });
  };
  // target: node index, or -1 for "the leader with the highest term"
  P.clientRequest = function (target, cmd) {
    var node;
    if (target < 0) {
      var ls = this.leaders().sort(function (a, b) { return b.term - a.term; });
      node = ls[0];
      if (!node) { this._event("Client request \"" + cmd + "\" failed: no leader right now (retry later)"); return false; }
    } else node = this.nodes[target];
    if (!node.alive) { this._event("Client request to " + this.name(node.id) + " timed out: node is down"); return false; }
    if (node.state !== "leader") {
      this._event(this.name(node.id) + " rejects \"" + cmd + "\": not leader" + (node.leaderId !== null ? " (redirect to " + this.name(node.leaderId) + ")" : ""));
      return false;
    }
    this._append(node, cmd);
    this._event("Client → " + this.name(node.id) + ": append \"" + cmd + "\" at index " + node.log.length + " (term " + node.term + ")");
    this._broadcast(node);
    return true;
  };
  P.crash = function (i) {
    var nd = this.nodes[i];
    if (!nd.alive) return;
    nd.alive = false;
    this._event(this.name(i) + " crashes" + (nd.state === "leader" ? " (was leader of term " + nd.term + ")" : ""));
  };
  P.restore = function (i) {
    var nd = this.nodes[i];
    if (nd.alive) return;
    nd.alive = true;
    // currentTerm, votedFor and log are persistent; everything else is volatile and resets.
    nd.state = "follower"; nd.commitIndex = 0; nd.votes = {}; nd.leaderId = null; nd.nextIndex = []; nd.matchIndex = [];
    this._resetTimer(nd);
    this._event(this.name(i) + " restarts as follower (term " + nd.term + ", " + nd.log.length + " log entries kept)");
  };
  P.setGroups = function (groups, label) {
    for (var i = 0; i < this.n; i++) this.group[i] = groups[i];
    this._event(label || "Network changed");
  };
  // Raft's log matching property: same index and term implies identical prefixes.
  P.checkLogMatching = function () {
    for (var a = 0; a < this.n; a++) for (var b = a + 1; b < this.n; b++) {
      var la = this.nodes[a].log, lb = this.nodes[b].log, m = Math.min(la.length, lb.length), agree = true;
      for (var i = m - 1; i >= 0; i--) {
        if (la[i].term === lb[i].term) {
          for (var j = 0; j <= i; j++) if (la[j].uid !== lb[j].uid) { agree = false; break; }
          break;
        }
      }
      if (!agree) return "Log matching violated between " + this.name(a) + " and " + this.name(b);
    }
    return null;
  };
  /* CORE-END */

  if (typeof window === "undefined" || !window.SDLab) return;
  var S = window.SDLab;

  S.onReady("lab-raft", function (root) {
    S.injectStyle("sd-style-raft", [
      "#lab-raft{--rf-follower:var(--md-default-fg-color--light);--rf-cand:#ef6c00;--rf-leader:#3949ab;--rf-dead:#9e9e9e;--rf-rv:#ef6c00;--rf-ae:#3949ab;--rf-resp:#2e7d32;}",
      "[data-md-color-scheme='slate'] #lab-raft{--rf-cand:#ffb74d;--rf-leader:#9fa8da;--rf-rv:#ffb74d;--rf-ae:#9fa8da;--rf-resp:#81c784;}",
      "#lab-raft .rf-wrap{display:flex;flex-wrap:wrap;gap:1rem;align-items:flex-start;}",
      "#lab-raft .rf-svg{flex:1 1 320px;max-width:520px;}",
      "#lab-raft .rf-side{flex:1 1 260px;min-width:240px;}",
      "#lab-raft .rf-node{cursor:pointer;}",
      "#lab-raft .rf-node:focus{outline:none;}",
      "#lab-raft .rf-node:focus .rf-body{stroke:var(--md-accent-fg-color);stroke-width:4;}",
      "#lab-raft .rf-body{fill:var(--md-default-bg-color);stroke-width:3;}",
      "#lab-raft .rf-txt{fill:var(--md-default-fg-color);font-size:14px;font-weight:700;text-anchor:middle;pointer-events:none;}",
      "#lab-raft .rf-small{fill:var(--md-default-fg-color);font-size:11px;text-anchor:middle;pointer-events:none;opacity:.85;}",
      "#lab-raft .rf-arc{fill:none;stroke-width:4;stroke-linecap:round;}",
      "#lab-raft .rf-wall{stroke:var(--md-accent-fg-color);stroke-width:3;stroke-dasharray:8 6;}",
      "#lab-raft .rf-logs td{padding:.2rem .35rem;vertical-align:middle;}",
      "#lab-raft .rf-cell{display:inline-block;min-width:1.5em;height:1.5em;line-height:1.5em;margin:0 2px 2px 0;border-radius:3px;text-align:center;font-family:var(--md-code-font-family);font-size:.62rem;border:2px solid;}",
      "#lab-raft .rf-cell.rf-unc{background:transparent !important;}",
      "#lab-raft .rf-cell.rf-com{color:#fff;}",
      "#lab-raft .rf-ok{color:#2e7d32;font-weight:700;} #lab-raft .rf-bad{color:#c62828;font-weight:700;}",
      "[data-md-color-scheme='slate'] #lab-raft .rf-ok{color:#81c784;} [data-md-color-scheme='slate'] #lab-raft .rf-bad{color:#ef9a9a;}",
      "#lab-raft .rf-legend span{margin-right:.9rem;white-space:nowrap;}",
      "#lab-raft .rf-dot{display:inline-block;width:.7em;height:.7em;border-radius:50%;vertical-align:middle;margin-right:.25em;}",
      "#lab-raft .rf-ring{display:inline-block;width:.7em;height:.7em;border-radius:50%;border:2px solid currentColor;box-sizing:border-box;vertical-align:middle;margin-right:.25em;opacity:.7;}",
      "#lab-raft .rf-dead-row{opacity:.5;}"
    ].join("\n"));

    var N = 5, seed = 2024, sim, running = true, speed = 1, lastTs = null, rafId = null, cmdCounter = 0, renderedVersion = -1;
    var TERM_COLORS = ["#5c6bc0", "#26a69a", "#ef6c00", "#8e24aa", "#c0ca33", "#e53935", "#00897b", "#6d4c41"];
    function termColor(t) { return TERM_COLORS[(t - 1) % TERM_COLORS.length]; }

    // ---- controls ----
    var playBtn = S.button("Pause", function () { setRunning(!running); });
    var stepBtn = S.button("Step 10 ms", function () { sim.advanceTo(sim.now + 10); draw(); }, "sd-secondary");
    var speedS = S.slider("Speed", { min: 0.25, max: 4, step: 0.25, value: 1, format: function (v) { return v + "×"; } }, function (v) { speed = v; });
    var targetSel = S.el("select", { "aria-label": "Client request target" }, [S.el("option", { value: "-1", text: "newest leader" })]);
    for (var i = 0; i < N; i++) targetSel.appendChild(S.el("option", { value: String(i), text: "S" + (i + 1) }));
    var partSel = S.el("select", { "aria-label": "Network partition" }, [
      S.el("option", { value: "none", text: "no partition" }),
      S.el("option", { value: "2-3", text: "{S1,S2} | {S3,S4,S5}" }),
      S.el("option", { value: "leader", text: "isolate the current leader" }),
      S.el("option", { value: "1-1-3", text: "{S1} | {S2} | {S3,S4,S5}" }),
      S.el("option", { value: "2-2-1", text: "{S1,S2} | {S3,S4} | {S5} (no majority)" })
    ]);
    partSel.addEventListener("change", applyPartition);
    var noopCb = S.el("input", { type: "checkbox", id: "rf-noop" });
    noopCb.addEventListener("change", function () { sim.cfg.noop = noopCb.checked; });

    var ctl1 = S.el("div", { class: "sd-controls" }, [playBtn, stepBtn,
      S.button("Reset", function () { reset(); }, "sd-secondary"),
      S.button("Reseed", function () { seed = (seed * 16807) % 2147483647; reset(); }, "sd-secondary"),
      speedS.wrap]);
    var ctl2 = S.el("div", { class: "sd-controls" }, [
      S.button("Client request", function () { cmdCounter++; sim.clientRequest(+targetSel.value, "x" + cmdCounter); draw(); }),
      S.el("label", {}, ["to ", targetSel]),
      S.button("Crash leader", function () { var ls = sim.leaders(); if (ls.length) sim.crash(ls.sort(function (a, b) { return b.term - a.term; })[0].id); draw(); }, "sd-secondary"),
      S.button("Restore all", function () { for (var k = 0; k < N; k++) sim.restore(k); draw(); }, "sd-secondary"),
      S.el("label", {}, ["Partition ", partSel]),
      S.el("label", { for: "rf-noop" }, [noopCb, " leader appends no-op on election"])
    ]);

    var svgEl = S.svg("svg", { class: "sd-canvas rf-svg", viewBox: "0 0 440 420", role: "group", "aria-label": "Five Raft servers on a ring; activate a server to crash or restore it" });
    var gWall = S.svg("g"), gMsgs = S.svg("g"), gNodes = S.svg("g");
    svgEl.appendChild(gWall); svgEl.appendChild(gMsgs); svgEl.appendChild(gNodes);
    var CX = 220, CY = 205, RAD = 150, NR = 36;
    var pos = [];
    var nodeEls = [];
    for (var j = 0; j < N; j++) {
      var ang = -Math.PI / 2 + j * 2 * Math.PI / N;
      pos.push({ x: CX + RAD * Math.cos(ang), y: CY + RAD * Math.sin(ang), a: ang });
    }
    pos.forEach(function (p, idx) {
      var C = 2 * Math.PI * (NR + 7);
      var arc = S.svg("circle", { cx: p.x, cy: p.y, r: NR + 7, class: "rf-arc", transform: "rotate(-90 " + p.x + " " + p.y + ")", "stroke-dasharray": "0 " + C });
      var body = S.svg("circle", { cx: p.x, cy: p.y, r: NR, class: "rf-body" });
      var name = S.svg("text", { x: p.x, y: p.y - 6, class: "rf-txt", text: "S" + (idx + 1) });
      var sub = S.svg("text", { x: p.x, y: p.y + 10, class: "rf-small", text: "" });
      var sub2 = S.svg("text", { x: p.x, y: p.y + 23, class: "rf-small", text: "" });
      var g = S.svg("g", { class: "rf-node", tabindex: "0", role: "button" }, [arc, body, name, sub, sub2]);
      g.addEventListener("click", function () { toggleNode(idx); });
      g.addEventListener("keydown", function (ev) { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); toggleNode(idx); } });
      gNodes.appendChild(g);
      nodeEls.push({ g: g, arc: arc, body: body, sub: sub, sub2: sub2, C: C });
    });

    var legend = S.el("div", { class: "rf-legend" }, [
      S.el("span", {}, [S.el("span", { class: "rf-dot", style: "background:var(--rf-rv)" }), "RequestVote"]),
      S.el("span", {}, [S.el("span", { class: "rf-dot", style: "background:var(--rf-ae)" }), "AppendEntries (big = carries entries)"]),
      S.el("span", {}, [S.el("span", { class: "rf-dot", style: "background:var(--rf-resp)" }), "reply (hollow = rejected)"]),
      S.el("span", {}, [S.el("span", { class: "rf-ring" }), "ring = election timer"])
    ]);
    var statGrid = S.el("div", { class: "sd-grid" });
    var safety = S.el("div", { class: "sd-stat", "aria-live": "polite" });
    var logTable = S.el("table", { class: "sd-table rf-logs" });
    var eventLog = S.el("div", { class: "sd-log", style: "max-height:220px" });
    var side = S.el("div", { class: "rf-side" }, [statGrid, safety, eventLog]);

    root.appendChild(ctl1);
    root.appendChild(ctl2);
    root.appendChild(legend);
    root.appendChild(S.el("div", { class: "rf-wrap" }, [svgEl, side]));
    root.appendChild(S.el("div", { style: "overflow-x:auto" }, logTable));
    root.appendChild(S.el("p", { class: "rf-small-note", text: "Log cells show the term of each entry. Filled = committed on that server; outlined = not yet known committed there. 1 real second = " + (100) + " ms of simulated time at 1× speed." }));

    function toggleNode(i) {
      if (sim.nodes[i].alive) sim.crash(i); else sim.restore(i);
      draw();
    }

    function applyPartition() {
      var v = partSel.value, g;
      if (v === "none") g = [0, 0, 0, 0, 0];
      else if (v === "2-3") g = [0, 0, 1, 1, 1];
      else if (v === "1-1-3") g = [0, 1, 2, 2, 2];
      else if (v === "2-2-1") g = [0, 0, 1, 1, 2];
      else {
        var ls = sim.leaders().sort(function (a, b) { return b.term - a.term; });
        g = [0, 0, 0, 0, 0];
        if (ls.length) g[ls[0].id] = 1;
      }
      var label = v === "none" ? "Network healed" : "Network partition: " + partSel.options[partSel.selectedIndex].text;
      if (v === "leader") {
        var who = g.indexOf(1);
        label = who >= 0 ? "Network partition: leader S" + (who + 1) + " isolated" : "No leader to isolate";
      }
      sim.setGroups(g, label);
      draw();
    }

    function setRunning(r) {
      running = r;
      playBtn.textContent = running ? "Pause" : "Play";
      stepBtn.disabled = running;
      lastTs = null;
      if (running && rafId === null) rafId = requestAnimationFrame(frame);
    }

    function reset() {
      sim = new RaftSim(N, S.rng(seed), { noop: noopCb.checked });
      cmdCounter = 0;
      renderedVersion = -1;
      partSel.value = "none";
      draw();
    }

    function frame(ts) {
      rafId = null;
      if (!document.body.contains(root)) return;   // page navigated away: stop for good
      if (!running) return;
      if (lastTs !== null) {
        var dt = Math.min(100, ts - lastTs);
        sim.advanceTo(sim.now + dt * speed * 0.1);
      }
      lastTs = ts;
      draw();
      rafId = requestAnimationFrame(frame);
    }

    function draw() {
      // partition walls: draw a line through each gap between adjacent servers in different groups
      while (gWall.firstChild) gWall.removeChild(gWall.firstChild);
      var gaps = [];
      for (var i = 0; i < N; i++) {
        var nx = (i + 1) % N;
        if (sim.group[i] !== sim.group[nx]) gaps.push(pos[i].a + Math.PI / N);
      }
      gaps.forEach(function (a) {
        gWall.appendChild(S.svg("line", { x1: CX + 40 * Math.cos(a), y1: CY + 40 * Math.sin(a), x2: CX + (RAD + 60) * Math.cos(a), y2: CY + (RAD + 60) * Math.sin(a), class: "rf-wall" }));
      });

      // messages in flight
      while (gMsgs.firstChild) gMsgs.removeChild(gMsgs.firstChild);
      sim.msgs.forEach(function (m) {
        var f = S.clamp((sim.now - m.sendTime) / (m.deliverTime - m.sendTime), 0, 1);
        var a = pos[m.from], b = pos[m.to];
        var x = a.x + (b.x - a.x) * f, y = a.y + (b.y - a.y) * f;
        var color = m.type === "RV" ? "var(--rf-rv)" : m.type === "AE" ? "var(--rf-ae)" : "var(--rf-resp)";
        var r = m.type === "AE" && m.entries.length ? 7 : 4.5;
        var hollow = (m.type === "RVR" && !m.granted) || (m.type === "AER" && !m.success);
        gMsgs.appendChild(S.svg("circle", { cx: x.toFixed(1), cy: y.toFixed(1), r: r, fill: hollow ? "var(--md-default-bg-color)" : color, stroke: color, "stroke-width": 2 }));
      });

      // nodes
      sim.nodes.forEach(function (nd, idx) {
        var el = nodeEls[idx];
        var color = !nd.alive ? "var(--rf-dead)" : nd.state === "leader" ? "var(--rf-leader)" : nd.state === "candidate" ? "var(--rf-cand)" : "var(--rf-follower)";
        el.body.setAttribute("stroke", color);
        el.body.setAttribute("stroke-dasharray", nd.alive ? "none" : "6 4");
        el.body.setAttribute("stroke-width", nd.state === "leader" && nd.alive ? 6 : 3);
        el.sub.textContent = nd.alive ? "term " + nd.term : "crashed";
        el.sub2.textContent = nd.alive ? nd.state : "";
        var frac = 0;
        if (nd.alive && nd.state !== "leader") frac = S.clamp(1 - (nd.electionDeadline - sim.now) / nd.electionTimeout, 0, 1);
        el.arc.setAttribute("stroke", nd.state === "candidate" ? "var(--rf-cand)" : "var(--md-default-fg-color--light)");
        el.arc.setAttribute("stroke-dasharray", (el.C * frac).toFixed(1) + " " + el.C.toFixed(1));
        el.g.setAttribute("aria-label", "S" + (idx + 1) + ": " + (nd.alive ? nd.state + ", term " + nd.term + ". Activate to crash." : "crashed. Activate to restore."));
      });

      if (sim.version !== renderedVersion) { renderedVersion = sim.version; drawTables(); }
      else drawStats();
    }

    function stat(label, value, cls) {
      return S.el("div", { class: "sd-stat" }, [S.el("div", { class: "sd-stat-label", text: label }), S.el("div", { class: "sd-stat-value " + (cls || ""), text: value })]);
    }
    function drawStats() {
      while (statGrid.firstChild) statGrid.removeChild(statGrid.firstChild);
      var ls = sim.leaders();
      var maxTerm = sim.nodes.reduce(function (m, x) { return Math.max(m, x.term); }, 0);
      statGrid.appendChild(stat("Sim time", (sim.now / 1000).toFixed(2) + " s"));
      statGrid.appendChild(stat("Leader(s)", ls.length ? ls.map(function (x) { return "S" + (x.id + 1) + " (t" + x.term + ")"; }).join(", ") : "none"));
      statGrid.appendChild(stat("Highest term", String(maxTerm)));
      statGrid.appendChild(stat("Elections", String(sim.stats.elections)));
      statGrid.appendChild(stat("Messages sent / lost", sim.stats.sent + " / " + sim.stats.dropped));
    }
    function drawTables() {
      drawStats();
      // safety
      while (safety.firstChild) safety.removeChild(safety.firstChild);
      var lm = sim.checkLogMatching();
      var v = sim.violations.concat(lm ? [lm] : []);
      safety.appendChild(S.el("div", { class: "sd-stat-label", text: "Safety invariants (checked live)" }));
      if (!v.length) {
        safety.appendChild(S.el("div", { class: "rf-ok", text: "✓ Election safety: at most one leader per term" }));
        safety.appendChild(S.el("div", { class: "rf-ok", text: "✓ Log matching and state machine safety" }));
      } else v.slice(-3).forEach(function (t) { safety.appendChild(S.el("div", { class: "rf-bad", text: "✗ " + t })); });

      // logs
      while (logTable.firstChild) logTable.removeChild(logTable.firstChild);
      logTable.appendChild(S.el("thead", {}, S.el("tr", {}, ["Server", "State", "Term", "Voted for", "Commit", "Log (term per entry)"].map(function (h) { return S.el("th", { text: h }); }))));
      var tb = S.el("tbody");
      sim.nodes.forEach(function (nd) {
        var cells = S.el("td");
        nd.log.forEach(function (e, k) {
          var com = k < nd.commitIndex, col = termColor(e.term);
          cells.appendChild(S.el("span", { class: "rf-cell " + (com ? "rf-com" : "rf-unc"), style: "border-color:" + col + ";background:" + col + (com ? "" : ";color:" + col),
            title: "index " + (k + 1) + ", term " + e.term + ", " + e.cmd + (com ? ", committed" : ", not committed"), text: String(e.term) }));
        });
        if (!nd.log.length) cells.appendChild(S.el("span", { text: "(empty)" }));
        tb.appendChild(S.el("tr", { class: nd.alive ? "" : "rf-dead-row" }, [
          S.el("td", { text: "S" + (nd.id + 1) }),
          S.el("td", { text: nd.alive ? nd.state : "crashed" }),
          S.el("td", { text: String(nd.term) }),
          S.el("td", { text: nd.votedFor === null ? "–" : "S" + (nd.votedFor + 1) }),
          S.el("td", { text: String(nd.commitIndex) }),
          cells
        ]));
      });
      logTable.appendChild(tb);

      // events
      while (eventLog.firstChild) eventLog.removeChild(eventLog.firstChild);
      sim.events.slice(-40).reverse().forEach(function (e) {
        eventLog.appendChild(S.el("div", { text: (e.t / 1000).toFixed(3) + "s  " + e.text }));
      });
    }

    reset();
    setRunning(true);
  });
})();
