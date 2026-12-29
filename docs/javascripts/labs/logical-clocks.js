/* Lab: Lamport timestamps, vector clocks and last-writer-wins with skewed wall clocks.
   Pure logic lives between CORE-BEGIN / CORE-END so it can be tested in Node. */
(function () {
  "use strict";

  /* CORE-BEGIN */
  var LETTERS = "abcdefgh";

  // Replay a list of user actions into a space-time history.
  // Every action advances global time by one tick. Messages due at a tick are delivered
  // (receive events) before the action at that tick runs.
  // action: {type:"local", p} | {type:"send", from, to, delay} | {type:"tick"}
  function build(actions, nProc) {
    var events = [], msgs = [], pending = [], now = 0, counts = [];
    for (var i = 0; i < nProc; i++) counts.push(0);
    function add(p, t, kind, msg) {
      counts[p]++;
      var e = { id: events.length, p: p, t: t, kind: kind, msg: msg === undefined ? null : msg, n: counts[p], name: LETTERS.charAt(p) + counts[p] };
      events.push(e);
      return e;
    }
    function deliver(t) {
      pending.sort(function (a, b) { return a.arriveAt - b.arriveAt || a.id - b.id; });
      while (pending.length && pending[0].arriveAt <= t) {
        var m = pending.shift();
        m.recv = add(m.to, m.arriveAt, "recv", m.id).id;
      }
    }
    actions.forEach(function (a) {
      now += 1;
      deliver(now);
      if (a.type === "local") add(a.p, now, "local");
      else if (a.type === "send") {
        var m = { id: msgs.length, from: a.from, to: a.to, sentAt: now, arriveAt: now + Math.max(1, a.delay | 0), send: null, recv: null };
        m.send = add(a.from, now, "send", m.id).id;
        msgs.push(m);
        pending.push(m);
      }
    });
    return { events: events, msgs: msgs, now: now, nProc: nProc };
  }

  // Lamport and vector clocks for every event, processed in creation (= real-time) order.
  function computeClocks(h) {
    var L = [], V = [];
    for (var i = 0; i < h.nProc; i++) { L.push(0); var z = []; for (var j = 0; j < h.nProc; j++) z.push(0); V.push(z); }
    h.events.forEach(function (e) {
      var p = e.p;
      if (e.kind === "recv") {
        var s = h.events[h.msgs[e.msg].send];
        L[p] = Math.max(L[p], s.lamport) + 1;
        for (var k = 0; k < h.nProc; k++) V[p][k] = Math.max(V[p][k], s.vc[k]);
        V[p][p]++;
      } else {
        L[p]++;
        V[p][p]++;
      }
      e.lamport = L[p];
      e.vc = V[p].slice();
    });
    return h;
  }

  function vcLeq(a, b) { for (var i = 0; i < a.length; i++) if (a[i] > b[i]) return false; return true; }

  // Happens-before according to vector clocks: "before", "after", "concurrent" or "same".
  function relation(a, b) {
    var ab = vcLeq(a.vc, b.vc), ba = vcLeq(b.vc, a.vc);
    if (ab && ba) return "same";
    if (ab) return "before";
    if (ba) return "after";
    return "concurrent";
  }

  // What Lamport timestamps alone let you conclude about a pair.
  function lamportView(a, b) {
    if (a.lamport === b.lamport) return a.id === b.id ? "same" : "concurrent";   // equal L => not causally related
    return a.lamport < b.lamport ? "maybe-before" : "maybe-after";
  }

  // Total order used by Lamport-based systems: (timestamp, process id).
  function lamportOrder(events) {
    return events.slice().sort(function (x, y) { return x.lamport - y.lamport || x.p - y.p; });
  }

  // Ground truth by graph reachability (program order + message edges); used by tests.
  function reachable(h, from, to) {
    var byP = {}, next = h.events.map(function () { return []; });
    h.events.forEach(function (e) { (byP[e.p] = byP[e.p] || []).push(e); });
    Object.keys(byP).forEach(function (p) {
      var list = byP[p].slice().sort(function (x, y) { return x.t - y.t || x.id - y.id; });
      for (var i = 0; i + 1 < list.length; i++) next[list[i].id].push(list[i + 1].id);
    });
    h.msgs.forEach(function (m) { if (m.recv !== null) next[m.send].push(m.recv); });
    var seen = {}, stack = [from];
    while (stack.length) {
      var x = stack.pop();
      for (var j = 0; j < next[x].length; j++) {
        var y = next[x][j];
        if (y === to) return true;
        if (!seen[y]) { seen[y] = true; stack.push(y); }
      }
    }
    return false;
  }

  function randomActions(n, nProc, rand) {
    var out = [];
    for (var i = 0; i < n; i++) {
      var r = rand(), p = Math.floor(rand() * nProc);
      if (r < 0.35) out.push({ type: "local", p: p });
      else if (r < 0.88) {
        var q = (p + 1 + Math.floor(rand() * (nProc - 1))) % nProc;
        out.push({ type: "send", from: p, to: q, delay: 1 + Math.floor(rand() * 4) });
      } else out.push({ type: "tick" });
    }
    return out;
  }

  // Two replicas accept writes to the same key and replicate to each other.
  // o: {skewA, skewB (ms, clock error), gap (ms between A's write and B's write), causal (B saw A's write)}
  function lwwScenario(o) {
    var tA = 1000, tB = 1000 + o.gap;
    var wallA = tA + o.skewA, wallB = tB + o.skewB;
    var res = { realA: tA, realB: tB, wallA: wallA, wallB: wallB };
    // 1. last-writer-wins on wall-clock timestamps (ties broken by replica id, B > A)
    res.wall = wallB >= wallA ? "B" : "A";
    // 2. Lamport timestamps: A writes (1) and replicates; B's receive bumps it to 2, its write to 3.
    //    Without the receive, both writes carry 1 and the tie is broken by replica id (B > A).
    var lA = 1, lB = o.causal ? 3 : 1;
    res.lamportA = lA; res.lamportB = lB;
    res.lamport = lB >= lA ? "B" : "A";
    // 3. hybrid logical clock (physical part + logical counter)
    var hA = { l: wallA, c: 0 }, hB;
    if (o.causal) {
      var lr = Math.max(wallA, hA.l, tA + 1 + o.skewB);      // receive (just after A's write)
      var cr = lr === hA.l ? hA.c + 1 : 0;
      var lw = Math.max(lr, wallB);
      hB = { l: lw, c: lw === lr ? cr + 1 : 0 };
    } else {
      hB = { l: wallB, c: 0 };
    }
    res.hlcA = hA; res.hlcB = hB;
    res.hlc = (hB.l > hA.l || (hB.l === hA.l && hB.c >= hA.c)) ? "B" : "A";
    // 4. version vectors: [A, B]
    res.vvA = [1, 0];
    res.vvB = o.causal ? [1, 1] : [0, 1];
    res.vector = o.causal ? "B" : "both";
    // ground truth: if B saw A's write, B's write must win; otherwise the writes conflict
    res.correct = o.causal ? "B" : "conflict";
    res.lostUpdate = o.causal && res.wall === "A";
    return res;
  }
  /* CORE-END */

  if (typeof window === "undefined" || !window.SDLab) return;
  var S = window.SDLab;

  var NPROC = 3, MAX_ACTIONS = 40;
  var PRESET = [
    { type: "local", p: 0 }, { type: "send", from: 0, to: 1, delay: 2 }, { type: "local", p: 2 },
    { type: "local", p: 0 }, { type: "send", from: 1, to: 2, delay: 2 }, { type: "local", p: 0 },
    { type: "local", p: 2 }
  ];

  S.onReady("lab-logical-clocks", function (root) {
    var ID = "#lab-logical-clocks";
    S.injectStyle("sd-style-logical-clocks", [
      ID + "{--lc-a:var(--md-primary-fg-color);--lc-b:#e53935;--lc-past:var(--md-accent-fg-color);}",
      "[data-md-color-scheme='slate'] " + ID + "{--lc-a:#9fa8da;--lc-b:#ef9a9a;}",
      ID + " fieldset{border:1px solid var(--md-default-fg-color--lightest);border-radius:8px;margin:0 0 .6rem;padding:.4rem .7rem;}",
      ID + " legend{font-weight:600;padding:0 .3rem;}",
      ID + " .lc-scroll{overflow-x:auto;}",
      ID + " svg text{font-family:var(--md-code-font-family);}",
      ID + " .lc-lane{stroke:var(--md-default-fg-color);stroke-opacity:.45;stroke-width:1.5;}",
      ID + " .lc-pname{fill:var(--md-default-fg-color);font-size:13px;font-weight:700;}",
      ID + " .lc-ev{fill:var(--md-default-bg-color);stroke:var(--md-default-fg-color);stroke-width:1.5;cursor:pointer;}",
      ID + " .lc-ev.send{fill:var(--md-default-fg-color--lightest);}",
      ID + " .lc-ev.recv{fill:var(--md-default-fg-color--lighter);}",
      ID + " .lc-ev.past{stroke:var(--lc-past);stroke-width:3;}",
      ID + " .lc-ev.selA{stroke:var(--lc-a);stroke-width:4;}",
      ID + " .lc-ev.selB{stroke:var(--lc-b);stroke-width:4;}",
      ID + " .lc-evg:focus{outline:none;} " + ID + " .lc-evg:focus .lc-ev{stroke:var(--md-accent-fg-color);stroke-width:4;}",
      ID + " .lc-name{fill:var(--md-default-fg-color);font-size:9px;font-weight:700;pointer-events:none;}",
      ID + " .lc-lam{fill:var(--lc-a);font-size:10px;font-weight:700;}",
      ID + " .lc-vc{fill:var(--md-default-fg-color);fill-opacity:.8;font-size:9.5px;}",
      ID + " .lc-msg{stroke:var(--md-default-fg-color);stroke-opacity:.7;stroke-width:1.3;fill:none;}",
      ID + " .lc-fly{stroke:var(--md-accent-fg-color);stroke-width:1.5;stroke-dasharray:5 4;fill:none;}",
      ID + " .lc-now{stroke:var(--md-accent-fg-color);stroke-width:1;stroke-dasharray:2 3;}",
      ID + " .lc-tick{fill:var(--md-default-fg-color);fill-opacity:.6;font-size:10px;}",
      ID + " .lc-arrow{fill:var(--md-default-fg-color);fill-opacity:.7;}",
      ID + " .sd-btn[aria-pressed='true']{background:var(--md-accent-fg-color);border-color:var(--md-accent-fg-color);}",
      ID + " .lc-result{border-left:4px solid var(--md-default-fg-color--lighter);padding:.3rem .7rem;margin:.5rem 0;background:var(--md-default-bg-color);border-radius:4px;}",
      ID + " .lc-result p{margin:.25rem 0;}",
      ID + " .lc-pick{display:inline-flex;gap:.35rem;align-items:center;}",
      ID + " .lc-sw{display:inline-block;width:.8em;height:.8em;border-radius:50%;border:3px solid;vertical-align:middle;margin-right:.25em;}",
      ID + " .lc-check{display:inline-flex;gap:.35rem;align-items:center;}",
      ID + " .lc-mono{font-family:var(--md-code-font-family);}",
      ID + " .lc-sub{opacity:.8;}"
    ].join("\n"));

    var actions = PRESET.slice(), seed = 3, src = null, selA = null, selB = null, model = null, lastPick = "B";
    var markerId = "lc-arrow-" + Math.random().toString(36).slice(2, 8);

    // ---- controls: events and messages ----
    var status = S.el("span", { class: "lc-sub", "aria-live": "polite" });
    var delay = S.slider("Message delay", { min: 1, max: 6, step: 1, value: 2, format: function (v) { return v + (v === 1 ? " tick" : " ticks"); } });
    var localBtns = [], srcBtns = [];
    for (var p = 0; p < NPROC; p++) {
      (function (pp) {
        localBtns.push(S.button("Event on P" + pp, function () { push({ type: "local", p: pp }); }));
        var b = S.button("P" + pp, function () { pickProcess(pp); }, "sd-secondary");
        b.setAttribute("aria-pressed", "false");
        srcBtns.push(b);
      })(p);
    }
    var fsEv = S.el("fieldset", {}, [S.el("legend", { text: "Local events" }), S.el("div", { class: "sd-controls" }, localBtns.concat([
      S.button("Advance time", function () { push({ type: "tick" }); }, "sd-secondary"),
      S.button("Deliver in-flight messages", flush, "sd-secondary")
    ]))]);
    var fsMsg = S.el("fieldset", {}, [S.el("legend", { text: "Send a message: pick the source process, then the target" }),
      S.el("div", { class: "sd-controls" }, srcBtns.concat([delay.wrap, status]))]);
    var hist = S.el("div", { class: "sd-controls" }, [
      S.button("Undo", function () { if (actions.length) { actions.pop(); selA = selB = null; refresh(); } }, "sd-secondary"),
      S.button("Reset", function () { actions = []; selA = selB = null; refresh(); }, "sd-secondary"),
      S.button("Random history", function () { actions = randomActions(14, NPROC, S.rng(seed)); selA = selB = null; refresh(); }, "sd-secondary"),
      S.button("Reseed", function () { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; actions = randomActions(14, NPROC, S.rng(seed)); selA = selB = null; refresh(); }, "sd-secondary"),
      S.button("Preset: Lamport hides concurrency", function () { actions = PRESET.slice(); selA = selB = null; refresh(true); }, "sd-secondary")
    ]);
    var showLam = S.el("input", { type: "checkbox", checked: true, onchange: function () { draw(); } });
    var showVc = S.el("input", { type: "checkbox", checked: true, onchange: function () { draw(); } });
    hist.appendChild(S.el("label", { class: "lc-check" }, [showLam, "Lamport"]));
    hist.appendChild(S.el("label", { class: "lc-check" }, [showVc, "Vector clocks"]));
    root.appendChild(fsEv);
    root.appendChild(fsMsg);
    root.appendChild(hist);

    var scroll = S.el("div", { class: "lc-scroll" });
    var chart = S.svg("svg", { class: "sd-canvas", role: "group", "aria-label": "Space-time diagram: one horizontal line per process, events as circles, messages as arrows" });
    scroll.appendChild(chart);
    root.appendChild(scroll);

    // ---- compare two events ----
    var pickA = S.el("select", { "aria-label": "Event A", onchange: function () { selA = pickA.value === "" ? null : +pickA.value; draw(); compare(); } });
    var pickB = S.el("select", { "aria-label": "Event B", onchange: function () { selB = pickB.value === "" ? null : +pickB.value; draw(); compare(); } });
    root.appendChild(S.el("div", { class: "sd-controls" }, [
      S.el("span", {}, "Compare (or click two events):"),
      S.el("label", { class: "lc-pick" }, [S.el("span", { class: "lc-sw", style: "border-color:var(--lc-a)" }), "A", pickA]),
      S.el("label", { class: "lc-pick" }, [S.el("span", { class: "lc-sw", style: "border-color:var(--lc-b)" }), "B", pickB])
    ]));
    var result = S.el("div", { class: "lc-result", "aria-live": "polite" });
    root.appendChild(result);
    var orderOut = S.el("p", { class: "lc-sub" });
    root.appendChild(orderOut);
    var table = S.el("table", { class: "sd-table" });
    var details = S.el("details", {}, [S.el("summary", { text: "All events with their clocks" }), table]);
    root.appendChild(details);

    // ---- LWW with skewed clocks ----
    var lww = S.el("fieldset", {}, [S.el("legend", { text: "Last-writer-wins with skewed wall clocks" })]);
    var skew = S.slider("Replica A clock error", { min: -300, max: 300, step: 10, value: 80, format: function (v) { return (v > 0 ? "+" : "") + v + " ms"; } }, lwwUpdate);
    var gap = S.slider("B writes after A by", { min: 5, max: 300, step: 5, value: 50, format: function (v) { return v + " ms"; } }, lwwUpdate);
    var causal = S.el("input", { type: "checkbox", checked: true, onchange: lwwUpdate });
    lww.appendChild(S.el("div", { class: "sd-controls" }, [skew.wrap, gap.wrap, S.el("label", { class: "lc-check" }, [causal, "B read A's value before writing (causally after)"])]));
    var lwwSvg = S.svg("svg", { class: "sd-canvas", viewBox: "0 0 760 150", role: "img", "aria-label": "Two replicas writing the same key, with real time and each replica's clock reading" });
    lww.appendChild(lwwSvg);
    var lwwTable = S.el("table", { class: "sd-table" });
    lww.appendChild(lwwTable);
    var lwwVerdict = S.el("p", { "aria-live": "polite" });
    lww.appendChild(lwwVerdict);
    root.appendChild(lww);

    function push(a) {
      if (actions.length >= MAX_ACTIONS) { status.textContent = "History is full (" + MAX_ACTIONS + " steps). Undo or reset to continue."; return; }
      actions.push(a);
      refresh();
    }
    function flush() {
      var guard = 0;
      while (guard++ < 10 && model && model.msgs.some(function (m) { return m.recv === null; }) && actions.length < MAX_ACTIONS) {
        actions.push({ type: "tick" });
        model = computeClocks(build(actions, NPROC));
      }
      refresh();
    }
    function pickProcess(pp) {
      if (src === null) { src = pp; }
      else if (src === pp) { src = null; }
      else { var from = src; src = null; push({ type: "send", from: from, to: pp, delay: delay.value() }); }
      srcBtns.forEach(function (b, i) { b.setAttribute("aria-pressed", String(i === src)); });
      status.textContent = src === null ? "Pick the source process." : "Source P" + src + ": now pick the target (or P" + src + " again to cancel).";
    }
    function selectEvent(id) {
      if (lastPick === "B") { selA = id; lastPick = "A"; } else { selB = id; lastPick = "B"; }
      if (selA === selB) selB = null;
      syncPickers(); draw(); compare();
    }

    function refresh(presetPick) {
      model = computeClocks(build(actions, NPROC));
      if (presetPick) {
        var byName = {};
        model.events.forEach(function (e) { byName[e.name] = e.id; });
        selA = byName.a4 !== undefined ? byName.a4 : null;
        selB = byName.c3 !== undefined ? byName.c3 : null;
        lastPick = "B";
      }
      if (selA !== null && selA >= model.events.length) selA = null;
      if (selB !== null && selB >= model.events.length) selB = null;
      syncPickers();
      draw();
      compare();
      if (src === null) status.textContent = "Pick the source process.";
    }

    function syncPickers() {
      [pickA, pickB].forEach(function (sel, i) {
        while (sel.firstChild) sel.removeChild(sel.firstChild);
        sel.appendChild(S.el("option", { value: "", text: "—" }));
        model.events.forEach(function (e) { sel.appendChild(S.el("option", { value: String(e.id), text: e.name + " (" + e.kind + " on P" + e.p + ")" })); });
        var v = i === 0 ? selA : selB;
        sel.value = v === null ? "" : String(v);
      });
    }

    function draw() {
      while (chart.firstChild) chart.removeChild(chart.firstChild);
      var maxT = Math.max(12, model.now + 1);
      model.msgs.forEach(function (m) { if (m.arriveAt + 1 > maxT) maxT = m.arriveAt + 1; });
      var LEFT = 44, RIGHT = 20, STEP = 46, W = Math.max(760, LEFT + RIGHT + maxT * STEP), LANE = 96, TOP = 46, H = TOP + LANE * (NPROC - 1) + 74;
      chart.setAttribute("viewBox", "0 0 " + W + " " + H);
      chart.style.minWidth = W > 760 ? Math.round(W * 0.8) + "px" : "";
      var x = function (t) { return LEFT + t / maxT * (W - LEFT - RIGHT); };
      var y = function (p) { return TOP + p * LANE; };
      chart.appendChild(S.svg("defs", {}, [S.svg("marker", { id: markerId, viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto-start-reverse" },
        [S.svg("path", { d: "M0 0L10 5L0 10z", class: "lc-arrow" })])]));
      for (var t = 0; t <= maxT; t += (maxT > 24 ? 2 : 1)) {
        chart.appendChild(S.svg("text", { x: x(t), y: H - 6, "text-anchor": "middle", class: "lc-tick", text: String(t) }));
      }
      chart.appendChild(S.svg("line", { x1: x(model.now), x2: x(model.now), y1: TOP - 30, y2: H - 18, class: "lc-now" }));
      chart.appendChild(S.svg("text", { x: x(model.now) + 3, y: TOP - 32, class: "lc-tick", text: "now (t=" + model.now + ")" }));
      for (var pp = 0; pp < NPROC; pp++) {
        chart.appendChild(S.svg("line", { x1: LEFT - 6, x2: W - RIGHT, y1: y(pp), y2: y(pp), class: "lc-lane" }));
        chart.appendChild(S.svg("text", { x: 4, y: y(pp) + 4, class: "lc-pname", text: "P" + pp }));
      }
      // offset events that share a (process, tick) slot
      var slot = {}, pos = {};
      model.events.forEach(function (e) {
        var key = e.p + ":" + e.t, k = slot[key] || 0;
        slot[key] = k + 1;
        pos[e.id] = { x: x(e.t) + k * 18, y: y(e.p) };
      });
      model.msgs.forEach(function (m) {
        var a = pos[m.send];
        if (m.recv !== null) {
          var b = pos[m.recv];
          chart.appendChild(S.svg("line", { x1: a.x, y1: a.y, x2: b.x - (b.x - a.x) * 9 / Math.hypot(b.x - a.x, b.y - a.y), y2: b.y - (b.y - a.y) * 9 / Math.hypot(b.x - a.x, b.y - a.y), class: "lc-msg", "marker-end": "url(#" + markerId + ")" }));
        } else {
          chart.appendChild(S.svg("line", { x1: a.x, y1: a.y, x2: x(m.arriveAt), y2: y(m.to), class: "lc-fly", "marker-end": "url(#" + markerId + ")" }));
        }
      });
      var past = {};
      if (selB !== null) model.events.forEach(function (e) { if (relation(e, model.events[selB]) === "before") past[e.id] = true; });
      model.events.forEach(function (e) {
        var ps = pos[e.id];
        var cls = "lc-ev " + e.kind + (e.id === selA ? " selA" : (e.id === selB ? " selB" : (past[e.id] ? " past" : "")));
        var g = S.svg("g", { class: "lc-evg", tabindex: "0", role: "button",
          "aria-label": e.name + ", " + e.kind + " on P" + e.p + ", Lamport " + e.lamport + ", vector " + e.vc.join(",") });
        g.appendChild(S.svg("circle", { cx: ps.x, cy: ps.y, r: 10, class: cls }));
        g.appendChild(S.svg("text", { x: ps.x, y: ps.y + 3, "text-anchor": "middle", class: "lc-name", text: e.name }));
        var up = (e.n % 2) === 0 ? 14 : 0;
        if (showLam.checked) g.appendChild(S.svg("text", { x: ps.x, y: ps.y - 15 - up, "text-anchor": "middle", class: "lc-lam", text: "L" + e.lamport }));
        if (showVc.checked) g.appendChild(S.svg("text", { x: ps.x, y: ps.y + 23 + up, "text-anchor": "middle", class: "lc-vc", text: "[" + e.vc.join(",") + "]" }));
        g.addEventListener("click", function () { selectEvent(e.id); });
        g.addEventListener("keydown", function (ev) { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); selectEvent(e.id); } });
        chart.appendChild(g);
      });
      if (!model.events.length) {
        chart.appendChild(S.svg("text", { x: W / 2, y: TOP + LANE, "text-anchor": "middle", class: "lc-tick", text: "No events yet: add a local event or send a message." }));
      }
      // table
      while (table.firstChild) table.removeChild(table.firstChild);
      table.appendChild(S.el("thead", {}, S.el("tr", {}, ["Event", "Process", "Kind", "Real time", "Lamport", "Vector clock"].map(function (h) { return S.el("th", { text: h }); }))));
      var tb = S.el("tbody");
      model.events.forEach(function (e) {
        var kind = e.kind === "send" ? "send m" + e.msg + " → P" + model.msgs[e.msg].to : (e.kind === "recv" ? "receive m" + e.msg + " from P" + model.msgs[e.msg].from : "local");
        tb.appendChild(S.el("tr", {}, [S.el("td", { text: e.name }), S.el("td", { text: "P" + e.p }), S.el("td", { text: kind }), S.el("td", { text: String(e.t) }),
          S.el("td", { text: String(e.lamport) }), S.el("td", { class: "lc-mono", text: "[" + e.vc.join(", ") + "]" })]));
      });
      table.appendChild(tb);
      var ord = lamportOrder(model.events);
      orderOut.textContent = ord.length ? "Lamport total order (timestamp, then process id): " + ord.map(function (e) { return e.name; }).join(" → ") +
        ". It respects every causal arrow but also orders events that are actually concurrent." : "";
    }

    function compare() {
      while (result.firstChild) result.removeChild(result.firstChild);
      if (selA === null || selB === null) {
        result.appendChild(S.el("p", { text: "Pick two events (A and B) to compare what Lamport timestamps and vector clocks can tell you." }));
        return;
      }
      var a = model.events[selA], b = model.events[selB], rel = relation(a, b), lv = lamportView(a, b);
      var vtxt = "Vector clocks: " + a.name + " [" + a.vc.join(",") + "] vs " + b.name + " [" + b.vc.join(",") + "] → ";
      if (rel === "before") vtxt += a.name + " happened before " + b.name + " (every entry ≤, at least one <).";
      else if (rel === "after") vtxt += b.name + " happened before " + a.name + " (every entry ≤, at least one <).";
      else vtxt += "concurrent: each has an entry larger than the other's, so neither could have influenced the other.";
      var ltxt = "Lamport: L(" + a.name + ") = " + a.lamport + ", L(" + b.name + ") = " + b.lamport + " → ";
      if (lv === "concurrent") ltxt += "equal timestamps, so they cannot be causally related (that is the only case Lamport detects).";
      else {
        var first = lv === "maybe-before" ? a : b, second = lv === "maybe-before" ? b : a;
        ltxt += "the total order puts " + first.name + " first. That is consistent with " + first.name + " → " + second.name + ", but does not prove it.";
      }
      var concl, cls;
      var lamSaysOrder = lv === "maybe-before" || lv === "maybe-after";
      if (rel === "concurrent" && lamSaysOrder) { concl = "Lamport ordering implies an order that does not exist: these events are concurrent. Only vector clocks reveal it."; cls = "sd-bad"; }
      else if (rel === "concurrent") { concl = "Concurrent, and the equal Lamport timestamps happen to show it."; cls = "sd-warn"; }
      else { concl = "Causally related: Lamport order and vector clocks agree (if a → b then L(a) < L(b) always holds)."; cls = "sd-ok"; }
      result.appendChild(S.el("p", { text: vtxt }));
      result.appendChild(S.el("p", { text: ltxt }));
      result.appendChild(S.el("p", { class: cls, text: concl }));
    }

    function lwwUpdate() {
      var o = { skewA: skew.value(), skewB: 0, gap: gap.value(), causal: !!causal.checked };
      var r = lwwScenario(o);
      while (lwwSvg.firstChild) lwwSvg.removeChild(lwwSvg.firstChild);
      var x0 = 120, span = 520, tMin = 1000 - 40, tMax = 1000 + 340;
      var x = function (t) { return x0 + (t - tMin) / (tMax - tMin) * span; };
      var yA = 40, yB = 110;
      lwwSvg.appendChild(S.svg("defs", {}, [S.svg("marker", { id: markerId + "-l", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto" },
        [S.svg("path", { d: "M0 0L10 5L0 10z", class: "lc-arrow" })])]));
      [["Replica A", yA], ["Replica B", yB]].forEach(function (row) {
        lwwSvg.appendChild(S.svg("line", { x1: x0 - 10, x2: x0 + span + 10, y1: row[1], y2: row[1], class: "lc-lane" }));
        lwwSvg.appendChild(S.svg("text", { x: 8, y: row[1] + 4, class: "lc-pname", text: row[0] }));
      });
      if (o.causal) lwwSvg.appendChild(S.svg("line", { x1: x(r.realA), y1: yA, x2: x(r.realA + 3) , y2: yB - 10, class: "lc-msg", "marker-end": "url(#" + markerId + "-l)" }));
      var wA = r.wall === "A", wB = r.wall === "B";
      lwwSvg.appendChild(S.svg("circle", { cx: x(r.realA), cy: yA, r: 9, class: "lc-ev" + (wA ? " selA" : "") }));
      lwwSvg.appendChild(S.svg("circle", { cx: x(r.realB), cy: yB, r: 9, class: "lc-ev" + (wB ? " selA" : "") }));
      lwwSvg.appendChild(S.svg("text", { x: x(r.realA) + 13, y: yA - 10, class: "lc-vc", text: "x = \"A\" at real 0 ms, A's clock reads " + (r.wallA - 1000) + " ms" }));
      lwwSvg.appendChild(S.svg("text", { x: x(r.realB) + 13, y: yB + 24, class: "lc-vc", text: "x = \"B\" at real " + o.gap + " ms, B's clock reads " + (r.wallB - 1000) + " ms" }));
      lwwSvg.appendChild(S.svg("text", { x: x0, y: 140, class: "lc-tick", text: "real time →   (highlighted write = the one wall-clock LWW keeps)" }));

      while (lwwTable.firstChild) lwwTable.removeChild(lwwTable.firstChild);
      lwwTable.appendChild(S.el("thead", {}, S.el("tr", {}, ["Conflict resolution", "A's write stamp", "B's write stamp", "Surviving value", "Correct?"].map(function (h) { return S.el("th", { text: h }); }))));
      var tb = S.el("tbody");
      function row(name, sa, sb, win) {
        var ok = r.correct === "B" ? win === "B" : win === "both";
        var winTxt = win === "both" ? "both kept as siblings (conflict surfaced)" : "x = \"" + win + "\"";
        var verdict = ok ? "yes" : (r.correct === "B" ? "no: B's causally later update is lost" : "silently dropped " + (win === "A" ? "B" : "A") + "'s concurrent write");
        tb.appendChild(S.el("tr", {}, [S.el("td", { text: name }), S.el("td", { class: "lc-mono", text: sa }), S.el("td", { class: "lc-mono", text: sb }),
          S.el("td", { text: winTxt }), S.el("td", { class: ok ? "sd-ok" : (r.correct === "B" ? "sd-bad" : "sd-warn"), text: verdict })]));
      }
      row("LWW on wall-clock time", (r.wallA - 1000) + " ms", (r.wallB - 1000) + " ms", r.wall);
      row("LWW on Lamport timestamp (tie → replica id)", String(r.lamportA), String(r.lamportB), r.lamport);
      row("LWW on hybrid logical clock", "(" + (r.hlcA.l - 1000) + ", " + r.hlcA.c + ")", "(" + (r.hlcB.l - 1000) + ", " + r.hlcB.c + ")", r.hlc);
      row("Version vectors", "[" + r.vvA.join(",") + "]", "[" + r.vvB.join(",") + "]", r.vector);
      lwwTable.appendChild(tb);
      if (r.lostUpdate) {
        lwwVerdict.className = "sd-bad";
        lwwVerdict.textContent = "Lost update: B wrote " + o.gap + " ms after reading A's value, but A's clock is " + o.skewA + " ms fast, so A's older write carries the larger timestamp and wins. Any skew larger than the gap between causally related writes loses data.";
      } else if (o.causal) {
        lwwVerdict.className = "sd-ok";
        lwwVerdict.textContent = "No loss this time: the clock error (" + o.skewA + " ms) is smaller than the gap between the writes (" + o.gap + " ms). Increase A's clock error past the gap to lose B's update.";
      } else {
        lwwVerdict.className = "sd-warn";
        lwwVerdict.textContent = "The writes are concurrent: neither replica saw the other. Every LWW variant silently keeps one value; only version vectors detect the conflict and hand both values to the application (or a CRDT) to merge.";
      }
    }

    refresh(true);
    lwwUpdate();
  });
})();
