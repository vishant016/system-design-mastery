/* Lab: two-phase commit versus an orchestrated saga for one order across Inventory, Payment and Shipping.
   The simulation is a deterministic discrete-event model that produces a trace (one row per message or
   local action, each with a state snapshot). The UI replays the trace step by step as a sequence diagram.
   The core lives between CORE-BEGIN / CORE-END and is tested in Node. */
(function () {
  "use strict";

  /* CORE-BEGIN */
  var SCEN_2PC = [
    { key: "ok", name: "No failure" },
    { key: "voteNo", name: "Payment votes NO" },
    { key: "crashBeforeVote", name: "Shipping crashes before voting" },
    { key: "crashAfterVote", name: "Shipping crashes after voting YES" },
    { key: "coordBeforeLog", name: "Coordinator crashes after the votes, before logging a decision" },
    { key: "coordAfterLog", name: "Coordinator crashes after logging COMMIT, before sending it" },
    { key: "lostVote", name: "Payment's YES vote is lost" },
    { key: "lostCommit", name: "COMMIT to Shipping is lost" }
  ];
  var SCEN_SAGA = [
    { key: "ok", name: "No failure" },
    { key: "payFail", name: "Payment authorization is declined" },
    { key: "shipFail", name: "Shipping step fails" },
    { key: "orchCrash", name: "Orchestrator crashes after step 2" }
  ];
  var PART = ["", "Inventory", "Payment", "Shipping"];

  function defaults() {
    return {
      latency: 20,        // ms one way
      voteTimeout: 200,   // ms the coordinator waits for votes
      downtime: 3000,     // ms a crashed node stays down
      retryEvery: 500,    // ms between decision resends and in-doubt queries
      compFailures: 2,    // saga: how many times the first compensation fails before succeeding
      retryBase: 200      // saga: first retry delay; doubles per attempt
    };
  }

  function Engine(mode, scenario, params) {
    var p = defaults(), k;
    params = params || {};
    for (k in params) if (params[k] !== undefined) p[k] = params[k];
    this.p = p; this.mode = mode; this.sc = scenario || "ok";
    this.now = 0; this.q = []; this.seq = 0;
    this.trace = []; this.msgs = 0; this.lost = 0; this.violations = [];
    this.up = [true, true, true, true, true];
  }
  var E = Engine.prototype;

  E.at = function (t, fn) { this.q.push({ t: t, s: this.seq++, fn: fn }); };
  E.runAll = function () {
    for (var guard = 0; guard < 20000 && this.q.length; guard++) {
      var bi = 0;
      for (var i = 1; i < this.q.length; i++) {
        var a = this.q[i], b = this.q[bi];
        if (a.t < b.t || (a.t === b.t && a.s < b.s)) bi = i;
      }
      var ev = this.q.splice(bi, 1)[0];
      if (ev.t > 120000) break;
      this.now = ev.t;
      ev.fn();
    }
    return this;
  };
  E.rec = function (e) {
    e.t = this.now;
    e.snap = this.snapshot();
    if (e.snap.mixed) this.violations.push("t=" + this.now + ": one participant committed while another aborted");
    this.trace.push(e);
  };
  E.local = function (actor, text, tone) { this.rec({ kind: "local", actor: actor, text: text, tone: tone || "" }); };
  // Send a message; it is delivered after one latency unless lost or the receiver is down on arrival.
  E.send = function (from, to, label, handler, lose) {
    var self = this;
    this.msgs++;
    if (lose) { this.lost++; this.rec({ kind: "msg", from: from, to: to, label: label, lost: true, why: "lost in the network" }); return; }
    this.at(this.now + this.p.latency, function () {
      if (!self.up[to]) { self.lost++; self.rec({ kind: "msg", from: from, to: to, label: label, lost: true, why: self.name(to) + " is down" }); return; }
      self.rec({ kind: "msg", from: from, to: to, label: label });
      handler();
    });
  };
  E.name = function (i) { return i === 0 ? (this.mode === "2pc" ? "Coordinator" : "Orchestrator") : i === 4 ? "Other clients" : PART[i]; };

  /* ---------------- two-phase commit ---------------- */
  function run2PC(scenario, params) {
    var s = new Engine("2pc", scenario, params), p = s.p, sc = s.sc;
    var co = { phase: "collecting", votes: {}, decision: null, log: [], acked: {}, resendArmed: false, lossUsed: false, lastSent: {} };
    var parts = [null];
    for (var i = 1; i <= 3; i++) parts.push({ state: "idle", prepared: false, locked: false, lockFrom: 0, lockMs: 0, doubtFrom: null, doubtMs: 0, log: [] });
    var obs = { state: "idle", from: 0, waited: null };
    s.co = co; s.parts = parts; s.obs = obs;

    s.snapshot = function () {
      var now = s.now, c = 0, a = 0;
      var actors = [{ status: !s.up[0] ? "crashed" : co.phase, detail: co.log.length ? co.log.join(", ") : "(empty)", locks: "–", lockMs: 0, doubtMs: 0, up: s.up[0] }];
      for (var j = 1; j <= 3; j++) {
        var P = parts[j];
        if (P.state === "committed") c++;
        if (P.state === "aborted") a++;
        var inDoubt = P.state === "prepared";
        actors.push({
          status: (!s.up[j] ? "crashed, " : "") + (inDoubt ? "prepared (in doubt)" : P.state),
          detail: P.log.length ? P.log.join(", ") : "(empty)",
          locks: P.locked ? "held" : "–",
          lockMs: P.lockMs + (P.locked ? now - P.lockFrom : 0),
          doubtMs: P.doubtMs + (P.doubtFrom !== null ? now - P.doubtFrom : 0),
          inDoubt: inDoubt, up: s.up[j], state: P.state
        });
      }
      actors.push({ status: obs.state, detail: obs.waited === null ? (obs.state === "blocked" ? "waiting " + (now - obs.from) + " ms" : "–") : "waited " + obs.waited + " ms", locks: "–", lockMs: 0, doubtMs: 0, up: true });
      return { actors: actors, committed: c, aborted: a, mixed: c > 0 && a > 0,
        outcome: c === 3 ? "committed on all 3" : a === 3 ? "aborted on all 3" : "in progress", up: s.up.slice() };
    };

    function crash(i, text) {
      s.up[i] = false;
      s.local(i, text, "bad");
      s.at(s.now + p.downtime, function () { i === 0 ? recoverCoord() : recoverPart(i); });
    }
    // Releases participant i's locks; returns true if that unblocked the competing order.
    function release(i) {
      var P = parts[i];
      if (!P.locked) return false;
      P.lockMs += s.now - P.lockFrom;
      P.locked = false;
      if (i === 1 && obs.state === "blocked") {
        obs.state = "done"; obs.waited = s.now - obs.from;
        return true;
      }
      return false;
    }
    function logUnblocked() {
      s.local(4, "another order's stock update finally runs, after waiting " + obs.waited + " ms for T1's lock", obs.waited > 500 ? "bad" : "warn");
    }
    function onPrepare(i) {
      var P = parts[i];
      if (P.state !== "idle") return;
      if (sc === "crashBeforeVote" && i === 3) { crash(i, "Shipping crashes while doing its part, before voting (nothing durable yet)"); return; }
      if (sc === "voteNo" && i === 2) {
        P.state = "aborted"; P.log.push("ABORT T1");
        s.local(i, "card declined: votes NO and aborts locally (allowed, it never promised)", "bad");
        s.send(i, 0, "VOTE NO", function () { onVote(i, false); });
        return;
      }
      P.state = "prepared"; P.prepared = true; P.locked = true; P.lockFrom = s.now; P.doubtFrom = s.now; P.log.push("PREPARED T1");
      s.local(i, PART[i] + ": locks its rows, force-writes PREPARED, votes YES");
      var lose = sc === "lostVote" && i === 2;
      s.send(i, 0, "VOTE YES", function () { onVote(i, true); }, lose);
      armQuery(i);
      if (sc === "crashAfterVote" && i === 3) crash(i, "Shipping crashes right after voting YES (its PREPARED record is on disk)");
    }
    function onVote(i, yes) {
      if (co.phase !== "collecting") return;
      co.votes[i] = yes;
      if (!yes) { decideAbort(PART[i] + " voted NO"); return; }
      if (Object.keys(co.votes).length < 3) return;
      if (sc === "coordBeforeLog") { co.phase = "crashed"; crash(0, "Coordinator has 3 YES votes, then crashes before logging a decision", "bad"); return; }
      co.decision = "commit"; co.phase = "committed"; co.log.push("COMMIT T1");
      s.local(0, "all 3 voted YES: force-writes COMMIT T1 (the commit point)", "ok");
      if (sc === "coordAfterLog") { crash(0, "Coordinator crashes after logging COMMIT, before sending it"); return; }
      broadcast();
    }
    function decideAbort(reason) {
      co.decision = "abort"; co.phase = "aborted";
      s.local(0, reason + ": decides ABORT (presumed abort: no forced log write)", "bad");
      broadcast();
    }
    function label() { return co.decision === "commit" ? "COMMIT" : "ABORT"; }
    function broadcast() {
      for (var j = 1; j <= 3; j++) {
        if (co.acked[j]) continue;
        var lose = sc === "lostCommit" && j === 3 && co.decision === "commit" && !co.lossUsed;
        if (lose) co.lossUsed = true;
        co.lastSent[j] = s.now;
        (function (j) { var d = co.decision; s.send(0, j, label(), function () { onDecision(j, d); }, lose); })(j);
      }
      armResend();
    }
    function armResend() {
      if (co.resendArmed) return;
      co.resendArmed = true;
      s.at(s.now + p.retryEvery, function () {
        co.resendArmed = false;
        if (!s.up[0] || co.phase === "done" || !co.decision) return;
        var missing = [];
        for (var j = 1; j <= 3; j++) if (!co.acked[j]) missing.push(PART[j]);
        if (!missing.length) return;
        s.local(0, "no ACK from " + missing.join(", ") + " after " + p.retryEvery + " ms: resends " + label(), "warn");
        broadcast();
      });
    }
    function onDecision(i, d) {
      var P = parts[i];
      if (P.state === "prepared") {
        P.state = d === "commit" ? "committed" : "aborted";
        P.log.push((d === "commit" ? "COMMIT" : "ABORT") + " T1");
        var doubt = s.now - P.doubtFrom;
        P.doubtMs += doubt; P.doubtFrom = null;
        var held = P.lockMs + s.now - P.lockFrom;
        var unblocked = release(i);
        s.local(i, PART[i] + (d === "commit" ? " commits" : " rolls back") + ", releases locks (held " + held + " ms, in doubt " + doubt + " ms)", d === "commit" ? "ok" : "bad");
        if (unblocked) logUnblocked();
      } else if (P.state === "idle" && d === "abort") {
        P.state = "aborted"; P.log.push("ABORT T1");
        s.local(i, PART[i] + " aborts (it never prepared)");
      }
      s.send(i, 0, "ACK", function () { onAck(i); });
    }
    function onAck(i) {
      if (co.phase === "done") return;
      co.acked[i] = true;
      if (co.acked[1] && co.acked[2] && co.acked[3]) {
        co.phase = "done";
        if (co.presumed) { s.local(0, "all 3 have aborted; T1 was never in its log, so there is nothing to forget", "ok"); return; }
        co.log.push("END T1");
        s.local(0, "all ACKs in: writes END T1 and forgets the transaction", "ok");
      }
    }
    function armQuery(i) {
      s.at(s.now + p.retryEvery, function () {
        var P = parts[i];
        if (!s.up[i] || P.state !== "prepared") return;
        s.send(i, 0, "QUERY: outcome of T1?", function () { onQuery(i); });
        armQuery(i);
      });
    }
    function onQuery(i) {
      if (!co.decision) { s.local(0, "no decision yet: tells " + PART[i] + " to keep waiting"); return; }
      if (co.acked[i] || (co.lastSent[i] !== undefined && s.now - co.lastSent[i] <= 2 * p.latency)) return;   // decision already on its way
      var d = co.decision;
      co.lastSent[i] = s.now;
      s.send(0, i, label(), function () { onDecision(i, d); });
    }
    function recoverCoord() {
      s.up[0] = true;
      co.acked = {}; co.resendArmed = false;
      if (co.log.indexOf("COMMIT T1") >= 0) {
        co.decision = "commit"; co.phase = "committed";
        s.local(0, "Coordinator restarts, finds COMMIT T1 in its log: resends COMMIT", "ok");
      } else {
        // Presumed abort: nothing about T1 was logged before a decision, so the restarted coordinator
        // does not even know the participants. It answers each in-doubt participant's QUERY with ABORT.
        co.decision = "abort"; co.phase = "aborted"; co.votes = {}; co.presumed = true;
        s.local(0, "Coordinator restarts, finds no record of T1: presumed abort, any QUERY gets ABORT", "bad");
        return;
      }
      broadcast();
    }
    function recoverPart(i) {
      var P = parts[i];
      s.up[i] = true;
      if (P.state === "prepared") {
        s.local(i, PART[i] + " restarts, finds PREPARED T1: still in doubt, keeps locks, asks the coordinator", "warn");
        s.send(i, 0, "QUERY: outcome of T1?", function () { onQuery(i); });
        armQuery(i);
      } else if (P.state === "idle") {
        P.state = "aborted"; P.log.push("ABORT T1");
        s.local(i, PART[i] + " restarts with no PREPARED record: aborts on its own (it never voted)", "bad");
      }
    }
    function onVoteTimeout() {
      if (!s.up[0] || co.phase !== "collecting") return;
      var missing = [];
      for (var j = 1; j <= 3; j++) if (co.votes[j] === undefined) missing.push(PART[j]);
      decideAbort("no vote from " + missing.join(", ") + " after " + p.voteTimeout + " ms");
    }

    s.at(0, function () {
      s.local(0, "order T1 starts: sends PREPARE to all 3 participants");
      for (var j = 1; j <= 3; j++) (function (j) { s.send(0, j, "PREPARE T1", function () { onPrepare(j); }); })(j);
      s.at(p.voteTimeout, onVoteTimeout);
    });
    s.at(p.latency + 10, function () {
      s.send(4, 1, "UPDATE stock (another order)", function () {
        if (parts[1].locked) { obs.state = "blocked"; obs.from = s.now; s.local(4, "another order needs the same stock row: blocked by T1's lock", "warn"); }
        else { obs.state = "done"; obs.waited = 0; s.local(4, "another order updates the stock row at once (no lock held)", "ok"); }
      });
    });
    return s.runAll();
  }

  /* ---------------- orchestrated saga ---------------- */
  var STEPS = [
    { i: 1, fwd: "T1 RESERVE item", comp: "C1 RELEASE item", did: "stock 10 → 9 (reserved)", undid: "stock 9 → 10 (released)", seen: "product page: 9 in stock" },
    { i: 2, fwd: "T2 AUTHORIZE $49.99", comp: "C2 VOID authorization", did: "$49.99 authorized on the card", undid: "authorization voided", seen: "customer's bank app: $49.99 pending" },
    { i: 3, fwd: "T3 CREATE shipment", comp: null, did: "shipping label created", undid: "", seen: "tracking page: label created" }
  ];

  function runSaga(scenario, params) {
    var s = new Engine("saga", scenario, params), p = s.p, sc = s.sc;
    var orch = { status: "running", log: [], attempts: 0, compFailLeft: p.compFailures, retries: 0 };
    var parts = [null];
    for (var i = 1; i <= 3; i++) parts.push({ state: "idle", view: i === 1 ? "stock 10" : i === 2 ? "no charge" : "no shipment" });
    var obs = { seen: {}, reads: 0, dirty: 0 };
    s.orch = orch; s.parts = parts; s.obs = obs;

    s.snapshot = function () {
      var actors = [{ status: !s.up[0] ? "crashed" : orch.status, detail: orch.log.length ? orch.log.join(", ") : "(empty)", locks: "–", lockMs: 0, doubtMs: 0, up: s.up[0] }];
      var done = 0;
      for (var j = 1; j <= 3; j++) {
        if (parts[j].state === "done") done++;
        actors.push({ status: parts[j].state, detail: parts[j].view, locks: "–", lockMs: 0, doubtMs: 0, up: s.up[j], state: parts[j].state });
      }
      actors.push({ status: obs.reads + " reads", detail: obs.dirty + " dirty", locks: "–", lockMs: 0, doubtMs: 0, up: true });
      var outcome = orch.status === "completed" ? "completed (all 3 steps)" : orch.status === "compensated" ? "compensated (no step left in effect)" : orch.status;
      return { actors: actors, done: done, mixed: false, outcome: outcome, up: s.up.slice() };
    };

    function observe(j, text, delay) {
      s.at(s.now + (delay || 5), function () {
        obs.reads++; obs.seen[j] = true;
        s.local(4, "others read: " + text);
      });
    }
    function doStep(k) {
      var st = STEPS[k];
      s.send(0, st.i, st.fwd, function () { onStep(k); });
    }
    function onStep(k) {
      var st = STEPS[k], P = parts[st.i];
      var fail = (sc === "payFail" && k === 1) || (sc === "shipFail" && k === 2);
      if (fail) {
        P.state = "failed";
        s.local(st.i, k === 1 ? "card declined: the local transaction rolls back, nothing to undo here" : "carrier rejects the address: the local transaction rolls back", "bad");
        s.send(st.i, 0, "FAILED", function () { onReply(k, false); });
        return;
      }
      P.state = "done"; P.view = st.did;
      s.local(st.i, "local transaction commits: " + st.did, "ok");
      observe(st.i, st.seen);
      s.send(st.i, 0, "OK", function () { onReply(k, true); });
    }
    function onReply(k, ok) {
      if (ok) {
        orch.log.push("T" + (k + 1) + " DONE");
        if (k === 2) {
          orch.status = "completed"; orch.log.push("COMPLETED");
          s.local(0, "logs T3 DONE: saga COMPLETED", "ok");
          return;
        }
        if (sc === "orchCrash" && k === 1) {
          s.up[0] = false;
          s.local(0, "logs T2 DONE, then the orchestrator crashes", "bad");
          observe(2, "support agent: stock reserved, card authorized, order stuck 'pending'", p.downtime / 2);
          s.at(s.now + p.downtime, function () {
            s.up[0] = true;
            s.local(0, "orchestrator restarts, reads its saga log (T2 DONE) and resumes at T3", "warn");
            doStep(2);
          });
          return;
        }
        s.local(0, "logs T" + (k + 1) + " DONE, starts T" + (k + 2));
        doStep(k + 1);
        return;
      }
      orch.log.push("T" + (k + 1) + " FAILED");
      orch.status = "compensating";
      s.local(0, "logs T" + (k + 1) + " FAILED: compensates completed steps in reverse order", "bad");
      compensate(k - 1);
    }
    function compensate(j) {
      if (j < 0) {
        orch.status = "compensated"; orch.log.push("COMPENSATED");
        s.local(0, "every completed step is compensated: saga COMPENSATED", "warn");
        return;
      }
      var st = STEPS[j];
      s.send(0, st.i, st.comp, function () { onComp(j); });
    }
    function onComp(j) {
      var st = STEPS[j], P = parts[st.i];
      if (P.state === "done" && orch.compFailLeft > 0) {
        orch.compFailLeft--;
        s.local(st.i, PART[st.i] + " is briefly unavailable: compensation fails (transient)", "bad");
        s.send(st.i, 0, "ERROR", function () { onCompReply(j, false); });
        return;
      }
      if (P.state === "done") {
        P.state = "compensated"; P.view = st.undid;
        s.local(st.i, "compensating transaction commits: " + st.undid, "warn");
        if (obs.seen[st.i]) {
          obs.dirty++;
          s.local(4, "what others saw earlier (" + st.seen + ") never became final: a dirty read", "bad");
        }
      } else {
        s.local(st.i, "already compensated: idempotent no-op");
      }
      s.send(st.i, 0, "OK", function () { onCompReply(j, true); });
    }
    function onCompReply(j, ok) {
      if (ok) {
        orch.log.push("C" + (j + 1) + " DONE");
        compensate(j - 1);
        return;
      }
      orch.attempts++; orch.retries++;
      var delay = p.retryBase * Math.pow(2, orch.attempts - 1);
      s.local(0, "C" + (j + 1) + " failed (attempt " + orch.attempts + "): retries in " + delay + " ms", "warn");
      s.at(s.now + delay, function () { compensate(j); });
    }

    s.at(0, function () {
      orch.log.push("STARTED");
      s.local(0, "order saga starts: logs STARTED, sends T1");
      doStep(0);
    });
    return s.runAll();
  }

  function run(mode, scenario, params) { return mode === "saga" ? runSaga(scenario, params) : run2PC(scenario, params); }

  var core = { run: run, run2PC: run2PC, runSaga: runSaga, SCEN_2PC: SCEN_2PC, SCEN_SAGA: SCEN_SAGA, defaults: defaults };
  /* CORE-END */

  if (typeof module === "object" && module && module.exports) module.exports = core;
  if (typeof document === "undefined" || typeof window === "undefined" || !window.SDLab) return;

  var S = window.SDLab;
  var ID = "lab-two-phase-commit";

  S.onReady(ID, function (root) {
    S.injectStyle("sd-style-" + ID, [
      "#" + ID + "{--tp-ok:#2e7d32;--tp-bad:#c62828;--tp-warn:#ef6c00;--tp-msg:#3949ab;}",
      "[data-md-color-scheme='slate'] #" + ID + "{--tp-ok:#81c784;--tp-bad:#ef9a9a;--tp-warn:#ffb74d;--tp-msg:#9fa8da;}",
      "#" + ID + " svg{color:var(--md-default-fg-color)}",
      "#" + ID + " .tp-scroll{max-height:440px;overflow:auto;border-radius:8px}",
      // Below ~560 px the diagram scrolls sideways instead of shrinking its labels to an unreadable size.
      "#" + ID + " .tp-scroll svg{min-width:560px}",
      "#" + ID + " .tp-head{fill:currentColor;font-size:12px;font-weight:700;text-anchor:middle}",
      "#" + ID + " .tp-lane{stroke:currentColor;stroke-opacity:.3;stroke-width:2}",
      "#" + ID + " .tp-lane.tp-down{stroke:var(--tp-bad);stroke-opacity:.9;stroke-dasharray:4 3}",
      "#" + ID + " .tp-t{fill:currentColor;opacity:.6;font-size:9px;font-family:var(--md-code-font-family)}",
      "#" + ID + " .tp-lbl{fill:currentColor;font-size:10px;text-anchor:middle;paint-order:stroke;stroke:var(--md-default-bg-color);stroke-width:3px}",
      "#" + ID + " .tp-txt{fill:currentColor;font-size:10px;paint-order:stroke;stroke:var(--md-default-bg-color);stroke-width:3px}",
      "#" + ID + " .tp-arrow{stroke:var(--tp-msg);stroke-width:1.6}",
      "#" + ID + " .tp-head-tri{fill:var(--tp-msg)}",
      "#" + ID + " .tp-lost{stroke:var(--tp-bad);stroke-width:1.6;stroke-dasharray:5 3}",
      "#" + ID + " .tp-x{fill:var(--tp-bad);font-size:13px;font-weight:700;text-anchor:middle}",
      "#" + ID + " .tp-cur{fill:var(--md-accent-fg-color);fill-opacity:.12}",
      "#" + ID + " .tp-dot{fill:currentColor}",
      "#" + ID + " .tp-dot.tp-ok,#" + ID + " .tp-txt.tp-ok{fill:var(--tp-ok)}",
      "#" + ID + " .tp-dot.tp-bad,#" + ID + " .tp-txt.tp-bad{fill:var(--tp-bad)}",
      "#" + ID + " .tp-dot.tp-warn,#" + ID + " .tp-txt.tp-warn{fill:var(--tp-warn)}",
      "#" + ID + " .tp-c-ok{color:var(--tp-ok);font-weight:700} #" + ID + " .tp-c-bad{color:var(--tp-bad);font-weight:700} #" + ID + " .tp-c-warn{color:var(--tp-warn);font-weight:700}",
      "#" + ID + " .tp-tablewrap{overflow-x:auto}",
      "#" + ID + " h4{margin:.6rem 0 .2rem}"
    ].join("\n"));

    var d0 = core.defaults();
    var res, step = 0, running = false, timer = null, rate = 2;
    var modeSel = S.el("select", { id: ID + "-mode" }, [
      S.el("option", { value: "2pc", text: "Two-phase commit" }),
      S.el("option", { value: "saga", text: "Orchestrated saga" })]);
    var scenSel = S.el("select", { id: ID + "-scen" });
    function fillScen() {
      while (scenSel.firstChild) scenSel.removeChild(scenSel.firstChild);
      (modeSel.value === "saga" ? core.SCEN_SAGA : core.SCEN_2PC).forEach(function (o) { scenSel.appendChild(S.el("option", { value: o.key, text: o.name })); });
    }
    modeSel.addEventListener("change", function () { fillScen(); rebuild(); });
    scenSel.addEventListener("change", rebuild);

    var playBtn = S.button("Play", function () { setRunning(!running); });
    var stepBtn = S.button("Step", function () { if (step < res.trace.length) step++; draw(); }, "sd-secondary");
    var rateS = S.slider("Steps per second", { min: 0.5, max: 6, step: 0.5, value: rate, format: function (v) { return v.toFixed(1); } }, function (v) { rate = v; });
    var latS = S.slider("One-way latency", { min: 5, max: 100, step: 5, value: d0.latency, format: function (v) { return v + " ms"; } }, rebuild);
    var vtS = S.slider("Vote timeout (2PC)", { min: 50, max: 1000, step: 50, value: d0.voteTimeout, format: function (v) { return v + " ms"; } }, rebuild);
    var dnS = S.slider("Crash downtime", { min: 500, max: 10000, step: 500, value: d0.downtime, format: function (v) { return (v / 1000).toFixed(1) + " s"; } }, rebuild);
    var cfS = S.slider("Failed compensation attempts (saga)", { min: 0, max: 4, step: 1, value: d0.compFailures }, rebuild);

    root.appendChild(S.el("div", { class: "sd-controls" }, [playBtn, stepBtn,
      S.button("Reset", function () { setRunning(false); step = 0; draw(); }, "sd-secondary"),
      S.button("Run to end", function () { setRunning(false); step = res.trace.length; draw(); }, "sd-secondary"),
      rateS.wrap]));
    root.appendChild(S.el("div", { class: "sd-controls" }, [
      S.el("label", { for: ID + "-mode" }, ["Protocol ", modeSel]),
      S.el("label", { for: ID + "-scen" }, ["Failure ", scenSel])]));
    root.appendChild(S.el("div", { class: "sd-controls" }, [latS.wrap, vtS.wrap, dnS.wrap, cfS.wrap]));

    var status = S.el("div", { class: "sd-stat", role: "status", "aria-live": "polite" });
    var statGrid = S.el("div", { class: "sd-grid" });
    var svgEl = S.svg("svg", { class: "sd-canvas", viewBox: "0 0 660 60", role: "img", "aria-label": "Sequence diagram of the messages and local actions so far" });
    var scroll = S.el("div", { class: "tp-scroll" }, svgEl);
    var stateTable = S.el("table", { class: "sd-table" });
    root.appendChild(status);
    root.appendChild(statGrid);
    root.appendChild(scroll);
    root.appendChild(S.el("h4", { text: "State after this step" }));
    root.appendChild(S.el("div", { class: "tp-tablewrap" }, stateTable));

    var LX = [60, 185, 310, 435, 575], ROW = 26, TOP = 46;

    function rebuild() {
      setRunning(false);
      res = core.run(modeSel.value, scenSel.value, { latency: latS.value(), voteTimeout: vtS.value(), downtime: dnS.value(), compFailures: cfS.value() });
      step = 0;
      draw();
    }

    function setRunning(r) {
      running = r;
      playBtn.textContent = running ? "Pause" : "Play";
      if (timer !== null) { clearTimeout(timer); timer = null; }
      if (running) tick();
    }
    function tick() {
      timer = null;
      if (!running || !document.body.contains(root)) return;
      if (step >= res.trace.length) { setRunning(false); return; }
      step++;
      draw();
      timer = setTimeout(tick, 1000 / rate);
    }

    function names() { return [modeSel.value === "saga" ? "Orchestrator" : "Coordinator", "Inventory", "Payment", "Shipping", "Other clients"]; }

    function drawDiagram() {
      var rows = res.trace.slice(0, step), H = TOP + Math.max(1, rows.length) * ROW + 12, nm = names();
      svgEl.setAttribute("viewBox", "0 0 660 " + H);
      while (svgEl.firstChild) svgEl.removeChild(svgEl.firstChild);
      nm.forEach(function (n, a) { svgEl.appendChild(S.svg("text", { x: LX[a], y: 18, class: "tp-head", text: n })); });
      if (!rows.length) {
        LX.forEach(function (x) { svgEl.appendChild(S.svg("line", { x1: x, x2: x, y1: 26, y2: H - 4, class: "tp-lane" })); });
      }
      rows.forEach(function (e, r) {
        var y = TOP + r * ROW;
        if (r === rows.length - 1) svgEl.appendChild(S.svg("rect", { x: 0, y: y - ROW / 2, width: 660, height: ROW, class: "tp-cur" }));
        LX.forEach(function (x, a) {
          svgEl.appendChild(S.svg("line", { x1: x, x2: x, y1: y - ROW / 2 - (r === 0 ? 20 : 0), y2: y + ROW / 2, class: "tp-lane" + (e.snap.up[a] ? "" : " tp-down") }));
        });
        svgEl.appendChild(S.svg("text", { x: 2, y: y + 3, class: "tp-t", text: e.t + "ms" }));
        if (e.kind === "msg") {
          var xa = LX[e.from], xb = LX[e.to], dir = xb > xa ? 1 : -1;
          if (e.lost) {
            var xm = xa + (xb - xa) * 0.6;
            svgEl.appendChild(S.svg("line", { x1: xa, y1: y + 4, x2: xm, y2: y + 4, class: "tp-lost" }));
            svgEl.appendChild(S.svg("text", { x: xm, y: y + 9, class: "tp-x", text: "✗" }));
            svgEl.appendChild(S.svg("text", { x: (xa + xm) / 2, y: y - 2, class: "tp-lbl", text: e.label + " (" + e.why + ")" }));
          } else {
            svgEl.appendChild(S.svg("line", { x1: xa, y1: y + 4, x2: xb - dir * 6, y2: y + 4, class: "tp-arrow" }));
            svgEl.appendChild(S.svg("polygon", { points: xb + "," + (y + 4) + " " + (xb - dir * 8) + "," + (y) + " " + (xb - dir * 8) + "," + (y + 8), class: "tp-head-tri" }));
            svgEl.appendChild(S.svg("text", { x: (xa + xb) / 2, y: y - 2, class: "tp-lbl", text: e.label }));
          }
        } else {
          // Notes go right of the lane for the left three actors, left of it otherwise; an estimated width
          // keeps long notes inside the 660-unit canvas (clear of the time column) instead of clipping them.
          var x = LX[e.actor], right = e.actor < 3, w = e.text.length * 5.3;
          var tx = right ? Math.max(48, Math.min(x + 9, 656 - w)) : Math.min(656 - w, Math.max(48, x - 9 - w));
          svgEl.appendChild(S.svg("circle", { cx: x, cy: y, r: 4.5, class: "tp-dot" + (e.tone ? " tp-" + e.tone : "") }));
          svgEl.appendChild(S.svg("text", { x: tx.toFixed(1), y: y + 3.5, "text-anchor": "start", class: "tp-txt" + (e.tone ? " tp-" + e.tone : ""), text: e.text }));
        }
      });
      scroll.scrollTop = scroll.scrollHeight;
    }

    function stat(label, value, cls) {
      return S.el("div", { class: "sd-stat" }, [S.el("div", { class: "sd-stat-label", text: label }), S.el("div", { class: "sd-stat-value " + (cls || ""), text: value })]);
    }

    function draw() {
      drawDiagram();
      var cur = step ? res.trace[step - 1] : null, last = res.trace[res.trace.length - 1];
      var snap = cur ? cur.snap : null, nm = names(), saga = modeSel.value === "saga";
      status.textContent = cur ? "Step " + step + " of " + res.trace.length + ", t = " + cur.t + " ms: " +
        (cur.kind === "msg" ? nm[cur.from] + " → " + nm[cur.to] + ": " + cur.label + (cur.lost ? " (lost: " + cur.why + ")" : "") : nm[cur.actor] + ": " + cur.text)
        : "Step 0 of " + res.trace.length + ". Press Play or Step to replay the protocol.";

      while (statGrid.firstChild) statGrid.removeChild(statGrid.firstChild);
      statGrid.appendChild(stat("Outcome so far", snap ? snap.outcome : "not started"));
      statGrid.appendChild(stat("Final outcome", last.snap.outcome + " at " + last.t + " ms"));
      var msgsSoFar = res.trace.slice(0, step).filter(function (e) { return e.kind === "msg"; });
      statGrid.appendChild(stat("Messages (lost)", msgsSoFar.length + " (" + msgsSoFar.filter(function (e) { return e.lost; }).length + ")"));
      if (!saga) {
        var maxLock = 0, maxDoubt = 0;
        if (snap) snap.actors.slice(1, 4).forEach(function (a) { maxLock = Math.max(maxLock, a.lockMs); maxDoubt = Math.max(maxDoubt, a.doubtMs); });
        statGrid.appendChild(stat("Longest lock hold", maxLock + " ms", maxLock > 500 ? "tp-c-bad" : ""));
        statGrid.appendChild(stat("Longest in doubt", maxDoubt + " ms", maxDoubt > 500 ? "tp-c-bad" : ""));
        var mixed = res.trace.slice(0, step).some(function (e) { return e.snap.mixed; });
        statGrid.appendChild(stat("Atomicity", mixed ? "violated" : "holds", mixed ? "tp-c-bad" : "tp-c-ok"));
      } else {
        statGrid.appendChild(stat("Locks across services", "none"));
        statGrid.appendChild(stat("Dirty reads by others", snap ? snap.actors[4].detail : "0 dirty", snap && snap.actors[4].detail !== "0 dirty" ? "tp-c-bad" : ""));
        var retries = res.trace.slice(0, step).filter(function (e) { return e.kind === "local" && /retries in/.test(e.text); }).length;
        statGrid.appendChild(stat("Compensation retries", String(retries), retries ? "tp-c-warn" : ""));
      }

      while (stateTable.firstChild) stateTable.removeChild(stateTable.firstChild);
      var heads = saga ? ["Actor", "Status", "Visible state / saga log"] : ["Actor", "Status", "Locks", "Lock held", "In doubt", "Durable log"];
      stateTable.appendChild(S.el("thead", {}, S.el("tr", {}, heads.map(function (h) { return S.el("th", { text: h }); }))));
      var tb = S.el("tbody");
      var rowsSrc = snap || res.trace[0].snap;
      rowsSrc.actors.forEach(function (a, i) {
        var stCls = /crashed|in doubt|failed/.test(a.status) ? "tp-c-bad" : /committed|completed|done/.test(a.status) ? "tp-c-ok" : /aborted|compensat/.test(a.status) ? "tp-c-warn" : "";
        var st = snap ? a.status : "idle";
        var cells = saga ? [nm[i], st, snap ? a.detail : "–"] :
          [nm[i], st, snap ? a.locks : "–", i >= 1 && i <= 3 && snap ? a.lockMs + " ms" : "–", i >= 1 && i <= 3 && snap ? a.doubtMs + " ms" : "–", snap ? a.detail : "–"];
        tb.appendChild(S.el("tr", {}, cells.map(function (c, k) { return S.el("td", { class: k === 1 && snap ? stCls : "", text: String(c) }); })));
      });
      stateTable.appendChild(tb);
    }

    fillScen();
    rebuild();
  });
})();
