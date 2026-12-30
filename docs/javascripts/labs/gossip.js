/* Lab: gossip dissemination (push / pull / push-pull) and failure detection
   (fixed timeout vs phi accrual, SWIM indirect probing).
   Pure logic lives between CORE-BEGIN / CORE-END so it can be tested in Node. */
(function () {
  "use strict";

  /* CORE-BEGIN */
  // ---------- Part A: rumor spreading ----------
  // Synchronous rounds. Every round each node contacts `fanout` peers chosen uniformly at random.
  //  push:      nodes that have the rumor send it to their peers.
  //  pull:      every node asks its peers (it cannot know it is missing something); a peer that has the rumor replies with it.
  //  push-pull: every node exchanges with its peers in both directions (request + reply).
  // Every message is lost independently with probability `loss`. Node 0 starts with the rumor.
  function disseminate(o, rand) {
    var n = o.n, f = o.fanout || 1, loss = o.loss || 0, mode = o.mode || "push", maxRounds = o.maxRounds || 200;
    var has = new Uint8Array(n), count = 1, msgs = 0;
    has[0] = 1;
    var curve = [1 / n], msgCurve = [0], rounds = [], firstRound = new Int16Array(n);
    for (var i0 = 0; i0 < n; i0++) firstRound[i0] = -1;
    firstRound[0] = 0;
    function ok() { return rand() >= loss; }
    function peer(i) { var p = Math.floor(rand() * (n - 1)); return p >= i ? p + 1 : p; }
    for (var r = 1; r <= maxRounds && count < n; r++) {
      var next = has.slice(), edges = [];
      for (var i = 0; i < n; i++) {
        for (var j = 0; j < f; j++) {
          var p = peer(i);
          if (mode === "push") {
            if (!has[i]) continue;
            msgs++;
            if (ok() && !has[p] && !next[p]) { next[p] = 1; edges.push([i, p]); }
          } else if (mode === "pull") {
            msgs++;                                   // request
            if (!ok()) continue;
            if (has[p]) {
              msgs++;                                 // reply carrying the rumor
              if (ok() && !has[i] && !next[i]) { next[i] = 1; edges.push([p, i]); }
            }
          } else {                                    // push-pull
            msgs += 2;                                // request (with rumor if any) + reply
            if (!ok()) continue;
            if (has[i] && !has[p] && !next[p]) { next[p] = 1; edges.push([i, p]); }
            if (ok() && has[p] && !has[i] && !next[i]) { next[i] = 1; edges.push([p, i]); }
          }
        }
      }
      edges.forEach(function (e) { firstRound[e[1]] = r; });
      count += edges.length;
      has = next;
      curve.push(count / n);
      msgCurve.push(msgs);
      rounds.push(edges);
    }
    return { curve: curve, msgCurve: msgCurve, edges: rounds, full: count === n ? curve.length - 1 : null, msgs: msgs, firstRound: firstRound, n: n };
  }
  function log2(x) { return Math.log(x) / Math.LN2; }
  // Classic estimate for push with fanout 1 and no loss: about log2(N) + ln(N) rounds.
  function pushEstimate(n) { return log2(n) + Math.log(n); }

  // ---------- Part B: heartbeat failure detectors ----------
  // Heartbeats are sent every `interval` ms; each one is lost with probability `loss` or delayed by
  // base + Exp(mean = jitter) ms. Returns arrivals sorted by arrival time.
  function heartbeatTrace(o, rand) {
    var interval = o.interval || 100, base = o.base === undefined ? 5 : o.base, n = Math.floor(o.duration / interval), arr = [];
    for (var k = 0; k < n; k++) {
      if (rand() < (o.loss || 0)) continue;
      var d = base + (o.jitter > 0 ? -Math.log(1 - rand()) * o.jitter : 0);
      arr.push({ send: k, at: k * interval + d });
    }
    arr.sort(function (a, b) { return a.at - b.at; });
    var pos = new Int32Array(n), lastBySend = new Float64Array(n), at = new Float64Array(arr.length), sendOf = new Int32Array(arr.length);
    for (var q = 0; q < n; q++) pos[q] = -1;
    arr.forEach(function (a, i) { pos[a.send] = i; at[i] = a.at; sendOf[i] = a.send; });
    // running max arrival among heartbeats sent at or before k = the latest heartbeat the monitor can have heard
    // if the process crashed right after sending heartbeat k
    var best = -1, bestIdx = -1, idxBySend = new Int32Array(n);
    for (var s = 0; s < n; s++) {
      if (pos[s] >= 0 && arr[pos[s]].at > best) { best = arr[pos[s]].at; bestIdx = pos[s]; }
      lastBySend[s] = best; idxBySend[s] = bestIdx;
    }
    return { at: at, sendOf: sendOf, n: n, interval: interval, duration: o.duration, lastBySend: lastBySend, idxBySend: idxBySend };
  }
  // Rolling mean / std of the last `w` inter-arrival times, indexed by arrival.
  function windowStats(tr, w, minStd) {
    var at = tr.at, m = at.length, mean = new Float64Array(m), sd = new Float64Array(m), sum = 0, sq = 0, cnt = 0, iv = [];
    for (var i = 1; i < m; i++) {
      var d = at[i] - at[i - 1];
      iv.push(d); sum += d; sq += d * d; cnt++;
      if (cnt > w) { var old = iv[iv.length - 1 - w]; sum -= old; sq -= old * old; cnt--; }
      mean[i] = sum / cnt;
      sd[i] = Math.max(minStd, Math.sqrt(Math.max(0, sq / cnt - mean[i] * mean[i])));
    }
    mean[0] = tr.interval; sd[0] = Math.max(minStd, tr.interval / 4);
    return { mean: mean, sd: sd, w: w };
  }
  // phi = -log10(P(next heartbeat arrives later than t)), normal model with the logistic approximation of the CDF
  function phiFromY(y) {
    var e = Math.exp(-y * (1.5976 + 0.070566 * y * y));
    return y > 0 ? -Math.log(e / (1 + e)) / Math.LN10 : -Math.log(1 - 1 / (1 + e)) / Math.LN10;
  }
  function phiAt(elapsed, mean, sd) { return phiFromY((elapsed - mean) / sd); }
  // smallest y (in standard deviations) at which phi reaches the threshold
  function yForPhi(phi) {
    var lo = -10, hi = 40;
    for (var i = 0; i < 80; i++) { var mid = (lo + hi) / 2; if (phiFromY(mid) >= phi) hi = mid; else lo = mid; }
    return hi;
  }
  // Evaluate a detector over the trace. det: {kind: "timeout", timeout} | {kind: "phi", threshold}
  // Returns false suspicions per hour while the process is alive, and mean time to suspect after a crash.
  function evalDetector(tr, st, det, crashes, rand) {
    var at = tr.at, warm = st.w + 1, fp = 0, y = det.kind === "phi" ? yForPhi(det.threshold) : 0;
    function limit(i) { return det.kind === "timeout" ? det.timeout : st.mean[i] + st.sd[i] * y; }
    for (var i = warm; i + 1 < at.length; i++) if (at[i + 1] - at[i] > limit(i)) fp++;
    var aliveMs = at.length > warm ? at[at.length - 1] - at[warm] : 0;
    var dsum = 0, dn = 0, warmMs = (warm + 5) * tr.interval, span = tr.duration - warmMs - 2000;
    for (var c = 0; c < crashes; c++) {
      var tc = warmMs + (c + rand()) * span / crashes, s = Math.floor(tc / tr.interval);
      if (s * tr.interval >= tc) s--;
      var idx = tr.idxBySend[s];
      if (idx < 0) continue;
      dsum += Math.max(0, tr.lastBySend[s] + limit(idx) - tc); dn++;
    }
    return { fpPerHour: aliveMs ? fp / (aliveMs / 3.6e6) : 0, fp: fp, detect: dn ? dsum / dn : NaN, aliveMs: aliveMs };
  }

  // ---------- SWIM probing ----------
  // Each protocol period the monitor pings the target; if the ping or its ack is lost it asks k other members
  // to ping the target on its behalf (ping-req). A live target is falsely suspected only if the direct probe and
  // all k indirect probes fail. Every message is lost independently with probability `loss`.
  function swimFalseSuspicion(loss, k, periods, rand) {
    var bad = 0;
    function ok() { return rand() >= loss; }
    for (var t = 0; t < periods; t++) {
      if (ok() && ok()) continue;                       // ping + ack
      var saved = false;
      for (var j = 0; j < k && !saved; j++) if (ok() && ok() && ok() && ok()) saved = true;   // ping-req, ping, ack, relayed ack
      if (!saved) bad++;
    }
    return bad / periods;
  }
  function swimAnalytic(loss, k) {
    var direct = 1 - Math.pow(1 - loss, 2), indirect = 1 - Math.pow(1 - loss, 4);
    return direct * Math.pow(indirect, k);
  }
  /* CORE-END */

  if (typeof window === "undefined" || !window.SDLab) return;
  var S = window.SDLab;

  S.onReady("lab-gossip", function (root) {
    var ID = "#lab-gossip";
    S.injectStyle("sd-style-gossip", [
      ID + "{--gs-has:#e65100;--gs-new:var(--md-accent-fg-color);--gs-no:var(--md-default-fg-color--lighter);--gs-c1:var(--md-primary-fg-color);--gs-c2:#e65100;--gs-c3:#2e7d32;}",
      "[data-md-color-scheme='slate'] " + ID + "{--gs-has:#ffb74d;--gs-c1:#9fa8da;--gs-c2:#ffb74d;--gs-c3:#81c784;}",
      ID + " fieldset{border:1px solid var(--md-default-fg-color--lightest);border-radius:8px;margin:0 0 .8rem;padding:.4rem .7rem;}",
      ID + " legend{font-weight:600;padding:0 .3rem;}",
      ID + " svg text{font-family:var(--md-code-font-family);}",
      ID + " .gs-row{display:flex;flex-wrap:wrap;gap:1rem;align-items:flex-start;}",
      ID + " .gs-ring{flex:1 1 300px;max-width:420px;} " + ID + " .gs-plot{flex:2 1 320px;}",
      ID + " .gs-has{fill:var(--gs-has);} " + ID + " .gs-no{fill:var(--gs-no);} " + ID + " .gs-new{fill:var(--gs-new);}",
      ID + " .gs-edge{stroke:var(--gs-new);stroke-opacity:.55;stroke-width:1;}",
      ID + " .gs-axis{stroke:var(--md-default-fg-color);stroke-opacity:.3;}",
      ID + " .gs-txt{fill:var(--md-default-fg-color);font-size:10px;}",
      ID + " .gs-l1{fill:none;stroke:var(--gs-c1);stroke-width:2;} " + ID + " .gs-l2{fill:none;stroke:var(--gs-c2);stroke-width:2;} " + ID + " .gs-l3{fill:none;stroke:var(--gs-c3);stroke-width:2;}",
      ID + " .gs-f1{fill:var(--gs-c1);} " + ID + " .gs-f2{fill:var(--gs-c2);} " + ID + " .gs-f3{fill:var(--gs-c3);}",
      ID + " .gs-dim{opacity:.3;} " + ID + " .gs-cur{stroke-width:3.5;}",
      ID + " .gs-ref{stroke:var(--md-default-fg-color);stroke-opacity:.6;stroke-dasharray:4 3;}",
      ID + " .gs-crash{stroke:#c62828;stroke-width:2;} [data-md-color-scheme='slate'] " + ID + " .gs-crash{stroke:#ef9a9a;}",
      ID + " .gs-hb{stroke:var(--md-default-fg-color);stroke-opacity:.7;stroke-width:1.2;}",
      ID + " .gs-note{opacity:.8;font-size:.65rem;}",
      ID + " .gs-check{display:inline-flex;gap:.35rem;align-items:center;}",
      ID + " .gs-scroll{overflow-x:auto;} " + ID + " .gs-scroll svg{min-width:540px;}",
      ID + " .gs-key{display:inline-block;width:.9em;height:.9em;border-radius:50%;vertical-align:middle;margin-right:.25em;}"
    ].join("\n"));

    var MODES = [["push", "Push"], ["pull", "Pull"], ["pushpull", "Push-pull"]];

    // ================= Part A =================
    var seedA = 11, round = 0, runs = {}, playing = false, timer = null;
    var fsA = S.el("fieldset", {}, [S.el("legend", { text: "Part A: spreading a rumor" })]);
    var nS = S.slider("Nodes N", { min: 10, max: 500, step: 10, value: 200 }, recomputeA);
    var fS = S.slider("Fanout f", { min: 1, max: 5, step: 1, value: 1 }, recomputeA);
    var lS = S.slider("Message loss", { min: 0, max: 50, step: 5, value: 0, format: function (v) { return v + "%"; } }, recomputeA);
    var modeSel = S.el("select", { "aria-label": "Gossip style", onchange: function () { round = 0; drawA(); } },
      MODES.map(function (m) { return S.el("option", { value: m[0], text: m[1] }); }));
    var playBtn = S.button("Play", function () { setPlaying(!playing); });
    var stepBtn = S.button("Next round", function () { stepRound(); }, "sd-secondary");
    fsA.appendChild(S.el("div", { class: "sd-controls" }, [nS.wrap, fS.wrap, lS.wrap]));
    fsA.appendChild(S.el("div", { class: "sd-controls" }, [
      S.el("label", { class: "gs-check" }, ["Style ", modeSel]), playBtn, stepBtn,
      S.button("Restart", function () { setPlaying(false); round = 0; drawA(); }, "sd-secondary"),
      S.button("Reseed", function () { seedA = (Math.imul(seedA, 1103515245) + 12345) >>> 0; recomputeA(); }, "sd-secondary")
    ]));
    var statsA = S.el("div", { class: "sd-grid" });
    var ring = S.svg("svg", { class: "sd-canvas", viewBox: "0 0 320 320", role: "img", "aria-label": "Nodes on a ring; colored nodes have the rumor" });
    var plotA = S.svg("svg", { class: "sd-canvas", viewBox: "0 0 440 260", role: "img", "aria-label": "Fraction of nodes with the rumor per round for push, pull and push-pull" });
    fsA.appendChild(statsA);
    fsA.appendChild(S.el("div", { class: "gs-row" }, [
      S.el("div", { class: "gs-ring" }, [ring, S.el("div", { class: "gs-note", html: '<span class="gs-key" style="background:var(--gs-has)"></span>has the rumor <span class="gs-key" style="background:var(--gs-new)"></span>got it this round <span class="gs-key" style="background:var(--gs-no)"></span>not yet' })]),
      S.el("div", { class: "gs-plot" }, [plotA, S.el("div", { class: "gs-note", text: "Fraction of nodes with the rumor after each round, same N, fanout, loss and seed for all three styles. The bold curve is the selected style; dashed line = log2 N." })])
    ]));
    root.appendChild(fsA);

    function recomputeA() {
      var o = { n: nS.value(), fanout: fS.value(), loss: lS.value() / 100, maxRounds: 200 };
      MODES.forEach(function (m, i) { runs[m[0]] = disseminate({ n: o.n, fanout: o.fanout, loss: o.loss, maxRounds: o.maxRounds, mode: m[0] }, S.rng(seedA + i * 7919)); });
      round = 0;
      layoutRing();
      drawA();
    }
    var pos = [];
    function layoutRing() {
      var n = nS.value(), R = 140;
      pos = [];
      for (var i = 0; i < n; i++) { var a = -Math.PI / 2 + 2 * Math.PI * i / n; pos.push([160 + R * Math.cos(a), 160 + R * Math.sin(a)]); }
    }
    function cur() { return runs[modeSel.value]; }
    function lastRound(run) { return run.curve.length - 1; }
    function stepRound() {
      var run = cur();
      if (round < lastRound(run)) round++;
      else setPlaying(false);
      drawA();
    }
    function setPlaying(p) {
      playing = p;
      playBtn.textContent = playing ? "Pause" : "Play";
      if (timer !== null) { clearTimeout(timer); timer = null; }
      if (playing) {
        if (round >= lastRound(cur())) round = 0;
        tick();
      }
    }
    function tick() {
      timer = null;
      if (!document.body.contains(root)) { playing = false; return; }    // page navigated away: stop
      if (!playing) return;
      stepRound();
      if (playing) timer = setTimeout(tick, 450);
    }
    function statA(label, value, sub) {
      return S.el("div", { class: "sd-stat" }, [S.el("div", { class: "sd-stat-label", text: label }), S.el("div", { class: "sd-stat-value", text: value }), sub ? S.el("div", { class: "gs-note", text: sub }) : null]);
    }
    function drawA() {
      var run = cur(), n = run.n, rr = Math.min(round, lastRound(run));
      while (statsA.firstChild) statsA.removeChild(statsA.firstChild);
      statsA.appendChild(statA("Round", rr + " / " + lastRound(run)));
      statsA.appendChild(statA("Nodes with rumor", Math.round(run.curve[rr] * n) + " / " + n, (run.curve[rr] * 100).toFixed(1) + "%"));
      statsA.appendChild(statA("Messages so far", S.fmt(run.msgCurve[rr], 1), "total to finish: " + S.fmt(run.msgs, 1)));
      statsA.appendChild(statA("Rounds to reach all", run.full === null ? "not in 200" : String(run.full),
        MODES.map(function (m) { return m[1] + " " + (runs[m[0]].full === null ? "–" : runs[m[0]].full); }).join(", ")));
      statsA.appendChild(statA("log₂ N", log2(n).toFixed(1), "log₂ N + ln N = " + pushEstimate(n).toFixed(1)));
      statsA.appendChild(statA("Messages per node", (run.msgs / n).toFixed(1), "until everyone has it"));
      // ring
      while (ring.firstChild) ring.removeChild(ring.firstChild);
      var frag = document.createDocumentFragment(), dot = n > 300 ? 2.2 : n > 120 ? 3 : n > 40 ? 4.5 : 7;
      if (rr > 0) {
        var edges = run.edges[rr - 1], cap = Math.min(edges.length, 250);
        for (var e = 0; e < cap; e++) {
          var a = pos[edges[e][0]], b = pos[edges[e][1]];
          frag.appendChild(S.svg("line", { x1: a[0].toFixed(1), y1: a[1].toFixed(1), x2: b[0].toFixed(1), y2: b[1].toFixed(1), class: "gs-edge" }));
        }
      }
      for (var i = 0; i < n; i++) {
        var fr = run.firstRound[i], cls = fr >= 0 && fr < rr ? "gs-has" : (fr === rr && rr > 0 ? "gs-new" : (fr === 0 ? "gs-has" : "gs-no"));
        frag.appendChild(S.svg("circle", { cx: pos[i][0].toFixed(1), cy: pos[i][1].toFixed(1), r: i === 0 ? dot + 1.5 : dot, class: cls }));
      }
      frag.appendChild(S.svg("text", { x: 160, y: 164, "text-anchor": "middle", class: "gs-txt", text: "round " + rr }));
      ring.appendChild(frag);
      // plot
      while (plotA.firstChild) plotA.removeChild(plotA.firstChild);
      var maxR = 4;
      MODES.forEach(function (m) { maxR = Math.max(maxR, lastRound(runs[m[0]])); });
      var L = 40, R = 430, T = 10, B = 220, x = function (r) { return L + r / maxR * (R - L); }, y = function (f) { return B - f * (B - T); };
      [0, 0.25, 0.5, 0.75, 1].forEach(function (f) {
        plotA.appendChild(S.svg("line", { x1: L, x2: R, y1: y(f), y2: y(f), class: "gs-axis" }));
        plotA.appendChild(S.svg("text", { x: L - 4, y: y(f) + 3, "text-anchor": "end", class: "gs-txt", text: Math.round(f * 100) + "%" }));
      });
      var stepX = maxR > 40 ? 10 : maxR > 20 ? 5 : 2;
      for (var t = 0; t <= maxR; t += stepX) plotA.appendChild(S.svg("text", { x: x(t), y: B + 14, "text-anchor": "middle", class: "gs-txt", text: String(t) }));
      plotA.appendChild(S.svg("text", { x: (L + R) / 2, y: B + 30, "text-anchor": "middle", class: "gs-txt", text: "round" }));
      var l2 = log2(n);
      if (l2 <= maxR) {
        plotA.appendChild(S.svg("line", { x1: x(l2), x2: x(l2), y1: T, y2: B, class: "gs-ref" }));
        plotA.appendChild(S.svg("text", { x: x(l2) + 3, y: T + 10, class: "gs-txt", text: "log₂ N" }));
      }
      MODES.forEach(function (m, i) {
        var rn = runs[m[0]], pts = rn.curve.map(function (f, r) { return x(r).toFixed(1) + "," + y(f).toFixed(1); }).join(" ");
        var sel = m[0] === modeSel.value;
        plotA.appendChild(S.svg("polyline", { points: pts, class: "gs-l" + (i + 1) + (sel ? " gs-cur" : " gs-dim") }));
        plotA.appendChild(S.svg("text", { x: L + 6 + i * 92, y: B - 8, class: "gs-txt gs-f" + (i + 1) + (sel ? "" : " gs-dim"), text: m[1] }));
      });
      var sr = cur();
      plotA.appendChild(S.svg("circle", { cx: x(rr), cy: y(sr.curve[rr]), r: 4.5, class: "gs-f" + (MODES.map(function (m) { return m[0]; }).indexOf(modeSel.value) + 1) }));
    }

    // ================= Part B =================
    var seedB = 5, trace = null, stats = null;
    var fsB = S.el("fieldset", {}, [S.el("legend", { text: "Part B: heartbeat failure detection (one monitor, one process, heartbeat every 100 ms)" })]);
    var jS = S.slider("Latency jitter (mean)", { min: 0, max: 200, step: 5, value: 20, format: function (v) { return v + " ms"; } }, recomputeB);
    var lbS = S.slider("Heartbeat loss", { min: 0, max: 30, step: 1, value: 1, format: function (v) { return v + "%"; } }, recomputeB);
    var toS = S.slider("Fixed timeout", { min: 150, max: 2000, step: 50, value: 300, format: function (v) { return v + " ms"; } }, drawB);
    var phS = S.slider("Phi threshold", { min: 1, max: 16, step: 1, value: 8 }, drawB);
    fsB.appendChild(S.el("div", { class: "sd-controls" }, [jS.wrap, lbS.wrap]));
    fsB.appendChild(S.el("div", { class: "sd-controls" }, [toS.wrap, phS.wrap,
      S.button("Reseed", function () { seedB = (Math.imul(seedB, 1103515245) + 12345) >>> 0; recomputeB(); }, "sd-secondary")]));
    var statsB = S.el("table", { class: "sd-table" });
    var tline = S.svg("svg", { class: "sd-canvas", viewBox: "0 0 720 200", role: "img", "aria-label": "Phi value over time around a crash, with heartbeat arrivals and both detectors' suspicion times" });
    var trade = S.svg("svg", { class: "sd-canvas", viewBox: "0 0 720 280", role: "img", "aria-label": "Mean detection time versus false suspicions per hour for a range of timeouts and phi thresholds" });
    fsB.appendChild(statsB);
    fsB.appendChild(S.el("h4", { text: "Around a crash" }));
    fsB.appendChild(S.el("div", { class: "gs-scroll" }, [tline]));
    fsB.appendChild(S.el("div", { class: "gs-note", text: "Ticks = heartbeat arrivals. Curve = phi (capped at 16). The process crashes at the red line; vertical markers show when each detector starts suspecting it." }));
    fsB.appendChild(S.el("h4", { text: "Detection time vs false suspicions" }));
    fsB.appendChild(S.el("div", { class: "gs-scroll" }, [trade]));
    fsB.appendChild(S.el("div", { class: "gs-note", text: "Each point is one setting measured over one simulated hour of heartbeats and 200 simulated crashes. Down and to the left is better. Ringed points are the current slider settings." }));
    root.appendChild(fsB);

    var TIMEOUTS = [150, 200, 250, 300, 400, 500, 700, 1000, 1500, 2000], PHIS = [1, 2, 3, 4, 6, 8, 10, 12, 16];
    var WINDOW = 100, MIN_STD = 10, HOUR = 3600 * 1000, CRASHES = 200;
    function recomputeB() {
      trace = heartbeatTrace({ interval: 100, base: 5, jitter: jS.value(), loss: lbS.value() / 100, duration: HOUR }, S.rng(seedB));
      stats = windowStats(trace, WINDOW, MIN_STD);
      drawB();
    }
    function evalB(det) { return evalDetector(trace, stats, det, CRASHES, S.rng(seedB + 99)); }
    function fmtRate(r) { return r === 0 ? "0" : r < 10 ? r.toFixed(1) : S.fmt(r, 1); }
    function drawB() {
      var to = evalB({ kind: "timeout", timeout: toS.value() }), ph = evalB({ kind: "phi", threshold: phS.value() });
      while (statsB.firstChild) statsB.removeChild(statsB.firstChild);
      statsB.appendChild(S.el("thead", {}, S.el("tr", {}, ["Detector", "False suspicions per hour (process alive)", "Mean time to suspect a crash"].map(function (h) { return S.el("th", { text: h }); }))));
      var tb = S.el("tbody");
      tb.appendChild(S.el("tr", {}, [S.el("td", { text: "Fixed timeout " + toS.value() + " ms" }), S.el("td", { class: to.fpPerHour > 1 ? "sd-bad" : "sd-ok", text: fmtRate(to.fpPerHour) }), S.el("td", { text: Math.round(to.detect) + " ms" })]));
      var last = trace.at.length - 1;
      tb.appendChild(S.el("tr", {}, [S.el("td", { text: "Phi accrual, threshold " + phS.value() + " (window μ " + Math.round(stats.mean[last]) + " ms, σ " + Math.round(stats.sd[last]) + " ms)" }),
        S.el("td", { class: ph.fpPerHour > 1 ? "sd-bad" : "sd-ok", text: fmtRate(ph.fpPerHour) }), S.el("td", { text: Math.round(ph.detect) + " ms" })]));
      statsB.appendChild(tb);
      drawTimeline();
      drawTrade(to, ph);
    }
    function drawTimeline() {
      while (tline.firstChild) tline.removeChild(tline.firstChild);
      var tc = trace.duration / 2 + 37, t0 = tc - 2000, t1 = tc + 1600, L = 40, R = 710, T = 10, B = 160;
      var x = function (t) { return L + (t - t0) / (t1 - t0) * (R - L); }, y = function (p) { return B - Math.min(p, 16) / 16 * (B - T); };
      [0, 4, 8, 12, 16].forEach(function (p) {
        tline.appendChild(S.svg("line", { x1: L, x2: R, y1: y(p), y2: y(p), class: "gs-axis" }));
        tline.appendChild(S.svg("text", { x: L - 4, y: y(p) + 3, "text-anchor": "end", class: "gs-txt", text: "φ " + p }));
      });
      for (var s = -2; s <= 1.6; s += 0.5) tline.appendChild(S.svg("text", { x: x(tc + s * 1000), y: B + 14, "text-anchor": "middle", class: "gs-txt", text: (s > 0 ? "+" : "") + s.toFixed(1) + " s" }));
      // arrivals visible to the monitor: everything sent before the crash
      var sCrash = Math.floor(tc / trace.interval), at = trace.at, visible = [];
      for (var i = 0; i < at.length; i++) if (at[i] >= t0 - 3000 && at[i] <= t1) visible.push(i);
      // only heartbeats sent before the crash ever arrive
      var lastIdx = trace.idxBySend[sCrash];
      var shown = visible.filter(function (i) { return trace.sendOf[i] <= sCrash; });
      shown.forEach(function (i) { if (at[i] >= t0) tline.appendChild(S.svg("line", { x1: x(at[i]), x2: x(at[i]), y1: B, y2: B - 10, class: "gs-hb" })); });
      var pts = [], th = phS.value(), y8 = yForPhi(th), phiSuspect = null, k = 0;
      for (var t = t0; t <= t1; t += 5) {
        while (k + 1 < shown.length && at[shown[k + 1]] <= t) k++;
        if (!shown.length || at[shown[k]] > t) continue;
        var idx = shown[k], p = phiAt(t - at[idx], stats.mean[idx], stats.sd[idx]);
        pts.push(x(t).toFixed(1) + "," + y(p).toFixed(1));
        if (t > tc && phiSuspect === null && p >= th) phiSuspect = t;
      }
      tline.appendChild(S.svg("line", { x1: L, x2: R, y1: y(th), y2: y(th), class: "gs-ref" }));
      tline.appendChild(S.svg("text", { x: R - 4, y: y(th) - 4, "text-anchor": "end", class: "gs-txt", text: "threshold φ = " + th }));
      tline.appendChild(S.svg("polyline", { points: pts.join(" "), class: "gs-l1" }));
      tline.appendChild(S.svg("line", { x1: x(tc), x2: x(tc), y1: T, y2: B, class: "gs-crash" }));
      tline.appendChild(S.svg("text", { x: x(tc) + 3, y: T + 10, class: "gs-txt", text: "crash" }));
      var lastHeard = trace.lastBySend[sCrash], toSuspect = lastHeard + toS.value();
      if (phiSuspect === null && shown.length) { var li = lastIdx; phiSuspect = lastHeard + stats.mean[li] + stats.sd[li] * y8; }
      [[toSuspect, "timeout", "gs-l2", 26], [phiSuspect, "phi", "gs-l1", 40]].forEach(function (m) {
        if (m[0] === null || m[0] > t1) return;
        tline.appendChild(S.svg("line", { x1: x(m[0]), x2: x(m[0]), y1: T + 14, y2: B, class: m[2], "stroke-dasharray": "2 2" }));
        tline.appendChild(S.svg("text", { x: x(m[0]) + 3, y: T + m[3], class: "gs-txt", text: m[1] + " suspects (+" + Math.round(Math.max(0, m[0] - tc)) + " ms)" }));
      });
    }
    function drawTrade(toCur, phCur) {
      while (trade.firstChild) trade.removeChild(trade.firstChild);
      var L = 56, R = 710, T = 12, B = 236, maxD = 2200;
      var tPts = TIMEOUTS.map(function (v) { return evalB({ kind: "timeout", timeout: v }); });
      var pPts = PHIS.map(function (v) { return evalB({ kind: "phi", threshold: v }); });
      tPts.concat(pPts).forEach(function (p) { if (p.detect > maxD) maxD = p.detect; });
      var x = function (d) { return L + Math.min(d, maxD) / maxD * (R - L); };
      var lo = -1, hi = 5;   // log10 false suspicions per hour; 0 is drawn on the bottom line
      var y = function (r) { if (r <= 0) return B; var l = Math.log(r) / Math.LN10; return B - (Math.max(lo, Math.min(hi, l)) - lo) / (hi - lo) * (B - T - 16) - 16; };
      for (var d = lo; d <= hi; d++) {
        trade.appendChild(S.svg("line", { x1: L, x2: R, y1: y(Math.pow(10, d)), y2: y(Math.pow(10, d)), class: "gs-axis" }));
        trade.appendChild(S.svg("text", { x: L - 4, y: y(Math.pow(10, d)) + 3, "text-anchor": "end", class: "gs-txt", text: d < 0 ? "0.1" : String(Math.pow(10, d)) }));
      }
      trade.appendChild(S.svg("line", { x1: L, x2: R, y1: B, y2: B, class: "gs-axis" }));
      trade.appendChild(S.svg("text", { x: L - 4, y: B + 3, "text-anchor": "end", class: "gs-txt", text: "0" }));
      for (var ms = 0; ms <= maxD; ms += maxD > 3000 ? 1000 : 500) trade.appendChild(S.svg("text", { x: x(ms), y: B + 16, "text-anchor": "middle", class: "gs-txt", text: ms + " ms" }));
      trade.appendChild(S.svg("text", { x: (L + R) / 2, y: B + 32, "text-anchor": "middle", class: "gs-txt", text: "mean time to suspect a crashed process →" }));
      trade.appendChild(S.svg("text", { x: L + 4, y: T + 4, class: "gs-txt", text: "false suspicions per hour (log scale)" }));
      function series(pts, cls, fcls, labels, curV) {
        trade.appendChild(S.svg("polyline", { points: pts.map(function (p) { return x(p.detect).toFixed(1) + "," + y(p.fpPerHour).toFixed(1); }).join(" "), class: cls }));
        pts.forEach(function (p, i) {
          trade.appendChild(S.svg("circle", { cx: x(p.detect), cy: y(p.fpPerHour), r: labels[i] === curV ? 6 : 3.5, class: fcls }));
          if (labels[i] === curV) trade.appendChild(S.svg("circle", { cx: x(p.detect), cy: y(p.fpPerHour), r: 9, class: cls }));
        });
      }
      series(tPts, "gs-l2", "gs-f2", TIMEOUTS, toS.value());
      series(pPts, "gs-l1", "gs-f1", PHIS, phS.value());
      [[toCur, "gs-l2", "gs-f2"], [phCur, "gs-l1", "gs-f1"]].forEach(function (c) {
        trade.appendChild(S.svg("circle", { cx: x(c[0].detect), cy: y(c[0].fpPerHour), r: 9, class: c[1] }));
        trade.appendChild(S.svg("circle", { cx: x(c[0].detect), cy: y(c[0].fpPerHour), r: 5, class: c[2] }));
      });
      trade.appendChild(S.svg("text", { x: R - 170, y: T + 4, class: "gs-txt gs-f2", text: "● fixed timeout 150–2000 ms" }));
      trade.appendChild(S.svg("text", { x: R - 170, y: T + 18, class: "gs-txt gs-f1", text: "● phi threshold 1–16" }));
    }

    // ================= Part C: SWIM =================
    var fsC = S.el("fieldset", {}, [S.el("legend", { text: "Part C: SWIM probing with indirect ping-req" })]);
    var swLoss = S.slider("Packet loss (every link)", { min: 0, max: 30, step: 1, value: 10, format: function (v) { return v + "%"; } }, drawC);
    var swK = S.slider("Indirect probers k", { min: 0, max: 5, step: 1, value: 3 }, drawC);
    fsC.appendChild(S.el("div", { class: "sd-controls" }, [swLoss.wrap, swK.wrap]));
    var swTable = S.el("table", { class: "sd-table" });
    var swNote = S.el("p", { "aria-live": "polite" });
    fsC.appendChild(swTable);
    fsC.appendChild(swNote);
    root.appendChild(fsC);
    function drawC() {
      var p = swLoss.value() / 100, kSel = swK.value(), periods = 20000;
      while (swTable.firstChild) swTable.removeChild(swTable.firstChild);
      swTable.appendChild(S.el("thead", {}, S.el("tr", {}, ["k (ping-req helpers)", "Messages per failed direct probe", "False suspicion per probe: simulated", "formula", "Per member per hour (1 probe/s)"].map(function (h) { return S.el("th", { text: h }); }))));
      var tb = S.el("tbody"), rate0 = null, rateK = null;
      for (var k = 0; k <= 5; k++) {
        var sim = swimFalseSuspicion(p, k, periods, S.rng(1000 + k)), an = swimAnalytic(p, k);
        if (k === 0) rate0 = sim;
        if (k === kSel) rateK = sim;
        tb.appendChild(S.el("tr", { class: k === kSel ? "sd-ok" : null }, [S.el("td", { text: String(k) + (k === kSel ? " ◀" : "") }), S.el("td", { text: String(4 * k) }),
          S.el("td", { text: (sim * 100).toFixed(sim < 0.001 ? 3 : 2) + "%" }), S.el("td", { text: (an * 100).toFixed(an < 0.001 ? 3 : 2) + "%" }),
          S.el("td", { text: S.fmt(sim * 3600, 1) })]));
      }
      swTable.appendChild(tb);
      if (p === 0) { swNote.className = "sd-ok"; swNote.textContent = "With no packet loss, a live member always answers the direct ping: no false suspicions at any k."; return; }
      swNote.className = rateK < rate0 / 5 ? "sd-ok" : "sd-warn";
      swNote.textContent = "Direct ping only (k = 0): a live member is suspected " + (rate0 * 100).toFixed(1) + "% of the time, because losing either the ping or the ack is enough. With k = " + kSel +
        " helpers it is " + (rateK * 100).toFixed(rateK < 0.001 ? 3 : 2) + "%" + (rateK > 0 && kSel > 0 ? " (" + Math.round(rate0 / rateK) + "× fewer)" : "") +
        ": every indirect path takes four messages, but all k paths must fail at once. A crashed member fails every path, so it is still suspected in the first period it is probed.";
    }

    recomputeA();
    recomputeB();
    drawC();
  });
})();
