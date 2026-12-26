/* Lab: quorum reads and writes (N, R, W), read repair, sloppy quorum and hinted handoff.
   The cluster model lives between CORE-BEGIN / CORE-END so it can be tested in Node. */
(function () {
  "use strict";

  /* CORE-BEGIN */
  // True when every R-subset of N replicas intersects every W-subset (checked exhaustively).
  function allQuorumsIntersect(N, R, W) {
    var full = (1 << N) - 1;
    function pop(x) { var c = 0; while (x) { c += x & 1; x >>>= 1; } return c; }
    for (var a = 0; a <= full; a++) {
      if (pop(a) !== R) continue;
      for (var b = 0; b <= full; b++) if (pop(b) === W && (a & b) === 0) return false;
    }
    return true;
  }

  function sample(arr, k, rand) {
    var a = arr.slice();
    for (var i = a.length - 1; i > 0; i--) { var j = Math.floor(rand() * (i + 1)); var t = a[i]; a[i] = a[j]; a[j] = t; }
    return a.slice(0, Math.max(0, k));
  }

  // A single-key replicated register. Home replicas R1..RN, plus F fallback nodes used only by sloppy quorum.
  function Cluster(N, F) {
    this.N = N;
    this.home = [];
    this.fallback = [];
    for (var i = 0; i < N; i++) this.home.push({ id: "R" + (i + 1), up: true, value: null, version: 0 });
    for (var j = 0; j < (F === undefined ? 2 : F); j++) this.fallback.push({ id: "F" + (j + 1), up: true, hints: [] });
    this.counter = 0;
    this.latest = { value: null, version: 0, holders: [], sloppy: false };
  }
  Cluster.prototype.reachable = function () {
    var out = [];
    for (var i = 0; i < this.N; i++) if (this.home[i].up) out.push(i);
    return out;
  };
  Cluster.prototype._choose = function (count, mode, picked, rand) {
    var reach = this.reachable();
    if (mode === "all") return reach;
    if (mode === "pick") return (picked || []).filter(function (i) { return reach.indexOf(i) >= 0; });
    return sample(reach, count, rand);
  };
  // o = {W, mode, picked, sloppy, value, rand}
  Cluster.prototype.write = function (o) {
    var version = ++this.counter, value = o.value || ("v" + version), self = this;
    var targets = this._choose(o.W, o.mode, o.picked, o.rand);
    targets.forEach(function (i) {
      var r = self.home[i];
      if (version > r.version) { r.version = version; r.value = value; }
    });
    var acks = targets.length, hinted = [];
    if (acks < o.W && o.sloppy) {
      // Hand the writes meant for unreachable home replicas to healthy fallback nodes, with a hint.
      var down = [];
      for (var i = 0; i < this.N; i++) if (!this.home[i].up) down.push(i);
      var fbs = this.fallback.filter(function (f) { return f.up; });
      for (var k = 0; k < down.length && k < fbs.length && acks < o.W; k++) {
        fbs[k].hints.push({ forIdx: down[k], value: value, version: version });
        hinted.push({ fallback: fbs[k].id, forIdx: down[k] });
        acks++;
      }
    }
    var ok = acks >= o.W;
    if (ok) {
      this.latest = { value: value, version: version,
        holders: targets.map(function (i) { return self.home[i].id; }).concat(hinted.map(function (h) { return h.fallback; })),
        sloppy: hinted.length > 0 };
    }
    return { ok: ok, value: value, version: version, applied: targets, hinted: hinted, acks: acks };
  };
  Cluster.prototype._fallbackVersion = function (f) {
    var best = { value: null, version: 0 };
    f.hints.forEach(function (h) { if (h.version > best.version) best = { value: h.value, version: h.version }; });
    return best;
  };
  // o = {R, W, mode, picked, sloppy, readRepair, rand}
  Cluster.prototype.read = function (o) {
    var self = this, targets = this._choose(o.R, o.mode, o.picked, o.rand);
    var responses = targets.map(function (i) { return { node: self.home[i].id, idx: i, value: self.home[i].value, version: self.home[i].version }; });
    var usedFallback = false;
    if (responses.length < o.R && o.sloppy) {
      this.fallback.forEach(function (f) {
        if (responses.length >= o.R || !f.up) return;
        var v = self._fallbackVersion(f);
        responses.push({ node: f.id, idx: -1, value: v.value, version: v.version });
        usedFallback = true;
      });
    }
    var res = { ok: responses.length >= o.R, responses: responses, repaired: [], usedFallback: usedFallback };
    if (!res.ok) return res;
    var best = responses.reduce(function (a, b) { return b.version > a.version ? b : a; }, responses[0]);
    res.value = best.value;
    res.version = best.version;
    res.sawLatest = best.version >= this.latest.version;
    res.newerThanLatest = best.version > this.latest.version;
    res.guaranteed = (o.R + o.W > this.N) && !this.latest.sloppy && !usedFallback;
    if (o.readRepair) {
      responses.forEach(function (r) {
        if (r.idx >= 0 && r.version < best.version) {
          self.home[r.idx].version = best.version;
          self.home[r.idx].value = best.value;
          res.repaired.push(r.node);
        }
      });
    }
    return res;
  };
  // Mark a home replica reachable or not. Hinted handoff is a separate, asynchronous step (handoff()),
  // so there is a window after a replica returns during which it still lacks the hinted writes.
  Cluster.prototype.setUp = function (i, up) {
    this.home[i].up = up;
  };
  Cluster.prototype.pendingHints = function () {
    return this.fallback.reduce(function (s, f) { return s + f.hints.length; }, 0);
  };
  Cluster.prototype.handoff = function () {
    var self = this, done = [];
    this.fallback.forEach(function (f) {
      if (!f.up) return;
      f.hints = f.hints.filter(function (h) {
        var r = self.home[h.forIdx];
        if (!r || !r.up) return true;
        if (h.version > r.version) { r.version = h.version; r.value = h.value; }
        done.push({ from: f.id, to: r.id, version: h.version });
        return false;
      });
    });
    return done;
  };
  // Anti-entropy: every reachable home replica converges to the newest version among reachable replicas.
  Cluster.prototype.antiEntropy = function () {
    var reach = this.reachable(), self = this, best = null, fixed = [];
    reach.forEach(function (i) { if (!best || self.home[i].version > best.version) best = self.home[i]; });
    if (!best) return fixed;
    reach.forEach(function (i) {
      var r = self.home[i];
      if (r.version < best.version) { r.version = best.version; r.value = best.value; fixed.push(r.id); }
    });
    return fixed;
  };
  /* CORE-END */

  if (typeof window === "undefined" || !window.SDLab) return;
  var S = window.SDLab;

  S.onReady("lab-quorum", function (root) {
    S.injectStyle("sd-style-quorum", [
      "#lab-quorum{--q-ok:#2e7d32;--q-bad:#c62828;--q-warn:#ef6c00;--q-new:#6a1b9a;}",
      "[data-md-color-scheme='slate'] #lab-quorum{--q-ok:#81c784;--q-bad:#ef9a9a;--q-warn:#ffb74d;--q-new:#ce93d8;}",
      "#lab-quorum .q-nodes{display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:.6rem;margin:.6rem 0;}",
      "#lab-quorum .q-node{border:2px solid var(--md-default-fg-color--lighter);border-radius:10px;padding:.5rem;background:var(--md-default-bg-color);position:relative;transition:opacity .2s;}",
      "#lab-quorum .q-node.q-fresh{border-color:var(--q-ok);}",
      "#lab-quorum .q-node.q-stale{border-color:var(--q-warn);}",
      "#lab-quorum .q-node.q-newer{border-color:var(--q-new);}",
      "#lab-quorum .q-node.q-down{opacity:.45;border-style:dashed;}",
      "#lab-quorum .q-node.q-part{box-shadow:0 0 0 3px var(--md-accent-fg-color);}",
      "#lab-quorum .q-name{font-weight:700;font-size:.8rem;}",
      "#lab-quorum .q-val{font-family:var(--md-code-font-family);font-size:.75rem;margin:.2rem 0;}",
      "#lab-quorum .q-tag{font-size:.6rem;opacity:.8;min-height:1.1em;}",
      "#lab-quorum .q-node .sd-btn{padding:.15rem .5rem;font-size:.62rem;margin-top:.3rem;}",
      "#lab-quorum .q-fb{border-style:dotted;}",
      "#lab-quorum .q-ok{color:var(--q-ok);font-weight:700;} #lab-quorum .q-bad{color:var(--q-bad);font-weight:700;} #lab-quorum .q-warn{color:var(--q-warn);font-weight:700;}",
      "#lab-quorum .q-analysis{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:.6rem;}",
      "#lab-quorum .q-result{border-left:4px solid var(--md-accent-fg-color);padding:.4rem .7rem;margin:.6rem 0;background:var(--md-default-bg-color);border-radius:4px;}",
      "#lab-quorum h4{margin:1rem 0 .4rem;}",
      "#lab-quorum .q-legend span{margin-right:1rem;white-space:nowrap;}",
      "#lab-quorum .q-sw{display:inline-block;width:.9em;height:.9em;border:2px solid;border-radius:3px;vertical-align:middle;margin-right:.3em;}"
    ].join("\n"));

    var seed = 11, rand = S.rng(seed), cluster, picked = {}, lastPart = {}, lastResult = null;
    var log = [];

    var nS = S.slider("N replicas", { min: 1, max: 7, step: 1, value: 3 }, function () { reset(); });
    var rS = S.slider("R (read quorum)", { min: 1, max: 3, step: 1, value: 2 }, render);
    var wS = S.slider("W (write quorum)", { min: 1, max: 3, step: 1, value: 2 }, render);
    var modeSel = S.el("select", { "aria-label": "Which replicas take part" }, [
      S.el("option", { value: "random", text: "exactly R or W random reachable replicas (worst case)" }),
      S.el("option", { value: "all", text: "all reachable replicas" }),
      S.el("option", { value: "pick", text: "hand-picked (tick 'use' on replicas)" })
    ]);
    modeSel.addEventListener("change", render);
    var valIn = S.el("input", { type: "text", placeholder: "auto", size: 8, "aria-label": "Value to write" });
    var sloppyCb = S.el("input", { type: "checkbox", id: "q-sloppy" });
    var repairCb = S.el("input", { type: "checkbox", id: "q-repair", checked: true });
    sloppyCb.addEventListener("change", render);

    var ctl1 = S.el("div", { class: "sd-controls" }, [nS.wrap, rS.wrap, wS.wrap]);
    var ctl2 = S.el("div", { class: "sd-controls" }, [
      S.el("label", {}, ["Participants: ", modeSel]),
      S.el("label", { for: "q-sloppy" }, [sloppyCb, " sloppy quorum + hinted handoff"]),
      S.el("label", { for: "q-repair" }, [repairCb, " read repair"])
    ]);
    var ctl3 = S.el("div", { class: "sd-controls" }, [
      S.el("label", {}, ["Value ", valIn]),
      S.button("Write", doWrite),
      S.button("Read", doRead),
      S.button("Heal all", function () {
        cluster.home.forEach(function (r, i) { if (!r.up) cluster.setUp(i, true); });
        addLog("Network healed: all replicas reachable." + pendingText());
        lastPart = {}; render();
      }, "sd-secondary"),
      S.button("Deliver hints", function () {
        var hs = cluster.handoff();
        addLog(hs.length ? handoffText(hs) : "Hinted handoff: nothing to deliver (no hints, or their targets are still unreachable).");
        render();
      }, "sd-secondary"),
      S.button("Anti-entropy sync", function () {
        var f = cluster.antiEntropy();
        addLog("Anti-entropy (Merkle-tree style sync) among reachable replicas: " + (f.length ? "updated " + f.join(", ") : "already in sync") + ".");
        render();
      }, "sd-secondary"),
      S.button("Reset", function () { reset(); }, "sd-secondary"),
      S.button("Reseed", function () { seed = (seed * 48271) % 2147483647; reset(); }, "sd-secondary")
    ]);

    var nodesBox = S.el("div", { class: "q-nodes", role: "group", "aria-label": "Replicas" });
    var legend = S.el("div", { class: "q-legend" }, [
      S.el("span", {}, [S.el("span", { class: "q-sw", style: "border-color:var(--q-ok)" }), "has latest successful write"]),
      S.el("span", {}, [S.el("span", { class: "q-sw", style: "border-color:var(--q-warn)" }), "stale"]),
      S.el("span", {}, [S.el("span", { class: "q-sw", style: "border-color:var(--q-new)" }), "holds a write that failed (not rolled back)"]),
      S.el("span", {}, [S.el("span", { class: "q-sw", style: "border-style:dashed" }), "unreachable"]),
      S.el("span", {}, [S.el("span", { class: "q-sw", style: "border-color:var(--md-accent-fg-color);box-shadow:0 0 0 2px var(--md-accent-fg-color)" }), "took part in last operation"])
    ]);
    var resultBox = S.el("div", { class: "q-result", "aria-live": "polite" });
    var analysis = S.el("div", { class: "q-analysis" });
    var logBox = S.el("div", { class: "sd-log", "aria-label": "Event log" });

    root.appendChild(ctl1); root.appendChild(ctl2); root.appendChild(ctl3);
    root.appendChild(legend);
    root.appendChild(nodesBox);
    root.appendChild(resultBox);
    root.appendChild(analysis);
    root.appendChild(logBox);

    // presets
    var presets = [
      [3, 2, 2, "Balanced (QUORUM / QUORUM)", "R+W>N; tolerates 1 unreachable replica on reads and writes; latency = 2nd fastest of 3."],
      [3, 1, 3, "Read-optimized", "Fastest reads (1st responder) and still R+W>N, but a single unreachable replica blocks every write."],
      [3, 3, 1, "Write-optimized", "Writes survive 2 failures and return after 1 ack; reads need all 3 replicas and become unavailable on any failure."],
      [3, 1, 1, "Eventual (ONE / ONE)", "Lowest latency and highest availability; reads are frequently stale until repair or anti-entropy."],
      [5, 3, 3, "Majority of 5", "R+W>N and W>N/2; tolerates 2 failures on both paths at the cost of more replicas and a 3rd-fastest wait."],
      [5, 1, 5, "Write-all, read-one", "Strongest read latency; any single failure blocks writes."],
      [5, 2, 2, "Low quorum on 5", "R+W=4 ≤ N: reads can miss the latest write; cheap but only eventually consistent."]
    ];
    root.appendChild(S.el("h4", { text: "Presets" }));
    var ptab = S.el("table", { class: "sd-table" });
    ptab.appendChild(S.el("thead", {}, S.el("tr", {}, ["(N, R, W)", "Profile", "R+W>N?", "Survives (reads / writes)", "Implications", ""].map(function (h) { return S.el("th", { text: h }); }))));
    var ptb = S.el("tbody");
    presets.forEach(function (p) {
      var strict = p[1] + p[2] > p[0];
      ptb.appendChild(S.el("tr", {}, [
        S.el("td", { text: "(" + p[0] + ", " + p[1] + ", " + p[2] + ")" }),
        S.el("td", { text: p[3] }),
        S.el("td", { class: strict ? "q-ok" : "q-bad", text: strict ? "yes" : "no" }),
        S.el("td", { text: (p[0] - p[1]) + " / " + (p[0] - p[2]) + " failures" }),
        S.el("td", { text: p[4] }),
        S.el("td", {}, S.button("Apply", function () { nS.set(p[0]); reset(); rS.set(p[1]); wS.set(p[2]); render(); }, "sd-secondary"))
      ]));
    });
    ptab.appendChild(ptb);
    root.appendChild(S.el("div", { style: "overflow-x:auto" }, ptab));

    function addLog(msg) {
      log.unshift(msg);
      if (log.length > 60) log.pop();
    }
    function handoffText(hs) {
      return hs.length ? "Hinted handoff delivered: " + hs.map(function (h) { return h.from + "→" + h.to + " (ver " + h.version + ")"; }).join(", ") + "." : "";
    }
    function pendingText() {
      var p = cluster.pendingHints();
      return p ? " " + p + " hint(s) still parked on fallback nodes: until they are delivered, returning replicas are stale." : "";
    }
    function pickedList() { return Object.keys(picked).filter(function (k) { return picked[k]; }).map(Number); }

    function reset() {
      rand = S.rng(seed);
      cluster = new Cluster(nS.value(), 2);
      picked = {}; lastPart = {}; lastResult = null; log = [];
      rS.input.max = nS.value(); wS.input.max = nS.value();
      rS.set(Math.min(rS.value(), nS.value())); wS.set(Math.min(wS.value(), nS.value()));
      addLog("Cluster reset: N=" + nS.value() + ", 2 fallback nodes available for sloppy quorum. Seed " + seed + ".");
      render();
    }

    function doWrite() {
      var res = cluster.write({ W: wS.value(), mode: modeSel.value, picked: pickedList(), sloppy: sloppyCb.checked, value: valIn.value.trim(), rand: rand });
      valIn.value = "";
      lastPart = {};
      res.applied.forEach(function (i) { lastPart[cluster.home[i].id] = "acked write"; });
      res.hinted.forEach(function (h) { lastPart[h.fallback] = "hint for " + cluster.home[h.forIdx].id; });
      var who = res.applied.map(function (i) { return cluster.home[i].id; }).concat(res.hinted.map(function (h) { return h.fallback + "(hint→" + cluster.home[h.forIdx].id + ")"; }));
      if (res.ok) {
        lastResult = { cls: "q-ok", text: "Write \"" + res.value + "\" (version " + res.version + ") SUCCEEDED with " + res.acks + " of W=" + wS.value() + " acks from " + who.join(", ") + "." +
          (res.hinted.length ? " Sloppy quorum: some acks came from fallback nodes outside the replica set, so R+W>N no longer guarantees overlap." : "") };
      } else {
        lastResult = { cls: "q-bad", text: "Write \"" + res.value + "\" (version " + res.version + ") FAILED: " + res.acks + " of W=" + wS.value() + " acks." +
          (res.applied.length ? " But " + who.join(", ") + " already applied it, and nothing rolls it back: a later read may return this \"failed\" value." : "") };
      }
      addLog((res.ok ? "WRITE ok " : "WRITE failed ") + "ver " + res.version + " \"" + res.value + "\" → " + (who.join(", ") || "nobody"));
      render();
    }

    function doRead() {
      var res = cluster.read({ R: rS.value(), W: wS.value(), mode: modeSel.value, picked: pickedList(), sloppy: sloppyCb.checked, readRepair: repairCb.checked, rand: rand });
      lastPart = {};
      res.responses.forEach(function (r) { lastPart[r.node] = "responded ver " + r.version; });
      var resp = res.responses.map(function (r) { return r.node + "=" + (r.value === null ? "∅" : r.value) + "@" + r.version; }).join(", ");
      if (!res.ok) {
        lastResult = { cls: "q-bad", text: "Read FAILED: only " + res.responses.length + " of R=" + rS.value() + " replicas responded" + (resp ? " (" + resp + ")" : "") + "." };
        addLog("READ failed: " + res.responses.length + "/" + rS.value() + " responses");
      } else {
        var lat = cluster.latest;
        var verdict = res.newerThanLatest ? "returned a value from a write that was reported as FAILED (version " + res.version + " > latest successful " + lat.version + ")"
          : res.sawLatest ? "saw the latest successful write" : "is STALE: latest successful write is \"" + lat.value + "\" (version " + lat.version + ")";
        var g = res.guaranteed ? "Guaranteed: R+W>N with strict quorums, so the read set must overlap the write set."
          : (rS.value() + wS.value() > cluster.N ? "Not guaranteed: sloppy quorum moved copies outside the home replicas." : "Not guaranteed: R+W ≤ N, so read and write sets can be disjoint" + (res.sawLatest ? " (this time you got lucky)." : "."));
        lastResult = { cls: res.sawLatest && !res.newerThanLatest ? "q-ok" : (res.newerThanLatest ? "q-warn" : "q-bad"),
          text: "Read returned \"" + (res.value === null ? "∅" : res.value) + "\" (version " + res.version + ") from " + resp + ". It " + verdict + ". " + g +
            (res.repaired.length ? " Read repair updated " + res.repaired.join(", ") + "." : "") };
        addLog("READ \"" + res.value + "\"@" + res.version + " from " + resp + (res.repaired.length ? "; repaired " + res.repaired.join(", ") : ""));
      }
      render();
    }

    function nodeCard(r, i) {
      var lat = cluster.latest;
      var cls = "q-node";
      if (!r.up) cls += " q-down";
      if (r.version > lat.version) cls += " q-newer";
      else if (lat.version > 0 && r.version === lat.version) cls += " q-fresh";
      else if (lat.version > 0) cls += " q-stale";
      if (lastPart[r.id]) cls += " q-part";
      var useCb = S.el("input", { type: "checkbox", "aria-label": "Use " + r.id + " in hand-picked mode", checked: !!picked[i] });
      useCb.addEventListener("change", function () { picked[i] = useCb.checked; });
      var cut = S.button(r.up ? "Partition" : "Reconnect", function () {
        cluster.setUp(i, !r.up);
        addLog(r.id + (r.up ? " reconnected." + pendingText() : " is now unreachable (network partition)."));
        render();
      }, "sd-secondary");
      cut.setAttribute("aria-label", (r.up ? "Partition " : "Reconnect ") + r.id);
      return S.el("div", { class: cls }, [
        S.el("div", { class: "q-name", text: r.id + (r.up ? "" : " (unreachable)") }),
        S.el("div", { class: "q-val", text: (r.value === null ? "∅" : "\"" + r.value + "\"") + " · ver " + r.version }),
        S.el("div", { class: "q-tag", text: lastPart[r.id] || "" }),
        S.el("label", { style: modeSel.value === "pick" ? "" : "display:none" }, [useCb, " use"]),
        S.el("div", {}, cut)
      ]);
    }

    function render() {
      while (nodesBox.firstChild) nodesBox.removeChild(nodesBox.firstChild);
      cluster.home.forEach(function (r, i) { nodesBox.appendChild(nodeCard(r, i)); });
      if (sloppyCb.checked) {
        cluster.fallback.forEach(function (f) {
          var hints = f.hints.map(function (h) { return "→" + cluster.home[h.forIdx].id + ": \"" + h.value + "\"@" + h.version; });
          nodesBox.appendChild(S.el("div", { class: "q-node q-fb" + (lastPart[f.id] ? " q-part" : "") }, [
            S.el("div", { class: "q-name", text: f.id + " (fallback)" }),
            S.el("div", { class: "q-val", text: hints.length ? hints.join(" ") : "no hints" }),
            S.el("div", { class: "q-tag", text: lastPart[f.id] || "outside the replica set" })
          ]));
        });
      }
      resultBox.className = "q-result";
      resultBox.textContent = "";
      if (lastResult) resultBox.appendChild(S.el("span", { class: lastResult.cls, text: lastResult.text }));
      else resultBox.textContent = "Write a value, then read it. Partition replicas to see quorums fail or go stale.";

      var N = cluster.N, R = rS.value(), W = wS.value(), strict = R + W > N;
      while (analysis.firstChild) analysis.removeChild(analysis.firstChild);
      function stat(label, val, cls, sub) {
        return S.el("div", { class: "sd-stat" }, [S.el("div", { class: "sd-stat-label", text: label }),
          S.el("div", { class: "sd-stat-value " + (cls || ""), text: val }), sub ? S.el("div", { class: "q-tag", text: sub }) : null]);
      }
      analysis.appendChild(stat("R + W > N", R + " + " + W + (strict ? " > " : " ≤ ") + N, strict ? "q-ok" : "q-bad",
        strict ? "every read quorum overlaps every write quorum" + (sloppyCb.checked ? " (only for strict quorums)" : "") : "read and write sets can miss each other"));
      analysis.appendChild(stat("W > N/2", W > N / 2 ? "yes" : "no", W > N / 2 ? "q-ok" : "q-warn",
        W > N / 2 ? "two writes cannot both succeed on disjoint sets" : "concurrent writes can succeed on disjoint sets; you need conflict resolution"));
      analysis.appendChild(stat("Failures tolerated", "reads " + (N - R) + " · writes " + (N - W), "", "before the operation becomes unavailable (strict quorum)"));
      analysis.appendChild(stat("Latency", "read: " + ord(R) + " · write: " + ord(W), "", "fastest of " + N + " replicas you must wait for"));
      var lat = cluster.latest;
      analysis.appendChild(stat("Latest successful write", lat.version ? "\"" + lat.value + "\" @ ver " + lat.version : "none", "", lat.version ? "acked by " + lat.holders.join(", ") : ""));
      var reach = cluster.reachable().length;
      analysis.appendChild(stat("Reachable replicas", reach + " / " + N, reach >= Math.max(R, W) ? "q-ok" : "q-bad",
        (reach >= W ? "writes possible" : "writes need sloppy quorum") + " · " + (reach >= R ? "reads possible" : "reads blocked")));

      while (logBox.firstChild) logBox.removeChild(logBox.firstChild);
      log.forEach(function (l) { logBox.appendChild(S.el("div", { text: l })); });
    }
    function ord(n) { return n + (n === 1 ? "st" : n === 2 ? "nd" : n === 3 ? "rd" : "th"); }

    reset();
  });
})();
