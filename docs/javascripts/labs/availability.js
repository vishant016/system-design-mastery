/* Lab: composite availability (series / parallel / k-of-n), nines, downtime, SLO error budgets. */
(function () {
  "use strict";

  /* ---------- pure core (no DOM) ---------- */

  var SEC_YEAR = 365 * 86400;
  var SEC_MONTH = 30 * 86400;

  function binom(n, k) {
    var r = 1;
    for (var i = 1; i <= k; i++) r = r * (n - k + i) / i;
    return r;
  }

  /* Unavailability of a stage of n independent replicas, each with availability a,
     that needs at least m of them up. Computed directly as P(fewer than m up) for precision. */
  function stageUnavailability(a, n, m) {
    n = Math.max(1, Math.round(n));
    m = Math.min(n, Math.max(1, Math.round(m)));
    var u = 1 - a;
    if (m === 1) return Math.pow(u, n);
    var sum = 0;
    for (var i = 0; i < m; i++) sum += binom(n, i) * Math.pow(a, i) * Math.pow(u, n - i);
    return Math.min(1, Math.max(0, sum));
  }

  /* Series composition: A = prod(1 - U_i). Returns unavailability, precise for tiny U. */
  function seriesUnavailability(us) {
    var s = 0;
    for (var i = 0; i < us.length; i++) {
      if (us[i] >= 1) return 1;
      s += Math.log1p(-us[i]);
    }
    return -Math.expm1(s);
  }

  function nines(u) { return u <= 0 ? Infinity : -Math.log10(u); }

  function downtime(u) { return { year: u * SEC_YEAR, month: u * SEC_MONTH, week: u * 7 * 86400 }; }

  /* SLO error budget. slo and errorRate are fractions (0.999, 0.005). */
  function errorBudget(slo, windowDays, errorRate) {
    var budgetFrac = 1 - slo;
    var budgetMin = budgetFrac * windowDays * 1440;
    var burn = budgetFrac > 0 ? errorRate / budgetFrac : Infinity;
    var exhaustDays = burn > 0 ? windowDays / burn : Infinity;
    return { budgetFrac: budgetFrac, budgetMinutes: budgetMin, burnRate: burn, exhaustDays: exhaustDays };
  }

  var PRESETS = {
    "3-tier web app": [
      { name: "DNS", a: 99.99, n: 1, m: 1 },
      { name: "Load balancer", a: 99.99, n: 1, m: 1 },
      { name: "App servers (N+1)", a: 99.5, n: 3, m: 2 },
      { name: "Cache (hard dependency)", a: 99.9, n: 1, m: 1 },
      { name: "Database primary", a: 99.95, n: 1, m: 1 }
    ],
    "Multi-AZ database": [
      { name: "Load balancer", a: 99.99, n: 1, m: 1 },
      { name: "App tier per AZ", a: 99.9, n: 3, m: 1 },
      { name: "DB replicas, quorum 2 of 3", a: 99.9, n: 3, m: 2 }
    ],
    "Multi-region active-active": [
      { name: "Global DNS / anycast", a: 99.99, n: 1, m: 1 },
      { name: "Full region stack", a: 99.9, n: 2, m: 1 },
      { name: "Global config store", a: 99.999, n: 1, m: 1 }
    ]
  };

  var core = {
    binom: binom, stageUnavailability: stageUnavailability, seriesUnavailability: seriesUnavailability,
    nines: nines, downtime: downtime, errorBudget: errorBudget, PRESETS: PRESETS
  };
  if (typeof module === "object" && module && module.exports) module.exports = core;
  if (typeof document === "undefined" || typeof window === "undefined" || !window.SDLab) return;

  /* ---------- UI ---------- */
  var L = window.SDLab;
  var ID = "lab-availability";

  L.injectStyle("sd-style-" + ID, [
    "#" + ID + " svg{color:var(--md-default-fg-color)}",
    "#" + ID + " .av-box{fill:var(--md-primary-fg-color);fill-opacity:.14;stroke:var(--md-primary-fg-color);stroke-width:1.5}",
    "#" + ID + " .av-box.av-weak{fill:var(--md-accent-fg-color);fill-opacity:.2;stroke:var(--md-accent-fg-color)}",
    "#" + ID + " .av-wire{stroke:currentColor;stroke-opacity:.45;fill:none;stroke-width:1.5}",
    "#" + ID + " .av-text{fill:currentColor;font-size:11px}",
    "#" + ID + " .av-small{fill:currentColor;font-size:10px;opacity:.8;font-family:var(--md-code-font-family)}",
    "#" + ID + " .av-tablewrap{overflow-x:auto}",
    "#" + ID + " .av-table input[type=number]{width:5.2em}",
    "#" + ID + " .av-table input[type=text]{width:100%;min-width:8em;box-sizing:border-box}",
    "#" + ID + " .av-section{border-top:1px solid var(--md-default-fg-color--lightest);margin-top:1rem;padding-top:.4rem}",
    "#" + ID + " .av-inline{display:inline-flex;align-items:center;gap:.35rem}",
    "#" + ID + " .av-inline input{width:6.5em}",
    "#" + ID + " .av-mono{font-family:var(--md-code-font-family)}"
  ].join("\n"));

  function pctStr(u) {
    if (u <= 0) return "100%";
    if (u >= 1) return "0%";
    var d = Math.min(9, Math.max(2, Math.ceil(-Math.log10(u))));
    return (100 * (1 - u)).toFixed(d) + "%";
  }
  function ninesStr(u) {
    var n = nines(u);
    return isFinite(n) ? n.toFixed(2) : "∞";
  }

  L.onReady(ID, function (root) {
    var stages = [];

    function stat(label, value, cls) {
      return L.el("div", { class: "sd-stat" }, [
        L.el("div", { class: "sd-stat-label", text: label }),
        L.el("div", { class: "sd-stat-value" + (cls ? " " + cls : ""), text: value })
      ]);
    }

    /* ---- Part 1: dependency chain builder ---- */
    var presetBar = L.el("div", { class: "sd-controls", role: "group", "aria-label": "Presets" },
      [L.el("span", { text: "Presets:" })].concat(Object.keys(PRESETS).map(function (name) {
        return L.button(name, function () { loadPreset(name); }, "sd-secondary");
      })));
    var addBtn = L.button("Add component", function () {
      if (stages.length >= 10) return;
      stages.push({ name: "Component " + (stages.length + 1), a: 99.9, n: 1, m: 1 });
      buildTable(); update();
    });
    var table = L.el("table", { class: "sd-table av-table" });
    var diagram = L.svg("svg", { viewBox: "0 0 600 200", class: "sd-canvas", role: "img",
      "aria-label": "Dependency chain: stages in series, replicas within a stage in parallel" });
    var results = L.el("div", { class: "sd-grid", "aria-live": "polite" });

    root.appendChild(L.el("h4", { text: "1. Build a dependency chain" }));
    root.appendChild(presetBar);
    root.appendChild(L.el("div", { class: "av-tablewrap" }, [table]));
    root.appendChild(L.el("div", { class: "sd-controls" }, [addBtn]));
    root.appendChild(results);
    root.appendChild(diagram);

    function numInput(value, min, max, step, label, onInput) {
      return L.el("input", { type: "number", value: value, min: min, max: max, step: step, "aria-label": label, oninput: onInput });
    }

    function buildTable() {
      table.innerHTML = "";
      table.appendChild(L.el("thead", {}, [L.el("tr", {}, ["Component (in series)", "Availability %", "Replicas", "Need up", "Stage availability", ""].map(function (h) {
        return L.el("th", { scope: "col", text: h });
      }))]));
      var tbody = L.el("tbody");
      stages.forEach(function (s, i) {
        var out = L.el("td", { class: "av-mono" });
        s._out = out;
        var mInput = numInput(s.m, 1, s.n, 1, "Replicas needed up for " + s.name, function () { s.m = clampInt(mInput.value, 1, s.n); update(); });
        var nInput = numInput(s.n, 1, 9, 1, "Replicas of " + s.name, function () {
          s.n = clampInt(nInput.value, 1, 9);
          mInput.max = s.n;
          if (s.m > s.n) { s.m = s.n; mInput.value = s.n; }
          update();
        });
        var aInput = numInput(s.a, 0, 100, "any", "Availability percent of " + s.name, function () {
          var v = parseFloat(aInput.value);
          s.a = isFinite(v) ? L.clamp(v, 0, 100) : s.a;
          update();
        });
        var nameInput = L.el("input", { type: "text", value: s.name, "aria-label": "Component name", oninput: function () { s.name = nameInput.value; drawDiagram(); } });
        tbody.appendChild(L.el("tr", {}, [
          L.el("td", {}, [nameInput]), L.el("td", {}, [aInput]), L.el("td", {}, [nInput]), L.el("td", {}, [mInput]), out,
          L.el("td", {}, [L.button("Remove", function () { stages.splice(i, 1); buildTable(); update(); }, "sd-secondary")])
        ]));
      });
      table.appendChild(tbody);
      addBtn.disabled = stages.length >= 10;
    }

    function clampInt(v, lo, hi) {
      var x = Math.round(parseFloat(v));
      return isFinite(x) ? L.clamp(x, lo, hi) : lo;
    }

    function stageU(s) { return stageUnavailability(s.a / 100, s.n, s.m); }

    function update() {
      var us = stages.map(stageU);
      stages.forEach(function (s, i) { if (s._out) s._out.textContent = pctStr(us[i]); });
      var U = stages.length ? seriesUnavailability(us) : 0;
      var dt = downtime(U);
      var weakest = -1;
      us.forEach(function (u, i) { if (weakest < 0 || u > us[weakest]) weakest = i; });
      results.innerHTML = "";
      [
        stat("Composite availability", pctStr(U), U <= 1e-4 ? "sd-ok" : U <= 1e-3 ? "sd-warn" : "sd-bad"),
        stat("Nines", ninesStr(U)),
        stat("Downtime / year", L.fmtDuration(dt.year)),
        stat("Downtime / 30 days", L.fmtDuration(dt.month)),
        stat("Weakest stage", weakest >= 0 ? stages[weakest].name : "–"),
        stat("Weakest stage share of downtime", weakest >= 0 && U > 0 ? Math.round(100 * us[weakest] / us.reduce(function (a, b) { return a + b; }, 0)) + "%" : "–")
      ].forEach(function (n) { results.appendChild(n); });
      drawDiagram(us, weakest);
    }

    function drawDiagram(us, weakest) {
      if (!us) { us = stages.map(stageU); weakest = -1; us.forEach(function (u, i) { if (weakest < 0 || u > us[weakest]) weakest = i; }); }
      while (diagram.firstChild) diagram.removeChild(diagram.firstChild);
      var colW = 130, boxW = 104, boxH = 30, gap = 8, top = 22;
      var maxStack = Math.min(4, Math.max.apply(null, stages.map(function (s) { return s.n; }).concat([1])));
      var W = Math.max(300, 40 + stages.length * colW + 40);
      var H = top + maxStack * (boxH + gap) + 50;
      diagram.setAttribute("viewBox", "0 0 " + W + " " + H);
      var midY = top + (maxStack * (boxH + gap) - gap) / 2;
      diagram.appendChild(L.svg("text", { x: 4, y: midY + 4, class: "av-small", text: "in" }));
      diagram.appendChild(L.svg("text", { x: W - 20, y: midY + 4, class: "av-small", text: "out" }));
      var prevX = 22;
      stages.forEach(function (s, i) {
        var x0 = 40 + i * colW;
        var shown = Math.min(4, s.n);
        var stackH = shown * (boxH + gap) - gap;
        var y0 = midY - stackH / 2;
        var inX = x0 - 8, outX = x0 + boxW + 8;
        diagram.appendChild(L.svg("path", { class: "av-wire", d: "M" + prevX + " " + midY + "L" + inX + " " + midY }));
        for (var k = 0; k < shown; k++) {
          var by = y0 + k * (boxH + gap);
          var cy = by + boxH / 2;
          if (shown > 1) {
            diagram.appendChild(L.svg("path", { class: "av-wire", d: "M" + inX + " " + midY + "L" + inX + " " + cy + "L" + x0 + " " + cy }));
            diagram.appendChild(L.svg("path", { class: "av-wire", d: "M" + (x0 + boxW) + " " + cy + "L" + outX + " " + cy + "L" + outX + " " + midY }));
          } else {
            diagram.appendChild(L.svg("path", { class: "av-wire", d: "M" + inX + " " + midY + "L" + x0 + " " + midY + "M" + (x0 + boxW) + " " + midY + "L" + outX + " " + midY }));
          }
          var label = s.n > 4 && k === 3 ? "… ×" + s.n : s.a + "%";
          diagram.appendChild(L.svg("rect", { x: x0, y: by, width: boxW, height: boxH, rx: 5, class: "av-box" + (i === weakest ? " av-weak" : "") }));
          diagram.appendChild(L.svg("text", { x: x0 + boxW / 2, y: by + boxH / 2 + 4, "text-anchor": "middle", class: "av-small", text: label }));
        }
        var nm = s.name.length > 20 ? s.name.slice(0, 19) + "…" : s.name;
        diagram.appendChild(L.svg("text", { x: x0 + boxW / 2, y: 13, "text-anchor": "middle", class: "av-text", text: nm }));
        diagram.appendChild(L.svg("text", { x: x0 + boxW / 2, y: H - 22, "text-anchor": "middle", class: "av-small", text: (s.n > 1 ? s.m + " of " + s.n + " → " : "") + pctStr(us[i]) }));
        prevX = outX;
      });
      diagram.appendChild(L.svg("path", { class: "av-wire", d: "M" + prevX + " " + midY + "L" + (W - 24) + " " + midY }));
      diagram.appendChild(L.svg("text", { x: W / 2, y: H - 5, "text-anchor": "middle", class: "av-small",
        text: "Composite: " + pctStr(stages.length ? seriesUnavailability(us) : 0) + " (assumes independent failures)" }));
    }

    function loadPreset(name) {
      stages = PRESETS[name].map(function (s) { return { name: s.name, a: s.a, n: s.n, m: s.m }; });
      buildTable(); update();
    }

    /* ---- Part 2: N dependencies at X% ---- */
    var quickOut = L.el("div", { class: "sd-grid", "aria-live": "polite" });
    var qA = L.el("input", { type: "number", value: "99.9", min: 0, max: 100, step: "any", "aria-label": "Availability percent of each dependency", oninput: updateQuick });
    var qN = L.slider("Dependencies N", { min: 1, max: 50, value: 10 }, updateQuick);
    root.appendChild(L.el("div", { class: "av-section" }, [
      L.el("h4", { text: "2. Quick: N dependencies, each at X%" }),
      L.el("div", { class: "sd-controls" }, [qN.wrap, L.el("label", { class: "av-inline" }, ["Each at", qA, "%"])]),
      quickOut
    ]));
    function updateQuick() {
      var a = L.clamp(parseFloat(qA.value), 0, 100);
      if (!isFinite(a)) { quickOut.textContent = "Enter an availability between 0 and 100."; return; }
      var n = qN.value();
      var u = 1 - a / 100;
      var uSeries = seriesUnavailability(Array.from({ length: n }, function () { return u; }));
      var uPar = Math.pow(u, n);
      quickOut.innerHTML = "";
      [
        stat("All required (series)", pctStr(uSeries), uSeries > u * 1.5 ? "sd-warn" : ""),
        stat("Series downtime / 30 days", L.fmtDuration(downtime(uSeries).month)),
        stat("Any one suffices (parallel)", pctStr(uPar), "sd-ok"),
        stat("Parallel downtime / year", L.fmtDuration(downtime(uPar).year))
      ].forEach(function (x) { quickOut.appendChild(x); });
    }

    /* ---- Part 3: SLO error budget ---- */
    var sloIn = L.el("input", { type: "number", value: "99.9", min: 0, max: 100, step: "any", "aria-label": "SLO percent", oninput: updateBudget });
    var winIn = L.el("input", { type: "number", value: "30", min: 1, max: 365, step: 1, "aria-label": "SLO window in days", oninput: updateBudget });
    var errIn = L.el("input", { type: "number", value: "0.5", min: 0, max: 100, step: "any", "aria-label": "Current error rate percent", oninput: updateBudget });
    var budgetOut = L.el("div", { class: "sd-grid", "aria-live": "polite" });
    var budgetNote = L.el("p", { class: "av-mono" });
    root.appendChild(L.el("div", { class: "av-section" }, [
      L.el("h4", { text: "3. SLO error budget and burn rate" }),
      L.el("div", { class: "sd-controls" }, [
        L.el("label", { class: "av-inline" }, ["SLO", sloIn, "%"]),
        L.el("label", { class: "av-inline" }, ["Window", winIn, "days"]),
        L.el("label", { class: "av-inline" }, ["Current error rate", errIn, "%"])
      ]),
      budgetOut, budgetNote
    ]));
    function updateBudget() {
      var slo = parseFloat(sloIn.value), win = parseFloat(winIn.value), err = parseFloat(errIn.value);
      budgetOut.innerHTML = "";
      if (!(slo > 0 && slo < 100 && win > 0 && err >= 0 && err <= 100)) {
        budgetNote.textContent = "Enter an SLO strictly between 0 and 100, a positive window and an error rate between 0 and 100.";
        return;
      }
      var b = errorBudget(slo / 100, win, err / 100);
      var cls = b.burnRate >= 14.4 ? "sd-bad" : b.burnRate >= 6 ? "sd-bad" : b.burnRate >= 1 ? "sd-warn" : "sd-ok";
      [
        stat("Error budget", (b.budgetFrac * 100).toPrecision(3) + "% of requests"),
        stat("Budget as full downtime", L.fmtDuration(b.budgetMinutes * 60)),
        stat("Burn rate", b.burnRate.toFixed(2) + "×", cls),
        stat("Budget exhausted in", isFinite(b.exhaustDays) ? L.fmtDuration(b.exhaustDays * 86400) : "never")
      ].forEach(function (x) { budgetOut.appendChild(x); });
      var advice;
      if (b.burnRate >= 14.4) advice = "Page now: at ≥14.4× a 30-day budget loses 2% in one hour.";
      else if (b.burnRate >= 6) advice = "Page: at ≥6× a 30-day budget loses 5% in six hours.";
      else if (b.burnRate >= 1) advice = "Ticket: burning faster than the budget allows; you will miss the SLO if this continues all window.";
      else advice = "Within budget: you could spend the remainder on risky launches or experiments.";
      budgetNote.textContent = "burn rate = error rate ÷ (1 − SLO) = " + err + "% ÷ " + (b.budgetFrac * 100).toPrecision(3) + "%. " + advice;
    }

    loadPreset("3-tier web app");
    updateQuick();
    updateBudget();
  });
})();
