/* Lab: CRDT playground. Three replicas, partitions, anti-entropy sync, and five data types
   (G-Counter, PN-Counter, LWW-Register, OR-Set, 2P-Set) next to a naive last-writer-wins counter.
   Pure logic lives between CORE-BEGIN / CORE-END so it can be tested in Node. */
(function () {
  "use strict";

  /* CORE-BEGIN */
  var REPLICAS = ["A", "B", "C"];
  var PAIRS = [["A", "B"], ["B", "C"], ["A", "C"]];

  function clone(x) { return JSON.parse(JSON.stringify(x)); }
  // Canonical JSON (sorted keys) so equal states compare equal as strings.
  function canon(x) {
    if (x === null || typeof x !== "object") return JSON.stringify(x);
    if (Array.isArray(x)) return "[" + x.map(canon).join(",") + "]";
    return "{" + Object.keys(x).sort().map(function (k) { return JSON.stringify(k) + ":" + canon(x[k]); }).join(",") + "}";
  }
  function zeros() { var o = {}; REPLICAS.forEach(function (r) { o[r] = 0; }); return o; }
  function vmax(a, b) { var o = {}; REPLICAS.forEach(function (r) { o[r] = Math.max(a[r] || 0, b[r] || 0); }); return o; }
  function vsum(v) { var s = 0; REPLICAS.forEach(function (r) { s += v[r] || 0; }); return s; }
  function union(a, b) { var o = {}; Object.keys(a).forEach(function (k) { o[k] = 1; }); Object.keys(b).forEach(function (k) { o[k] = 1; }); return o; }
  // LWW order: timestamp, then replica id, then value (a total order, so max is a join)
  function lwwLess(a, b) {
    if (a.ts === null) return b.ts !== null;
    if (b.ts === null) return false;
    if (a.ts !== b.ts) return a.ts < b.ts;
    if (a.node !== b.node) return a.node < b.node;
    return String(a.v) < String(b.v);
  }
  function lwwMax(a, b) { return lwwLess(a, b) ? clone(b) : clone(a); }

  // Every type: init(), apply(state, op, ctx) -> new state, merge(a, b) -> new state, value(state).
  // ctx: {r: replica id, ts: that replica's clock reading, real: true time}
  var TYPES = {
    gcounter: {
      name: "G-Counter",
      init: function () { return { p: zeros() }; },
      apply: function (s, op, ctx) { var n = clone(s); if (op.op === "inc") n.p[ctx.r]++; return n; },
      merge: function (a, b) { return { p: vmax(a.p, b.p) }; },
      value: function (s) { return vsum(s.p); }
    },
    pncounter: {
      name: "PN-Counter",
      init: function () { return { p: zeros(), n: zeros() }; },
      apply: function (s, op, ctx) { var n = clone(s); if (op.op === "inc") n.p[ctx.r]++; else if (op.op === "dec") n.n[ctx.r]++; return n; },
      merge: function (a, b) { return { p: vmax(a.p, b.p), n: vmax(a.n, b.n) }; },
      value: function (s) { return vsum(s.p) - vsum(s.n); }
    },
    lww: {
      name: "LWW-Register",
      init: function () { return { v: null, ts: null, node: null, real: null }; },
      apply: function (s, op, ctx) { return op.op === "set" ? { v: op.arg, ts: ctx.ts, node: ctx.r, real: ctx.real } : clone(s); },
      merge: function (a, b) { return lwwMax(a, b); },
      value: function (s) { return s.v; }
    },
    orset: {
      name: "OR-Set (add-wins)",
      init: function () { return { adds: {}, tombs: {}, ctr: zeros() }; },
      apply: function (s, op, ctx) {
        var n = clone(s);
        if (op.op === "add") {
          n.ctr[ctx.r]++;
          var tag = ctx.r + n.ctr[ctx.r];
          (n.adds[op.arg] = n.adds[op.arg] || {})[tag] = 1;
        } else if (op.op === "remove") {
          // remove only the tags this replica has observed; concurrent adds elsewhere carry new tags and survive
          Object.keys(n.adds[op.arg] || {}).forEach(function (t) { n.tombs[t] = 1; });
        }
        return n;
      },
      merge: function (a, b) {
        var adds = {};
        Object.keys(a.adds).concat(Object.keys(b.adds)).forEach(function (e) { adds[e] = union(a.adds[e] || {}, b.adds[e] || {}); });
        return { adds: adds, tombs: union(a.tombs, b.tombs), ctr: vmax(a.ctr, b.ctr) };
      },
      value: function (s) {
        return Object.keys(s.adds).filter(function (e) { return Object.keys(s.adds[e]).some(function (t) { return !s.tombs[t]; }); }).sort();
      }
    },
    twopset: {
      name: "2P-Set (remove wins forever)",
      init: function () { return { a: {}, r: {} }; },
      apply: function (s, op) {
        var n = clone(s);
        if (op.op === "add") n.a[op.arg] = 1;
        else if (op.op === "remove" && n.a[op.arg]) n.r[op.arg] = 1;   // can only remove what you have seen added
        return n;
      },
      merge: function (a, b) { return { a: union(a.a, b.a), r: union(a.r, b.r) }; },
      value: function (s) { return Object.keys(s.a).filter(function (e) { return !s.r[e]; }).sort(); }
    },
    // Not a CRDT for counting: an integer register with last-writer-wins merge. Merging is still a join
    // (it converges), but concurrent increments overwrite each other.
    naive: {
      name: "Naive counter (LWW integer)",
      init: function () { return { v: 0, ts: null, node: null, real: null }; },
      apply: function (s, op, ctx) {
        if (op.op === "inc" || op.op === "dec") return { v: s.v + (op.op === "inc" ? 1 : -1), ts: ctx.ts, node: ctx.r, real: ctx.real };
        return clone(s);
      },
      merge: function (a, b) { return lwwMax(a, b); },
      value: function (s) { return s.v; }
    }
  };

  // A playground: three replicas of one type, plus a naive counter that sees the same counter operations.
  function Playground(type) {
    this.type = type;
    this.T = TYPES[type];
    this.now = 0;
    this.skew = zeros();
    this.links = { AB: true, BC: true, AC: true };
    this.s = {}; this.naive = {};
    var self = this;
    REPLICAS.forEach(function (r) { self.s[r] = self.T.init(); self.naive[r] = TYPES.naive.init(); });
    this.incs = 0; this.decs = 0; this.ops = 0;
  }
  Playground.prototype.linkKey = function (x, y) { return [x, y].sort().join(""); };
  Playground.prototype.connected = function (x, y) { return !!this.links[this.linkKey(x, y)]; };
  Playground.prototype.setLink = function (x, y, up) { this.links[this.linkKey(x, y)] = !!up; };
  Playground.prototype.local = function (r, op, arg) {
    this.now++;
    var ctx = { r: r, ts: this.now + (this.skew[r] || 0), real: this.now }, o = { op: op, arg: arg };
    this.s[r] = this.T.apply(this.s[r], o, ctx);
    if (op === "inc" || op === "dec") {
      this.naive[r] = TYPES.naive.apply(this.naive[r], o, ctx);
      if (op === "inc") this.incs++; else this.decs++;
    }
    this.ops++;
    return ctx;
  };
  // Anti-entropy over the links that are up: exchange and merge states until nothing changes.
  Playground.prototype.sync = function () {
    var self = this, changed = true, exchanges = 0;
    for (var pass = 0; pass < 4 && changed; pass++) {
      changed = false;
      PAIRS.forEach(function (p) {
        if (!self.connected(p[0], p[1])) return;
        var x = p[0], y = p[1], m = self.T.merge(self.s[x], self.s[y]), mn = TYPES.naive.merge(self.naive[x], self.naive[y]);
        if (canon(m) !== canon(self.s[x]) || canon(m) !== canon(self.s[y]) || canon(mn) !== canon(self.naive[x]) || canon(mn) !== canon(self.naive[y])) changed = true;
        self.s[x] = m; self.s[y] = clone(m); self.naive[x] = mn; self.naive[y] = clone(mn);
        exchanges++;
      });
    }
    return exchanges;
  };
  Playground.prototype.converged = function () {
    var a = canon(this.s.A);
    return canon(this.s.B) === a && canon(this.s.C) === a;
  };
  Playground.prototype.values = function () { var self = this, o = {}; REPLICAS.forEach(function (r) { o[r] = self.T.value(self.s[r]); }); return o; };
  // Run an action: {op: "inc"|"dec"|"set"|"add"|"remove", r, arg} | {op: "link", a, b, up} | {op: "sync"} | {op: "skew", r, value} | {op: "heal"}
  Playground.prototype.run = function (act) {
    if (act.op === "sync") return this.sync();
    if (act.op === "link") return this.setLink(act.a, act.b, act.up);
    if (act.op === "heal") { this.links = { AB: true, BC: true, AC: true }; return null; }
    if (act.op === "skew") { this.skew[act.r] = act.value; return null; }
    return this.local(act.r, act.op, act.arg);
  };

  var ELEMS = ["apple", "banana", "cherry"];
  // Random action sequence for a type (used by "Random burst" and by the tests).
  function randomActions(type, n, rand) {
    var out = [];
    for (var i = 0; i < n; i++) {
      var x = rand(), r = REPLICAS[Math.floor(rand() * 3)];
      if (x < 0.12) { var p = PAIRS[Math.floor(rand() * 3)]; out.push({ op: "link", a: p[0], b: p[1], up: rand() < 0.5 }); continue; }
      if (x < 0.22) { out.push({ op: "sync" }); continue; }
      if (type === "gcounter") out.push({ op: "inc", r: r });
      else if (type === "pncounter") out.push({ op: rand() < 0.7 ? "inc" : "dec", r: r });
      else if (type === "lww") out.push({ op: "set", r: r, arg: r + i });
      else out.push({ op: rand() < 0.6 ? "add" : "remove", r: r, arg: ELEMS[Math.floor(rand() * ELEMS.length)] });
    }
    return out;
  }

  // Guided scenarios: each is a list of actions that sets up the interesting case for a type.
  var SCENARIOS = {
    gcounter: { label: "Partitioned increments", acts: [
      { op: "link", a: "A", b: "B", up: false }, { op: "link", a: "B", b: "C", up: false }, { op: "link", a: "A", b: "C", up: false },
      { op: "inc", r: "A" }, { op: "inc", r: "A" }, { op: "inc", r: "A" }, { op: "inc", r: "B" }, { op: "inc", r: "B" }, { op: "inc", r: "C" }] },
    pncounter: { label: "Partitioned increments and decrements", acts: [
      { op: "link", a: "A", b: "B", up: false }, { op: "link", a: "B", b: "C", up: false }, { op: "link", a: "A", b: "C", up: false },
      { op: "inc", r: "A" }, { op: "inc", r: "A" }, { op: "inc", r: "A" }, { op: "dec", r: "B" }, { op: "inc", r: "C" }, { op: "inc", r: "C" }] },
    lww: { label: "Fast clock wins", acts: [
      { op: "skew", r: "A", value: 5 }, { op: "set", r: "A", arg: "A1" }, { op: "sync" }, { op: "inc_now" }, { op: "set", r: "B", arg: "B1" }] },
    orset: { label: "Concurrent add and remove", acts: [
      { op: "add", r: "A", arg: "apple" }, { op: "sync" }, { op: "link", a: "A", b: "B", up: false }, { op: "link", a: "A", b: "C", up: false },
      { op: "remove", r: "A", arg: "apple" }, { op: "add", r: "B", arg: "apple" }] },
    twopset: { label: "Remove, then add again", acts: [
      { op: "add", r: "A", arg: "apple" }, { op: "sync" }, { op: "remove", r: "B", arg: "apple" }, { op: "sync" }, { op: "add", r: "C", arg: "apple" }] }
  };
  function runScenario(pg, type) {
    SCENARIOS[type].acts.forEach(function (a) { if (a.op === "inc_now") pg.now++; else pg.run(a); });
  }
  /* CORE-END */

  if (typeof window === "undefined" || !window.SDLab) return;
  var S = window.SDLab;

  S.onReady("lab-crdt", function (root) {
    var ID = "#lab-crdt";
    S.injectStyle("sd-style-crdt", [
      ID + "{--cr-a:var(--md-primary-fg-color);--cr-b:#e65100;--cr-c:#2e7d32;--cr-cut:#c62828;}",
      "[data-md-color-scheme='slate'] " + ID + "{--cr-a:#9fa8da;--cr-b:#ffb74d;--cr-c:#81c784;--cr-cut:#ef9a9a;}",
      ID + " fieldset{border:1px solid var(--md-default-fg-color--lightest);border-radius:8px;margin:0 0 .6rem;padding:.4rem .7rem;}",
      ID + " legend{font-weight:600;padding:0 .3rem;}",
      ID + " svg text{font-family:var(--md-code-font-family);}",
      ID + " .cr-net{display:flex;flex-wrap:wrap;gap:1rem;align-items:center;}",
      ID + " .cr-net svg{flex:0 0 220px;max-width:220px;}",
      ID + " .cr-link{stroke:var(--md-default-fg-color);stroke-opacity:.6;stroke-width:3;}",
      ID + " .cr-link.cut{stroke:var(--cr-cut);stroke-opacity:1;stroke-dasharray:6 5;}",
      ID + " .cr-node{stroke:var(--md-default-bg-color);stroke-width:2;}",
      ID + " .cr-nlabel{fill:#fff;font-size:15px;font-weight:700;text-anchor:middle;pointer-events:none;}",
      "[data-md-color-scheme='slate'] " + ID + " .cr-nlabel{fill:var(--md-default-bg-color);}",
      ID + " .cr-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:.6rem;margin:.6rem 0;}",
      ID + " .cr-card{border:2px solid var(--md-default-fg-color--lightest);border-radius:8px;padding:.5rem .6rem;background:var(--md-default-bg-color);}",
      ID + " .cr-card h4{margin:0 0 .3rem;}",
      ID + " .cr-val{font-size:1.05rem;font-weight:700;font-family:var(--md-code-font-family);margin:.2rem 0;word-break:break-word;}",
      ID + " .cr-state{font-family:var(--md-code-font-family);font-size:.62rem;white-space:pre-wrap;word-break:break-word;opacity:.9;margin:.3rem 0;}",
      ID + " .cr-ops{display:flex;flex-wrap:wrap;gap:.3rem;}",
      ID + " .cr-naive{border-top:1px dashed var(--md-default-fg-color--lighter);margin-top:.4rem;padding-top:.3rem;}",
      ID + " .cr-dead{text-decoration:line-through;opacity:.55;}",
      ID + " .cr-verdict{border-left:4px solid var(--md-default-fg-color--lighter);padding:.35rem .7rem;margin:.5rem 0;background:var(--md-default-bg-color);border-radius:4px;}",
      ID + " .cr-verdict p{margin:.2rem 0;}",
      ID + " .cr-note{opacity:.8;font-size:.65rem;}",
      ID + " .sd-btn[aria-pressed='false']{background:transparent;color:var(--cr-cut);border-color:var(--cr-cut);}",
      ID + " .cr-check{display:inline-flex;gap:.35rem;align-items:center;}"
    ].join("\n"));
    var COLORS = { A: "var(--cr-a)", B: "var(--cr-b)", C: "var(--cr-c)" };

    var pg = null, seed = 21, rand = S.rng(seed), writeNo = { A: 0, B: 0, C: 0 }, log = [];

    var typeSel = S.el("select", { "aria-label": "Data type", onchange: function () { reset(); } },
      ["gcounter", "pncounter", "lww", "orset", "twopset"].map(function (t) { return S.el("option", { value: t, text: TYPES[t].name }); }));
    var scenBtn = S.button("Run scenario", function () { reset(true); }, "sd-secondary");
    root.appendChild(S.el("div", { class: "sd-controls" }, [
      S.el("label", { class: "cr-check" }, ["Data type ", typeSel]), scenBtn,
      S.button("Random burst (12 ops)", function () { randomActions(typeSel.value, 12, rand).forEach(function (a) { act(a, true); }); render(); }, "sd-secondary"),
      S.button("Reset", function () { reset(); }, "sd-secondary")
    ]));

    // network
    var net = S.svg("svg", { viewBox: "0 0 220 170", class: "sd-canvas", role: "img", "aria-label": "Three replicas and the links between them; dashed red links are partitioned" });
    var linkBtns = {};
    var linkBox = S.el("div", { class: "sd-controls" });
    [["A", "B"], ["B", "C"], ["A", "C"]].forEach(function (p) {
      var b = S.button(p[0] + "–" + p[1] + " connected", function () { act({ op: "link", a: p[0], b: p[1], up: !pg.connected(p[0], p[1]) }); });
      linkBtns[p[0] + p[1]] = b;
      linkBox.appendChild(b);
    });
    var autoCb = S.el("input", { type: "checkbox" });
    var netCtl = S.el("div", {}, [linkBox, S.el("div", { class: "sd-controls" }, [
      S.button("Sync now", function () { act({ op: "sync" }); }),
      S.button("Heal all partitions", function () { act({ op: "heal" }); }, "sd-secondary"),
      S.el("label", { class: "cr-check" }, [autoCb, "Sync after every operation"])
    ])]);
    root.appendChild(S.el("fieldset", {}, [S.el("legend", { text: "Network" }), S.el("div", { class: "cr-net" }, [net, netCtl])]));

    var skewFs = S.el("fieldset", {}, [S.el("legend", { text: "Clock skew (used by LWW timestamps: the LWW-Register and the naive counter)" })]);
    var skews = {};
    var skewRow = S.el("div", { class: "sd-controls" });
    ["A", "B", "C"].forEach(function (r) {
      skews[r] = S.slider(r + "'s clock", { min: -5, max: 5, step: 1, value: 0, format: function (v) { return (v > 0 ? "+" : "") + v + " s"; } }, function (v) { pg.skew[r] = v; render(); });
      skewRow.appendChild(skews[r].wrap);
    });
    skewFs.appendChild(skewRow);
    root.appendChild(skewFs);

    var cards = S.el("div", { class: "cr-cards" });
    root.appendChild(cards);
    var verdict = S.el("div", { class: "cr-verdict", "aria-live": "polite" });
    root.appendChild(verdict);
    var logBox = S.el("div", { class: "sd-log", "aria-label": "Operation log" });
    root.appendChild(S.el("details", {}, [S.el("summary", { text: "Operation log" }), logBox]));

    // per-replica cards
    var cardParts = {};
    ["A", "B", "C"].forEach(function (r) {
      var val = S.el("div", { class: "cr-val" }), state = S.el("div", { class: "cr-state" }), ops = S.el("div", { class: "cr-ops" });
      var naive = S.el("div", { class: "cr-naive" });
      var elemSel = S.el("select", { "aria-label": "Element for replica " + r }, ELEMS.map(function (e) { return S.el("option", { value: e, text: e }); }));
      var card = S.el("div", { class: "cr-card", style: "border-color:" + COLORS[r] }, [S.el("h4", { text: "Replica " + r, style: "color:" + COLORS[r] }), ops, val, state, naive]);
      cardParts[r] = { card: card, val: val, state: state, ops: ops, naive: naive, elemSel: elemSel };
      cards.appendChild(card);
    });

    function buildOps() {
      var t = typeSel.value;
      ["A", "B", "C"].forEach(function (r) {
        var ops = cardParts[r].ops;
        while (ops.firstChild) ops.removeChild(ops.firstChild);
        if (t === "gcounter" || t === "pncounter") {
          ops.appendChild(S.button("+1", function () { act({ op: "inc", r: r }); }));
          if (t === "pncounter") ops.appendChild(S.button("−1", function () { act({ op: "dec", r: r }); }));
        } else if (t === "lww") {
          ops.appendChild(S.button("Write", function () { writeNo[r]++; act({ op: "set", r: r, arg: r + writeNo[r] }); }));
        } else {
          ops.appendChild(cardParts[r].elemSel);
          ops.appendChild(S.button("Add", function () { act({ op: "add", r: r, arg: cardParts[r].elemSel.value }); }));
          ops.appendChild(S.button("Remove", function () { act({ op: "remove", r: r, arg: cardParts[r].elemSel.value }); }, "sd-secondary"));
        }
      });
      skewFs.style.display = (t === "gcounter" || t === "pncounter" || t === "lww") ? "" : "none";
    }

    function reset(scenario) {
      pg = new Playground(typeSel.value);
      writeNo = { A: 0, B: 0, C: 0 }; log = []; rand = S.rng(seed);
      ["A", "B", "C"].forEach(function (r) { skews[r].set(0); });
      buildOps();
      if (scenario) {
        SCENARIOS[typeSel.value].acts.forEach(function (a) {
          if (a.op === "inc_now") { pg.now++; return; }
          if (a.op === "set") writeNo[a.r]++;
          act(a, true, true);
        });
        ["A", "B", "C"].forEach(function (r) { skews[r].set(pg.skew[r]); });
        log.push("— scenario \"" + SCENARIOS[typeSel.value].label + "\" loaded —");
      }
      render();
    }

    function describe(a, ctx) {
      if (a.op === "sync") return "sync over connected links";
      if (a.op === "heal") return "all links healed";
      if (a.op === "link") return a.a + "–" + a.b + (a.up ? " reconnected" : " partitioned");
      if (a.op === "skew") return a.r + "'s clock set to " + (a.value > 0 ? "+" : "") + a.value + " s";
      var what = a.op === "inc" ? "+1" : a.op === "dec" ? "−1" : a.op === "set" ? "write \"" + a.arg + "\"" : a.op + " " + a.arg;
      return "t=" + ctx.real + " " + a.r + ": " + what + (typeSel.value === "lww" || a.op === "inc" || a.op === "dec" ? " (timestamp " + ctx.ts + ")" : "");
    }
    function act(a, noRender, noAuto) {
      var res = pg.run(a);
      log.push(describe(a, res));
      if (autoCb.checked && !noAuto && a.op !== "sync" && a.op !== "link") { pg.sync(); log.push("auto-sync"); }
      if (!noRender) render();
    }

    function vec(v) { return "[" + ["A", "B", "C"].map(function (r) { return r + ":" + v[r]; }).join(", ") + "]"; }
    function fmtVal(v) { return Array.isArray(v) ? "{" + v.join(", ") + "}" : (v === null ? "(empty)" : String(v)); }
    function stateText(s) {
      var t = typeSel.value;
      if (t === "gcounter") return "P = " + vec(s.p);
      if (t === "pncounter") return "P = " + vec(s.p) + "\nN = " + vec(s.n);
      if (t === "lww") return s.ts === null ? "no write yet" : "value \"" + s.v + "\"\ntimestamp " + s.ts + " from " + s.node + "'s clock\n(written at true time t=" + s.real + ")";
      if (t === "twopset") return "added   = {" + Object.keys(s.a).sort().join(", ") + "}\nremoved = {" + Object.keys(s.r).sort().join(", ") + "}";
      return null;
    }
    function orsetNode(s) {
      var wrap = S.el("div", {});
      var elems = Object.keys(s.adds).sort();
      if (!elems.length) wrap.appendChild(S.el("div", { text: "no adds yet" }));
      elems.forEach(function (e) {
        var line = S.el("div", {}, [e + ": {"]);
        Object.keys(s.adds[e]).sort().forEach(function (tag, i) {
          if (i) line.appendChild(document.createTextNode(", "));
          line.appendChild(S.el("span", { class: s.tombs[tag] ? "cr-dead" : null, text: tag }));
        });
        line.appendChild(document.createTextNode("}"));
        wrap.appendChild(line);
      });
      wrap.appendChild(S.el("div", { text: "tombstoned tags: " + Object.keys(s.tombs).length + "   counters " + vec(s.ctr) }));
      return wrap;
    }

    function drawNet() {
      while (net.firstChild) net.removeChild(net.firstChild);
      var P = { A: [110, 30], B: [30, 145], C: [190, 145] };
      [["A", "B"], ["B", "C"], ["A", "C"]].forEach(function (p) {
        var up = pg.connected(p[0], p[1]);
        net.appendChild(S.svg("line", { x1: P[p[0]][0], y1: P[p[0]][1], x2: P[p[1]][0], y2: P[p[1]][1], class: "cr-link" + (up ? "" : " cut") }));
        var b = linkBtns[p[0] + p[1]];
        b.textContent = p[0] + "–" + p[1] + (up ? " connected" : " partitioned");
        b.setAttribute("aria-pressed", String(up));
      });
      ["A", "B", "C"].forEach(function (r) {
        net.appendChild(S.svg("circle", { cx: P[r][0], cy: P[r][1], r: 20, class: "cr-node", style: "fill:" + COLORS[r] }));
        net.appendChild(S.svg("text", { x: P[r][0], y: P[r][1] + 5, class: "cr-nlabel", text: r }));
      });
    }

    function render() {
      var t = typeSel.value, vals = pg.values(), counter = t === "gcounter" || t === "pncounter";
      drawNet();
      ["A", "B", "C"].forEach(function (r) {
        var c = cardParts[r], s = pg.s[r];
        c.val.textContent = "value: " + fmtVal(vals[r]);
        while (c.state.firstChild) c.state.removeChild(c.state.firstChild);
        if (t === "orset") c.state.appendChild(orsetNode(s)); else c.state.textContent = stateText(s);
        c.naive.style.display = counter ? "" : "none";
        if (!counter) c.naive.textContent = "";
        if (counter) {
          var n = pg.naive[r];
          c.naive.textContent = "naive LWW counter: " + n.v + (n.ts === null ? "" : " (timestamp " + n.ts + " from " + n.node + ")");
        }
      });
      // verdict
      while (verdict.firstChild) verdict.removeChild(verdict.firstChild);
      var conv = pg.converged(), lines = [];
      if (conv) lines.push(["Converged: all three replicas hold identical state, value " + fmtVal(vals.A) + ".", "sd-ok"]);
      else {
        var cut = [["A", "B"], ["B", "C"], ["A", "C"]].filter(function (p) { return !pg.connected(p[0], p[1]); }).map(function (p) { return p[0] + "–" + p[1]; });
        lines.push(["Diverged: replicas disagree (A " + fmtVal(vals.A) + ", B " + fmtVal(vals.B) + ", C " + fmtVal(vals.C) + "). " +
          (cut.length ? "Partitioned links: " + cut.join(", ") + ". " : "") + "Press Sync now" + (cut.length ? " after healing" : "") + " to merge.", "sd-warn"]);
      }
      if (counter) {
        var truth = pg.incs - pg.decs, nv = pg.naive.A.v, nAll = pg.naive.B.v === nv && pg.naive.C.v === nv;
        lines.push(["Operations issued: " + pg.incs + " increment(s)" + (t === "pncounter" ? ", " + pg.decs + " decrement(s)" : "") + ", so the true count is " + truth + ".", ""]);
        if (conv && nAll) {
          if (vals.A === truth && nv !== truth) lines.push(["After merging, the " + TYPES[t].name + " shows " + vals.A + " but the naive LWW counter shows " + nv + ": " + Math.abs(truth - nv) + " update(s) lost, because last-writer-wins keeps one replica's number and discards the others'.", "sd-bad"]);
          else if (vals.A === truth) lines.push(["Both counters agree with the true count. Try incrementing on two sides of a partition before syncing.", "sd-ok"]);
        }
      }
      if (t === "lww" && pg.s.A.ts !== null && conv) {
        var w = pg.s.A, writes = log.filter(function (l) { return /write "/.test(l); }).length;
        var lastReal = 0, lastVal = null;
        log.forEach(function (l) { var m = l.match(/^t=(\d+) ([ABC]): write "([^"]+)"/); if (m && +m[1] >= lastReal) { lastReal = +m[1]; lastVal = m[3]; } });
        if (writes > 1 && lastVal !== null && lastVal !== w.v) lines.push(["Surprise: \"" + w.v + "\" (true time t=" + w.real + ") beat the later write \"" + lastVal + "\" (t=" + lastReal + ") because its replica's clock read further ahead. Last-writer-wins means last by timestamp, not last in reality.", "sd-bad"]);
      }
      if (t === "orset" && conv) {
        var s0 = pg.s.A, revived = Object.keys(s0.adds).filter(function (e) { var tags = Object.keys(s0.adds[e]); return tags.some(function (x) { return s0.tombs[x]; }) && tags.some(function (x) { return !s0.tombs[x]; }); });
        if (revived.length) lines.push(["Add wins: " + revived.join(", ") + " had a tag removed, but another add's tag was never observed by that remove, so the element stays.", "sd-ok"]);
      }
      if (t === "twopset" && conv) {
        var s2 = pg.s.A, stuck = Object.keys(s2.r).filter(function (e) { return s2.a[e]; });
        if (stuck.length) lines.push(["Removed for good: " + stuck.join(", ") + ". A 2P-Set keeps a remove set forever, so re-adding an element after a remove has no effect.", "sd-warn"]);
      }
      lines.forEach(function (l) { verdict.appendChild(S.el("p", { class: l[1] || null, text: l[0] })); });
      while (logBox.firstChild) logBox.removeChild(logBox.firstChild);
      log.slice(-80).reverse().forEach(function (l) { logBox.appendChild(S.el("div", { text: l })); });
      if (!log.length) logBox.appendChild(S.el("div", { text: "No operations yet." }));
      scenBtn.textContent = "Scenario: " + SCENARIOS[t].label;
    }

    reset();
  });
})();
